/* 下载管理器：并发、重试、暂停、去重、统计。
   队列放在这里而不是 content script —— 页面刷新不会丢掉待下载项。 */
// 作为 ES module 被根目录的 background.js 引入（module service worker 里不能用 importScripts）。
// lib.js 是通用写法（浏览器里挂 globalThis.XIDL，Node 里可 require），这里只取它的副作用。
import "./lib.js";
import { getConfig } from "../config.js";
import { createBatch, BATCH_ALARM } from "./batch.js";

const L = globalThis.XIDL;

const DEFAULTS = {
  enabled: true,
  concurrency: 2,
  serialMode: false,       // 串行下载：强制并发=1。并发过高被限流时用它求稳
  unlimitedConcurrency: false,  // 不限并发：队列全开（内部封顶 32，避免几百个下载项同时创建）
  maxRetries: 2,
  retryDelayMs: 1500,
  failBreaker: 8,          // 连续失败多少次自动暂停；0 = 关闭熔断
  useApi: true,            // 读取 X 接口响应取图（多图/时间/尺寸更准）；关掉则只用页面 DOM
  downloadVideos: false,   // 视频/GIF 体积大，默认关闭；仅接口模式能拿到 mp4 地址
  saveSidecar: false,       // 每张图旁边另存一个同名 .json（作者/推文/时间/正文），默认关闭
  silentUi: true,          // 下载期间隐藏浏览器的下载气泡/下载栏（downloads.setUiOptions），空闲后还原
  // 自动筛选（全部默认关闭 / 0 = 不限制）
  minLikes: 0,             // 互动量门槛：仅接口模式有数据，DOM 数据放行
  minRetweets: 0,
  minViews: 0,
  includeKeywords: "",     // 正文含任一关键词才收（逗号/换行分隔）
  excludeKeywords: "",     // 正文含任一关键词就跳过
  shapeMode: "all",        // all | landscape | portrait | square | no-tall（不要长图）
  dedupeSimilar: false,    // 感知哈希去重：跨推文的重复图 / 近似图只下一张
  similarDistance: 4,      // dHash 汉明距离阈值（0=只拦完全相同，越大越激进，最大 16）
  shareAuthorLists: true,  // 与采集器共用作者黑/白名单（右键「加入黑名单」对下载同样生效）
  rootFolder: "X图片",
  filenameTemplate: "{tweetId}_{mediaId}",
  archiveByMonth: false,
  folderMode: "user",      // user | flat | month
  ratePerMinute: 0,        // 每分钟最多下载几张，0 = 不限
  activeHours: "",         // 运行时段，如 "9-23"；空 = 全天
  userBlock: "",
  userAllow: "",
  skipRetweets: false,
  minDimension: 0,
  maxAgeDays: 0,
  maxPerTweet: 0,
  archiveStopKnown: 0,     // 增量归档：整号归档时连续遇到这么多张"已下载过"的图就停；0 = 关
  notifyOnFinish: false,
};

let phashes = [];            // [[hi, lo], ...] 已下载（或已决定下载）图片的 dHash
let phashTimer = null;
function schedulePhashSave() {
  if (phashTimer) return;
  phashTimer = setTimeout(() => { phashTimer = null; chrome.storage.local.set({ [PHASH_KEY]: phashes }); }, 2000);
}

/** 取 small 版本解码 → 缩到 36×32 → 4×4 块平均成 9×8 灰度 → dHash。任何一步失败返回 null（放行，宁可多下不误杀）。 */
async function phashOf(item) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  try {
    const resp = await fetch(item.url.replace("name=orig", "name=small"), { signal: ctl.signal });
    if (!resp.ok) return null;
    const bmp = await createImageBitmap(await resp.blob());
    const cv = new OffscreenCanvas(36, 32);
    const cx = cv.getContext("2d");
    cx.drawImage(bmp, 0, 0, 36, 32);
    const d = cx.getImageData(0, 0, 36, 32).data;
    if (bmp.close) bmp.close();
    const g = new Array(72).fill(0);
    for (let by = 0; by < 8; by++) {
      for (let bx = 0; bx < 9; bx++) {
        let sum = 0;
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
          const i = ((by * 4 + y) * 36 + bx * 4 + x) * 4;
          sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        }
        g[by * 9 + bx] = sum / 16;
      }
    }
    return L.dHashFromGray(g);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const HISTORY_KEY = "downloadHistory";
