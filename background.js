// background.js - Service Worker 主入口（业务逻辑层）
// v3.2.0：在 v3.1 基础上增加自动清理、分时段判断、通知提醒、快捷键命令、备份恢复

import {
  openDB,
  dbAddTweet,
  dbAddTweets,
  dbGetAllTweets,
  dbCountTweets,
  dbSearchTweets,
  dbGetByAuthor,
  dbGetByTag,
  dbMarkExported,
  dbMarkAllExported,
  dbClearAll,
  dbDeleteByIds,
} from './db.js';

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
  regexEnabled: false,
  regexInclude: '',
  regexExclude: '',
  sampleEvery: 0,
  tagRules: '',
  healthCheckEnabled: true,
  currentProfile: 'default',
  profiles: {},
  // v3.2 新增
  cleanEnabled: false,
  cleanDays: 30,
  activeHoursEnabled: false,
  activeHoursStart: '09:00',
  activeHoursEnd: '23:00',
  likeHourlyLimit: 0,
  collectMode: 'timeline',
  mediaOnly: false,
  notifyEnabled: false,
  notifyWhitelistHit: true,
  notifyKeywordHit: false,
};

let todayCount = 0;
let todayStr = '';
let healthOk = true;
let lastCleanDate = '';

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

// ==================== 活跃时段判断 ====================
function isInActiveHours(config) {
  if (!config.activeHoursEnabled) return true;
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const parse = (t) => {
    const [h, m] = (t || '00:00').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const start = parse(config.activeHoursStart);
  const end = parse(config.activeHoursEnd);
  if (start <= end) {
    return nowMinutes >= start && nowMinutes <= end;
  }
  // 跨天，如 23:00 - 01:00
  return nowMinutes >= start || nowMinutes <= end;
}

// ==================== 自动清理旧数据 ====================
async function doCleanup() {
  const config = await getConfig();
  if (!config.cleanEnabled) return;

  const today = new Date().toDateString();
  if (lastCleanDate === today) return;
  lastCleanDate = today;

  const all = await dbGetAllTweets(100000, 0);
  const cutoff = Date.now() - (config.cleanDays || 30) * 24 * 3600 * 1000;
  const staleIds = all.filter((t) => (t.collectedAt || t.timestamp) < cutoff).map((t) => t.id);
  if (staleIds.length > 0) {
    await dbDeleteByIds(staleIds);
    addLog('clean', `自动清理完成，删除 ${staleIds.length} 条旧数据`);
  }
}

// ==================== 通知提醒 ====================
async function maybeNotify(item) {
  const config = await getConfig();
  if (!config.notifyEnabled) return;

  let shouldNotify = false;
  const wl = (config.authorWhitelist || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const kwInclude = (config.keywordInclude || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  if (config.notifyWhitelistHit && wl.length > 0 && wl.includes((item.author || '').toLowerCase())) {
    shouldNotify = true;
  }
  if (config.notifyKeywordHit && kwInclude.length > 0 && kwInclude.some((k) => (item.text || '').toLowerCase().includes(k))) {
    shouldNotify = true;
  }

  if (!shouldNotify) return;

  chrome.notifications.create(`tweet-${item.id}`, {
    type: 'basic',
    iconUrl: 'icon.png',
    title: `@${item.author || 'unknown'} 发布了新帖`,
    message: (item.text || '').slice(0, 120) || '点击查看帖子详情',
    priority: 2,
  });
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
    if (parts.length >= 1 && parts[0] !== 'status') return parts[0];
    if (parts.length >= 2) return parts[0];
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

// ==================== 快捷键 ====================
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'open-popup') {
    chrome.action.openPopup();
  } else if (command === 'copy-latest-link') {
    const all = await dbGetAllTweets(1, 0);
    if (all.length > 0) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          chrome.scripting.executeScript({
            target: { tabId: tabs[0].id },
            func: (url) => {
              navigator.clipboard.writeText(url);
            },
            args: [all[0].url],
          });
          addLog('info', `已复制最近链接: ${all[0].url}`);
        }
      });
    }
  } else if (command === 'trigger-collect') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        chrome.tabs.sendMessage(tabs[0].id, { type: 'TRIGGER_COLLECT' });
      }
    });
  }
});

