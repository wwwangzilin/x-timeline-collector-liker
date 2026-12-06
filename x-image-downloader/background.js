/* 下载管理器：并发、重试、暂停、去重、统计。
   队列放在这里而不是 content script —— 页面刷新不会丢掉待下载项。 */
importScripts("lib.js");

const L = self.XIDL;

const DEFAULTS = {
  enabled: true,
  concurrency: 2,
  maxRetries: 2,
  retryDelayMs: 1500,
  rootFolder: "X图片",
  filenameTemplate: "{tweetId}_{mediaId}",
  archiveByMonth: false,
  userBlock: "",
  userAllow: "",
  skipRetweets: false,
  minDimension: 0,
  maxAgeDays: 0,
  maxPerTweet: 0,
  notifyOnFinish: false,
};

const HISTORY_KEY = "downloadHistory";
const HISTORY_CAP = 20000;

let settings = { ...DEFAULTS };
const QUEUE_CAP = 5000;      // 防自动滚动过快时队列无限膨胀
let queue = [];              // { key, url, filename, attempts, ... }
let inflight = new Map();    // downloadId -> queue item
let history = new Set();
let paused = false;
let stats = { found: 0, done: 0, failed: 0, bytes: 0, skipped: 0 };
let failures = [];           // 最近失败项，供重试
let saveHistoryTimer = null;

// ---------- 初始化 ----------
const ready = (async () => {
  const got = await chrome.storage.local.get(["settings", HISTORY_KEY]);
  if (got.settings) settings = { ...DEFAULTS, ...got.settings };
  if (Array.isArray(got[HISTORY_KEY])) history = new Set(got[HISTORY_KEY]);
  pump();
})();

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

// ---------- 广播状态 ----------
function snapshot() {
  return {
    stats: { ...stats },
    queued: queue.length,
    inflight: inflight.size,
    paused,
    failures: failures.slice(-20),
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
function enqueue(items) {
  let added = 0, dup = 0, filtered = 0;
  const perTweet = new Map();

  for (const it of items || []) {
    const orig = L.toOrig(it.url || it.smallUrl);
    if (!orig) { filtered++; continue; }

    const key = orig.key;
    if (history.has(key) || queue.some((q) => q.key === key) ||
        Array.from(inflight.values()).some((q) => q.key === key)) { dup++; continue; }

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
      width: it.width || 0,
      height: it.height || 0,
      attempts: 0,
    };

    const verdict = L.passesFilters(item, settings);
    if (!verdict.ok) { filtered++; continue; }

    if (queue.length >= QUEUE_CAP) { filtered++; continue; }
    item.filename = L.buildPath(item, settings);
    queue.push(item);
    added++;
  }

  stats.found += added;
  stats.skipped += filtered;
  if (added) pump();
  throttleBroadcast();
  return { added, dup, filtered };
}

// ---------- 调度 ----------
function pump() {
  if (paused || settings.enabled === false) return;
  const limit = Math.max(1, Math.min(5, Number(settings.concurrency) || 1));
  while (!paused && inflight.size < limit && queue.length) {
    const item = queue.shift();
    startDownload(item);
  }
}

function startDownload(item) {
  item.attempts++;
  chrome.downloads.download(
    {
      url: item.url,
      filename: item.filename,
      conflictAction: "uniquify",
      saveAs: false,
    },
    (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        onDownloadError(item, chrome.runtime.lastError?.message || "调用失败");
        return;
      }
      inflight.set(downloadId, item);
      throttleBroadcast();
    }
  );
}

function onDownloadError(item, reason) {
  if (item.attempts <= Number(settings.maxRetries || 0)) {
    const backoff = Number(settings.retryDelayMs || 1500) * item.attempts;
    setTimeout(() => { queue.unshift(item); pump(); }, backoff);
    return;
  }
  stats.failed++;
  failures.push({ key: item.key, url: item.url, filename: item.filename, reason, attempts: item.attempts });
  if (failures.length > 50) failures.shift();
  throttleBroadcast();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || !inflight.has(delta.id)) return;
  const item = inflight.get(delta.id);

  if (delta.state.current === "complete") {
    inflight.delete(delta.id);
    history.add(item.key);
    persistHistory();
    stats.done++;
    // 文件大小
    chrome.downloads.search({ id: delta.id }, (rows) => {
      const size = rows && rows[0] && rows[0].fileSize ? rows[0].fileSize : 0;
      if (size > 0) stats.bytes += size;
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

function maybeNotify() {
  if (!settings.notifyOnFinish) return;
  if (queue.length || inflight.size) return;
  chrome.notifications?.create({
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: "X 图片下载完成",
    message: `本轮下载 ${stats.done} 张，失败 ${stats.failed} 张`,
  });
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
      settings = { ...settings, ...(msg.patch || {}) };
      saveSettings();
      if (!settings.enabled) { paused = true; }
      sendResponse({ ok: true, state: snapshot() });
    });
    return true;
  }

  if (msg.type === "xidl:pause") {
    paused = true; broadcast(); sendResponse({ ok: true, state: snapshot() }); return true;
  }

  if (msg.type === "xidl:resume") {
    paused = false; pump(); broadcast(); sendResponse({ ok: true, state: snapshot() }); return true;
  }

  if (msg.type === "xidl:retryFailed") {
    ready.then(() => {
      const items = failures.splice(0, failures.length);
      for (const f of items) {
        queue.push({
          key: f.key, url: f.url, filename: f.filename, attempts: 0,
          mediaId: f.key.split(".")[0], format: f.key.split(".").slice(1).join(".") || "jpg",
          screenName: "unknown", tweetId: "unknown", dateMs: 0, index: 0,
        });
      }
      stats.failed = Math.max(0, stats.failed - items.length);
      pump(); broadcast();
      sendResponse({ ok: true, retried: items.length });
    });
    return true;
  }

  if (msg.type === "xidl:clearQueue") {
    queue = []; broadcast(); sendResponse({ ok: true }); return true;
  }

  if (msg.type === "xidl:clearHistory") {
    ready.then(() => {
      history.clear();
      chrome.storage.local.set({ [HISTORY_KEY]: [] });
      sendResponse({ ok: true });
    });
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
      const lines = failures.map((f) => `${f.url}\t${f.filename}\t${f.reason}`);
      const text = lines.join("\n") || "(没有失败项)";
      const url = "data:text/plain;charset=utf-8," + encodeURIComponent(text);
      chrome.downloads.download({ url, filename: "X图片-失败清单.txt", saveAs: true });
      sendResponse({ ok: true, count: failures.length });
    });
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => { broadcast(); });