const HISTORY_CAP = 20000;
const INDEX_KEY = "downloadIndex";
const INDEX_CAP = 50000;
const STATE_KEY = "queueState";
const PHASH_KEY = "phashIndex";
const PHASH_CAP = 20000;
const ALARM = "xidl-pump";
const REJECTED_CAP = 5000;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_MAX_BYTES = 1 << 20;

let settings = { ...DEFAULTS };
const QUEUE_CAP = 5000;      // 防自动滚动过快时队列无限膨胀
let queue = [];              // { key, url, filename, attempts, notBefore?, ... }
let inflight = new Map();    // downloadId -> queue item
const starting = new Set();  // 已出队、正在探测尺寸/等待 downloads.download 回调的项
let history = new Set();
let indexLog = [];           // 下载索引：每张已完成的图一条（出处、时间、尺寸、大小），可导出 CSV
let saveIndexTimer = null;
let sharedLists = { allow: new Set(), block: new Set() };   // 采集器的作者白/黑名单（含 Profile 合并结果）
const rejected = new Set();  // 探测后因尺寸过小被拒的 key（仅内存，避免同页反复探测）
const UNLIMITED_CAP = 32;     // 「不限并发」的内部安全上限
let paused = false;
let limiter = null, limiterCap = -1;
/** 限速器跟随 ratePerMinute 自动重建，任何设置变更都无需额外调用。 */
function rateLimiter() {
  const cap = Number(settings.ratePerMinute || 0);
  if (!limiter || limiterCap !== cap) { limiter = L.makeRateLimiter(cap); limiterCap = cap; }
  return limiter;
}
let pausedReason = "";
let consecFail = 0;
let stats = { found: 0, done: 0, failed: 0, bytes: 0, skipped: 0 };
let failures = [];           // 最近失败项，供重试
let saveHistoryTimer = null;
let persistTimer = null;
let pumpTimer = null;

// ---------- 初始化 ----------
const ready = (async () => {
  await refreshSharedLists();
  const got = await chrome.storage.local.get(["settings", HISTORY_KEY, STATE_KEY, INDEX_KEY, PHASH_KEY]);
  if (Array.isArray(got[PHASH_KEY])) phashes = got[PHASH_KEY].filter((p) => Array.isArray(p) && p.length === 2);
  if (got.settings) settings = { ...DEFAULTS, ...got.settings };
  if (Array.isArray(got[HISTORY_KEY])) history = new Set(got[HISTORY_KEY]);
  if (Array.isArray(got[INDEX_KEY])) indexLog = got[INDEX_KEY];
  await restoreState(got[STATE_KEY]);
  pump();
})();

/** MV3 的 service worker 闲置会被回收，内存里的队列会丢。所以队列/进行中/统计都落盘，醒来后恢复。 */
async function restoreState(st) {
  if (!st) return;
  if (Array.isArray(st.queue)) queue = st.queue;
  paused = !!st.paused;
  pausedReason = st.pausedReason || "";
  if (st.stats) stats = { ...stats, ...st.stats };
  if (Array.isArray(st.failures)) failures = st.failures;

  for (const pair of st.inflight || []) {
    const [id, item] = pair;
    let row = null;
    try { [row] = await chrome.downloads.search({ id }); } catch (e) { /* ignore */ }
    if (!row) {
      item.attempts = Math.max(0, (item.attempts || 1) - 1);
      queue.unshift(item);
    } else if (row.state === "in_progress") {
      inflight.set(id, item);
    } else if (row.state === "complete") {
      history.add(item.key);
      stats.done++;
      if (row.fileSize > 0) stats.bytes += row.fileSize;
      recordIndex(item, row.fileSize);
    } else {
      onDownloadError(item, row.error || "interrupted");
    }
  }
}

