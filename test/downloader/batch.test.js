/* 批量归档状态机测试（模拟 chrome.tabs / windows / storage）：node --experimental-vm-modules test/downloader/batch.test.js */
const assert = require("assert");
const path = require("path");
const vm = require("vm");
const { loadModule } = require("../helpers/load-esm.js");

const L = require("../../downloader/lib.js");
let n = 0;
async function t(name, fn) {
  try { await fn(); n++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

async function make({ paused = () => false, startResp, store = {} } = {}) {
  const clock = { t: 1_000_000 };
  const log = { notes: [], sent: [], windows: [], removed: [], updates: [] };
  const tabs = new Map();   // id -> { url, status }
  let nextTab = 10;
  const chrome = {
    storage: { local: { get: async () => JSON.parse(JSON.stringify(store)), set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); } } },
    alarms: { create() {}, clear() {} },
    windows: {
      create: async ({ url }) => { const id = nextTab++; tabs.set(id, { url, status: "complete" }); log.windows.push(url); return { id: 500 + id, tabs: [{ id }] }; },
      remove: async (id) => { log.removed.push(id); },
    },
    tabs: {
      get: async (id) => { if (!tabs.has(id)) throw new Error("no tab"); return { id, ...tabs.get(id) }; },
      update: async (id, { url }) => { if (!tabs.has(id)) throw new Error("no tab"); log.updates.push(url); tabs.set(id, { url, status: "complete" }); },
      sendMessage: async (id, msg) => { log.sent.push(msg.type); if (msg.type === "xidl:startArchive") return startResp ? startResp(id) : { ok: true }; return { ok: true }; },
    },
  };
  const ctx = { chrome, console, Promise, Math, Date, RegExp, JSON, Number, String, Array, Object, Set, Error };
  vm.createContext(ctx);
  const mod = await loadModule(path.join(__dirname, "..", "..", "downloader", "batch.js"), ctx);
  const b = mod.namespace.createBatch({
    chrome, L, isPaused: paused, notify: (a, m) => log.notes.push([a, m]),
    now: () => clock.t, rand: () => 0.5, setInterval: () => 1, clearInterval: () => {},
  });
  return { b, clock, log, tabs, store };
}

(async () => {
  await t("parseHandles：@名/链接/逗号换行/去重/非法过滤", () => {
    const r = L.parseHandles("jack, @Dorsey\nhttps://x.com/Jack/media https://twitter.com/elonmusk?lang=en home bad-name toolongusername123456");
    assert.strictEqual(JSON.stringify(r), JSON.stringify(["jack", "Dorsey", "elonmusk"]));
  });

  await t("依次归档两个账号：开窗口 → 开始 → 结束 → 随机间隔 → 下一个 → 完成后关窗口并通知", async () => {
    const { b, clock, log, tabs } = await make();
    const r = await b.start({ handles: "alice bob", gapMin: 10, gapMax: 30, maxMin: 20 });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(log.windows, ["https://x.com/alice/media"]);
    await b.tick();                                            // 页面已就绪 → 发 startArchive
    assert.strictEqual(b.getState().status, "running");
    assert.ok(log.sent.includes("xidl:startArchive"));
    const tabId = [...tabs.keys()][0];
    assert.strictEqual(await b.onFinished(tabId, { found: 12, msg: "已到底" }), true);
    assert.strictEqual(b.getState().status, "gap");
    clock.t += 5000; await b.tick();
    assert.strictEqual(b.getState().status, "gap");             // 间隔 10~30s（rand=0.5 → 20s），还没到
    clock.t += 20000; await b.tick();
    assert.strictEqual(b.getState().status, "loading");
    assert.deepStrictEqual(log.updates, ["https://x.com/bob/media"]);   // 复用同一个标签页
    await b.tick();
    await b.onFinished(tabId, { found: 3, msg: "没有新图" });
    const s = b.getState();
    assert.strictEqual(s.status, "done");
    assert.strictEqual(s.results.length, 2);
    assert.strictEqual(s.results[0].found, 12);
    assert.strictEqual(log.removed.length, 1);
    assert.ok(/共 2 个账号/.test(log.notes[0][1]) && /15 张/.test(log.notes[0][1]), log.notes[0][1]);
  });

  await t("页面没响应：重试 8 次后记为失败并继续下一个", async () => {
    const { b, clock } = await make({ startResp: () => ({ ok: false, msg: "请先登录" }) });
    await b.start({ handles: "alice bob" });
    for (let i = 0; i < 8; i++) await b.tick();
    const s = b.getState();
    assert.strictEqual(s.results[0].ok, false);
    assert.ok(s.results[0].note.includes("请先登录"));
    assert.strictEqual(s.status, "gap");
  });

  await t("超时保护 & 暂停时计时冻结", async () => {
    let paused = false;
    const { b, clock, log } = await make({ paused: () => paused });
    await b.start({ handles: "alice bob", maxMin: 5 });
    await b.tick();                                            // running
    paused = true;
    clock.t += 30 * 60000; await b.tick();                     // 暂停了 30 分钟：不算超时
    assert.strictEqual(b.getState().status, "running");
    paused = false;
    clock.t += 4000; await b.tick();
    assert.strictEqual(b.getState().status, "running");
    clock.t += 6 * 60000; await b.tick();                      // 真超时
    const s = b.getState();
    assert.strictEqual(s.results[0].ok, false);
    assert.ok(/超过 5 分钟/.test(s.results[0].note));
    assert.ok(log.sent.includes("xidl:stopArchive"));
  });

  await t("用户关掉标签页：该账号记失败，下一个重新开窗口；手动停止", async () => {
    const { b, clock, log, tabs } = await make();
    await b.start({ handles: "alice bob carol" });
    tabs.clear();
    await b.tick();
    assert.strictEqual(b.getState().results[0].note, "标签页被关闭");
    clock.t += 60000; await b.tick();
    assert.strictEqual(log.windows.length, 2);                 // 重新开了窗口
    await b.stop();
    assert.strictEqual(b.getState().status, "stopped");
    assert.strictEqual(b.isActive(), false);
  });

  await t("重复启动被拒；空清单被拒；worker 重启后从存储恢复", async () => {
    const env = await make();
    assert.strictEqual((await env.b.start({ handles: "  " })).ok, false);
    await env.b.start({ handles: "alice bob" });
    assert.strictEqual((await env.b.start({ handles: "carol" })).ok, false);
    const again = (await make({ store: env.store })).b;        // 新实例（"重启"），同一份存储
    assert.strictEqual(again.getState().status, "idle");
    await again.load();
    assert.strictEqual(again.getState().status, "loading");
    assert.strictEqual(again.getState().total, 2);
    assert.strictEqual(again.isActive(), true);
  });

  console.log(`\nbatch: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
  process.exit(process.exitCode || 0);
})();
