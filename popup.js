// popup.js - v3.0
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
};

const booleanFields = ['autoCollect', 'autoLike', 'skipAds', 'autoScroll', 'webhookEnabled', 'autoExportEnabled', 'exportUnseenOnly', 'regexEnabled'];
const textFields = ['authorWhitelist', 'authorBlacklist', 'keywordInclude', 'keywordExclude', 'webhookUrl', 'regexInclude', 'regexExclude', 'tagRules'];
const numberFields = ['scrollInterval', 'maxScrolls', 'likeDailyLimit', 'minLikes', 'minRetweets', 'minReplies', 'timeWindowHours', 'sampleEvery'];
const selectFields = ['likeCondition', 'autoExportFormat'];

let config = { ...DEFAULT_CONFIG };
let currentDisplayedTweets = [];

function getEl(id) { return document.getElementById(id); }

// ========== 通信封装 ==========
function sendMessage(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp);
      }
    });
  });
}

// ========== 计数更新 ==========
async function updateCount() {
  const resp = await sendMessage({ type: 'GET_COUNT' });
  if (resp.ok) {
    getEl('countText').textContent = `已收集：${resp.count} 条（未导出 ${resp.unseen} 条，今日 ${resp.todayCount} 条）`;
  }
}

// ========== 预览渲染 ==========
async function renderPreview(tweets) {
  const list = getEl('previewList');
  list.innerHTML = '';
  if (!tweets || tweets.length === 0) {
    list.innerHTML = '<div class="preview-item">暂无数据</div>';
    return;
  }
  for (const item of tweets.slice(0, 50)) {
    const div = document.createElement('div');
    div.className = 'preview-item';
    div.title = item.url;
    const tagsHtml = (item.tags || []).map((t) => `<span class="preview-tag">${escapeHtml(t)}</span>`).join('');
    div.innerHTML = `
      <div class="preview-author">@${escapeHtml(item.author || 'unknown')} ${item.isRetweet ? '🔁' : ''} ${item.video ? '🎬' : ''} ${(item.images || []).length > 0 ? '📷' : ''}</div>
      <div class="preview-text">${escapeHtml((item.text || '').slice(0, 100))}</div>
      <div class="preview-tags">${tagsHtml}</div>
      <div class="preview-meta">❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0} · ${new Date(item.timestamp).toLocaleString()}</div>
    `;
    div.addEventListener('click', () => window.open(item.url, '_blank'));
    list.appendChild(div);
  }
}

async function loadRecentTweets() {
  const resp = await sendMessage({ type: 'GET_TWEETS', limit: 50, offset: 0 });
  if (resp.ok) {
    currentDisplayedTweets = resp.tweets || [];
    renderPreview(currentDisplayedTweets);
  }
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

// ========== 配置加载与保存 ==========
async function loadConfig() {
  const resp = await sendMessage({ type: 'GET_CONFIG' });
  if (resp.ok) {
    config = { ...DEFAULT_CONFIG, ...resp.config };
  }

  for (const field of booleanFields) getEl(field).checked = config[field];
  for (const field of textFields) getEl(field).value = config[field] || '';
  for (const field of numberFields) getEl(field).value = config[field] ?? '';
  for (const field of selectFields) getEl(field).value = config[field];
  getEl('autoExportHour').value = config.autoExportHour || '09:00';

  updateProfileSelect();
}

async function saveConfig() {
  const patch = {};
  for (const field of booleanFields) patch[field] = getEl(field).checked;
  for (const field of textFields) patch[field] = getEl(field).value.trim();
  for (const field of numberFields) {
    const v = getEl(field).value;
    patch[field] = v === '' ? 0 : Number(v);
  }
  for (const field of selectFields) patch[field] = getEl(field).value;
  patch.autoExportHour = getEl('autoExportHour').value;
  await sendMessage({ type: 'SAVE_CONFIG', patch });
  config = { ...config, ...patch };
}

function attachInputListeners() {
  for (const field of booleanFields) getEl(field).addEventListener('change', saveConfig);
  for (const field of [...textFields, ...selectFields]) getEl(field).addEventListener('change', saveConfig);
  for (const field of numberFields) getEl(field).addEventListener('change', saveConfig);
  getEl('autoExportHour').addEventListener('change', saveConfig);
}

// ========== Profile ==========
function updateProfileSelect() {
  const select = getEl('profileSelect');
  select.innerHTML = '';
  const profiles = config.profiles || {};
  const names = ['default', ...Object.keys(profiles)];
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name === 'default' ? '默认配置' : name;
    if (name === (config.currentProfile || 'default')) option.selected = true;
    select.appendChild(option);
  }
}

getEl('profileSelect').addEventListener('change', async () => {
  const name = getEl('profileSelect').value;
  await sendMessage({ type: 'SWITCH_PROFILE', profileName: name });
  await loadConfig();
  await updateCount();
});

getEl('saveProfileBtn').addEventListener('click', async () => {
  const name = prompt('输入配置名称：');
  if (!name || name.trim() === '') return;
  const trimmedName = name.trim();
  if (trimmedName === 'default') {
    alert('default 是保留名称，请换一个喵');
    return;
  }

  // 收集当前表单为 profile 配置
  const profileConfig = {};
  for (const field of booleanFields) profileConfig[field] = getEl(field).checked;
  for (const field of textFields) profileConfig[field] = getEl(field).value.trim();
  for (const field of numberFields) {
    const v = getEl(field).value;
    profileConfig[field] = v === '' ? 0 : Number(v);
  }
  for (const field of selectFields) profileConfig[field] = getEl(field).value;
  profileConfig.autoExportHour = getEl('autoExportHour').value;

  await sendMessage({ type: 'SAVE_PROFILE', profileName: trimmedName, profileConfig });
  await sendMessage({ type: 'SWITCH_PROFILE', profileName: trimmedName });
  await loadConfig();
});