function persistState() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.local.set({
      [STATE_KEY]: {
        queue: [...starting, ...queue],
        inflight: Array.from(inflight.entries()),
        paused, pausedReason, stats, failures,
      },
    });
  }, 400);
}

function saveSettings() {
  chrome.storage.local.set({ settings });
  broadcast();
}

function persistHistory() {
  if (saveHistoryTimer) clearTimeout(saveHistoryTimer);
  saveHistoryTimer = setTimeout(() => {
    let arr = Array.from(history);
    if (arr.length > HISTORY_CAP) arr = arr.slice(arr.length - HISTORY_CAP);
    chrome.storage.local.set({ [HISTORY_KEY]: arr });
  }, 800);
}

/** 读取采集器配置里的作者名单。读不到就当没有名单（不拦截）。 */
async function refreshSharedLists() {
  try {
    const c = await getConfig();
    sharedLists = { allow: L.parseUserList(c.authorWhitelist), block: L.parseUserList(c.authorBlacklist) };
  } catch (e) {
    sharedLists = { allow: new Set(), block: new Set() };
  }
}

/** 过滤用的设置：开启共用时，黑名单取并集；白名单两边都非空则取交集，只有一边非空就用那边。 */
function filterSettings() {
  if (settings.shareAuthorLists === false) return settings;
  const ownBlock = L.parseUserList(settings.userBlock);
  const ownAllow = L.parseUserList(settings.userAllow);
  const block = new Set([...sharedLists.block, ...ownBlock]);
  let allow;
  if (sharedLists.allow.size && ownAllow.size) allow = new Set([...sharedLists.allow].filter((u) => ownAllow.has(u)));
  else allow = sharedLists.allow.size ? sharedLists.allow : ownAllow;
  // 两边白名单都非空但没有交集 → 谁都不放行（allow 为空集会被当成"不限制"，所以用一个不可能的占位）
  if (sharedLists.allow.size && ownAllow.size && allow.size === 0) allow = new Set(["\u0000"]);
  return { ...settings, userBlockSet: block, userAllowSet: allow };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.config) refreshSharedLists();
});

function recordIndex(item, bytes) {
  indexLog.push({
    f: item.filename, n: item.screenName, i: item.tweetId, d: item.dateMs || 0, x: item.index || 0,
    w: item.width || 0, h: item.height || 0, b: bytes || 0, t: item.text || "", a: Date.now(),
  });
  if (indexLog.length > INDEX_CAP) indexLog = indexLog.slice(indexLog.length - INDEX_CAP);
  if (saveIndexTimer) clearTimeout(saveIndexTimer);
  saveIndexTimer = setTimeout(() => { chrome.storage.local.set({ [INDEX_KEY]: indexLog }); }, 1500);
}

/** 在图片旁边另存一个同名 .json（作者/推文/时间/正文）。失败不影响主流程。 */
function writeSidecar(rec) {
  try {
    const url = "data:application/json;charset=utf-8," + encodeURIComponent(L.buildSidecar(rec));
    chrome.downloads.download(
      { url, filename: String(rec.f).replace(/\.[^./\\]+$/, "") + ".json", conflictAction: "overwrite", saveAs: false },
      () => { void chrome.runtime.lastError; }
    );
  } catch (e) { /* ignore */ }
}

