/* 后台下载队列测试（用 vm 模拟 chrome.*）：node test/bg.test.js */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { loadModule } = require("../helpers/load-esm.js");

const ROOT = path.join(__dirname, "..", "..");
const BG = path.join(ROOT, "downloader", "bg.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 造一个"浏览器"。shared 可在多个 env 间共享，用来模拟 service worker 被回收后重启。 */
function makeShared() { return { storage: {}, sync: {}, downloads: new Map(), nextId: 1 }; }

async function makeEnv(shared, { fetchImpl, extra } = {}) {
  const calls = { download: [], notifications: [], ui: [] };
  const L = { msg: null, changed: null, storageChanged: [] };
  const chrome = {
    storage: {
      local: {
        get: async () => JSON.parse(JSON.stringify(shared.storage)),
        set: async (o) => { Object.assign(shared.storage, JSON.parse(JSON.stringify(o))); },
      },
      sync: {   // 采集器配置（作者黑白名单）在这里
        get: async (q) => { const out = { ...q }; for (const k of Object.keys(q || {})) if (k in shared.sync) out[k] = JSON.parse(JSON.stringify(shared.sync[k])); return out; },
        set: async (o) => { Object.assign(shared.sync, JSON.parse(JSON.stringify(o))); },
      },
      onChanged: { addListener: (f) => L.storageChanged.push(f) },
    },
    downloads: {
      download(opts, cb) {
        const id = shared.nextId++;
        shared.downloads.set(id, { id, url: opts.url, state: "in_progress" });
        calls.download.push({ id, url: opts.url, filename: opts.filename });
        if (cb) setTimeout(() => cb(id), 0);                    // 回调是异步的，和真实浏览器一致
      },
      search(q, cb) {
        const rows = [...shared.downloads.values()].filter((r) => q.id == null || r.id === q.id);
        return cb ? cb(rows) : Promise.resolve(rows);
      },
      onChanged: { addListener: (f) => { L.changed = f; } },
      showDefaultFolder() {},
      setUiOptions(o) { calls.ui.push(o.enabled); return Promise.resolve(); },
    },
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (f) => { L.msg = f; } },
      onInstalled: { addListener() {} },
      sendMessage: () => Promise.resolve(),
    },
    tabs: { query: (q, cb) => cb([]), sendMessage: () => Promise.resolve() },
    notifications: { create: (o) => calls.notifications.push(o) },
    alarms: { get: (n, cb) => cb(undefined), create() {}, clear() {}, onAlarm: { addListener() {} } },
  };
  const ctx = { chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, AbortController, Uint8Array,
    fetch: fetchImpl || (async () => { throw new Error("no network in test"); }), ...(extra || {}) };
  vm.createContext(ctx);
  await loadModule(BG, ctx);

  const send = (msg) => new Promise((res) => L.msg(msg, {}, res));
  const finish = async (id, state, error) => {
    const row = shared.downloads.get(id);
    row.state = state; if (state === "complete") row.fileSize = 1000;
    await L.changed({ id, state: { current: state }, error: error ? { current: error } : undefined });
    await sleep(5);
  };
  const item = (mediaId) => ({ url: `https://pbs.twimg.com/media/${mediaId}?format=jpg&name=small`, screenName: "u", tweetId: "1", dateMs: 0, index: 0 });
  const setSyncConfig = async (config) => {
    shared.sync.config = JSON.parse(JSON.stringify(config));
    for (const f of L.storageChanged) f({ config: { newValue: config } }, "sync");
    await sleep(5);
  };
  const state = async () => (await send({ type: "xidl:getState" })).state;
  return { calls, send, finish, item, state, setSyncConfig };
}

let n = 0;
async function t(name, fn) {
  try { await fn(); n++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

function pngBytes(w, h) {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
  b.set([(w >> 24) & 255, (w >> 16) & 255, (w >> 8) & 255, w & 255, (h >> 24) & 255, (h >> 16) & 255, (h >> 8) & 255, h & 255], 16);
  return b;
}
const fakeFetch = (sizes) => async (url) => {
  const id = /media\/([^?]+)/.exec(url)[1];
  const [w, h] = sizes[id];
  let sent = false;
  return { ok: true, status: 206, body: { getReader: () => ({ read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: pngBytes(w, h) })) }) } };
};

