// diagnose.js - 自检诊断的纯函数（整理检查结果、生成可粘贴的报告、给路径脱敏）。
// 真正去页面里探测的代码在 content.js / downloader/content.js，这里只负责"怎么汇总和展示"，方便单元测试。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XDiag = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LABEL = { ok: '正常', warn: '注意', fail: '异常' };
  const RESERVED = ['home', 'search', 'explore', 'i', 'notifications', 'messages', 'settings', 'compose', 'login', 'bookmarks', 'lists'];

  /** 只保留结构合法的条目；status 不认识就按"注意"处理；detail 截断，防止异常长文本撑爆界面。 */
  function normalizeChecks(list) {
    const out = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c.id !== 'string' || typeof c.label !== 'string') continue;
      out.push({
        id: c.id.slice(0, 40),
        label: c.label.slice(0, 60),
        status: LABEL[c.status] ? c.status : 'warn',
        detail: String(c.detail == null ? '' : c.detail).slice(0, 240),
      });
    }
    return out;
  }

  function summarize(checks) {
    const n = { ok: 0, warn: 0, fail: 0 };
    for (const c of checks) n[c.status]++;
    return { ...n, level: n.fail ? 'fail' : n.warn ? 'warn' : 'ok' };
  }

  /** 页面没有回应（内容脚本没注入，常见于扩展装好/更新前就打开的标签页）。 */
  function noResponse(id, label) {
    return { id, label, status: 'fail', detail: '内容脚本没有响应：请刷新这个 x.com 标签页后再试（装好或更新扩展前打开的页面需要刷新）' };
  }

  /** 路径脱敏：第一段若是账号名就换成 :user，status 后面的数字换成 :id，报告里不带任何人的账号。 */
  function maskPath(pathname) {
    const segs = String(pathname || '/').split('/').filter(Boolean);
    if (!segs.length) return '/';
    const out = segs.map((s, i) => {
      if (i === 0 && !RESERVED.includes(s.toLowerCase())) return ':user';
      if (/^\d{5,}$/.test(s)) return ':id';
      return s;
    });
    return '/' + out.join('/');
  }

  /** 生成可以直接粘给开发者的纯文本报告：只含检查结论、版本和脱敏后的页面类型，不含推文内容或账号。 */
  function formatReport(checks, meta) {
    meta = meta || {};
    const s = summarize(checks);
    const lines = [
      'X 收集器 自检报告',
      `版本: ${meta.version || '?'}`,
      `浏览器: ${meta.userAgent || '?'}`,
      `页面: ${meta.pageType || '?'} ${maskPath(meta.path)}`,
      `时间: ${meta.time || ''}`,
      `结果: 正常 ${s.ok} · 注意 ${s.warn} · 异常 ${s.fail}`,
      '',
    ];
    const order = { fail: 0, warn: 1, ok: 2 };
    for (const c of checks.slice().sort((a, b) => order[a.status] - order[b.status])) {
      lines.push(`[${LABEL[c.status]}] ${c.label}${c.detail ? ' —— ' + c.detail : ''}`);
    }
    return lines.join('\n');
  }

  return { LABEL, normalizeChecks, summarize, noResponse, maskPath, formatReport };
});
