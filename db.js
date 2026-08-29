// db.js - IndexedDB 封装 + Service Worker 主入口
// v3.0 统一由 background 管理数据存储

const DB_NAME = 'xcollector';
const DB_VERSION = 1;
const STORE_TWEETS = 'tweets';
const STORE_META = 'meta';

let db = null;

// ==================== IndexedDB 初始化 ====================
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const database = event.target.result;

      if (!database.objectStoreNames.contains(STORE_TWEETS)) {
        const store = database.createObjectStore(STORE_TWEETS, { keyPath: 'id' });
        store.createIndex('author', 'author', { unique: false });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('collectedAt', 'collectedAt', { unique: false });
      }

      if (!database.objectStoreNames.contains(STORE_META)) {
        database.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    req.onsuccess = () => {
      db = req.result;
      resolve(db);
    };

    req.onerror = () => {
      reject(req.error);
    };
  });
}

function getStore(storeName, mode) {
  if (!db) throw new Error('Database not initialized');
  const tx = db.transaction(storeName, mode);
  return tx.objectStore(storeName);
}

// ==================== 数据操作 ====================
async function dbAddTweet(tweet) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    const req = store.put(tweet);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbAddTweets(tweets) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    for (const tweet of tweets) {
      store.put(tweet);
    }
    const tx = store.transaction;
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbGetAllTweets(limit = 500, offset = 0) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const index = store.index('collectedAt');
    const req = index.openCursor(null, 'prev');
    const results = [];
    let skipped = 0;

    req.onsuccess = (event) => {
      const cursor = event.target.result;
      if (!cursor) {
        resolve(results);
        return;
      }
      if (skipped < offset) {
        skipped++;
        cursor.continue();
        return;
      }
      results.push(cursor.value);
      if (results.length >= limit) {
        resolve(results);
        return;
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

async function dbCountTweets() {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const req = store.count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbSearchTweets(query, limit = 200) {
  if (!db) await openDB();
  const all = await dbGetAllTweets(10000, 0);
  const q = query.toLowerCase();
  return all.filter((t) => {
    const author = (t.author || '').toLowerCase();
    const text = (t.text || '').toLowerCase();
    const tags = (t.tags || []).join(' ').toLowerCase();
    return author.includes(q) || text.includes(q) || tags.includes(q);
  }).slice(0, limit);
}

async function dbGetByAuthor(author, limit = 200) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readonly');
    const index = store.index('author');
    const req = index.getAll(IDBKeyRange.only(author), limit);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetByTag(tag, limit = 200) {
  if (!db) await openDB();
  const all = await dbGetAllTweets(10000, 0);
  return all.filter((t) => (t.tags || []).includes(tag)).slice(0, limit);
}

async function dbMarkExported(ids) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    let pending = ids.length;
    if (pending === 0) {
      resolve();
      return;
    }
    for (const id of ids) {
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const tweet = getReq.result;
        if (tweet) {
          tweet.exported = true;
          store.put(tweet);
        }
        pending--;
        if (pending === 0) resolve();
      };
      getReq.onerror = () => {
        pending--;
        if (pending === 0) resolve();
      };
    }
  });
}

async function dbMarkAllExported() {
  if (!db) await openDB();
  const all = await dbGetAllTweets(100000, 0);
  await dbMarkExported(all.map((t) => t.id));
}

async function dbClearAll() {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_TWEETS, 'readwrite');
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function dbGetMeta(key, defaultValue) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_META, 'readonly');
    const req = store.get(key);
    req.onsuccess = () => {
      resolve(req.result ? req.result.value : defaultValue);
    };
    req.onerror = () => reject(req.error);
  });
}

