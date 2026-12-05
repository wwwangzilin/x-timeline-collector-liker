/* 纯函数库：URL 规范化、过滤、命名、路径、尺寸。
   浏览器里挂到 globalThis.XIDL；Node 里可 require 做单元测试。 */
(function (root) {
  "use strict";

  // 只关心 /media/<id>，支持 /media/GXabc?format=jpg&name=small 与 /media/GXabc.jpg
  const MEDIA_PATH_RE = /^\/media\/([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9]{2,4}))?$/;

  /** 缩略图地址 → 原图地址。非推文图片（头像/emoji/视频帧）返回 null。 */
  function toOrig(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    let u;
    try { u = new URL(rawUrl, "https://x.com/"); } catch { return null; }
    if (u.hostname !== "pbs.twimg.com") return null;

    const m = MEDIA_PATH_RE.exec(u.pathname);
    if (!m) return null; // /profile_images/、/emoji/、/ext_tw_video_thumb/ 在此排除

    const mediaId = m[1];
    let format = (u.searchParams.get("format") || m[2] || "jpg").toLowerCase();
    if (format === "jpeg") format = "jpg";

    return {
      mediaId,
      format,
      url: `https://pbs.twimg.com/media/${mediaId}?format=${format}&name=orig`,
      smallUrl: `https://pbs.twimg.com/media/${mediaId}?format=${format}&name=small`,
      key: `${mediaId}.${format}`,
    };
  }

  /** 从 srcset 里挑分辨率最高的一张；无描述符时用 URL 长度兜底。 */
  function pickLargestFromSrcset(srcset, fallback) {
    let best = fallback || "";
    let bestW = -1;
    if (srcset) {
      for (const part of String(srcset).split(",")) {
        const bits = part.trim().split(/\s+/);
        const url = bits[0];
        if (!url) continue;
        const d = bits[1] || "";
        let w;
        if (/^\d+w$/.test(d)) w = parseInt(d, 10);
        else if (/^\d+(\.\d+)?x$/.test(d)) w = parseFloat(d) * 1000;
        else w = url.length;
        if (w > bestW) { bestW = w; best = url; }
      }
    }
    return best;
  }

  function pad2(n) { return String(n).padStart(2, "0"); }

  function dateParts(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return null;
    return {
      yyyy: String(d.getFullYear()),
      mm: pad2(d.getMonth() + 1),
      dd: pad2(d.getDate()),
      hh: pad2(d.getHours()),
      mi: pad2(d.getMinutes()),
      ss: pad2(d.getSeconds()),
    };
  }

  /** 清掉路径/文件名里的非法字符。 */
  function sanitizeSegment(value, fallback) {
    let t = String(value == null ? "" : value)
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+$/, "");
    if (t.length > 80) t = t.slice(0, 80).trim();
    return t || fallback || "unknown";
  }

  function humanBytes(n) {
    const v0 = Number(n);
    if (!Number.isFinite(v0) || v0 <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = v0, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(Math.round(v)) : v.toFixed(v < 10 ? 1 : 0)) + " " + units[i];
  }

  /** "a, b @c；d" → Set{ a,b,c,d } */
  function parseUserList(input) {
    const set = new Set();
    String(input || "")
      .split(/[\s,，;；]+/)
      .forEach((s) => {
        const t = s.trim().replace(/^@+/, "").toLowerCase();
        if (t) set.add(t);
      });
    return set;
  }

  const DEFAULT_TEMPLATE = "{tweetId}_{mediaId}";
  const TEMPLATE_TOKENS = ["user", "tweetId", "mediaId", "date", "time", "index", "ext"];

  function buildFilename(item, settings) {
    const s = settings || {};
    const dp = item.dateMs ? dateParts(item.dateMs) : null;
    const map = {
      user: sanitizeSegment(item.screenName, "unknown"),
      tweetId: sanitizeSegment(item.tweetId, "unknown"),
      mediaId: sanitizeSegment(item.mediaId, "media"),
      date: dp ? `${dp.yyyy}-${dp.mm}-${dp.dd}` : "",
      time: dp ? `${dp.hh}${dp.mi}${dp.ss}` : "",
      index: String(Number(item.index || 0) + 1),
      ext: item.format || "jpg",
    };
    let tpl = String(s.filenameTemplate || DEFAULT_TEMPLATE);
    let name = tpl.replace(/\{(\w+)\}/g, (whole, k) => (k in map ? map[k] : whole));
    name = sanitizeSegment(name, `${map.tweetId}_${map.mediaId}`);
    return name + "." + (item.format || "jpg");
  }

  /** 完整保存路径（相对下载目录）。 */
  function buildPath(item, settings) {
    const s = settings || {};
    const parts = [sanitizeSegment(s.rootFolder || "X图片", "X图片")];
    parts.push(sanitizeSegment(item.screenName, "unknown"));
    if (s.archiveByMonth) {
      const dp = item.dateMs ? dateParts(item.dateMs) : dateParts(Date.now());
      if (dp) parts.push(`${dp.yyyy}-${dp.mm}`);
    }
    parts.push(buildFilename(item, s));
    return parts.join("/");
  }

  /** 过滤规则。返回 {ok, reason}。 */
  function passesFilters(item, settings) {
    const s = settings || {};
    const user = String(item.screenName || "").toLowerCase();

    const block = s.userBlockSet || parseUserList(s.userBlock);
    if (block.size && block.has(user)) return { ok: false, reason: "user-blocked" };
    const allow = s.userAllowSet || parseUserList(s.userAllow);
    if (allow.size && !allow.has(user)) return { ok: false, reason: "user-not-allowed" };

    if (s.skipRetweets && item.isRetweet) return { ok: false, reason: "retweet" };

    const minD = Number(s.minDimension || 0);
    if (minD > 0) {
      const w = Number(item.width || 0), h = Number(item.height || 0);
      // 尺寸未知（图片还没加载完）时不拦，交给后续 load 事件再判
      if (w > 0 && h > 0 && (w < minD || h < minD)) return { ok: false, reason: "too-small" };
    }

    const maxAge = Number(s.maxAgeDays || 0);
    if (maxAge > 0 && item.dateMs) {
      if (Date.now() - item.dateMs > maxAge * 86400000) return { ok: false, reason: "too-old" };
    }
    return { ok: true };
  }

  /** 单推文张数上限。limit<=0 表示不限。 */
  function perTweetLimitReached(count, settings) {
    const max = Number((settings || {}).maxPerTweet || 0);
    return max > 0 && count >= max;
  }

  const api = {
    toOrig, pickLargestFromSrcset, sanitizeSegment, humanBytes, parseUserList,
    dateParts, buildFilename, buildPath, passesFilters, perTweetLimitReached,
    DEFAULT_TEMPLATE, TEMPLATE_TOKENS,
  };

  root.XIDL = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
