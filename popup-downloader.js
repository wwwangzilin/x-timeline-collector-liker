// popup-downloader.js - popup 里的「图片下载」区块。
// 通过 xidl:* 消息和下载器后台通信；整号归档通过 tabs.sendMessage 交给当前 x.com 标签页里的下载器内容脚本。
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const BOOL = ['enabled', 'useApi', 'shareAuthorLists', 'skipRetweets', 'downloadVideos', 'saveSidecar', 'silentUi', 'dedupeSimilar', 'serialMode', 'unlimitedConcurrency'];
  const TEXT = ['rootFolder', 'filenameTemplate', 'includeKeywords', 'excludeKeywords', 'shapeMode', 'folderMode', 'activeHours'];
  const NUM = ['concurrency', 'minDimension', 'maxAgeDays', 'maxPerTweet', 'archiveStopKnown', 'minLikes', 'minRetweets', 'minViews', 'similarDistance', 'ratePerMinute'];

  let state = null;
  let archiving = false;
  try { $('appVer').textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) { /* 忽略 */ }

  function send(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(resp || { ok: false });
      });
    });
  }

  function humanBytes(n) {
    const v0 = Number(n);
    if (!Number.isFinite(v0) || v0 <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = v0, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(Math.round(v)) : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
  }

  function hint(text) { $('dlHint').textContent = text || ''; }

  function render(s) {
    if (!s) return;
    state = s;
    const st = s.stats || {};
    const lines = [
      `发现 ${st.found || 0} · 完成 ${st.done || 0} · 失败 ${st.failed || 0} · 跳过 ${st.skipped || 0}`,
      `队列 ${s.queued || 0} · 进行中 ${s.inflight || 0} · 已下载 ${humanBytes(st.bytes || 0)}`,
    ];
    if (s.failureSummary && s.failureSummary.length) {
      lines.push('失败原因：' + s.failureSummary.map((f) => `${f.label}×${f.count}`).join(' · '));
      if (s.failureSummary[0].hint) lines.push('建议：' + s.failureSummary[0].hint);
    }
    if (s.paused) lines.push(s.pausedReason ? `已暂停：${s.pausedReason}` : '已暂停');
    $('dlStats').textContent = lines.join('\n');
    // 底片印样进度条：已完成 / 进行中+排队 / 失败，按占比分段
    const work = (s.queued || 0) + (s.inflight || 0), total = (st.done || 0) + (st.failed || 0) + work;
    const pct = (n) => (total ? (n / total) * 100 : 0) + '%';
    $('dlStrip').querySelector('.done').style.width = pct(st.done || 0);
    $('dlStrip').querySelector('.work').style.width = pct(work);
    $('dlStrip').querySelector('.fail').style.width = pct(st.failed || 0);
    $('dlStats').style.whiteSpace = 'pre-line';
    $('dlDot').classList.toggle('fail', !!s.paused || (st.failed || 0) > 0);
    $('dlPauseBtn').textContent = s.paused ? '继续下载' : '暂停下载';
    $('dlExportIndexBtn').textContent = s.indexCount ? `导出下载索引 (${s.indexCount})` : '导出下载索引';

    const cfg = s.settings || {};
    for (const k of BOOL) {
      const el = $('dl_' + k);
      if (document.activeElement !== el) el.checked = k === 'useApi' || k === 'shareAuthorLists' || k === 'silentUi' ? cfg[k] !== false : !!cfg[k];
    }
    for (const k of [...TEXT, ...NUM]) {
      const el = $('dl_' + k);
      if (document.activeElement !== el) el.value = cfg[k] == null ? '' : cfg[k];
    }
  }

  async function refresh() {
    const resp = await send({ type: 'xidl:getState' });
    if (resp && resp.ok) render(resp.state);
    else $('dlStats').textContent = '下载器后台未响应';
  }

  // ---------- 设置 ----------
  async function saveField(key) {
    const el = $('dl_' + key);
    let value;
    if (BOOL.includes(key)) value = el.checked;
    else if (NUM.includes(key)) value = el.value === '' ? 0 : Number(el.value);
    else value = el.value.trim();
    const resp = await send({ type: 'xidl:setSettings', patch: { [key]: value } });
    if (resp && resp.state) render(resp.state);   // 后台会校验并把值限制到合法范围，以它返回的为准
  }
  for (const k of [...BOOL, ...TEXT, ...NUM]) $('dl_' + k).addEventListener('change', () => saveField(k));

  // ---------- 队列控制 ----------
  $('dlPauseBtn').addEventListener('click', async () => {
    const resp = await send({ type: state && state.paused ? 'xidl:resume' : 'xidl:pause' });
    if (resp && resp.state) render(resp.state);
  });
  $('dlRetryBtn').addEventListener('click', async () => {
    const resp = await send({ type: 'xidl:retryFailed' });
    hint(resp && resp.ok ? `已重新排队 ${resp.retried || 0} 个失败项` : '重试失败');
    refresh();
  });
  $('dlOpenBtn').addEventListener('click', () => send({ type: 'xidl:openFolder' }));

  // ---------- 导出（popup 页面里可以直接建 Blob 下载）----------
  function saveTextFile(name, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  $('dlExportIndexBtn').addEventListener('click', async () => {
    const resp = await send({ type: 'xidl:getIndexCsv' });
    if (!resp || !resp.ok) { hint('导出索引失败'); return; }
    if (!resp.count) { hint('还没有下载记录可导出'); return; }
    saveTextFile(`X图片索引-${stamp()}.csv`, resp.csv, 'text/csv;charset=utf-8');
    hint(`已导出 ${resp.count} 条索引`);
  });

  $('dlExportCfgBtn').addEventListener('click', () => {
    if (!state) return;
    const cfg = state.settings || {};
    const out = {};
    for (const k of [...BOOL.filter((k) => k !== 'enabled'), ...TEXT, ...NUM, 'maxRetries', 'retryDelayMs', 'failBreaker', 'notifyOnFinish', 'userBlock', 'userAllow']) {
      if (k in cfg) out[k] = cfg[k];
    }
    saveTextFile(`X图片下载器配置-${stamp()}.json`,
      JSON.stringify({ app: 'x-image-downloader', version: 1, settings: out }, null, 2), 'application/json');
    hint('配置已导出（导入请用 x.com 页面右下角面板）');
  });

  // ---------- 整号归档：交给当前标签页的内容脚本 ----------
  function activeTab() {
    return new Promise((resolve) => chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null)));
  }
  function tabSend(tabId, msg) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp || null);
      });
    });
  }

  function setArchiveButton() {
    $('dlArchiveBtn').textContent = archiving ? '停止归档' : '整号归档（当前标签页）';
  }

  async function initArchiveState() {
    const tab = await activeTab();
    if (!tab || !/^https:\/\/(x|twitter)\.com\//.test(tab.url || '')) { $('dlArchiveBtn').disabled = true; $('dlArchiveBtn').title = '请先切到 x.com 的标签页'; return; }
    const r = await tabSend(tab.id, { type: 'xidl:getArchiveState' });
    archiving = !!(r && r.archiving);
    setArchiveButton();
  }

  $('dlArchiveBtn').addEventListener('click', async () => {
    const tab = await activeTab();
    if (!tab) { hint('找不到当前标签页'); return; }
    const r = await tabSend(tab.id, { type: archiving ? 'xidl:stopArchive' : 'xidl:startArchive' });
    if (!r) { hint('当前页面没有加载下载器（请刷新 x.com 页面后再试）'); return; }
    if (r.ok) archiving = !archiving;
    setArchiveButton();
    hint(r.msg || '');
  });

  // 后台会把状态广播给所有扩展页面
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'xidl:state') render(msg.state);
  });

  refresh();
  initArchiveState();
})();
