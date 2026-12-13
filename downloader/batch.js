// downloader/batch.js - 多账号批量归档：按清单依次打开账号媒体页，让页面里的内容脚本整号归档，
// 一个结束后随机等一会儿再开下一个。状态存 storage.local，service worker 被回收后靠 alarms / 定时器接着跑。
// 依赖都从外面传进来（chrome / L / isPaused ...），方便脱离浏览器测试。

const KEY = "batchJob";
export const BATCH_ALARM = "xidl-batch";
const MAX_START_TRIES = 8;     // 页面加载后最多试这么多次让内容脚本开始归档
const TICK_MS = 4000;

export function createBatch(deps) {
  const { chrome, L, isPaused, notify } = deps;
  const now = deps.now || (() => Date.now());
  const rand = deps.rand || Math.random;
  const setIntervalFn = deps.setInterval || ((...a) => setInterval(...a));
  const clearIntervalFn = deps.clearInterval || ((...a) => clearInterval(...a));

  let job = null;
  let timer = null;
  let lastTick = 0;
  let busy = false;

  const active = () => !!job && ["loading", "running", "gap"].includes(job.status);

  function save() {
    try { return chrome.storage.local.set({ [KEY]: job }); } catch (e) { return undefined; }
  }
  function arm() {
    if (timer) return;
    lastTick = now();
    timer = setIntervalFn(() => { tick(); }, TICK_MS);
    try { chrome.alarms?.create(BATCH_ALARM, { periodInMinutes: 0.5 }); } catch (e) { /* ignore */ }
  }
  function disarm() {
    if (timer) { clearIntervalFn(timer); timer = null; }
    try { chrome.alarms?.clear(BATCH_ALARM); } catch (e) { /* ignore */ }
  }

  async function load() {
    const got = await chrome.storage.local.get([KEY]);
    job = got[KEY] || null;
    if (active()) arm();
  }

  const gapMs = () => Math.round((job.gapMin + rand() * Math.max(0, job.gapMax - job.gapMin)) * 1000);

  async function openAccount() {
    const handle = job.handles[job.idx];
    const url = `https://x.com/${handle}/media`;
    job.status = "loading";
    job.tries = 0;
    job.accountStartedAt = now();
    let ok = false;
    if (job.tabId != null) {
      try { await chrome.tabs.update(job.tabId, { url }); ok = true; } catch (e) { job.tabId = null; }
    }
    if (!ok) {
      try {
        const win = await chrome.windows.create({ url, focused: false, width: 1100, height: 900 });
        job.winId = win.id;
        job.tabId = win.tabs && win.tabs[0] ? win.tabs[0].id : null;
        job.createdWin = true;
      } catch (e) {
        job.tabId = null;
        return finishAccount(false, "打不开标签页", 0);
      }
    }
    await save();
  }

  async function finishAccount(ok, note, found) {
    job.results.push({ handle: job.handles[job.idx], ok, note: note || "", found: found || 0 });
    job.idx++;
    if (job.idx >= job.handles.length) {
      job.status = "done";
      job.finishedAt = now();
      disarm();
      await closeWindow();
      const good = job.results.filter((r) => r.ok).length;
      notify("X 批量归档完成", `共 ${job.results.length} 个账号，成功 ${good} 个，共发现 ${job.results.reduce((a, r) => a + r.found, 0)} 张`);
    } else {
      job.status = "gap";
      job.nextAt = now() + gapMs();
    }
    await save();
  }

  async function closeWindow() {
    if (job && job.createdWin && job.winId != null) {
      try { await chrome.windows.remove(job.winId); } catch (e) { /* 用户可能已关 */ }
    }
  }

  async function start(opts) {
    if (active()) return { ok: false, msg: "批量归档正在进行" };
    const handles = L.parseHandles(opts && opts.handles);
    if (!handles.length) return { ok: false, msg: "没有可用的账号（每行一个，如 jack、@jack 或 x.com 链接）" };
    const gapMin = Math.max(5, Math.min(3600, Number(opts.gapMin) || 30));
    const gapMax = Math.max(gapMin, Math.min(3600, Number(opts.gapMax) || 90));
    const maxMin = Math.max(1, Math.min(240, Number(opts.maxMin) || 20));
    job = { status: "loading", handles, idx: 0, results: [], tabId: null, winId: null, createdWin: false,
      gapMin, gapMax, maxMin, tries: 0, startedAt: now(), accountStartedAt: now(), nextAt: 0 };
    arm();
    await openAccount();
    return { ok: true, total: handles.length };
  }

  async function stop() {
    if (!job) return { ok: true };
    if (active() && job.tabId != null) {
      try { await chrome.tabs.sendMessage(job.tabId, { type: "xidl:stopArchive" }); } catch (e) { /* 页面可能已不在 */ }
    }
    if (active()) job.status = "stopped";
    disarm();
    await save();
    return { ok: true };
  }

  async function tabReady(handle) {
    let tab = null;
    try { tab = await chrome.tabs.get(job.tabId); } catch (e) { return { gone: true }; }
    const re = new RegExp(`^https://(?:x|twitter)\\.com/${handle}(?:/|\\?|$)`, "i");
    return { gone: false, ready: tab.status === "complete" && re.test(tab.url || "") };
  }

  async function tick() {
    if (!active() || busy) return;
    busy = true;
    try {
      const t = now();
      const dt = t - lastTick;
      lastTick = t;
      if (isPaused()) {            // 下载被熔断/手动暂停：计时冻结，别因此判超时
        job.accountStartedAt += dt;
        if (job.status === "gap") job.nextAt += dt;
        return;
      }
      if (job.status === "gap") {
        if (t >= job.nextAt) await openAccount();
      } else if (job.status === "loading") {
        const handle = job.handles[job.idx];
        const st = job.tabId == null ? { gone: true } : await tabReady(handle);
        if (st.gone) { job.tabId = null; return finishAccount(false, "标签页被关闭", 0); }
        if (!st.ready) { if (t - job.accountStartedAt > 60000) return finishAccount(false, "页面加载超时", 0); return; }
        job.tries++;
        let resp = null;
        try { resp = await chrome.tabs.sendMessage(job.tabId, { type: "xidl:startArchive" }); } catch (e) { resp = null; }
        if (resp && resp.ok) { job.status = "running"; job.accountStartedAt = now(); await save(); }
        else if (job.tries >= MAX_START_TRIES) return finishAccount(false, (resp && resp.msg) || "内容脚本没有响应（是否未登录或页面打不开）", 0);
      } else if (job.status === "running") {
        if (t - job.accountStartedAt > job.maxMin * 60000) {
          try { await chrome.tabs.sendMessage(job.tabId, { type: "xidl:stopArchive" }); } catch (e) { /* ignore */ }
          return finishAccount(false, `超过 ${job.maxMin} 分钟，已停止`, 0);
        }
      }
    } finally { busy = false; }
  }

  /** 内容脚本里归档结束时调用。 */
  async function onFinished(tabId, info) {
    if (!job || job.status !== "running" || tabId !== job.tabId) return false;
    await finishAccount(true, (info && info.msg) || "", Number(info && info.found) || 0);
    return true;
  }

  function getState() {
    if (!job) return { status: "idle" };
    return {
      status: job.status, total: job.handles.length, idx: Math.min(job.idx, job.handles.length),
      current: job.handles[job.idx] || "", results: job.results, nextAt: job.nextAt,
      gapMin: job.gapMin, gapMax: job.gapMax, maxMin: job.maxMin,
    };
  }

  return { load, start, stop, tick, onFinished, getState, isActive: active };
}
