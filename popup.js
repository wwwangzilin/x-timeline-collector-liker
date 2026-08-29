// popup.js
const STORAGE_KEY = 'collectedLinks';
const CONFIG_KEY = 'config';
const LOG_KEY = 'operationLogs';
const DAILY_LIKE_KEY = 'dailyLikeCount';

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

const booleanFields = ['autoCollect', 'autoLike', 'skipAds', 'autoScroll', 'webhookEnabled', 'autoExportEnabled', 'exportUnseenOnly'];
const textFields = ['authorWhitelist', 'authorBlacklist', 'keywordInclude', 'keywordExclude', 'webhookUrl'];
const numberFields = ['scrollInterval', 'maxScrolls', 'likeDailyLimit', 'minLikes', 'minRetweets', 'minReplies', 'timeWindowHours'];
const selectFields = ['likeCondition', 'autoExportFormat'];

let config = { ...DEFAULT_CONFIG };

function getEl(id) { return document.getElementById(id); }

function updateCount() {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const items = data[STORAGE_KEY] || [];
    const unseen = items.filter((i) => !i.exported).length;
    getEl('countText').textContent = `已收集：${items.length} 条（未导出 ${unseen} 条）`;
    renderPreview(items);
  });
}

function renderPreview(items) {
  const list = getEl('previewList');
  list.innerHTML = '';
  if (items.length === 0) {
    list.innerHTML = '<div class="preview-item">暂无数据</div>';
    return;
  }
  const recent = items.slice(-50).reverse();
  for (const item of recent) {
    const div = document.createElement('div');
    div.className = 'preview-item';
    div.title = item.url;
    div.innerHTML = `
      <div class="preview-author">@${escapeHtml(item.author || 'unknown')}</div>
      <div class="preview-text">${escapeHtml(item.text || '')}</div>
      <div class="preview-meta">❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0} · ${new Date(item.timestamp).toLocaleString()}</div>
    `;
    div.addEventListener('click', () => window.open(item.url, '_blank'));
    list.appendChild(div);
  }
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function loadConfig() {
  chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
    config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
    for (const field of booleanFields) getEl(field).checked = config[field];
    for (const field of textFields) getEl(field).value = config[field] || '';
    for (const field of numberFields) getEl(field).value = config[field] ?? '';
    for (const field of selectFields) getEl(field).value = config[field];
    getEl('autoExportHour').value = config.autoExportHour || '09:00';
  });
}

function saveConfig() {
  for (const field of booleanFields) config[field] = getEl(field).checked;
  for (const field of textFields) config[field] = getEl(field).value.trim();
  for (const field of numberFields) {
    const v = getEl(field).value;
    config[field] = v === '' ? 0 : Number(v);
  }
  for (const field of selectFields) config[field] = getEl(field).value;
  config.autoExportHour = getEl('autoExportHour').value;
  chrome.storage.sync.set({ config });
}

function attachInputListeners() {
  for (const field of booleanFields) getEl(field).addEventListener('change', saveConfig);
  for (const field of [...textFields, ...numberFields, ...selectFields]) getEl(field).addEventListener('change', saveConfig);
  getEl('autoExportHour').addEventListener('change', saveConfig);
}

function getItemsToExport(callback) {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const all = data[STORAGE_KEY] || [];
    callback(config.exportUnseenOnly ? all.filter((i) => !i.exported) : all);
  });
}

function markExported(items) {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const all = data[STORAGE_KEY] || [];
    const ids = new Set(items.map((i) => i.id));
    const updated = all.map((item) => (ids.has(item.id) ? { ...item, exported: true } : item));
    chrome.storage.local.set({ [STORAGE_KEY]: updated }, () => updateCount());
  });
}

function download(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

getEl('copyBtn').addEventListener('click', async () => {
  getItemsToExport(async (items) => {
    if (items.length === 0) {
      getEl('countText').textContent = '喵，没有未导出的链接';
      return;
    }
    try {
      await navigator.clipboard.writeText(items.map((i) => i.url).join('\n'));
      getEl('countText').textContent = `已复制 ${items.length} 条链接`;
      markExported(items);
    } catch (e) {
      getEl('countText').textContent = '复制失败，请用导出功能喵';
    }
  });
});

getEl('exportTxtBtn').addEventListener('click', () => {
  getItemsToExport((items) => {
    if (items.length === 0) {
      getEl('countText').textContent = '喵，没有未导出的数据';
      return;
    }
    download(items.map((i) => i.url).join('\n'), `x-links-${Date.now()}.txt`, 'text/plain;charset=utf-8');
    markExported(items);
  });
});

getEl('exportJsonBtn').addEventListener('click', () => {
  getItemsToExport((items) => {
    if (items.length === 0) {
      getEl('countText').textContent = '喵，没有未导出的数据';
      return;
    }
    download(JSON.stringify(items, null, 2), `x-data-${Date.now()}.json`, 'application/json');
    markExported(items);
  });
});

getEl('exportCsvBtn').addEventListener('click', () => {
  getItemsToExport((items) => {
    if (items.length === 0) {
      getEl('countText').textContent = '喵，没有未导出的数据';
      return;
    }
    const header = ['url', 'author', 'text', 'timestamp', 'likes', 'retweets', 'replies', 'collectedAt'];
    const escape = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = items.map((i) => [i.url, i.author, i.text, i.timestamp, i.likes, i.retweets, i.replies, i.collectedAt].map(escape).join(','));
    download([header.join(','), ...rows].join('\n'), `x-data-${Date.now()}.csv`, 'text/csv;charset=utf-8');
    markExported(items);
  });
});

getEl('markExportedBtn').addEventListener('click', () => {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const all = data[STORAGE_KEY] || [];
    const updated = all.map((item) => ({ ...item, exported: true }));
    chrome.storage.local.set({ [STORAGE_KEY]: updated }, () => {
      updateCount();
      getEl('countText').textContent = '已全部标记为已导出';
    });
  });
});

getEl('clearBtn').addEventListener('click', () => {
  if (!confirm('确定清空所有已收集数据吗？')) return;
  chrome.storage.local.set({ [STORAGE_KEY]: [] }, () => updateCount());
});

getEl('exportNowBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'EXPORT_NOW' });
  getEl('countText').textContent = '已触发后台导出，请查看下载目录';
});

function loadLogs() {
  chrome.storage.local.get({ [LOG_KEY]: [] }, (data) => {
    const logs = data[LOG_KEY] || [];
    const box = getEl('logBox');
    if (logs.length === 0) {
      box.textContent = '暂无日志';
      return;
    }
    box.textContent = logs.slice(0, 50)
      .map((l) => `[${new Date(l.time).toLocaleTimeString()}] [${l.type}] ${l.message}`)
      .join('\n');
  });
}

function setupCollapsible(headerId, bodyId) {
  const header = getEl(headerId);
  const body = getEl(bodyId);
  header.addEventListener('click', () => {
    header.classList.toggle('open');
    body.classList.toggle('open');
    if (headerId === 'logHeader' && body.classList.contains('open')) loadLogs();
    if (headerId === 'previewHeader' && body.classList.contains('open')) updateCount();
  });
}

loadConfig();
updateCount();
loadLogs();
attachInputListeners();
setupCollapsible('previewHeader', 'previewBody');
setupCollapsible('logHeader', 'logBody');

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) updateCount();
  if (area === 'local' && changes[LOG_KEY]) {
    if (getEl('logBody').classList.contains('open')) loadLogs();
  }
});