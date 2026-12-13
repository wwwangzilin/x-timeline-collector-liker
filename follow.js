// follow.js - "手动点赞时顺便关注作者"用到的纯函数（挑菜单项）。单独成文件，方便脱离浏览器做单元测试。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XFollow = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const UNFOLLOW_RE = /(unfollow|取消关注|取消關注|取消追蹤|フォロー解除|フォローを解除)/i;
  const FOLLOW_RE = /(follow|关注|關注|追蹤|フォロー)/i;

  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  /**
   * 在作者菜单（"..."）的各项文字里找"关注 @handle"。
   * 返回 { state, index }：
   *   follow    —— 找到了"关注 @handle"，index 是它的位置
   *   following —— 只找到"取消关注 @handle"，说明已经关注了
   *   none      —— 菜单里没有这位作者的关注项（自己的推文、被拉黑、菜单结构变了…）
   * 句柄用边界匹配：handle=al 不会误中 @alice。
   */
  function pickFollowMenuItem(texts, handle) {
    const h = String(handle || '').trim().replace(/^@/, '');
    if (!h || !Array.isArray(texts)) return { state: 'none', index: -1 };
    const at = new RegExp('@' + escapeRe(h) + '(?![A-Za-z0-9_])', 'i');
    let following = false;
    for (let i = 0; i < texts.length; i++) {
      const t = String(texts[i] || '').replace(/\s+/g, ' ').trim();
      if (!at.test(t)) continue;
      if (UNFOLLOW_RE.test(t)) { following = true; continue; }
      if (FOLLOW_RE.test(t)) return { state: 'follow', index: i };
    }
    return { state: following ? 'following' : 'none', index: -1 };
  }

  return { pickFollowMenuItem };
});