async function dbSetMeta(key, value) {
  if (!db) await openDB();
  return new Promise((resolve, reject) => {
    const store = getStore(STORE_META, 'readwrite');
    const req = store.put({ key, value });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// ==================== Service Worker 主逻辑 ====================

const DEFAULT_CONFIG = {
  autoCollect: true,
  autoLike: false,
  skipAds: true,
  autoScroll: false,
  scrollInterval: 2000,
  maxScrolls: 50,
  scrollMaxMinutes: 10,
  authorWhitelist: '',
  authorBlacklist: '',
  keywordInclude: '',
  keywordExclude: '',
  minLikes: 0,
  minRetweets: 0,
  minReplies: 0,
  timeWindowHours: 0,
  likeCondition: 'all',
  likeDailyLimit: 0,
  webhookEnabled: false,
  webhookUrl: '',
  autoExportEnabled: false,
  autoExportHour: '09:00',
  autoExportFormat: 'json',
  exportUnseenOnly: true,
  // v3.0 新增
  regexEnabled: false,
  regexInclude: '',
  regexExclude: '',
  sampleEvery: 0,
  tagRules: '',
  healthCheckEnabled: true,
  currentProfile: 'default',
  profiles: {},
};

let todayCount = 0;
let todayStr = '';
let healthOk = true;

function addLog(type, message) {
  chrome.storage.local.get({ operationLogs: [] }, (data) => {
    const logs = data.operationLogs || [];
    logs.unshift({ type, message, time: Date.now() });
    if (logs.length > 500) logs.length = 500;
    chrome.storage.local.set({ operationLogs: logs });
  });
}

async function pushToWebhook(webhookUrl, payload) {
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return true;
  } catch (e) {
    console.warn('[XCollector] Webhook 推送失败:', e);
    return false;
  }
}

function updateBadge() {
  const dateStr = new Date().toDateString();
  if (dateStr !== todayStr) {
    todayStr = dateStr;
    todayCount = 0;
  }
  if (todayCount === 0) {
    chrome.action.setBadgeText({ text: '' });
  } else {
    const text = todayCount > 999 ? '999+' : String(todayCount);
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color: '#1d9bf0' });
  }
}

async function getConfig() {
  const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };

  // Profile 合并
  const profileName = config.currentProfile || 'default';
  const profiles = config.profiles || {};
  if (profileName !== 'default' && profiles[profileName]) {
    const profileConfig = profiles[profileName];
    delete profileConfig.profiles;
    delete profileConfig.currentProfile;
    return { ...config, ...profileConfig, profiles: config.profiles, currentProfile: config.currentProfile };
  }
  return config;
}

async function saveConfigPatch(patch) {
  const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  const config = { ...DEFAULT_CONFIG, ...(data.config || {}), ...patch };
  await chrome.storage.sync.set({ config });
  return config;
}

// ==================== 右键菜单 ====================
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'addToWhitelist',
      title: '加入作者白名单',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: 'addToBlacklist',
      title: '加入作者黑名单',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: 'copyTweetLink',
      title: '复制帖子链接',
      contexts: ['link'],
    });
  });
}

function extractUsernameFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.hostname !== 'x.com' && u.hostname !== 'twitter.com') return '';
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 1 && parts[0] !== 'status') {
      return parts[0];
    }
    if (parts.length >= 2) {
      return parts[0];
    }
  } catch (e) {
    // ignore
  }
  return '';
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const username = extractUsernameFromUrl(info.linkUrl);
  if (!username) {
    addLog('error', '无法从链接中提取用户名');
    return;
  }

  if (info.menuItemId === 'addToWhitelist') {
    const config = await getConfig();
    const wl = (config.authorWhitelist || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!wl.includes(username)) {
      wl.push(username);
      await saveConfigPatch({ authorWhitelist: wl.join(',') });
      addLog('info', `已把 @${username} 加入白名单`);
    }
  } else if (info.menuItemId === 'addToBlacklist') {
    const config = await getConfig();
    const bl = (config.authorBlacklist || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!bl.includes(username)) {
      bl.push(username);
      await saveConfigPatch({ authorBlacklist: bl.join(',') });
      addLog('info', `已把 @${username} 加入黑名单`);
    }
  } else if (info.menuItemId === 'copyTweetLink') {
    const m = (info.linkUrl || '').match(/status\/(\d+)/);
    if (m && info.linkUrl) {
      const cleanUrl = info.linkUrl.split('/status/')[0] + '/status/' + m[1];
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (url) => {
          navigator.clipboard.writeText(url);
        },
        args: [cleanUrl],
      });
      addLog('info', `已复制链接: ${cleanUrl}`);
    }
  }
});