/** 用浏览器自己的下载记录重建「已下载」历史和索引（换电脑/清过扩展数据后用）。 */
async function rebuildHistoryFromBrowser(includeMissing) {
  const rows = await new Promise((resolve) => {
    try {
      chrome.downloads.search({ urlRegex: "twimg\\.com", state: "complete", limit: 0 }, (r) => resolve(r || []));
    } catch (e) { resolve([]); }
  });
  const known = new Set(indexLog.map((r) => r.f));
  let matched = 0, addedHistory = 0, addedIndex = 0, missing = 0;
  for (const row of rows) {
    const key = L.keyFromDownloadUrl(row.url) || L.keyFromDownloadUrl(row.finalUrl);
    if (!key) continue;
    if (row.exists === false) { missing++; if (!includeMissing) continue; }
    matched++;
    if (!history.has(key)) { history.add(key); addedHistory++; }
    const p = L.parseIndexFromPath(row.filename, settings.rootFolder);
    if (p && !known.has(p.f)) {
      known.add(p.f);
      indexLog.push({ f: p.f, n: p.n, i: p.i, d: 0, x: 0, w: 0, h: 0, b: row.fileSize || 0, t: "", a: Date.parse(row.endTime) || Date.now() });
      addedIndex++;
    }
  }
  if (indexLog.length > INDEX_CAP) indexLog = indexLog.slice(indexLog.length - INDEX_CAP);
  if (addedHistory) persistHistory();
  if (addedIndex) chrome.storage.local.set({ [INDEX_KEY]: indexLog });
  return { scanned: rows.length, matched, addedHistory, addedIndex, missing };
}

function notifyUser(title, message) {
  try {
    chrome.notifications?.create({ type: "basic", iconUrl: "icons/icon128.png", title, message });
  } catch (e) { /* ignore */ }
}

// ---------- 广播状态 ----------
function snapshot() {
  return {
    stats: { ...stats },
    queued: queue.length,
    inflight: inflight.size + starting.size,
    indexCount: indexLog.length,
    paused,
    pausedReason,
    failures: failures.slice(-20),
    failureSummary: L.summarizeFailures(failures),
    settings,
  };
}

function broadcast() {
  const msg = { type: "xidl:state", state: snapshot() };
  chrome.runtime.sendMessage(msg).catch(() => {});
  chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] }, (tabs) => {
    for (const t of tabs || []) {
      if (t.id != null) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
    }
  });
}

function throttleBroadcast() {
  if (throttleBroadcast.t) return;
  throttleBroadcast.t = setTimeout(() => {
    throttleBroadcast.t = null;
    broadcast();
  }, 250);
}

// ---------- 入队 ----------
function hasActive(key) {
  for (const q of inflight.values()) if (q.key === key) return true;
  for (const q of starting) if (q.key === key) return true;
  return false;
}

function enqueue(items) {
  let added = 0, dup = 0, filtered = 0;
  const perTweet = new Map();

  for (const it of items || []) {
    const isVideo = it.kind === "video" || it.kind === "gif";
    if (isVideo && !settings.downloadVideos) continue;      // 没开视频：静默忽略，不计入"跳过"
    const orig = isVideo ? L.toVideo(it.url, it.mediaId) : L.toOrig(it.url || it.smallUrl);
    if (!orig) { filtered++; continue; }

    const key = orig.key;
    if (history.has(key) || rejected.has(key) || queue.some((q) => q.key === key) ||
        hasActive(key)) { dup++; continue; }

    // 同一推文的张数上限
    const tKey = it.tweetId || "";
    if (tKey) {
      const n = perTweet.get(tKey) || 0;
      if (L.perTweetLimitReached(n, settings)) { filtered++; continue; }
      perTweet.set(tKey, n + 1);
    }

    const item = {
      key,
      mediaId: orig.mediaId,
      format: orig.format,
      url: orig.url,
      screenName: it.screenName || "unknown",
      tweetId: it.tweetId || "unknown",
      dateMs: it.dateMs || 0,
      index: it.index || 0,
      isRetweet: !!it.isRetweet,
      text: typeof it.text === "string" ? it.text.slice(0, 280) : "",
      // DOM 里的 <img> 是缩略图，尺寸不可信；真正的尺寸在下载前由 probeSize 读原图头部得到。
      // 接口数据自带 original_info 宽高，可直接信任，省掉探测。
      width: 0,
      height: 0,
      attempts: 0,
    };
    if (isVideo) { item.kind = it.kind; item.probed = true; }
    if (it.stats && typeof it.stats === "object") {
      const nn = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
      item.stats = { likes: nn(it.stats.likes), retweets: nn(it.stats.retweets), replies: nn(it.stats.replies), views: nn(it.stats.views) };
    }   // 视频不做图片头探测；尺寸来自接口
    if (it.fromApi && it.width > 0 && it.height > 0) {
      item.width = it.width; item.height = it.height;
      item.dimsTrusted = true; item.probed = true;
    }

    const verdict = L.passesFilters(item, filterSettings());
    if (!verdict.ok) { filtered++; continue; }

    if (queue.length >= QUEUE_CAP) { filtered++; continue; }
    item.filename = L.buildPath(item, settings);
    queue.push(item);
    added++;
  }

  stats.found += added;
  stats.skipped += filtered;
  if (added) { persistState(); pump(); }
  throttleBroadcast();
  return { added, dup, filtered };
}

