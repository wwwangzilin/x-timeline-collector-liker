// popup-diagnose.js - 弹窗里的「自检诊断」：向当前 x.com 标签页的两个内容脚本要检查结果，汇总显示，可复制报告。
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const D = window.XDiag;
  let lastReport = '';

  function ask(tabId, msg, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      try {
        chrome.tabs.sendMessage(tabId, msg, (resp) => {
          clearTimeout(timer);
          resolve(chrome.runtime.lastError ? null : resp);
        });
      } catch (e) { clearTimeout(timer); resolve(null); }
    });
  }

  function render(checks) {
    const sum = D.summarize(checks);
    const box = $('diagSum');
    box.hidden = false;
    box.className = 'diag-sum ' + sum.level;
    box.textContent = sum.level === 'ok' ? '全部正常' : sum.level === 'warn' ? `有 ${sum.warn} 项需要注意` : `有 ${sum.fail} 项异常` + (sum.warn ? `、${sum.warn} 项需要注意` : '');
    const list = $('diagList');
    list.textContent = '';
    const order = { fail: 0, warn: 1, ok: 2 };
    for (const c of checks.slice().sort((a, b) => order[a.status] - order[b.status])) {
      const row = document.createElement('div');
      row.className = 'diag-item ' + c.status;
      const dot = document.createElement('i');
      dot.className = 'diag-dot';
      dot.title = D.LABEL[c.status];
      const body = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'diag-title';
      title.textContent = c.label;
      const detail = document.createElement('div');
      detail.className = 'diag-detail';
      detail.textContent = c.detail;
      body.append(title, detail);
      row.append(dot, body);
      list.append(row);
    }
  }

  async function run() {
    const btn = $('diagRunBtn');
    const hint = $('diagHint');
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '检查中…';
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (!tab || !/^https:\/\/(x|twitter)\.com\//.test(tab.url || '')) {
        hint.textContent = '当前标签页不是 x.com 或 twitter.com，请先切到 X 的页面再点运行。';
        return;
      }
      const deep = $('diagDeep').checked;
      const [col, dl] = await Promise.all([
        ask(tab.id, { type: 'DIAGNOSE', deep }, deep ? 6000 : 3000),
        ask(tab.id, { type: 'xidl:diagnose' }, 3000),
      ]);
      const checks = [];
      if (col && col.ok) checks.push(...col.checks); else checks.push(D.noResponse('col', '采集器（页面结构）'));
      if (dl && dl.ok) checks.push(...dl.checks); else checks.push(D.noResponse('dl', '图片下载器（接口与图片）'));
      const norm = D.normalizeChecks(checks);
      render(norm);
      lastReport = D.formatReport(norm, {
        version: chrome.runtime.getManifest().version,
        userAgent: (navigator.userAgent.match(/(Chrome|Edg)\/[\d.]+/g) || []).join(' '),
        pageType: col && col.pageType,
        path: col && col.path,
        time: new Date().toISOString(),
      });
      $('diagCopyBtn').hidden = false;
      hint.textContent = '提示：只有一部分页面结构变了的话，其余功能仍可用；把报告发给开发者就能定位。';
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(lastReport);
      $('diagCopyBtn').textContent = '已复制';
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = lastReport; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); $('diagCopyBtn').textContent = '已复制'; } catch (e2) { $('diagCopyBtn').textContent = '复制失败'; }
      ta.remove();
    }
    setTimeout(() => { $('diagCopyBtn').textContent = '复制诊断报告'; }, 1500);
  }

  $('diagRunBtn').addEventListener('click', run);
  $('diagCopyBtn').addEventListener('click', copyReport);
})();