// ==================== 消息处理 ====================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === 'DB_ADD_TWEET') {
      const item = msg.item;
      await dbAddTweet(item);
      todayCount++;
      updateBadge();

      const config = await getConfig();
      if (config.webhookEnabled && config.webhookUrl) {
        const ok = await pushToWebhook(config.webhookUrl, { count: 1, items: [item] });
        if (ok) {
          addLog('webhook', `推送新帖到 webhook`);
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'DB_ADD_TWEETS_BATCH') {
      await dbAddTweets(msg.items);
      todayCount += msg.items.length;
      updateBadge();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'GET_COUNT') {
      const count = await dbCountTweets();
      const unseen = await dbGetAllTweets(100000, 0).then((all) => all.filter((t) => !t.exported).length);
      sendResponse({ ok: true, count, unseen, todayCount });
      return;
    }

    if (msg.type === 'GET_TWEETS') {
      const tweets = await dbGetAllTweets(msg.limit || 500, msg.offset || 0);
      sendResponse({ ok: true, tweets });
      return;
    }

    if (msg.type === 'SEARCH_TWEETS') {
      const tweets = await dbSearchTweets(msg.query || '', msg.limit || 200);
      sendResponse({ ok: true, tweets });
      return;
    }

    if (msg.type === 'GET_TWEETS_BY_TAG') {
      const tweets = await dbGetByTag(msg.tag || '', msg.limit || 200);
      sendResponse({ ok: true, tweets });
      return;
    }

    if (msg.type === 'GET_TWEETS_BY_AUTHOR') {
      const tweets = await dbGetByAuthor(msg.author || '', msg.limit || 200);
      sendResponse({ ok: true, tweets });
      return;
    }

    if (msg.type === 'MARK_EXPORTED') {
      await dbMarkExported(msg.ids || []);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'MARK_ALL_EXPORTED') {
      await dbMarkAllExported();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'CLEAR_ALL') {
      await dbClearAll();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'ADD_LOG') {
      addLog(msg.logType || 'info', msg.message || '');
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'HEALTH_STATUS') {
      const oldHealth = healthOk;
      healthOk = msg.ok;
      if (healthOk !== oldHealth) {
        if (healthOk) {
          chrome.action.setBadgeBackgroundColor({ color: '#1d9bf0' });
          addLog('info', '选择器健康状态恢复');
        } else {
          chrome.action.setBadgeBackgroundColor({ color: '#ff4d4f' });
          chrome.action.setBadgeText({ text: '!' });
          addLog('error', '核心选择器疑似失效，请检查 X 是否改版');
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'GET_HEALTH') {
      sendResponse({ ok: true, healthOk });
      return;
    }

    if (msg.type === 'GET_CONFIG') {
      const config = await getConfig();
      sendResponse({ ok: true, config });
      return;
    }

    if (msg.type === 'SAVE_CONFIG') {
      await saveConfigPatch(msg.patch || {});
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'SAVE_PROFILE') {
      const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
      const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
      const profiles = { ...(config.profiles || {}) };
      profiles[msg.profileName] = msg.profileConfig;
      await saveConfigPatch({ profiles });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'SWITCH_PROFILE') {
      await saveConfigPatch({ currentProfile: msg.profileName });
      addLog('info', `已切换到配置 ${msg.profileName}`);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'DELETE_PROFILE') {
      const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
      const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
      const profiles = { ...(config.profiles || {}) };
      delete profiles[msg.profileName];
      let currentProfile = config.currentProfile;
      if (currentProfile === msg.profileName) {
        currentProfile = 'default';
      }
      await saveConfigPatch({ profiles, currentProfile });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'EXPORT_NOW') {
      await doExport();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, reason: 'unknown message type' });
  })();
  return true;
});

// ==================== 定时导出 ====================
function setupAlarms() {
  chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
    const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
    chrome.alarms.clear('autoExport', () => {
      if (config.autoExportEnabled) {
        const [hour, minute] = config.autoExportHour.split(':').map(Number);
        const now = new Date();
        const target = new Date();
        target.setHours(hour, minute, 0, 0);
        if (target <= now) target.setDate(target.getDate() + 1);
        chrome.alarms.create('autoExport', {
          when: target.getTime(),
          periodInMinutes: 24 * 60,
        });
        addLog('info', `定时导出已设置：每天 ${config.autoExportHour}`);
      }
    });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'autoExport') {
    doExport();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.config) {
    setupAlarms();
  }
});