// ---------- 调度 ----------
function schedulePump(ms) {
  if (pumpTimer) clearTimeout(pumpTimer);
  pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, Math.max(50, ms));
}

function syncAlarm() {
  if (!chrome.alarms) return;
  const busy = queue.length || inflight.size || starting.size;
  if (busy && !paused && settings.enabled !== false) {
    chrome.alarms.get(ALARM, (a) => {
      void chrome.runtime.lastError;
      if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    });
  } else {
    chrome.alarms.clear(ALARM);
  }
}

// ---------- 静默下载界面 ----------
// 每开始一个下载，Chrome 都会弹下载气泡/下载栏。setUiOptions({enabled:false}) 能在批量下载期间把它藏起来。
// 这个状态是"扩展级"的，service worker 被回收后内存里的标记会丢，所以 uiHidden 初始为 null（未知），醒来后空闲时一定会还原。
let uiHidden = null;
let uiTimer = null;
function setUi(enabled) {
  try {
    const p = chrome.downloads.setUiOptions && chrome.downloads.setUiOptions({ enabled });
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* 旧版浏览器或缺权限：忽略 */ }
}
function syncUi() {
  const busy = inflight.size + starting.size + queue.length > 0;
  const silent = settings.silentUi !== false && settings.enabled !== false && !paused;
  if (silent && busy) {
    if (uiTimer) { clearTimeout(uiTimer); uiTimer = null; }
    if (uiHidden !== true) { uiHidden = true; setUi(false); }
    return;
  }
  if (uiHidden === false) return;
  if (!silent) {                       // 关闭静默 / 暂停 / 停用：马上还原
    if (uiTimer) { clearTimeout(uiTimer); uiTimer = null; }
    uiHidden = false; setUi(true);
    return;
  }
  if (!uiTimer) {                      // 队列刚清空：多等几秒，免得批次之间来回开关
    uiTimer = setTimeout(() => {
      uiTimer = null;
      if (inflight.size + starting.size + queue.length === 0) { uiHidden = false; setUi(true); } else syncUi();
    }, 3000);
  }
}

