// popup.js - v3.2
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
  followOnManualLike: false,
  followDailyLimit: 30,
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

const booleanFields = ['autoCollect', 'autoLike', 'skipAds', 'autoScroll', 'webhookEnabled', 'autoExportEnabled', 'exportUnseenOnly', 'regexEnabled', 'activeHoursEnabled', 'notifyEnabled', 'notifyWhitelistHit', 'notifyKeywordHit', 'cleanEnabled', 'mediaOnly', 'followOnManualLike'];
const textFields = ['authorWhitelist', 'authorBlacklist', 'keywordInclude', 'keywordExclude', 'webhookUrl', 'regexInclude', 'regexExclude', 'tagRules'];
const numberFields = ['scrollInterval', 'maxScrolls', 'likeDailyLimit', 'likeHourlyLimit', 'followDailyLimit', 'minLikes', 'minRetweets', 'minReplies', 'timeWindowHours', 'sampleEvery', 'cleanDays'];
const selectFields = ['likeCondition', 'autoExportFormat', 'collectMode'];
const timeFields = ['autoExportHour', 'activeHoursStart', 'activeHoursEnd'];

let config = { ...DEFAULT_CONFIG };
let currentDisplayedTweets = [];

function getEl(id) { return document.getElementById(id); }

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

async function updateCount() {
  const resp = await sendMessage({ type: 'GET_COUNT' });
  if (resp.ok) {
    getEl('countText').textContent = `已收集：${resp.count} 条（未导出 ${resp.unseen} 条，今日 ${resp.todayCount} 条）`;
    await loadStats();
  }
}

async function loadStats() {
  const resp = await sendMessage({ type: 'GET_TWEETS', limit: 100000, offset: 0 });
  if (!resp.ok) {
    getEl('statsBox').textContent = '统计加载失败';
    return;
  }
  const all = resp.tweets || [];
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const weekStart = now - 7 * 24 * 3600 * 1000;
  const todayCount = all.filter((t) => (t.collectedAt || t.timestamp) >= todayStart.getTime()).length;
  const weekCount = all.filter((t) => (t.collectedAt || t.timestamp) >= weekStart).length;
  const authorCount = {};
  const tagCount = {};
  for (const t of all) {
    authorCount[t.author] = (authorCount[t.author] || 0) + 1;
    for (const tag of (t.tags || [])) {
      tagCount[tag] = (tagCount[tag] || 0) + 1;
    }
  }
  const topAuthors = Object.entries(authorCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([a, c]) => `@${a}(${c})`).join(' ');
  const topTags = Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t, c]) => `${t}(${c})`).join(' ');
  getEl('statsBox').innerHTML = `今日采集: ${todayCount} · 本周采集: ${weekCount}<br>Top作者: ${topAuthors || '无'}<br>Top标签: ${topTags || '无'}`;
}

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

async function loadConfig() {
  const resp = await sendMessage({ type: 'GET_CONFIG' });
  if (resp.ok) {
    config = { ...DEFAULT_CONFIG, ...resp.config };
  }

  for (const field of booleanFields) getEl(field).checked = config[field];
  for (const field of textFields) getEl(field).value = config[field] || '';
  for (const field of numberFields) getEl(field).value = config[field] ?? '';
  for (const field of selectFields) getEl(field).value = config[field];
  for (const field of timeFields) getEl(field).value = config[field] || '';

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
  for (const field of timeFields) patch[field] = getEl(field).value;
  await sendMessage({ type: 'SAVE_CONFIG', patch });
  config = { ...config, ...patch };
}

function attachInputListeners() {
  for (const field of booleanFields) getEl(field).addEventListener('change', saveConfig);
  for (const field of [...textFields, ...selectFields]) getEl(field).addEventListener('change', saveConfig);
  for (const field of numberFields) getEl(field).addEventListener('change', saveConfig);
  for (const field of timeFields) getEl(field).addEventListener('change', saveConfig);
}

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
  const profileConfig = {};
  for (const field of booleanFields) profileConfig[field] = getEl(field).checked;
  for (const field of textFields) profileConfig[field] = getEl(field).value.trim();
  for (const field of numberFields) {
    const v = getEl(field).value;
    profileConfig[field] = v === '' ? 0 : Number(v);
  }
  for (const field of selectFields) profileConfig[field] = getEl(field).value;
  for (const field of timeFields) profileConfig[field] = getEl(field).value;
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

