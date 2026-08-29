// background.js - Service Worker
// 负责：Webhook 推送、定时自动导出、消息中转

const STORAGE_KEY = 'collectedLinks';
const CONFIG_KEY = 'config';
const LOG_KEY = 'operationLogs';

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
};

function addLog(type, message) {
  chrome.storage.local.get({ [LOG_KEY]: [] }, (data) => {
    const logs = data[LOG_KEY] || [];
    logs.unshift({ type, message, time: Date.now() });
    if (logs.length > 500) logs.length = 500;
    chrome.storage.local.set({ [LOG_KEY]: logs });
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'WEBHOOK_PUSH') {
    chrome.storage.sync.get({ config: DEFAULT_CONFIG }, async (data) => {
      const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
      if (!config.webhookEnabled || !config.webhookUrl) {
        sendResponse({ ok: false, reason: 'webhook not configured' });
        return;
      }
      const ok = await pushToWebhook(config.webhookUrl, msg.payload);
      if (ok) {
        addLog('webhook', `推送 ${msg.payload.count} 条新帖到 webhook`);
      } else {
        addLog('error', 'Webhook 推送失败');
      }
      sendResponse({ ok });
    });
    return true;
  }

  if (msg.type === 'ADD_LOG') {
    addLog(msg.logType || 'info', msg.message || '');
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'EXPORT_NOW') {
    doExport();
    sendResponse({ ok: true });
    return false;
  }
});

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
  if (alarm.name === 'autoExport') doExport();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.config) setupAlarms();
});

function doExport() {
  chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (syncData) => {
    const config = { ...DEFAULT_CONFIG, ...(syncData.config || {}) };
    chrome.storage.local.get({ [STORAGE_KEY]: [] }, (localData) => {
      const all = localData[STORAGE_KEY] || [];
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
      } else {
        content = items.map((i) => i.url).join('\n');
      }

      const filename = `x-export-${Date.now()}.${ext}`;
      const blob = new Blob([content], { type: mime });
      const reader = new FileReader();
      reader.onloadend = () => {
        const dataUrl = reader.result;
        chrome.downloads.download(
          { url: dataUrl, filename, saveAs: false },
          (downloadId) => {
            if (chrome.runtime.lastError) {
              addLog('error', `导出失败: ${chrome.runtime.lastError.message}`);
            } else {
              const exportedIds = new Set(items.map((i) => i.id));
              const updated = all.map((item) =>
                exportedIds.has(item.id) ? { ...item, exported: true } : item
              );
              chrome.storage.local.set({ [STORAGE_KEY]: updated });
              addLog('export', `导出 ${items.length} 条记录到 ${filename}`);
            }
          }
        );
      };
      reader.readAsDataURL(blob);
    });
  });
}

function toCSV(items) {
  const header = ['url', 'author', 'text', 'timestamp', 'likes', 'retweets', 'replies', 'collectedAt'];
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };
  const rows = items.map((i) =>
    [i.url, i.author, i.text, i.timestamp, i.likes, i.retweets, i.replies, i.collectedAt]
      .map(escape)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

setupAlarms();
addLog('info', '后台服务已启动');