function pump() {
  syncUi();
  if (paused || settings.enabled === false) { syncAlarm(); return; }
  // 优先级：串行(1) > 不限并发(32) > 自定义(1-8)
  // 不限并发仍然封顶 32：几百个下载项同时创建会把 Chrome 下载管理器压垮，
  // 实际速率也远到不了那个量级（同站连接数有限）。
  let limit;
  if (settings.serialMode === true) limit = 1;
  else if (settings.unlimitedConcurrency === true) limit = UNLIMITED_CAP;
  else limit = Math.max(1, Math.min(8, Number(settings.concurrency) || 1));
  const now = Date.now();

  // 运行时段：时段外不下载，每分钟探一次（跨到时段内自动恢复）
  if (queue.length && !L.inActiveHours(settings.activeHours)) {
    schedulePump(60 * 1000);
    syncUi();
    syncAlarm();
    return;
  }

  const rl = rateLimiter();
  // starting 也算占用：downloads.download 的回调是异步的，不算的话一次会把整个队列全发出去
  while (!paused && inflight.size + starting.size < limit) {
    const idx = queue.findIndex((q) => !q.notBefore || q.notBefore <= now);
    if (idx < 0) break;
    if (!rl.allow()) {
      // 令牌用完：只推迟下一次调度，不改队列项状态。
      // （若给 item 设 notBefore，之后放宽限速时它还在"未来"，会被白白跳过）
      schedulePump(Math.max(1000, rl.waitMs()) + 50);
      break;
    }
    const item = queue.splice(idx, 1)[0];
    delete item.notBefore;
    startDownload(item);
  }
  let next = Infinity;
  for (const q of queue) if (q.notBefore && q.notBefore > now) next = Math.min(next, q.notBefore);
  if (next !== Infinity) schedulePump(next - now + 20);
  syncUi();
  syncAlarm();
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

/** 流式读原图头部直到能解析出尺寸，然后立刻中断，只花几十 KB 流量。失败返回 null（不拦截）。 */
async function probeSize(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, credentials: "omit", headers: { Range: "bytes=0-131071" } });
    if (!res.ok && res.status !== 206) return null;
    const reader = res.body.getReader();
    let buf = new Uint8Array(0);
    while (buf.length < PROBE_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      buf = concatBytes(buf, value);
      const dim = L.parseImageSize(buf);
      if (dim) { ctl.abort(); return dim; }
    }
    return L.parseImageSize(buf);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function startDownload(item) {
  starting.add(item);
  persistState();

  let tooSmall = false;
  try {
    const minD = Number(settings.minDimension || 0);
    const needDims = minD > 0 || (settings.shapeMode && settings.shapeMode !== "all");
    if (needDims && !item.probed) {
      const dim = await probeSize(item.url);
      item.probed = true;
      if (dim) {
        item.width = dim.width; item.height = dim.height; item.dimsTrusted = true;
        tooSmall = !L.passesFilters(item, filterSettings()).ok;
      }
    }
  } catch (e) { /* 探测失败：放行 */ }

  if (tooSmall) {
    starting.delete(item);
    rejected.add(item.key);
    if (rejected.size > REJECTED_CAP) rejected.delete(rejected.values().next().value);
    stats.skipped++;
    persistState(); throttleBroadcast(); pump();
    return;
  }
  // 感知哈希去重：命中已有图（汉明距离 ≤ 阈值）就跳过，否则登记这张图的哈希
  if (settings.dedupeSimilar && !item.kind && !item.hashed) {
    const h = await phashOf(item);
    item.hashed = true;
    if (h) {
      const maxD = Number.isFinite(Number(settings.similarDistance)) ? Number(settings.similarDistance) : 4;
      if (phashes.some((p) => L.hamming(p, h) <= maxD)) {
        starting.delete(item);
        rejected.add(item.key);
        if (rejected.size > REJECTED_CAP) rejected.delete(rejected.values().next().value);
        stats.skipped++;
        persistState(); throttleBroadcast(); pump();
        return;
      }
      phashes.push(h);
      if (phashes.length > PHASH_CAP) phashes.shift();
      schedulePhashSave();
    }
  }
  if (paused || settings.enabled === false) {   // 探测期间被暂停：放回队首
    starting.delete(item);
    queue.unshift(item);
    persistState();
    return;
  }

  item.attempts++;
  chrome.downloads.download(
    {
      url: item.url,
      filename: item.filename,
      conflictAction: "uniquify",
      saveAs: false,
    },
    (downloadId) => {
      starting.delete(item);
      if (chrome.runtime.lastError || !downloadId) {
        onDownloadError(item, chrome.runtime.lastError?.message || "调用失败");
        pump();
        return;
      }
      inflight.set(downloadId, item);
      persistState();
      throttleBroadcast();
    }
  );
}

