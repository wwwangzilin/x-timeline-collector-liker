// popup-tools.js - 统计、离线画廊、恢复历史、批量归档的界面。
// 统计和画廊直接读 storage.local 里的下载索引；恢复历史/批量归档通过 xidl:* 消息交给后台。
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const L = window.XIDL;
  if (!L) return;

  function send(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(resp || { ok: false });
      });
    });
  }
  function human(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB';
    return (v / 1073741824).toFixed(2) + ' GB';
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  async function loadIndex() {
    const got = await chrome.storage.local.get(['downloadIndex']);
    return Array.isArray(got.downloadIndex) ? got.downloadIndex : [];
  }
  const toolsHint = (t) => { $('toolsHint').textContent = t; };

  // ---------- 统计 ----------
  async function renderStats() {
    const recs = await loadIndex();
    if (!recs.length) {
      $('statSum').textContent = '还没有下载记录';
      $('statDays').textContent = '';
      $('statAuthors').textContent = '';
      return recs;
    }
    const s = L.summarizeIndex(recs, Date.now(), { tzOffsetMin: new Date().getTimezoneOffset(), days: 14, top: 8 });
    $('statSum').textContent = `共 ${s.total} 个文件 · ${human(s.bytes)} · ${s.authorCount} 个作者` + (s.videos ? ` · 含 ${s.videos} 个视频` : '');
    const box = $('statDays');
    box.textContent = '';
    const max = Math.max(1, ...s.perDay.map((d) => d.count));
    s.perDay.forEach((d, i) => {
      const bar = el('i', i === s.perDay.length - 1 ? 'today' : '');
      bar.style.height = Math.max(4, Math.round((d.count / max) * 100)) + '%';
      bar.title = `${d.day}：${d.count} 张`;
      box.appendChild(bar);
    });
    const list = $('statAuthors');
    list.textContent = '';
    const top = s.topAuthors[0] ? s.topAuthors[0].count : 1;
    for (const a of s.topAuthors) {
      const row = el('div', 'au');
      row.appendChild(el('b', '', a.name));
      const bar = el('span');
      bar.style.setProperty('--w', Math.round((a.count / top) * 100) + '%');
      row.appendChild(bar);
      row.appendChild(el('em', '', `${a.count} · ${human(a.bytes)}`));
      list.appendChild(row);
    }
    return recs;
  }
  $('statSec').addEventListener('toggle', () => { if ($('statSec').open) renderStats(); });
  $('statRefreshBtn').addEventListener('click', renderStats);

  // ---------- 离线画廊 ----------
  function saveTextFile(name, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  $('galleryBtn').addEventListener('click', async () => {
    const recs = (await loadIndex()).filter((r) => r && r.f);
    if (!recs.length) { toolsHint('还没有下载记录，没法生成画廊'); return; }
    saveTextFile('X图片画廊.html', L.buildGalleryHtml(recs, { title: 'X 图片画廊' }), 'text/html;charset=utf-8');
    toolsHint(`已生成画廊（${recs.length} 项）。它保存在浏览器默认下载目录，和「X图片」文件夹同级，双击打开即可。`);
  });

  // ---------- 恢复历史 ----------
  $('rebuildBtn').addEventListener('click', async () => {
    $('rebuildBtn').disabled = true;
    toolsHint('正在扫描浏览器下载记录…');
    const r = await send({ type: 'xidl:rebuildHistory' });
    $('rebuildBtn').disabled = false;
    if (!r || !r.ok) { toolsHint('恢复失败：' + ((r && r.error) || '后台没有响应')); return; }
    toolsHint(`扫描 ${r.scanned} 条下载记录，认出 ${r.matched} 个 X 媒体文件：新增历史 ${r.addedHistory} 条、索引 ${r.addedIndex} 条` + (r.missing ? `；另有 ${r.missing} 个文件已被删除（未计入，下次会重新下载）` : '') + '。');
    renderStats();
  });

  // ---------- 批量归档 ----------
  let pollTimer = null;
  function renderBatch(b) {
    const running = b && ['loading', 'running', 'gap'].includes(b.status);
    $('batchStartBtn').disabled = !!running;
    $('batchStopBtn').disabled = !running;
    const sum = $('batchSum'), list = $('batchList');
    list.textContent = '';
    if (!b || b.status === 'idle') { sum.hidden = true; return; }
    sum.hidden = false;
    const label = { loading: '正在打开', running: '归档中', gap: '等待下一个账号', done: '已全部完成', stopped: '已停止' }[b.status] || b.status;
    sum.textContent = `${label}：${Math.min(b.idx + (running ? 1 : 0), b.total)} / ${b.total}` + (running && b.current ? `（@${b.current}）` : '');
    for (const r of b.results || []) {
      const it = el('div', 'it ' + (r.ok ? 'ok' : 'fail'));
      it.appendChild(el('b', '', '@' + r.handle));
      it.appendChild(el('em', '', r.ok ? `发现 ${r.found} 张 · ${r.note}` : r.note));
      list.appendChild(it);
    }
  }
  async function pollBatch() {
    const r = await send({ type: 'xidl:batchState' });
    const b = r && r.batch;
    renderBatch(b);
    const running = b && ['loading', 'running', 'gap'].includes(b.status);
    if (running && !pollTimer) pollTimer = setInterval(pollBatch, 2000);
    if (!running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  $('batchStartBtn').addEventListener('click', async () => {
    const r = await send({
      type: 'xidl:batchStart',
      handles: $('batchHandles').value,
      gapMin: Number($('batchGapMin').value), gapMax: Number($('batchGapMax').value), maxMin: Number($('batchMaxMin').value),
    });
    if (!r || !r.ok) { $('batchSum').hidden = false; $('batchSum').textContent = (r && (r.msg || r.error)) || '启动失败'; return; }
    pollBatch();
  });
  $('batchStopBtn').addEventListener('click', async () => { await send({ type: 'xidl:batchStop' }); pollBatch(); });
  $('batchSec').addEventListener('toggle', () => { if ($('batchSec').open) pollBatch(); });
  pollBatch();
})();
