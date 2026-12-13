/* 接口拦截（运行在页面的 MAIN world）。
   X 的时间线数据来自 /i/api/graphql/... 的 JSON 响应。这里钩住 fetch / XMLHttpRequest，
   把响应里的推文图片（所有张数、发布时间、作者、转推/置顶/引用标记）提取出来，
   通过 window.postMessage 交给 content.js（隔离世界）去入队。
   只读响应、不改请求、不改响应；任何异常都吞掉，绝不影响页面。

   提取器是纯函数，Node 里可 require 做单测。*/
(function (root) {
  "use strict";

  const MEDIA_RE = /^https?:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9]{2,4}))?(?:[?#].*)?$/;
  const MAX_DEPTH = 60;

  function toOrigUrl(rawUrl) {
    const m = MEDIA_RE.exec(String(rawUrl || ""));
    if (!m) return null;
    let format = (m[2] || "jpg").toLowerCase();
    if (format === "jpeg") format = "jpg";
    const q = /[?&]format=([A-Za-z0-9]+)/.exec(String(rawUrl));
    if (!m[2] && q) format = q[1].toLowerCase() === "jpeg" ? "jpg" : q[1].toLowerCase();
    return `https://pbs.twimg.com/media/${m[1]}?format=${format}&name=orig`;
  }

  /** 作者 screen_name：兼容 legacy.screen_name 与较新的 core.screen_name 两种位置。 */
  function screenNameOf(tweet) {
    const u = tweet && tweet.core && tweet.core.user_results && tweet.core.user_results.result;
    if (!u) return "";
    return (u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name) || "";
  }

  /** 视频/GIF：从 video_info.variants 里挑码率最高的 mp4（GIF 只有一个 bitrate=0 的 mp4）。 */
  function pickVideoVariant(m) {
    const vs = m && m.video_info && Array.isArray(m.video_info.variants) ? m.video_info.variants : [];
    let best = null;
    for (const v of vs) {
      if (!v || v.content_type !== "video/mp4" || typeof v.url !== "string") continue;
      const b = Number(v.bitrate) || 0;
      if (!best || b > best.bitrate) best = { url: v.url, bitrate: b };
    }
    return best;
  }

  /** 互动量：点赞/转发/回复/浏览。字段缺失记为 null（"不知道"不等于 0，过滤时不会误杀）。 */
  function statsOf(tweet) {
    const leg = tweet.legacy || {};
    const num = (v) => { const n = Number(v); return v == null || v === "" || !Number.isFinite(n) ? null : n; };
    return {
      likes: num(leg.favorite_count), retweets: num(leg.retweet_count), replies: num(leg.reply_count),
      views: num(tweet.views && tweet.views.count),
    };
  }

  function mediaListOf(tweet) {
    const leg = tweet && tweet.legacy;
    if (!leg || typeof leg !== "object") return null;
    const ext = leg.extended_entities && leg.extended_entities.media;
    if (Array.isArray(ext) && ext.length) return ext;
    const ent = leg.entities && leg.entities.media;
    return Array.isArray(ent) && ent.length ? ent : null;
  }

  /**
   * 递归遍历任意 GraphQL JSON，找出"带媒体的推文对象"。
   * 不依赖具体的 operation 名和嵌套层级（UserTweets / UserMedia / HomeTimeline / TweetDetail ... 都能吃）。
   * 返回 [{ url, screenName, tweetId, dateMs, isRetweet, isQuote, pinned, dateTrack, index, width, height, fromApi }]
   * dateTrack=true 表示该条的时间能代表"时间线滚动到了哪"（非转推、非置顶、非引用）。
   */
  function extractMediaFromGraphQL(json) {
    const out = [];
    const seenKeys = new Set();

    function onTweet(node, ctx) {
      // 转推的"外壳"推文不算：图片属于被转的原推（会在 retweeted_status_result 子树里单独处理并标记为转推）
      if ((node.legacy && node.legacy.retweeted_status_result) || node.retweeted_status_result) return;
      const list = mediaListOf(node);
      if (!list) return;
      const tweetId = String(node.rest_id || (node.legacy && node.legacy.id_str) || "");
      const screenName = screenNameOf(node);
      const dateMs = Date.parse((node.legacy && node.legacy.created_at) || "") || 0;
      const text = String((node.legacy && node.legacy.full_text) || "").slice(0, 280);
      const stats = statsOf(node);
      let idx = 0;
      for (const m of list) {
        if (!m) continue;
        if (m.type === "video" || m.type === "animated_gif") {
          const v = pickVideoVariant(m);
          if (!v) continue;
          const myIdx = idx++;
          const vkey = `${tweetId}|${v.url}`;
          if (seenKeys.has(vkey)) continue;
          seenKeys.add(vkey);
          const voi = m.original_info || {};
          out.push({
            url: v.url, kind: m.type === "video" ? "video" : "gif",
            mediaId: String(m.id_str || ""), bitrate: v.bitrate,
            screenName, tweetId, dateMs, text, stats,
            isRetweet: !!ctx.rt, isQuote: !!ctx.quote, pinned: !!ctx.pinned,
            dateTrack: !ctx.rt && !ctx.quote && !ctx.pinned && !!dateMs,
            index: myIdx,
            width: Number(voi.width) || 0, height: Number(voi.height) || 0,
            fromApi: true,
          });
          continue;
        }
        if (m.type !== "photo") continue;
        const url = toOrigUrl(m.media_url_https || m.media_url);
        if (!url) continue;
        const myIndex = idx++;
        const key = `${tweetId}|${url}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const oi = m.original_info || {};
        out.push({
          url, screenName, tweetId, dateMs, text, stats,
          isRetweet: !!ctx.rt, isQuote: !!ctx.quote, pinned: !!ctx.pinned,
          dateTrack: !ctx.rt && !ctx.quote && !ctx.pinned && !!dateMs,
          index: myIndex,
          width: Number(oi.width) || 0, height: Number(oi.height) || 0,
          fromApi: true,
        });
      }
    }

    function walk(node, ctx, depth) {
      if (!node || typeof node !== "object" || depth > MAX_DEPTH) return;
      if (Array.isArray(node)) { for (const v of node) walk(v, ctx, depth + 1); return; }

      let c = ctx;
      if (node.type === "TimelinePinEntry" && !c.pinned) c = { ...c, pinned: true };
      if (node.legacy && typeof node.legacy === "object") onTweet(node, c);

      for (const k of Object.keys(node)) {
        const v = node[k];
        if (!v || typeof v !== "object") continue;
        let cc = c;
        if (k === "retweeted_status_result" && !cc.rt) cc = { ...cc, rt: true };
        else if (k === "quoted_status_result" && !cc.quote) cc = { ...cc, quote: true };
        walk(v, cc, depth + 1);
      }
    }

    walk(json, {}, 0);
    return out;
  }

  const api = { extractMediaFromGraphQL, toOrigUrl };
  if (typeof module !== "undefined" && module.exports) module.exports = api;

  // ---------- 以下只在浏览器页面里执行 ----------
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const FLAG = Symbol.for("xidl.hooked");
  if (root[FLAG]) return;
  try { Object.defineProperty(root, FLAG, { value: true }); } catch (e) { return; }

  const GQL_RE = /\/i\/api\/graphql\//;
  const BUF_CAP = 3000;
  const diag = { gql: 0, withMedia: 0, parsed: 0 };   // 自检用：捕获到的接口响应数 / 其中带图的 / 成功提取出的图片数
  let ready = false;            // content.js 就绪后才实时投递；之前的先缓存，避免 document_idle 之前的首屏数据丢失
  let buffer = [];

  function deliver(items) {
    if (!items.length) return;
    if (!ready) {
      buffer.push(...items);
      if (buffer.length > BUF_CAP) buffer = buffer.slice(buffer.length - BUF_CAP);
      return;
    }
    window.postMessage({ __xidl: "media", items }, window.location.origin);
  }

  function handleText(text) {
    // 先做廉价的子串判断，避免对无关响应做 JSON.parse
    if (!text || text.indexOf('"media_url_https"') === -1) return;   // 视频/GIF 的条目同样带 media_url_https（封面图）
    diag.withMedia++;
    try {
      const items = extractMediaFromGraphQL(JSON.parse(text));
      diag.parsed += items.length;
      deliver(items);
    } catch (e) { /* 忽略 */ }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source === window && ev.data && ev.data.__xidl === "ping") {
      window.postMessage({ __xidl: "pong", diag: { ...diag } }, window.location.origin);
      return;
    }
    if (ev.source !== window || !ev.data || ev.data.__xidl !== "ready") return;
    ready = true;
    const items = buffer; buffer = [];
    if (items.length) window.postMessage({ __xidl: "media", items }, window.location.origin);
  });

  // fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function () {
      const p = origFetch.apply(this, arguments);
      try {
        const a0 = arguments[0];
        const url = typeof a0 === "string" ? a0 : (a0 && a0.url) || "";
        if (GQL_RE.test(url)) {
          diag.gql++;
          p.then((res) => { try { return res.clone().text().then(handleText); } catch (e) { /* ignore */ } }).catch(() => {});
        }
      } catch (e) { /* ignore */ }
      return p;
    };
  }

  // XMLHttpRequest（X 目前主要用 fetch，这里兜底）
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try { this.__xidlUrl = String(url || ""); } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      try {
        if (GQL_RE.test(this.__xidlUrl || "")) {
          diag.gql++;
          this.addEventListener("load", () => {
            try { if (this.responseType === "" || this.responseType === "text") handleText(this.responseText); } catch (e) { /* ignore */ }
          });
        }
      } catch (e) { /* ignore */ }
      return origSend.apply(this, arguments);
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