function onDownloadError(item, reason) {
  consecFail++;
  const lim = Number(settings.failBreaker || 0);
  if (lim > 0 && consecFail >= lim && !paused) {
    paused = true;
    pausedReason = `连续失败 ${consecFail} 次，已自动暂停（可能被限流，稍后点「继续」）`;
    notifyUser("X 图片下载已自动暂停", pausedReason);
  }

  if (item.attempts <= Number(settings.maxRetries || 0)) {
    const backoff = Number(settings.retryDelayMs || 1500) * item.attempts;
    item.notBefore = Date.now() + backoff;      // 持久化到队列里，不依赖会随 worker 消失的 setTimeout
    queue.push(item);
    persistState();
    schedulePump(backoff + 20);
    throttleBroadcast();
    return;
  }
  stats.failed++;
  failures.push({ key: item.key, url: item.url, filename: item.filename, reason, attempts: item.attempts });
  if (failures.length > 50) failures.shift();
  persistState();
  throttleBroadcast();
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  await ready;                                   // worker 刚被事件唤醒时，先等状态恢复完
  if (!inflight.has(delta.id)) return;
  const item = inflight.get(delta.id);

  if (delta.state.current === "complete") {
    inflight.delete(delta.id);
    history.add(item.key);
    persistHistory();
    stats.done++;
    consecFail = 0;
    persistState();
    // 文件大小
    chrome.downloads.search({ id: delta.id }, (rows) => {
      const size = rows && rows[0] && rows[0].fileSize ? rows[0].fileSize : 0;
      if (size > 0) { stats.bytes += size; persistState(); }
      recordIndex(item, size);
      if (settings.saveSidecar && indexLog.length) writeSidecar(indexLog[indexLog.length - 1]);
      throttleBroadcast();
      maybeNotify();
    });
    pump();
  } else if (delta.state.current === "interrupted") {
    inflight.delete(delta.id);
    onDownloadError(item, delta.error?.current || "interrupted");
    pump();
  }
});

const batch = createBatch({ chrome, L, isPaused: () => paused, notify: (t, m) => notifyUser(t, m) });
ready.then(() => batch.load());

chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === ALARM) ready.then(pump);
  else if (a.name === BATCH_ALARM) ready.then(() => batch.tick());
});

function maybeNotify() {
  if (!settings.notifyOnFinish) return;
  if (queue.length || inflight.size || starting.size) return;
  notifyUser("X 图片下载完成", `累计下载 ${stats.done} 张，失败 ${stats.failed} 张`);
}