// ==================== 消息路由 ====================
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
        if (ok) addLog('webhook', '推送新帖到 webhook');
      }
      maybeNotify(item);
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
      const all = await dbGetAllTweets(100000, 0);
      const unseen = all.filter((t) => !t.exported).length;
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

    if (msg.type === 'CLEANUP_NOW') {
      await doCleanup();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'BACKUP_DATA') {
      const all = await dbGetAllTweets(1000000, 0);
      const backup = {
        version: '3.2.0',
        exportedAt: Date.now(),
        count: all.length,
        tweets: all,
      };
      sendResponse({ ok: true, backup });
      return;
    }

    if (msg.type === 'RESTORE_DATA') {
      const backup = msg.backup;
      if (!backup || !Array.isArray(backup.tweets)) {
        sendResponse({ ok: false, reason: 'invalid backup format' });
        return;
      }
      await dbClearAll();
      await dbAddTweets(backup.tweets);
      addLog('restore', `已恢复 ${backup.tweets.length} 条数据`);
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
      if (currentProfile === msg.profileName) currentProfile = 'default';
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

// ==================== 定时任务 ====================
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

    chrome.alarms.clear('cleanup', () => {
      if (config.cleanEnabled) {
        chrome.alarms.create('cleanup', {
          periodInMinutes: 6 * 60,
        });
        addLog('info', '自动清理已设置：每 6 小时检查一次');
      }
    });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'autoExport') {
    doExport();
  } else if (alarm.name === 'cleanup') {
    doCleanup();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.config) setupAlarms();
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
  } else if (config.autoExportFormat === 'html') {
    content = toHTML(items);
    mime = 'text/html;charset=utf-8';
    ext = 'html';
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
  const lines = ['# X 时间线采集导出', '', `导出时间：${new Date().toLocaleString()}`, `总数量：${items.length} 条`, '', '---', ''];
  for (const item of items) {
    lines.push(`## @${item.author || 'unknown'}`, '');
    if (item.text) lines.push(`> ${item.text.replace(/\n/g, '\n> ')}`, '');
    lines.push(`- 链接: ${item.url}`);
    lines.push(`- 时间: ${new Date(item.timestamp).toLocaleString()}`);
    lines.push(`- 互动: ❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0}`);
    if ((item.tags || []).length > 0) lines.push(`- 标签: ${item.tags.join(', ')}`);
    if ((item.images || []).length > 0) {
      lines.push(`- 图片: ${item.images.length} 张`);
      for (const img of item.images) lines.push(`  - ${img}`);
    }
    if (item.video) lines.push(`- 视频: ${item.video}`);
    if ((item.externalLinks || []).length > 0) lines.push(`- 外链: ${item.externalLinks.join(', ')}`);
    lines.push('', '---', '');
  }
  return lines.join('\n');
}

function toHTML(items) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cards = items.map((item) => `
    <div class="tweet">
      <div class="header">
        <span class="author">@${esc(item.author || 'unknown')}</span>
        <span class="time">${esc(new Date(item.timestamp).toLocaleString())}</span>
      </div>
      <div class="text">${esc(item.text || '').replace(/\n/g, '<br>')}</div>
      ${(item.images || []).map((img) => `<img class="img" src="${esc(img)}" alt="image" loading="lazy">`).join('')}
      <div class="meta">❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0}${(item.tags || []).length > 0 ? ' · ' + item.tags.map(esc).join(', ') : ''}</div>
      <a class="link" href="${esc(item.url)}" target="_blank">查看原帖</a>
    </div>`).join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>X 时间线采集报告</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #f5f7fa; padding: 24px; }
    h1 { color: #1a1a1a; }
    .tweet { background: #fff; border: 1px solid #e5e8ee; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    .header { display: flex; justify-content: space-between; font-size: 14px; margin-bottom: 8px; }
    .author { font-weight: 700; color: #1d9bf0; }
    .time { color: #999; font-size: 12px; }
    .text { margin-bottom: 8px; line-height: 1.5; }
    .img { max-width: 300px; border-radius: 8px; margin-right: 8px; }
    .meta { color: #666; font-size: 13px; margin-bottom: 8px; }
    .link { color: #1d9bf0; text-decoration: none; font-size: 13px; }
  </style>
</head>
<body>
  <h1>X 时间线采集报告</h1>
  <p>生成时间：${esc(new Date().toLocaleString())} · 共 ${items.length} 条</p>
  ${cards}
</body>
</html>`;
}

// ==================== 初始化 ====================
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  setupAlarms();
  updateBadge();
  addLog('info', 'X 收集器 v3.2.0 已安装');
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
  await doCleanup();
  addLog('info', '后台服务已启动');
})();