function toHTML(items) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cards = items.map((item) => `
    <div class="tweet">
      <div class="header"><span class="author">@${esc(item.author || 'unknown')}</span><span class="time">${esc(new Date(item.timestamp).toLocaleString())}</span></div>
      <div class="text">${esc(item.text || '').replace(/\n/g, '<br>')}</div>
      ${(item.images || []).map((img) => `<img class="img" src="${esc(img)}" alt="image" loading="lazy">`).join('')}
      <div class="meta">❤️${item.likes || 0} 🔁${item.retweets || 0} 💬${item.replies || 0}${(item.tags || []).length > 0 ? ' · ' + item.tags.map(esc).join(', ') : ''}</div>
      <a class="link" href="${esc(item.url)}" target="_blank">查看原帖</a>
    </div>`).join('\n');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>X 时间线采集报告</title><style>body{font-family:-apple-system,sans-serif;background:#f5f7fa;padding:24px}.tweet{background:#fff;border:1px solid #e5e8ee;border-radius:12px;padding:16px;margin-bottom:16px}.header{display:flex;justify-content:space-between;font-size:14px;margin-bottom:8px}.author{font-weight:700;color:#1d9bf0}.time{color:#999;font-size:12px}.text{margin-bottom:8px;line-height:1.5}.img{max-width:300px;border-radius:8px;margin-right:8px}.meta{color:#666;font-size:13px;margin-bottom:8px}.link{color:#1d9bf0;text-decoration:none;font-size:13px}</style></head><body><h1>X 时间线采集报告</h1><p>生成时间：${esc(new Date().toLocaleString())} · 共 ${items.length} 条</p>${cards}</body></html>`;
}

getEl('copyBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的链接'; return; }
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
  await markExported(items); await updateCount();
});

getEl('exportJsonBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(JSON.stringify(items, null, 2), `x-data-${Date.now()}.json`, 'application/json');
  await markExported(items); await updateCount();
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
  await markExported(items); await updateCount();
});

getEl('exportMarkdownBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(toMarkdown(items), `x-data-${Date.now()}.md`, 'text/markdown;charset=utf-8');
  await markExported(items); await updateCount();
});

getEl('exportHtmlBtn').addEventListener('click', async () => {
  const items = await getItemsToExport();
  if (items.length === 0) { getEl('countText').textContent = '喵，没有未导出的数据'; return; }
  download(toHTML(items), `x-report-${Date.now()}.html`, 'text/html;charset=utf-8');
  await markExported(items); await updateCount();
});

getEl('markExportedBtn').addEventListener('click', async () => {
  await sendMessage({ type: 'MARK_ALL_EXPORTED' });
  await updateCount();
});

getEl('clearBtn').addEventListener('click', async () => {
  if (!confirm('确定清空所有已收集数据吗？')) return;
  await sendMessage({ type: 'CLEAR_ALL' });
  await updateCount(); await loadRecentTweets();
});

getEl('backupBtn').addEventListener('click', async () => {
  const resp = await sendMessage({ type: 'BACKUP_DATA' });
  if (resp.ok) {
    download(JSON.stringify(resp.backup, null, 2), `x-backup-${Date.now()}.json`, 'application/json');
    getEl('countText').textContent = `已备份 ${resp.backup.count} 条数据`;
  }
});

getEl('restoreBtn').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const text = await file.text();
    try {
      const backup = JSON.parse(text);
      const resp = await sendMessage({ type: 'RESTORE_DATA', backup });
      if (resp.ok) {
        getEl('countText').textContent = '恢复成功';
        await updateCount();
      } else {
        alert('恢复失败: ' + resp.reason);
      }
    } catch (e) {
      alert('备份文件格式不正确喵');
    }
  });
  input.click();
});

getEl('cleanupNowBtn').addEventListener('click', async () => {
  await sendMessage({ type: 'CLEANUP_NOW' });
  await updateCount();
});

getEl('exportNowBtn').addEventListener('click', async () => {
  await sendMessage({ type: 'EXPORT_NOW' });
  getEl('countText').textContent = '已触发后台导出，请查看下载目录';
});

getEl('searchBox').addEventListener('input', async () => {
  const q = getEl('searchBox').value.trim();
  if (q === '') { await loadRecentTweets(); return; }
  const resp = await sendMessage({ type: 'SEARCH_TWEETS', query: q, limit: 50 });
  if (resp.ok) {
    currentDisplayedTweets = resp.tweets || [];
    renderPreview(currentDisplayedTweets);
  }
});

function loadLogs() {
  chrome.storage.local.get({ operationLogs: [] }, (data) => {
    const logs = data.operationLogs || [];
    const box = getEl('logBox');
    if (logs.length === 0) { box.textContent = '暂无日志'; return; }
    box.textContent = logs.slice(0, 50).map((l) => `[${new Date(l.time).toLocaleTimeString()}] [${l.type}] ${l.message}`).join('\n');
  });
}

async function loadHealth() {
  const resp = await sendMessage({ type: 'GET_HEALTH' });
  const dot = getEl('healthDot');
  if (resp.ok && resp.healthOk) dot.classList.remove('fail');
  else dot.classList.add('fail');
}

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
