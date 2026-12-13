/* 合并后的 service worker：采集器与下载器共存测试（加载根目录 background.js，里面 import 了 downloader/bg.js）。
   node --experimental-vm-modules test/coexist.test.js */
const assert = require("assert");
const path = require("path");
const vm = require("vm");
const { loadModule } = require("./helpers/load-esm.js");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeWorker() {
  const store = { local: {}, sync: {} };
  const calls = { badge: [], contextMenus: [], alarms: [], notifications: [] };
  const msgListeners = [], storageListeners = [];
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const area = (name) => ({
    get(q, cb) {
      const out = { ...(q || {}) };
      for (const k of Object.keys(q || {})) if (k in store[name]) out[k] = clone(store[name][k]);
      return cb ? (cb(out), undefined) : Promise.resolve(out);
    },
    set(o, cb) {
      Object.assign(store[name], clone(o));
      if (name === "sync") for (const f of storageListeners) f(Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: o[k] }])), "sync");
      return cb ? (cb(), undefined) : Promise.resolve();
    },
  });
  const chrome = {
    storage: { local: area("local"), sync: area("sync"), onChanged: { addListener: (f) => storageListeners.push(f) } },
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (f) => msgListeners.push(f) },
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
      sendMessage: () => Promise.resolve(),
      getManifest: () => ({ version: "test" }),
    },
    downloads: { download() {}, search: (q, cb) => (cb ? cb([]) : Promise.resolve([])), onChanged: { addListener() {} }, showDefaultFolder() {} },
    tabs: { query: (q, cb) => cb([]), sendMessage: () => Promise.resolve() },
    notifications: { create: (...a) => calls.notifications.push(a) },
    alarms: { get: (n, cb) => cb(undefined), create: (...a) => calls.alarms.push(a), clear: (n, cb) => cb && cb(), onAlarm: { addListener() {} } },
    contextMenus: { removeAll: (cb) => cb && cb(), create: (o) => calls.contextMenus.push(o.id), onClicked: { addListener() {} } },
    commands: { onCommand: { addListener() {} } },
    action: { setBadgeText: (o) => calls.badge.push(o), setBadgeBackgroundColor() {}, openPopup() {} },
    scripting: { executeScript() {} },
  };
  const ctx = { chrome, console: { ...console, error() {}, warn() {} }, setTimeout, clearTimeout, URL, URLSearchParams, AbortController, Uint8Array,
    fetch: async () => { throw new Error("no network"); } };   // 没有 indexedDB：采集器的数据库初始化会失败，但不应影响消息路由
  vm.createContext(ctx);
  await loadModule(path.join(ROOT, "background.js"), ctx);
  await sleep(30);

  /** 模拟 Chrome：所有监听器依次收到消息，第一个调用 sendResponse 的生效；没人处理则返回 undefined。 */
  const send = (msg) => new Promise((resolve) => {
    let done = false, async_ = false;
    const respond = (r) => { if (!done) { done = true; resolve(r); } };
    for (const f of msgListeners) if (f(msg, {}, respond) === true) async_ = true;
    if (!async_ && !done) resolve(undefined);
  });
  return { send, store, calls, listenerCount: msgListeners.length };
}

let n = 0;
async function t(name, fn) {
  try { await fn(); n++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

(async () => {
  await t("两个模块都注册了消息监听", async () => {
    const w = await makeWorker();
    assert.strictEqual(w.listenerCount, 2);
  });

  await t("下载器消息 xidl:* 能拿到下载器的响应（不会被采集器的'未知类型'抢答）", async () => {
    const w = await makeWorker();
    const r = await w.send({ type: "xidl:getState" });
    assert.ok(r && r.ok === true, "收到的响应：" + JSON.stringify(r));
    assert.ok(r.state && r.state.settings && r.state.stats);
    const s = await w.send({ type: "xidl:setSettings", patch: { concurrency: 3 } });
    assert.strictEqual(s.state.settings.concurrency, 3);
  });

  await t("采集器消息仍由采集器处理", async () => {
    const w = await makeWorker();
    const h = await w.send({ type: "GET_HEALTH" });
    assert.deepStrictEqual({ ...h }, { ok: true, healthOk: true });
    const c = await w.send({ type: "GET_CONFIG" });
    assert.strictEqual(c.ok, true);
    assert.strictEqual(c.config.skipAds, true);
  });

  await t("不认识的消息没有任何一方抢答（响应通道不被占用）", async () => {
    const w = await makeWorker();
    assert.strictEqual(await w.send({ type: "SOMETHING_ELSE" }), undefined);
    assert.strictEqual(await w.send({ type: "xidl:nope" }), undefined);
    assert.strictEqual(await w.send({}), undefined);
    assert.strictEqual(await w.send(null), undefined);
  });

  await t("端到端：采集器保存黑名单 → 下载器立刻不再下载该作者的图", async () => {
    const w = await makeWorker();
    const item = (u, id) => ({ url: `https://pbs.twimg.com/media/${id}?format=jpg&name=small`, screenName: u, tweetId: "1", dateMs: 0, index: 0 });
    let r = await w.send({ type: "xidl:enqueue", items: [item("bot", "E1")] });
    assert.strictEqual(r.added, 1);
    await w.send({ type: "SAVE_CONFIG", patch: { authorBlacklist: "bot,spam" } });   // 与 popup / 右键「加入黑名单」同一条路径
    await sleep(20);
    r = await w.send({ type: "xidl:enqueue", items: [item("bot", "E2"), item("human", "E3")] });
    assert.strictEqual(r.added, 1);
    assert.strictEqual(r.filtered, 1);
  });

  await t("右键菜单、告警等采集器初始化照常进行", async () => {
    const w = await makeWorker();
    assert.deepStrictEqual([...w.calls.contextMenus].sort(), ["addToBlacklist", "addToWhitelist", "copyTweetLink"]);
  });

  console.log(`\ncoexist: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
})();