// ---------- 消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "xidl:enqueue") {
    ready.then(() => sendResponse({ ok: true, ...enqueue(msg.items) }));
    return true;
  }

  if (msg.type === "xidl:getState") {
    ready.then(() => sendResponse({ ok: true, state: snapshot(), historySize: history.size }));
    return true;
  }

  if (msg.type === "xidl:setSettings") {
    ready.then(() => {
      // 与导入配置同一套校验（白名单键/类型/范围）；enabled 不在导入白名单里，这里单独放行
      const raw = msg.patch || {};
      const { patch } = L.sanitizeSettings(raw);
      if (typeof raw.enabled === "boolean") patch.enabled = raw.enabled;
      settings = { ...settings, ...patch };
      saveSettings();
      pump();   // enabled / 并发数变化立即生效；不再把"关闭启用"变成永久暂停
      sendResponse({ ok: true, state: snapshot() });
    });
    return true;
  }

  if (msg.type === "xidl:pause") {
    paused = true; persistState(); syncUi(); syncAlarm(); broadcast(); sendResponse({ ok: true, state: snapshot() }); return true;
  }

  if (msg.type === "xidl:resume") {
    paused = false; pausedReason = ""; consecFail = 0;
    persistState(); pump(); broadcast(); sendResponse({ ok: true, state: snapshot() }); return true;
  }

  if (msg.type === "xidl:retryFailed") {
    ready.then(() => {
      const items = failures.splice(0, failures.length);
      for (const f of items) {
        queue.push({
          key: f.key, url: f.url, filename: f.filename, attempts: 0,
          mediaId: f.key.split(".")[0], format: f.key.split(".").slice(1).join(".") || "jpg",
          screenName: "unknown", tweetId: "unknown", dateMs: 0, index: 0, probed: true,
        });
      }
      stats.failed = Math.max(0, stats.failed - items.length);
      persistState(); pump(); broadcast();
      sendResponse({ ok: true, retried: items.length });
    });
    return true;
  }

  if (msg.type === "xidl:clearQueue") {
    queue = []; persistState(); broadcast(); sendResponse({ ok: true }); return true;
  }

  if (msg.type === "xidl:clearHistory") {
    ready.then(() => {
      history.clear();
      phashes = [];
      chrome.storage.local.set({ [HISTORY_KEY]: [], [PHASH_KEY]: [] });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "xidl:getIndexCsv") {
    ready.then(() => sendResponse({ ok: true, count: indexLog.length, csv: L.buildIndexCsv(indexLog) }));
    return true;
  }

  if (msg.type === "xidl:rebuildHistory") {
    ready.then(async () => {
      const r = await rebuildHistoryFromBrowser(!!msg.includeMissing);
      sendResponse({ ok: true, ...r, historySize: history.size, state: snapshot() });
    });
    return true;
  }

  if (msg.type === "xidl:clearIndex") {
    ready.then(() => {
      indexLog = [];
      chrome.storage.local.set({ [INDEX_KEY]: [] });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "xidl:importSettings") {
    ready.then(() => {
      const { patch, applied, ignored } = L.sanitizeSettings(msg.data);
      if (applied.length) { settings = { ...settings, ...patch }; saveSettings(); pump(); }
      sendResponse({ ok: true, applied: applied.length, ignored: ignored.length, state: snapshot() });
    });
    return true;
  }

  if (msg.type === "xidl:batchStart") {
    ready.then(async () => {
      if (!settings.enabled) { sendResponse({ ok: false, msg: "请先启用图片下载" }); return; }
      sendResponse(await batch.start(msg));
    });
    return true;
  }
  if (msg.type === "xidl:batchStop") { batch.stop().then(sendResponse); return true; }
  if (msg.type === "xidl:batchState") { ready.then(() => sendResponse({ ok: true, batch: batch.getState() })); return true; }
  if (msg.type === "xidl:archiveFinished") {
    batch.onFinished(sender && sender.tab ? sender.tab.id : -1, msg).then((handled) => sendResponse({ ok: true, handled }));
    return true;
  }

  if (msg.type === "xidl:notify") {
    if (batch.isActive()) { sendResponse({ ok: true, suppressed: true }); return true; }   // 批量期间不逐个弹通知
    notifyUser(String(msg.title || "X 图片下载"), String(msg.message || ""));
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "xidl:openFolder") {
    ready.then(() => {
      chrome.downloads.showDefaultFolder();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "xidl:exportManifest") {
    ready.then(() => {
      const sum = L.summarizeFailures(failures);
      const head = sum.map((s) => `# ${s.label} × ${s.count}${s.hint ? "：" + s.hint : ""}`);
      const lines = failures.map((f) => `${f.url}\t${f.filename}\t${L.describeFailure(f.reason).label}\t${f.reason}\t尝试${f.attempts}次`);
      const text = lines.length ? [...head, "", ...lines].join("\n") : "(没有失败项)";
      const url = "data:text/plain;charset=utf-8," + encodeURIComponent(text);
      chrome.downloads.download({ url, filename: "X图片-失败清单.txt", saveAs: true });
      sendResponse({ ok: true, count: failures.length });
    });
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => { broadcast(); });