(async () => {
  await t("并发上限：回调异步时也不会一次发出整个队列", async () => {
    const env = await makeEnv(makeShared());
    const r = await env.send({ type: "xidl:enqueue", items: ["A1", "A2", "A3", "A4", "A5", "A6"].map(env.item) });
    assert.strictEqual(r.added, 6);
    await sleep(30);
    assert.strictEqual(env.calls.download.length, 2);               // concurrency 默认 2
    await env.finish(env.calls.download[0].id, "complete");
    await sleep(30);
    assert.strictEqual(env.calls.download.length, 3);
    const s = await env.state();
    assert.strictEqual(s.stats.done, 1);
    assert.strictEqual(s.queued, 3);
  });

  await t("去重：同一 mediaId 不重复入队；已完成的进历史", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:enqueue", items: [env.item("D1")] });
    await sleep(20);
    const again = await env.send({ type: "xidl:enqueue", items: [env.item("D1")] });
    assert.strictEqual(again.dup, 1);
    await env.finish(env.calls.download[0].id, "complete");
    const after = await env.send({ type: "xidl:enqueue", items: [env.item("D1")] });
    assert.strictEqual(after.dup, 1);
  });

  await t("持久化：service worker 重启后队列/进行中/统计都在，且能接着完成", async () => {
    const shared = makeShared();
    const a = await makeEnv(shared);
    await a.send({ type: "xidl:enqueue", items: ["P1", "P2", "P3", "P4", "P5"].map(a.item) });
    await sleep(30);
    await a.finish(a.calls.download[0].id, "complete");   // 完成 1 张，进行中 2 张，排队 2 张
    await sleep(600);                                     // 等落盘防抖
    const b = await makeEnv(shared);                            // "重启"：全新的内存，同一份存储 & 同一批下载
    await sleep(30);
    const s = await b.state();
    assert.strictEqual(s.stats.done, 1);
    assert.strictEqual(s.inflight, 2);
    assert.strictEqual(s.queued, 2);
    const inflightId = [...shared.downloads.values()].find((r) => r.state === "in_progress").id;
    await b.finish(inflightId, "complete");               // 重启后收到的完成事件要被认领
    await sleep(30);
    assert.strictEqual((await b.state()).stats.done, 2);
  });

  await t("重试：失败项带 notBefore 回到队列（不靠会丢的 setTimeout），之后重新下载", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { retryDelayMs: 100, concurrency: 1 } });
    await env.send({ type: "xidl:enqueue", items: [env.item("R1")] });
    await sleep(20);
    await env.finish(env.calls.download[0].id, "interrupted", "NETWORK_FAILED");
    const mid = await env.state();
    assert.strictEqual(mid.queued, 1);
    assert.strictEqual(mid.stats.failed, 0);
    await sleep(350);
    assert.strictEqual(env.calls.download.length, 2);
  });

  await t("熔断：连续失败达到阈值自动暂停并通知，点继续后清除原因", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { failBreaker: 3, maxRetries: 0, concurrency: 1 } });
    await env.send({ type: "xidl:enqueue", items: ["F1", "F2", "F3", "F4", "F5"].map(env.item) });
    for (let i = 0; i < 3; i++) { await sleep(20); await env.finish(env.calls.download[i].id, "interrupted", "SERVER_FAILED"); }
    await sleep(20);
    const s = await env.state();
    assert.strictEqual(s.paused, true);
    assert.ok(/连续失败 3 次/.test(s.pausedReason));
    assert.strictEqual(env.calls.notifications.length, 1);
    assert.strictEqual(env.calls.download.length, 3);     // 暂停后不再发新的
    const r = await env.send({ type: "xidl:resume" });
    assert.strictEqual(r.state.paused, false);
    assert.strictEqual(r.state.pausedReason, "");
  });

  await t("最小尺寸：按原图尺寸探测，小图不下载，大图正常下载", async () => {
    const env = await makeEnv(makeShared(), { fetchImpl: fakeFetch({ SMALL1: [500, 500], BIG1: [1600, 1200] }) });
    await env.send({ type: "xidl:setSettings", patch: { minDimension: 1000 } });
    await env.send({ type: "xidl:enqueue", items: [env.item("SMALL1"), env.item("BIG1")] });
    await sleep(60);
    assert.strictEqual(env.calls.download.length, 1);
    assert.ok(env.calls.download[0].url.includes("BIG1"));
    assert.strictEqual((await env.state()).stats.skipped, 1);
    // 被拒过的同一张图不会再次入队
    assert.strictEqual((await env.send({ type: "xidl:enqueue", items: [env.item("SMALL1")] })).dup, 1);
  });

  await t("最小尺寸：探测失败时放行（不因网络问题漏图）", async () => {
    const env = await makeEnv(makeShared());   // fetch 会抛错
    await env.send({ type: "xidl:setSettings", patch: { minDimension: 1000 } });
    await env.send({ type: "xidl:enqueue", items: [env.item("NF1")] });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 1);
  });

  await t("接口数据自带原图尺寸：直接过滤、不再探测", async () => {
    let probes = 0;
    const env = await makeEnv(makeShared(), { fetchImpl: async () => { probes++; throw new Error("should not probe"); } });
    await env.send({ type: "xidl:setSettings", patch: { minDimension: 1000 } });
    const api = (id, w, h) => ({ ...env.item(id), fromApi: true, width: w, height: h });
    const r = await env.send({ type: "xidl:enqueue", items: [api("AS1", 500, 500), api("AB1", 2000, 1500)] });
    assert.strictEqual(r.added, 1);
    assert.strictEqual(r.filtered, 1);
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 1);
    assert.ok(env.calls.download[0].url.includes("AB1"));
    assert.strictEqual(probes, 0);
  });

  await t("下载索引：完成后记录出处/正文，可导出 CSV 且防公式注入；重启后仍在", async () => {
    const shared = makeShared();
    const env = await makeEnv(shared);
    const it = { ...env.item("IX1"), screenName: "alice", tweetId: "99", dateMs: Date.UTC(2024, 5, 1), text: "=cmd|' /C calc'!A0", index: 1 };
    await env.send({ type: "xidl:enqueue", items: [it] });
    await sleep(20);
    await env.finish(env.calls.download[0].id, "complete");
    await sleep(20);
    const r = await env.send({ type: "xidl:getIndexCsv" });
    assert.strictEqual(r.count, 1);
    assert.ok(r.csv.includes("https://x.com/alice/status/99"));
    assert.ok(r.csv.includes("'=cmd"));                 // 正文以 = 开头被中和
    await sleep(1700);                                   // 等索引落盘防抖
    const env2 = await makeEnv(shared);
    await sleep(30);
    assert.strictEqual((await env2.send({ type: "xidl:getIndexCsv" })).count, 1);
    assert.strictEqual((await env2.state()).indexCount, 1);
    await env2.send({ type: "xidl:clearIndex" });
    assert.strictEqual((await env2.send({ type: "xidl:getIndexCsv" })).count, 0);
  });

  await t("导入配置：只应用合法项并立即生效", async () => {
    const env = await makeEnv(makeShared());
    const r = await env.send({ type: "xidl:importSettings", data: { settings: { concurrency: 4, failBreaker: 3, rootFolder: "pics", bogus: 1, enabled: false } } });
    assert.strictEqual(r.applied, 3);
    assert.strictEqual(r.ignored, 2);
    assert.strictEqual(r.state.settings.concurrency, 4);
    assert.strictEqual(r.state.settings.rootFolder, "pics");
    assert.strictEqual(r.state.settings.enabled, true);   // enabled 不接受导入
    const bad = await env.send({ type: "xidl:importSettings", data: "garbage" });
    assert.strictEqual(bad.applied, 0);
  });

  await t("共用作者名单：采集器的黑/白名单对下载生效，且可关闭共用", async () => {
    const shared = makeShared();
    shared.sync.config = { authorBlacklist: "spammer", authorWhitelist: "" };
    const env = await makeEnv(shared);
    const from = (u, id) => ({ ...env.item(id), screenName: u });
    let r = await env.send({ type: "xidl:enqueue", items: [from("spammer", "SL1"), from("friend", "SL2")] });
    assert.strictEqual(r.added, 1);                       // spammer 被拦
    await env.setSyncConfig({ authorBlacklist: "", authorWhitelist: "friend" });   // 模拟 popup / 右键菜单改名单
    r = await env.send({ type: "xidl:enqueue", items: [from("stranger", "SL3"), from("friend", "SL4")] });
    assert.strictEqual(r.added, 1);                       // 只放行白名单里的 friend
    await env.send({ type: "xidl:setSettings", patch: { shareAuthorLists: false } });
    r = await env.send({ type: "xidl:enqueue", items: [from("stranger", "SL5")] });
    assert.strictEqual(r.added, 1);                       // 关闭共用后不再受采集器名单限制
  });

  await t("共用作者名单：与下载器自己的名单合并（黑名单并集、白名单交集）", async () => {
    const shared = makeShared();
    shared.sync.config = { authorBlacklist: "a", authorWhitelist: "x,y" };
    const env = await makeEnv(shared);
    await env.send({ type: "xidl:setSettings", patch: { userBlock: "b", userAllow: "y,z" } });
    const from = (u, id) => ({ ...env.item(id), screenName: u });
    const r = await env.send({ type: "xidl:enqueue", items: [from("x", "M1"), from("y", "M2"), from("z", "M3"), from("b", "M4")] });
    assert.strictEqual(r.added, 1);                       // 只有 y 同时在两个白名单里
    const none = await (async () => {
      await env.send({ type: "xidl:setSettings", patch: { userAllow: "q" } });   // 与采集器白名单无交集
      return env.send({ type: "xidl:enqueue", items: [from("x", "M5"), from("q", "M6")] });
    })();
    assert.strictEqual(none.added, 0);
  });

  await t("设置校验：setSettings 的非法值被限制/忽略", async () => {
    const env = await makeEnv(makeShared());
    const r = await env.send({ type: "xidl:setSettings", patch: { concurrency: 99, minDimension: -5, rootFolder: 123, evil: 1 } });
    assert.strictEqual(r.state.settings.concurrency, 8);   // 上限已从 5 提到 8（Chrome 同站约 6 连接）
    assert.strictEqual(r.state.settings.minDimension, 0);
    assert.strictEqual(r.state.settings.rootFolder, "X图片");
    assert.ok(!("evil" in r.state.settings));
  });

  await t("关闭「启用」不再变成永久暂停", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { enabled: false } });
    assert.strictEqual((await env.state()).paused, false);
    await env.send({ type: "xidl:enqueue", items: [env.item("E1")] });
    await sleep(20);
    assert.strictEqual(env.calls.download.length, 0);
    await env.send({ type: "xidl:setSettings", patch: { enabled: true } });
    await sleep(20);
    assert.strictEqual(env.calls.download.length, 1);
  });

  await t("视频/GIF：默认关闭且不计入跳过；打开后以 mp4 入队，文件名与索引正常；非 video.twimg.com 拒收", async () => {
    const env = await makeEnv(makeShared());
    const vid = { kind: "video", mediaId: "7001", url: "https://video.twimg.com/ext_tw_video/7001/pu/vid/1280x720/hi.mp4", screenName: "u", tweetId: "5", dateMs: 0, index: 1, fromApi: true, width: 1280, height: 720 };
    const r0 = await env.send({ type: "xidl:enqueue", items: [vid] });
    assert.strictEqual(r0.added, 0);
    assert.strictEqual((await env.state()).stats.skipped, 0);
    await env.send({ type: "xidl:setSettings", patch: { downloadVideos: true } });
    const evil = { ...vid, mediaId: "7002", url: "https://evil.com/ext_tw_video/7002/a.mp4" };
    const r1 = await env.send({ type: "xidl:enqueue", items: [vid, evil] });
    assert.strictEqual(r1.added, 1);
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 1);
    assert.ok(env.calls.download[0].url.endsWith("hi.mp4"));
    assert.ok(env.calls.download[0].filename.endsWith(".mp4"));
    await env.finish(env.calls.download[0].id, "complete");
    await sleep(20);
    const dup = await env.send({ type: "xidl:enqueue", items: [vid] });
    assert.strictEqual(dup.added, 0);
    assert.ok((await env.send({ type: "xidl:getIndexCsv" })).csv.includes(".mp4"));
  });

  await t("自动筛选：互动量 / 关键词 / 形状在入队时生效，被拦的计入跳过", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { minLikes: 100, excludeKeywords: "广告", shapeMode: "landscape" } });
    const mk = (id, over) => ({ ...env.item(id), fromApi: true, width: 1600, height: 900, text: "风景", stats: { likes: 500, retweets: 1, replies: 0, views: null }, ...over });
    const r = await env.send({ type: "xidl:enqueue", items: [
      mk("F1"),                                              // 通过
      mk("F2", { stats: { likes: 5, retweets: 0, replies: 0, views: null } }),   // 点赞不够
      mk("F3", { text: "这是广告" }),                         // 排除词
      mk("F4", { width: 900, height: 1600 }),                // 竖图
    ] });
    assert.strictEqual(r.added, 1);
    assert.strictEqual(r.filtered, 3);
    await sleep(40);
    assert.ok(env.calls.download.length === 1 && env.calls.download[0].url.includes("F1"));
  });

  await t("DOM 条目 + 形状过滤：下载前探测原图尺寸，形状不符被拦", async () => {
    const env = await makeEnv(makeShared(), { fetchImpl: fakeFetch({ D1: [1600, 900], D2: [900, 1600] }) });
    await env.send({ type: "xidl:setSettings", patch: { shapeMode: "landscape" } });
    await env.send({ type: "xidl:enqueue", items: [env.item("D1"), env.item("D2")] });
    await sleep(80);
    assert.strictEqual(env.calls.download.length, 1);
    assert.ok(env.calls.download[0].url.includes("D1"));
    assert.strictEqual((await env.state()).stats.skipped, 1);
  });

  await t("相似图去重：近似图/重复图只下第一张；解码失败放行；关闭时不介入；阈值可调", async () => {
    // 模拟解码：图片内容由 URL 里的 id 决定像素；A 与 A_dup 内容相同（不同媒体 ID = 跨推文转存），B 完全不同
    const seedOf = (id) => ({ A: 1, A_dup: 1, A_noise: 1, B: 2 }[id]);
    const fetchImpl = async (url) => {
      const id = /media\/([^?]+)/.exec(url)[1];
      if (id === "BROKEN") throw new Error("net");
      return { ok: true, blob: async () => ({ id }) };
    };
    const extra = {
      createImageBitmap: async (blob) => ({ id: blob.id, close() {} }),
      OffscreenCanvas: class { constructor() { this.bmp = null; } getContext() { const self = this; return {
        drawImage(b) { self.bmp = b; },
        getImageData() {
          const seed = seedOf(self.bmp.id), noise = self.bmp.id === "A_noise" ? 1 : 0, d = new Uint8ClampedArray(36 * 32 * 4);
          for (let y = 0; y < 32; y++) for (let x = 0; x < 36; x++) {
            const bx = (x / 4) | 0, by = (y / 4) | 0;
            const v = ((bx * 17 + by * 29) * (seed + 1) * 7 + (bx * by + seed) * 13) % 251 + (noise && (bx + by) % 5 === 0 ? 1 : 0);
            const i = (y * 36 + x) * 4; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
          }
          return { data: d };
        } }; } },
    };
    const shared = makeShared();
    const env = await makeEnv(shared, { fetchImpl, extra });
    // 关闭时：不去重
    await env.send({ type: "xidl:enqueue", items: [env.item("A"), env.item("A_dup")] });
    await sleep(60);
    assert.strictEqual(env.calls.download.length, 2);

    const env2 = await makeEnv(makeShared(), { fetchImpl, extra });
    await env2.send({ type: "xidl:setSettings", patch: { dedupeSimilar: true, concurrency: 1 } });
    await env2.send({ type: "xidl:enqueue", items: [env2.item("A"), env2.item("A_dup"), env2.item("A_noise"), env2.item("B"), env2.item("BROKEN")] });
    for (let i = 0; i < 12; i++) {
      await sleep(30);
      for (const c of env2.calls.download.filter((c) => !c.done)) { c.done = true; await env2.finish(c.id, "complete"); }
    }
    const urls = env2.calls.download.map((c) => /media\/([^?]+)/.exec(c.url)[1]).sort();
    assert.deepStrictEqual(urls, ["A", "B", "BROKEN"]);           // A_dup、A_noise 被拦；B 不同；BROKEN 解码失败放行
    assert.strictEqual((await env2.state()).stats.skipped, 2);
  });

  await t("静默界面：下载期间隐藏浏览器下载窗口，空闲几秒后还原；暂停立即还原；可关闭", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:enqueue", items: [env.item("U1"), env.item("U2")] });
    await sleep(30);
    assert.deepStrictEqual(env.calls.ui, [false]);                 // 只关一次，不是每个下载都调
    await env.finish(env.calls.download[0].id, "complete");
    await env.finish(env.calls.download[1].id, "complete");
    await sleep(60);
    assert.deepStrictEqual(env.calls.ui, [false]);                 // 刚清空：还在等，免得批次间来回开关
    await sleep(3100);
    assert.deepStrictEqual(env.calls.ui, [false, true]);

    const env2 = await makeEnv(makeShared());
    await env2.send({ type: "xidl:enqueue", items: [env2.item("U3")] });
    await sleep(30);
    await env2.send({ type: "xidl:pause" });
    assert.deepStrictEqual(env2.calls.ui, [false, true]);          // 暂停：马上还原

    const env3 = await makeEnv(makeShared());
    await env3.send({ type: "xidl:setSettings", patch: { silentUi: false } });
    await env3.send({ type: "xidl:enqueue", items: [env3.item("U4")] });
    await sleep(30);
    assert.ok(!env3.calls.ui.includes(false));                     // 关掉后从不隐藏
  });

  await t("失败原因汇总：按原因归类进快照，导出清单带汇总头", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { maxRetries: 0, failBreaker: 0 } });
    await env.send({ type: "xidl:enqueue", items: [env.item("X1"), env.item("X2"), env.item("X3")] });
    await sleep(30);
    await env.finish(env.calls.download[0].id, "interrupted", "SERVER_FORBIDDEN");
    await env.finish(env.calls.download[1].id, "interrupted", "SERVER_FORBIDDEN");
    await sleep(30);
    await env.finish(env.calls.download[2].id, "interrupted", "NETWORK_FAILED");
    await sleep(30);
    const st = await env.state();
    assert.strictEqual(JSON.stringify(st.failureSummary.map((f) => [f.code, f.count])), JSON.stringify([["forbidden", 2], ["network", 1]]));
    const n0 = env.calls.download.length;
    await env.send({ type: "xidl:exportManifest" });
    const text = decodeURIComponent(env.calls.download[n0].url.split(",").slice(1).join(","));
    assert.ok(text.startsWith("# 被拒绝(403) × 2"), text);
    assert.ok(text.includes("# 网络问题 × 1"));
    assert.ok(text.includes("SERVER_FORBIDDEN"));
  });

  await t("saveSidecar：完成后在图片旁另存同名 .json（默认关闭）", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { saveSidecar: true } });
    await env.send({ type: "xidl:enqueue", items: [{ ...env.item("S1"), tweetId: "555" }] });
    await sleep(30);
    await env.finish(env.calls.download[0].id, "complete");
    await sleep(30);
    const side = env.calls.download.find((d) => d.url.startsWith("data:application/json"));
    assert.ok(side, "应有 sidecar 下载");
    assert.ok(/\.json$/.test(side.filename) && side.filename.includes("555_S1"), side.filename);
    const j = JSON.parse(decodeURIComponent(side.url.split(",").slice(1).join(",")));
    assert.strictEqual(j.tweetUrl, "https://x.com/u/status/555");
    const off = await makeEnv(makeShared());
    await off.send({ type: "xidl:enqueue", items: [off.item("S2")] });
    await sleep(30);
    await off.finish(off.calls.download[0].id, "complete");
    await sleep(30);
    assert.ok(!off.calls.download.some((d) => d.url.startsWith("data:application/json")));
  });

  await t("rebuildHistory：从浏览器下载记录恢复历史和索引，已存在文件不重复", async () => {
    const shared = makeShared();
    const env = await makeEnv(shared);
    const add = (id, url, filename, extra) => shared.downloads.set(id, { id, url, filename, state: "complete", exists: true, fileSize: 900, endTime: "2026-12-01T00:00:00.000Z", ...extra });
    add(101, "https://pbs.twimg.com/media/R1?format=jpg&name=orig", "C:\\Users\\me\\Downloads\\X图片\\alice\\1234567_R1.jpg");
    add(102, "https://pbs.twimg.com/media/R2?format=png&name=orig", "/home/me/Downloads/X图片/bob/7654321_R2.png");
    add(103, "https://pbs.twimg.com/media/R3?format=jpg&name=orig", "/home/me/Downloads/X图片/bob/7654322_R3.jpg", { exists: false });
    add(104, "https://example.com/x.jpg", "/home/me/Downloads/x.jpg");
    add(105, "data:application/json,{}", "/home/me/Downloads/X图片/bob/a.json");
    const r = await env.send({ type: "xidl:rebuildHistory" });
    assert.strictEqual(r.addedHistory, 2);
    assert.strictEqual(r.addedIndex, 2);
    assert.strictEqual(r.missing, 1);
    const again = await env.send({ type: "xidl:rebuildHistory" });
    assert.strictEqual(again.addedHistory, 0);
    assert.strictEqual(again.addedIndex, 0);
    const dup = await env.send({ type: "xidl:enqueue", items: [env.item("R1")] });
    assert.strictEqual(dup.dup, 1);                       // 恢复后不会重新下载
    const withMissing = await env.send({ type: "xidl:rebuildHistory", includeMissing: true });
    assert.strictEqual(withMissing.addedHistory, 1);
    const csv = (await env.send({ type: "xidl:getIndexCsv" })).csv;
    assert.ok(csv.includes("X图片/alice/1234567_R1.jpg"));
  });

  await t("限速：每分钟 2 张时，一批 6 张只启动 2 张，其余推迟而非丢弃", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { ratePerMinute: 2, concurrency: 5 } });
    const r = await env.send({ type: "xidl:enqueue", items: ["R1", "R2", "R3", "R4", "R5", "R6"].map(env.item) });
    assert.strictEqual(r.added, 6);
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 2, "限速 2：只应有 2 个下载请求");
    const s = await env.state();
    assert.strictEqual(s.queued, 4, "其余 4 张留在队列里等窗口");
  });

  await t("限速：改回 0（不限）应立即放行剩余队列", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { ratePerMinute: 1, concurrency: 5 } });
    await env.send({ type: "xidl:enqueue", items: ["L1", "L2", "L3"].map(env.item) });
    await sleep(30);
    assert.strictEqual(env.calls.download.length, 1, "限速 1：只下 1 张");
    await env.send({ type: "xidl:setSettings", patch: { ratePerMinute: 0 } });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 3, "解除限速后剩余全部启动");
  });

  await t("运行时段：时段外不下载、队列保留；改回全天后自动继续", async () => {
    const env = await makeEnv(makeShared());
    const h = new Date().getHours();
    const outOfRange = `${(h + 2) % 24}-${(h + 3) % 24}`;   // 一定不包含当前小时
    await env.send({ type: "xidl:setSettings", patch: { activeHours: outOfRange } });
    await env.send({ type: "xidl:enqueue", items: [["H1"], ["H2"]].map((x) => env.item(x[0])) });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 0, "时段外不下");
    const s = await env.state();
    assert.strictEqual(s.queued, 2, "队列保留");
    await env.send({ type: "xidl:setSettings", patch: { activeHours: "" } });
    await sleep(40);
    assert.ok(env.calls.download.length >= 1, "改回全天立即恢复");
  });

  await t("folderMode 设置能存进后台并出现在快照里", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { folderMode: "flat" } });
    const s = await env.state();
    assert.strictEqual(s.settings.folderMode, "flat");
    const bad = await env.send({ type: "xidl:setSettings", patch: { folderMode: "乱写" } });
    assert.strictEqual(bad.state.settings.folderMode, "flat", "非法值不覆盖");
  });

  await t("串行模式：serialMode=true 时一次只下一张（并发 5 也不并行）", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { concurrency: 5, serialMode: true } });
    await env.send({ type: "xidl:enqueue", items: ["S1", "S2", "S3", "S4"].map(env.item) });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 1, "串行：只应有 1 个下载请求");
    await env.finish(env.calls.download[0].id, "complete");
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 2, "完成一张后再下一张");
  });

  await t("并发上限提到 8：concurrency=8 能同时起 8 张", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { concurrency: 8, serialMode: false } });
    const ids = Array.from({ length: 12 }, (_, i) => "C" + i);
    await env.send({ type: "xidl:enqueue", items: ids.map(env.item) });
    await sleep(50);
    assert.strictEqual(env.calls.download.length, 8, "并发 8：应同时启动 8 个");
  });

  await t("并发超 8 被夹到 8；串行关掉后恢复并发", async () => {
    const env = await makeEnv(makeShared());
    const a = await env.send({ type: "xidl:setSettings", patch: { concurrency: 99 } });
    assert.strictEqual(a.state.settings.concurrency, 8, "上限夹到 8");
    await env.send({ type: "xidl:setSettings", patch: { serialMode: true } });
    await env.send({ type: "xidl:enqueue", items: ["P1", "P2"].map(env.item) });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 1, "串行：1 张");
    await env.send({ type: "xidl:setSettings", patch: { serialMode: false } });
    await sleep(40);
    assert.strictEqual(env.calls.download.length, 2, "关掉串行后立即并行");
  });

  await t("不限并发：队列全开（内部封顶 32）", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { unlimitedConcurrency: true, serialMode: false, concurrency: 2 } });
    const ids = Array.from({ length: 40 }, (_, i) => "U" + i);
    await env.send({ type: "xidl:enqueue", items: ids.map(env.item) });
    await sleep(80);
    assert.strictEqual(env.calls.download.length, 32, "不限并发：同时启动 32 个（内部上限）");
    const s = await env.state();
    assert.strictEqual(s.queued, 8, "剩余 8 个仍在队列");
  });

  await t("不限并发：10 张时全部同时开始", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { unlimitedConcurrency: true, serialMode: false } });
    await env.send({ type: "xidl:enqueue", items: Array.from({ length: 10 }, (_, i) => "V" + i).map(env.item) });
    await sleep(60);
    assert.strictEqual(env.calls.download.length, 10, "10 张全部同时开始");
  });

  await t("串行优先于不限并发：两个都勾也只下 1 张", async () => {
    const env = await makeEnv(makeShared());
    await env.send({ type: "xidl:setSettings", patch: { serialMode: true, unlimitedConcurrency: true } });
    await env.send({ type: "xidl:enqueue", items: ["W1", "W2", "W3"].map(env.item) });
    await sleep(50);
    assert.strictEqual(env.calls.download.length, 1, "串行优先：只下 1 张");
  });

  await t("关掉不限并发后回到自定义并发数", async () => {
    const env = await makeEnv(makeShared());
    const r1 = await env.send({ type: "xidl:setSettings", patch: { unlimitedConcurrency: true } });
    assert.strictEqual(r1.state.settings.unlimitedConcurrency, true);
    const r2 = await env.send({ type: "xidl:setSettings", patch: { unlimitedConcurrency: false, concurrency: 2 } });
    assert.strictEqual(r2.state.settings.unlimitedConcurrency, false);
    assert.strictEqual(r2.state.settings.concurrency, 2);
  });

  console.log(`\nbg: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
  process.exit(process.exitCode || 0);
})();