async function doExport() {
  const config = await getConfig();
  const all = await dbGetAllTweets(100000, 0);
  let items = config.exportUnseenOnly ? all.filter((i) => !i.exported) : all;
  if (items.length === 0) {
    addLog('export', '导出任务完成，无新数据');
    return;
  }

  let content = '';
  let mime = 'text/plain;charset=utf-8';
  let ext = 'txt';
  if (config.autoExportFormat === 'json') {
    content = JSON.stringify(items, null, 2);
    mime = 'application/json';
    ext = 'json';
  } else if (config.autoExportFormat === 'csv') {
    content = toCSV(items);
    mime = 'text/csv;charset=utf-8';
    ext = 'csv';
  } else if (config.autoExportFormat === 'md') {
    content = toMarkdown(items);
    mime = 'text/markdown;charset=utf-8';
    ext = 'md';
  } else {
    content = items.map((i) => i.url).join('\n');
  }

  const filename = `x-export-${Date.now()}.${ext}`;
  const blob = new Blob([content], { type: mime });
  const reader = new FileReader();
  reader.onloadend = async () => {
    const dataUrl = reader.result;
    chrome.downloads.download({ url: dataUrl, filename, saveAs: false }, async (downloadId) => {
      if (chrome.runtime.lastError) {
        addLog('error', `导出失败: ${chrome.runtime.lastError.message}`);
      } else {
        const exportedIds = new Set(items.map((i) => i.id));
        await dbMarkExported([...exportedIds]);
        addLog('export', `导出 ${items.length} 条记录到 ${filename}`);
      }
    });
  };
  reader.readAsDataURL(blob);
}

function toCSV(items) {
  const header = ['url', 'author', 'text', 'timestamp', 'likes', 'retweets', 'replies', 'collectedAt', 'tags'];
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };
  const rows = items.map((i) =>
    [i.url, i.author, i.text, i.timestamp, i.likes, i.retweets, i.replies, i.collectedAt, (i.tags || []).join('|')]
      .map(escape)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

function toMarkdown(items) {
  const lines = [];
  lines.push('# X 时间线采集导出');
  lines.push('');
  lines.push(`导出时间：${new Date().toLocaleString()}`);
  lines.push(`总数量：${items.length} 条`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const item of items) {
    lines.push(`## @${item.author || 'unknown'}`);
    lines.push('');
    if (item.text) {
      lines.push(`> ${item.text.replace(/\n/g, '\n> ')}`);
      lines.push('');
    }
    lines.push(`- 链接: ${item.url}`);
    lines.push(`- 时间: ${new Date(item.timestamp).toLocaleString()}`);
    lines.push(`- 互动: ❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0}`);
    if ((item.tags || []).length > 0) {
      lines.push(`- 标签: ${item.tags.join(', ')}`);
    }
    if ((item.hashtags || []).length > 0) {
      lines.push(`- 话题: ${item.hashtags.map((h) => '#' + h).join(' ')}`);
    }
    if ((item.images || []).length > 0) {
      lines.push(`- 图片: ${item.images.length} 张`);
      for (const img of item.images) {
        lines.push(`  - ${img}`);
      }
    }
    if (item.video) {
      lines.push(`- 视频: ${item.video}`);
    }
    if ((item.externalLinks || []).length > 0) {
      lines.push(`- 外链: ${item.externalLinks.join(', ')}`);
    }
    if (item.quotedTweetId) {
      lines.push(`- 引用帖子: https://x.com/i/status/${item.quotedTweetId}`);
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n');
}

// ==================== 初始化 ====================
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  setupAlarms();
  updateBadge();
  addLog('info', 'X 收集器 v3.0 已安装');
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
  setupAlarms();
  updateBadge();
});

(async () => {
  try {
    await openDB();
  } catch (e) {
    console.error('[XCollector] IndexedDB 初始化失败:', e);
  }
  setupContextMenus();
  setupAlarms();
  updateBadge();
  addLog('info', '后台服务已启动');
})();