getEl('deleteProfileBtn').addEventListener('click', async () => {
  const name = getEl('profileSelect').value;
  if (name === 'default') {
    alert('默认配置不能删除喵');
    return;
  }
  if (!confirm(`确定删除配置「${name}」吗？`)) return;
  await sendMessage({ type: 'DELETE_PROFILE', profileName: name });
  await loadConfig();
});

// ========== 导出 ==========
async function getItemsToExport() {
  const resp = await sendMessage({ type: 'GET_TWEETS', limit: 100000, offset: 0 });
  if (!resp.ok) return [];
  const all = resp.tweets || [];
  return config.exportUnseenOnly ? all.filter((i) => !i.exported) : all;
}

async function markExported(items) {
  await sendMessage({ type: 'MARK_EXPORTED', ids: items.map((i) => i.id) });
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

getEl('copyBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) {
    getEl('countText').textContent = '喵，没有未导出的链接';
    return;
  }
  try {
    await navigator.clipboard.writeText(items.map((i) => i.url).join('\n'));
    getEl('countText').textContent = `已复制 ${items.length} 条链接`;
    await markExported(items);
    await updateCount();
  } catch (e) {
    getEl('countText').textContent = '复制失败，请用导出功能喵';
  }
});

getEl('exportTxtBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(items.map((i) => i.url).join('\n'), `x-links-${Date.now()}.txt`, 'text/plain;charset=utf-8');
  await markExported(items);
  await updateCount();
});

getEl('exportJsonBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(JSON.stringify(items, null, 2), `x-data-${Date.now()}.json`, 'application/json');
  await markExported(items);
  await updateCount();
});

getEl('exportCsvBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  const header = ['url', 'author', 'text', 'timestamp', 'likes', 'retweets', 'replies', 'collectedAt', 'tags', 'hashtags', 'mentions', 'images', 'video', 'externalLinks', 'quotedTweetId', 'isRetweet'];
  const escape = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = items.map((i) => [i.url, i.author, i.text, i.timestamp, i.likes, i.retweets, i.replies, i.collectedAt, (i.tags || []).join('|'), (i.hashtags || []).join('|'), (i.mentions || []).join('|'), (i.images || []).join('|'), i.video, (i.externalLinks || []).join('|'), i.quotedTweetId, i.isRetweet].map(escape).join(','));
  download([header.join(','), ...rows].join('\n'), `x-data-${Date.now()}.csv`, 'text/csv;charset=utf-8');
  await markExported(items);
  await updateCount();
});

getEl('exportMarkdownBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(toMarkdown(items), `x-data-${Date.now()}.md`, 'text/markdown;charset=utf-8');
  await markExported(items);
  await updateCount();
});

getEl('markExportedBtn').addEventListener('click', async () => {
  await sendMessage({ type: 'MARK_ALL_EXPORTED' });
  await updateCount();
});

getEl('clearBtn').addEventListener('click', async () => {
  if (!confirm('确定清空所有已收集数据吗？')) return;
  await sendMessage({ type: 'CLEAR_ALL' });
  await updateCount();
  await loadRecentTweets();
});

getEl('exportNowBtn').addEventListener('click', async () => {
  await sendMessage({ type: 'EXPORT_NOW' });
  getEl('countText').textContent = '已触发后台导出，请查看下载目录';
});

// ========== 搜索 ==========
getEl('searchBox').addEventListener('input', async () => {
  const q = getEl('searchBox').value.trim();
  if (q === '') {
    await loadRecentTweets();
    return;
  }
  const resp = await sendMessage({ type: 'SEARCH_TWEETS', query: q, limit: 50 });
  if (resp.ok) {
    currentDisplayedTweets = resp.tweets || [];
    renderPreview(currentDisplayedTweets);
  }
});

// ========== 日志 ==========
function loadLogs() {
  chrome.storage.local.get({ operationLogs: [] }, (data) => {
    const logs = data.operationLogs || [];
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

// ========== 健康状态 ==========
async function loadHealth() {
  const resp = await sendMessage({ type: 'GET_HEALTH' });
  const dot = getEl('healthDot');
  if (resp.ok && resp.healthOk) {
    dot.classList.remove('fail');
  } else {
    dot.classList.add('fail');
  }
}

// ========== 折叠面板 ==========
function setupCollapsible(headerId, bodyId) {
  const header = getEl(headerId);
  const body = getEl(bodyId);
  header.addEventListener('click', () => {
    header.classList.toggle('open');
    body.classList.toggle('open');
    if (headerId === 'logHeader' && body.classList.contains('open')) loadLogs();
    if (headerId === 'previewHeader' && body.classList.contains('open')) loadRecentTweets();
  });
}

// ========== 初始化 ==========
(async () => {
  await loadConfig();
  await updateCount();
  await loadRecentTweets();
  await loadHealth();
  loadLogs();
  attachInputListeners();
  setupCollapsible('previewHeader', 'previewBody');
  setupCollapsible('logHeader', 'logBody');
})();
