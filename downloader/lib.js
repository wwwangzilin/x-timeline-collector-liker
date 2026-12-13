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

  const VIDEO_PATH_RE = /^\/(?:ext_tw_video|amplify_video|tweet_video)\/.+\.mp4$/i;

  /** 视频/GIF 的 mp4 地址校验：只认 video.twimg.com 上的 mp4；key 用媒体 ID（取不到就用路径里的文件名）。 */
  function toVideo(rawUrl, mediaIdHint) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    let u;
    try { u = new URL(rawUrl); } catch { return null; }
    if (u.protocol !== "https:" || u.hostname !== "video.twimg.com") return null;
    if (!VIDEO_PATH_RE.test(u.pathname)) return null;
    const base = u.pathname.split("/").pop().replace(/\.mp4$/i, "");
    const id = /^\d{1,25}$/.test(String(mediaIdHint || "")) ? String(mediaIdHint) : base;
    const safe = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
    if (!safe) return null;
    return { mediaId: safe, format: "mp4", url: u.href, key: `${safe}.mp4` };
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
  /** folderMode: "user" 根/用户名/文件（默认）；"flat" 根/文件（全放一起）；
      "month" 根/用户名/年-月/文件。archiveByMonth=true 等价于 month（老配置兼容）。 */
  function buildPath(item, settings) {
    const s = settings || {};
    const root = sanitizeSegment(s.rootFolder || "X图片", "X图片");
    let mode = s.folderMode || (s.archiveByMonth ? "month" : "user");
    if (!["user", "flat", "month"].includes(mode)) mode = "user";

    const parts = [root];
    if (mode === "user" || mode === "month") parts.push(sanitizeSegment(item.screenName, "unknown"));
    if (mode === "month") {
      const dp = item.dateMs ? dateParts(item.dateMs) : dateParts(Date.now());
      if (dp) parts.push(`${dp.yyyy}-${dp.mm}`);
    }
    parts.push(buildFilename(item, s));
    return parts.join("/");
  }

  // ---------- 限速 / 运行时段 ----------
  /** 每分钟最多 N 张的滑动窗口。cap<=0 表示不限。 */
  function makeRateLimiter(perMinute) {
    const cap = Math.max(0, Number(perMinute) || 0);
    let stamps = [];
    return {
      allow(now = Date.now()) {
        if (cap <= 0) return true;
        stamps = stamps.filter((t) => now - t < 60000);
        if (stamps.length >= cap) return false;
        stamps.push(now);
        return true;
      },
      /** 距下一张可用还需多久 ms（0=现在就行） */
      waitMs(now = Date.now()) {
        if (cap <= 0 || stamps.length < cap) return 0;
        return Math.max(0, Math.min(...stamps) + 60000 - now);
      },
      get cap() { return cap; },
    };
  }

  /** "9-23" / "0-6,22-24" / ""（空=全天）。左闭右开，支持跨夜 22-6。 */
  function inActiveHours(spec, date = new Date()) {
    const str = String(spec || "").replace(/\s/g, "");
    if (!str) return true;
    const h = date.getHours();
    for (const part of str.split(",")) {
      const m = /^(\d{1,2})-(\d{1,2})$/.exec(part);
      if (!m) continue;
      const a = Number(m[1]) % 24, b = Number(m[2]) % 24;
      if (a <= b ? (h >= a && h < b) : (h >= a || h < b)) return true;
    }
    return false;
  }


  /** 宽或高任一低于 minDimension 即视为过小；尺寸未知(<=0)不判。 */
  function isTooSmall(w, h, minDimension) {
    const minD = Number(minDimension || 0);
    const W = Number(w || 0), H = Number(h || 0);
    return minD > 0 && W > 0 && H > 0 && (W < minD || H < minD);
  }

  /** 从图片文件头部字节解析尺寸（JPEG/PNG/GIF/WebP）。数据不够返回 null。 */
  function parseImageSize(b) {
    if (!b || b.length < 10) return null;
    const be16 = (i) => (b[i] << 8) | b[i + 1];
    const le16 = (i) => b[i] | (b[i + 1] << 8);

    // PNG
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      if (b.length < 24) return null;
      const w = ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0;
      const h = ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0;
      return w && h ? { width: w, height: h } : null;
    }
    // GIF
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { width: le16(6), height: le16(8) };
    }
    // JPEG
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        let marker = b[i + 1];
        while (marker === 0xff && i + 2 < b.length) { i++; marker = b[i + 1]; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSOF) {
          const h = be16(i + 5), w = be16(i + 7);
          return w && h ? { width: w, height: h } : null;
        }
        i += 2 + be16(i + 2);
      }
      return null; // 还没读到 SOF，需要更多数据
    }
    // WebP: "RIFF"....."WEBP"
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
      if (b.length < 30) return null;
      const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (tag === "VP8 ") {
        return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
      }
      if (tag === "VP8L") {
        const w = 1 + (b[21] | ((b[22] & 0x3f) << 8));
        const h = 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10));
        return { width: w, height: h };
      }
      if (tag === "VP8X") {
        const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
        const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
        return { width: w, height: h };
      }
    }
    return null;
  }

  /** 把 chrome.downloads 的错误码翻成人话 + 处理建议。 */
  function describeFailure(reason) {
    const r = String(reason || "").toUpperCase();
    if (/FORBIDDEN|UNAUTHORIZED/.test(r)) return { code: "forbidden", label: "被拒绝(403)", hint: "可能被限流或需要登录，稍后再试" };
    if (/BAD_CONTENT|NOT_FOUND|UNREACHABLE/.test(r)) return { code: "gone", label: "链接失效", hint: "推文或图片可能已被删除" };
    if (/CERT/.test(r)) return { code: "cert", label: "证书问题", hint: "检查系统时间或网络代理" };
    if (/NETWORK|TIMEOUT|DISCONNECT|SERVER_FAILED|CONTENT_LENGTH|NO_RANGE/.test(r)) return { code: "network", label: "网络问题", hint: "网络不稳或服务器繁忙，稍后重试" };
    if (/FILE_NAME|INVALID FILENAME|TOO_LONG/.test(r)) return { code: "filename", label: "文件名无效", hint: "检查保存目录和文件名模板里的特殊字符" };
    if (/FILE_|VIRUS|BLOCKED|SECURITY/.test(r)) return { code: "disk", label: "磁盘/文件问题", hint: "检查磁盘空间和保存目录权限" };
    if (/CANCEL|SHUTDOWN/.test(r)) return { code: "canceled", label: "已取消", hint: "" };
    return { code: "other", label: "其他", hint: "" };
  }

  /** 失败列表按原因归类：[{code,label,hint,count}]，数量多的在前。 */
  function summarizeFailures(list) {
    const m = new Map();
    for (const f of list || []) {
      const d = describeFailure(f && f.reason);
      const e = m.get(d.code) || { ...d, count: 0 };
      e.count++; m.set(d.code, e);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }

  /** 关键词列表：换行 / 逗号 / 顿号分隔，转小写，去空去重，最多 50 个。 */
  function parseKeywordList(str) {
    const out = [];
    for (const part of String(str || "").split(/[\n,，、;；]+/)) {
      const k = part.trim().toLowerCase();
      if (k && !out.includes(k)) out.push(k);
      if (out.length >= 50) break;
    }
    return out;
  }

  /** 形状：tall = 高/宽 > 2.5（长图）；landscape = 宽/高 > 1.15；portrait = 高/宽 > 1.15；其余 square。 */
  function shapeOf(w, h) {
    w = Number(w); h = Number(h);
    if (!(w > 0 && h > 0)) return null;
    if (h / w > 2.5) return "tall";
    if (w / h > 1.15) return "landscape";
    if (h / w > 1.15) return "portrait";
    return "square";
  }

  /** dHash：输入 9×8 灰度（72 个数，行优先），每行相邻像素比较得 8×8=64 位。返回 [hi, lo]（两个 uint32）。 */
  function dHashFromGray(g) {
    let hi = 0, lo = 0, bit = 0;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const v = g[y * 9 + x] > g[y * 9 + x + 1] ? 1 : 0;
        if (bit < 32) hi = ((hi << 1) | v) >>> 0; else lo = ((lo << 1) | v) >>> 0;
        bit++;
      }
    }
    return [hi, lo];
  }

  function popcount32(n) {
    n = n - ((n >>> 1) & 0x55555555);
    n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
    return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  function hamming(a, b) { return popcount32((a[0] ^ b[0]) >>> 0) + popcount32((a[1] ^ b[1]) >>> 0); }

  /** 过滤规则。返回 {ok, reason}。 */
  function passesFilters(item, settings) {
    const s = settings || {};
    const user = String(item.screenName || "").toLowerCase();

    const block = s.userBlockSet || parseUserList(s.userBlock);
    if (block.size && block.has(user)) return { ok: false, reason: "user-blocked" };
    const allow = s.userAllowSet || parseUserList(s.userAllow);
    if (allow.size && !allow.has(user)) return { ok: false, reason: "user-not-allowed" };

    if (s.skipRetweets && item.isRetweet) return { ok: false, reason: "retweet" };

    // 尺寸只信"原图探测"得到的值（dimsTrusted）；时间流里的 <img> 是缩略图，
    // naturalWidth 只有 ~680，拿来比会把大图误杀。
    const minD = Number(s.minDimension || 0);
    if (minD > 0 && item.dimsTrusted && isTooSmall(item.width, item.height, minD)) {
      return { ok: false, reason: "too-small" };
    }

    // 互动量：只对接口数据生效（DOM 里没有准确数字）；字段为 null 表示未知，放行
    const st = item.stats;
    if (st && typeof st === "object") {
      if (Number(s.minLikes) > 0 && st.likes != null && st.likes < Number(s.minLikes)) return { ok: false, reason: "low-likes" };
      if (Number(s.minRetweets) > 0 && st.retweets != null && st.retweets < Number(s.minRetweets)) return { ok: false, reason: "low-retweets" };
      if (Number(s.minViews) > 0 && st.views != null && st.views < Number(s.minViews)) return { ok: false, reason: "low-views" };
    }

    // 关键词：包含（任一命中才收）/ 排除（任一命中就跳过），不区分大小写，#标签就是普通子串
    const text = String(item.text || "").toLowerCase();
    const exc = s.excludeSet || parseKeywordList(s.excludeKeywords);
    for (const k of exc) if (text.includes(k)) return { ok: false, reason: "keyword-excluded" };
    const inc = s.includeSet || parseKeywordList(s.includeKeywords);
    if (inc.length && !inc.some((k) => text.includes(k))) return { ok: false, reason: "keyword-missing" };

    // 形状：同样只信探测/接口给的尺寸
    if (item.dimsTrusted && s.shapeMode && s.shapeMode !== "all") {
      const shape = shapeOf(item.width, item.height);
      if (shape) {
        const m = s.shapeMode;
        if (m === "no-tall" ? shape === "tall" : m !== shape) return { ok: false, reason: "shape" };
      }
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


  // ---------- 设置校验（导入配置用）----------
  // 白名单 + 类型 + 范围。不在表里的键（包括 enabled）一律忽略。
  const SETTINGS_SCHEMA = {
    concurrency:    { t: "int", min: 1, max: 8 },
    serialMode:     { t: "bool" },   // 串行：一次只下一张（并发=1）
    unlimitedConcurrency: { t: "bool" },  // 不限并发：队列里的图同时开下（内部上限 32 防雪崩）
    maxRetries:     { t: "int", min: 0, max: 10 },
    retryDelayMs:   { t: "int", min: 100, max: 60000 },
    failBreaker:    { t: "int", min: 0, max: 100 },
    minDimension:   { t: "int", min: 0, max: 20000 },
    maxAgeDays:     { t: "int", min: 0, max: 36500 },
    maxPerTweet:    { t: "int", min: 0, max: 100 },
    archiveStopKnown: { t: "int", min: 0, max: 1000 },
    useApi:         { t: "bool" },
    downloadVideos: { t: "bool" },
    saveSidecar:    { t: "bool" },
    silentUi:       { t: "bool" },
    minLikes:       { t: "int", min: 0, max: 1000000000 },
    minRetweets:    { t: "int", min: 0, max: 1000000000 },
    minViews:       { t: "int", min: 0, max: 1000000000 },
    includeKeywords: { t: "str" },
    excludeKeywords: { t: "str" },
    shapeMode:      { t: "enum", values: ["all", "landscape", "portrait", "square", "no-tall"] },
    dedupeSimilar:  { t: "bool" },
    similarDistance: { t: "int", min: 0, max: 16 },
    shareAuthorLists: { t: "bool" },
    archiveByMonth: { t: "bool" },
    folderMode:     { t: "enum", values: ["user", "flat", "month"] },
    ratePerMinute:  { t: "int", min: 0, max: 600 },
    activeHours:    { t: "str" },
    skipRetweets:   { t: "bool" },
    notifyOnFinish: { t: "bool" },
    rootFolder:     { t: "str" },
    filenameTemplate: { t: "str" },
    userBlock:      { t: "str" },
    userAllow:      { t: "str" },
  };

  /** 返回 { patch, applied:[键], ignored:[键] }。接受扁平对象或 { settings: {...} } 包装。 */
  function sanitizeSettings(raw) {
    const patch = {}, applied = [], ignored = [];
    let src = raw;
    if (src && typeof src === "object" && !Array.isArray(src) && src.settings && typeof src.settings === "object") src = src.settings;
    if (!src || typeof src !== "object" || Array.isArray(src)) return { patch, applied, ignored: [] };

    for (const key of Object.keys(src)) {
      const rule = Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key) ? SETTINGS_SCHEMA[key] : null;
      const v = src[key];
      let ok = false, out;
      if (rule) {
        if (rule.t === "bool" && typeof v === "boolean") { ok = true; out = v; }
        else if (rule.t === "int" && typeof v === "number" && Number.isFinite(v)) {
          ok = true; out = Math.min(rule.max, Math.max(rule.min, Math.round(v)));
        } else if (rule.t === "enum" && typeof v === "string" && rule.values.includes(v)) {
          ok = true; out = v;
        } else if (rule.t === "str" && typeof v === "string") {
          ok = true; out = v.replace(/[\r\n]+/g, ",").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 500);
        }
      }
      if (ok) { patch[key] = out; applied.push(key); } else ignored.push(key);
    }
    return { patch, applied, ignored };
  }

  // ---------- 下载索引 CSV ----------
  const CSV_COLUMNS = ["file", "tweet_url", "screen_name", "tweet_id", "tweet_date", "index", "width", "height", "bytes", "text", "downloaded_at"];

  function csvCell(v) {
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
    let t = String(v == null ? "" : v);
    // CSV 公式注入防护：推文正文/用户名是不可信输入，在 Excel 里以 = + - @ 开头会被当公式执行
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }

  function iso(ms) {
    const d = new Date(Number(ms));
    return Number(ms) > 0 && Number.isFinite(d.getTime()) ? d.toISOString() : "";
  }

  /** records: [{ f,u,n,i,d,x,w,h,b,t,a }]（f=相对路径 n=作者 i=推文ID d=推文时间 x=序号 w/h=尺寸 b=字节 t=正文 a=下载时间）。带 BOM，Excel 直接开。 */
  function buildIndexCsv(records) {
    const rows = [CSV_COLUMNS.join(",")];
    for (const r of records || []) {
      const known = r.i && r.i !== "unknown" && r.n && r.n !== "unknown";
      rows.push([
        csvCell(r.f), csvCell(known ? `https://x.com/${r.n}/status/${r.i}` : ""), csvCell(r.n), csvCell(r.i),
        csvCell(iso(r.d)), csvCell(Number(r.x || 0) + 1), csvCell(Number(r.w || 0)), csvCell(Number(r.h || 0)),
        csvCell(Number(r.b || 0)), csvCell(r.t), csvCell(iso(r.a)),
      ].join(","));
    }
    return "\ufeff" + rows.join("\r\n") + "\r\n";
  }

  // ---------- 统计 ----------
  function dayKey(ms, tzOffsetMin) {
    const d = new Date(Number(ms) - tzOffsetMin * 60000);
    return d.toISOString().slice(0, 10);
  }
  /**
   * 汇总下载索引：总数/体积/作者数、作者榜、最近 N 天每天数量。
   * tzOffsetMin 与 Date#getTimezoneOffset 同义（东八区 = -480）。
   */
  function summarizeIndex(records, now, opts) {
    const o = opts || {};
    const days = o.days || 14, top = o.top || 10;
    const tz = Number.isFinite(o.tzOffsetMin) ? o.tzOffsetMin : 0;
    const authors = new Map();
    const perDay = new Map();
    let bytes = 0, total = 0, videos = 0;
    for (const r of records || []) {
      total++;
      const b = Number(r.b) || 0;
      bytes += b;
      if (/\.(mp4|mov|webm)$/i.test(String(r.f || ""))) videos++;
      const n = r.n && r.n !== "unknown" ? r.n : "(未知作者)";
      const a = authors.get(n) || { name: n, count: 0, bytes: 0 };
      a.count++; a.bytes += b;
      authors.set(n, a);
      if (Number(r.a) > 0) {
        const k = dayKey(r.a, tz);
        perDay.set(k, (perDay.get(k) || 0) + 1);
      }
    }
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const k = dayKey(Number(now) - i * 86400000, tz);
      series.push({ day: k, count: perDay.get(k) || 0 });
    }
    const topAuthors = [...authors.values()].sort((a, b) => b.count - a.count || b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, top);
    return { total, bytes, videos, authorCount: authors.size, topAuthors, perDay: series };
  }

  // ---------- 从浏览器下载记录恢复历史 ----------
  /** 已下载文件的来源 URL → 历史键（和下载队列用的 key 一致）；不是 X 媒体返回 null。 */
  function keyFromDownloadUrl(url) {
    const u = String(url || "");
    try {
      const a = toOrig(u);
      if (a && a.key) return a.key;
    } catch (e) { /* ignore */ }
    try {
      const v = toVideo(u);
      if (v && v.key) return v.key;
    } catch (e) { /* ignore */ }
    return null;
  }
  /** 从本机绝对路径还原相对下载根目录的路径和作者/推文ID（按默认命名「根目录/作者/推文ID_图片ID.ext」，best effort）。 */
  function parseIndexFromPath(absPath, rootFolder) {
    const segs = String(absPath || "").split(/[\\/]+/).filter(Boolean);
    const root = sanitizeSegment(rootFolder || "X图片", "X图片");
    let at = -1;
    for (let i = segs.length - 3; i >= 0; i--) if (segs[i] === root) { at = i; break; }
    if (at < 0) return null;
    const rel = segs.slice(at);
    const base = rel[rel.length - 1];
    const m = /^(\d{5,25})_/.exec(base);
    return { f: rel.join("/"), n: rel[1], i: m ? m[1] : "unknown" };
  }

  // ---------- 旁路元数据 + 离线画廊 ----------
  function buildSidecar(rec) {
    const known = rec.i && rec.i !== "unknown" && rec.n && rec.n !== "unknown";
    return JSON.stringify({
      file: rec.f,
      author: rec.n || "",
      tweetId: rec.i || "",
      tweetUrl: known ? `https://x.com/${rec.n}/status/${rec.i}` : "",
      tweetTime: iso(rec.d),
      index: Number(rec.x || 0) + 1,
      width: Number(rec.w || 0),
      height: Number(rec.h || 0),
      bytes: Number(rec.b || 0),
      text: rec.t || "",
      savedAt: iso(rec.a),
    }, null, 2);
  }
  function jsonForScript(v) {
    return JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  }
  /** 自包含 HTML 画廊：数据内嵌，图片用相对路径，必须保存在下载根目录（和「X图片」同级）。 */
  function buildGalleryHtml(records, opts) {
    const title = (opts && opts.title) || "X 图片画廊";
    const data = (records || []).map((r) => ({ f: r.f, n: r.n, i: r.i, d: r.d || 0, a: r.a || 0, t: r.t || "", w: r.w || 0, h: r.h || 0 }));
    const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#eef2f6;--fg:#16324a;--card:#fff;--ac:#163a5f}
@media(prefers-color-scheme:dark){:root{--bg:#0f1b27;--fg:#d6e4f0;--card:#182a3b;--ac:#7fb4e0}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
header{position:sticky;top:0;z-index:2;background:var(--ac);color:#fff;padding:10px 14px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
header h1{font-size:16px;margin:0 8px 0 0}header select,header input{padding:5px 8px;border-radius:6px;border:0;font:inherit}
#grid{columns:240px;column-gap:10px;padding:12px}
.c{break-inside:avoid;background:var(--card);border-radius:8px;margin:0 0 10px;overflow:hidden}
.c img,.c video{width:100%;display:block;background:#0002}
.m{padding:6px 9px;font-size:12px}.m a{color:var(--ac)}.m p{margin:2px 0 0;opacity:.75;max-height:3em;overflow:hidden}
#more{display:block;margin:6px auto 24px;padding:8px 22px;border:0;border-radius:8px;background:var(--ac);color:#fff;font:inherit;cursor:pointer}
#n{margin-left:auto;opacity:.85}
</style></head><body>
<header><h1>${esc(title)}</h1><select id="au"><option value="">全部作者</option></select><input id="q" placeholder="搜索推文文字"><select id="so"><option value="d">按推文时间</option><option value="a">按下载时间</option></select><span id="n"></span></header>
<div id="grid"></div><button id="more">加载更多</button>
<script>
var D=${jsonForScript(data)};
var PAGE=120,shown=0,cur=[];
var au=document.getElementById("au"),q=document.getElementById("q"),so=document.getElementById("so"),g=document.getElementById("grid"),more=document.getElementById("more"),nn=document.getElementById("n");
var cnt={};D.forEach(function(r){cnt[r.n]=(cnt[r.n]||0)+1});
Object.keys(cnt).sort(function(a,b){return cnt[b]-cnt[a]}).forEach(function(k){var o=document.createElement("option");o.value=k;o.textContent=k+" ("+cnt[k]+")";au.appendChild(o)});
function src(f){return f.split("/").map(encodeURIComponent).join("/")}
function card(r){
 var c=document.createElement("div");c.className="c";
 var v=/\\.(mp4|mov|webm)$/i.test(r.f),e=document.createElement(v?"video":"img");
 e.src=src(r.f);if(v){e.controls=true;e.preload="none"}else{e.loading="lazy";e.alt=""}
 c.appendChild(e);
 var m=document.createElement("div");m.className="m";
 if(r.i&&r.i!=="unknown"&&r.n&&r.n!=="unknown"){var a=document.createElement("a");a.href="https://x.com/"+r.n+"/status/"+r.i;a.target="_blank";a.rel="noopener";a.textContent="@"+r.n;m.appendChild(a)}else m.textContent=r.n||"";
 if(r.d){m.appendChild(document.createTextNode(" · "+new Date(r.d).toLocaleDateString()))}
 if(r.t){var p=document.createElement("p");p.textContent=r.t;m.appendChild(p)}
 c.appendChild(m);return c}
function apply(){
 var k=au.value,s=q.value.trim().toLowerCase(),key=so.value;
 cur=D.filter(function(r){return(!k||r.n===k)&&(!s||(r.t||"").toLowerCase().indexOf(s)>=0)}).sort(function(a,b){return(b[key]||0)-(a[key]||0)});
 g.textContent="";shown=0;next()}
function next(){cur.slice(shown,shown+PAGE).forEach(function(r){g.appendChild(card(r))});shown=Math.min(cur.length,shown+PAGE);more.style.display=shown<cur.length?"block":"none";nn.textContent=shown+" / "+cur.length}
au.onchange=q.oninput=so.onchange=apply;more.onclick=next;apply();
</script></body></html>`;
  }

  const ARCHIVE_RESERVED = new Set(["home", "explore", "search", "notifications", "messages", "i", "settings", "compose", "tos", "privacy"]);
  /**
   * 判断当前页面能不能整页归档，返回 { kind, label, byTweetDate }，不行返回 null。
   * byTweetDate=false 表示页面顺序不是推文发布时间（书签是按收藏时间），不能用「最多天数」停。
   */
  function archivePageKind(pathname, search) {
    const path = String(pathname || "");
    let m = /^\/([A-Za-z0-9_]+)(?:\/(?:media|with_replies))?\/?$/.exec(path);
    if (m && !ARCHIVE_RESERVED.has(m[1].toLowerCase())) {
      return { kind: "profile", label: "账号主页", byTweetDate: true, handle: m[1], media: /\/media\/?$/.test(path) };
    }
    if (/^\/i\/bookmarks\/?$/.test(path)) return { kind: "bookmarks", label: "书签", byTweetDate: false };
    if (/^\/i\/lists\/\d+\/?$/.test(path)) return { kind: "list", label: "列表", byTweetDate: true };
    if (/^\/search\/?$/.test(path)) {
      const q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
      if (!q.get("q")) return null;
      return { kind: "search", label: "搜索结果", byTweetDate: q.get("f") === "live" };
    }
    return null;
  }

  /** 批量归档：从一段文字里取出账号（支持换行/空格/逗号分隔、@名、x.com 链接），去重，最多 200 个。 */
  function parseHandles(text) {
    const out = [], seen = new Set();
    for (const raw of String(text || "").split(/[\s,，、;；]+/)) {
      let t = raw.trim();
      if (!t) continue;
      t = t.replace(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i, "").replace(/^@/, "");
      t = t.split(/[/?#]/)[0];
      if (!/^[A-Za-z0-9_]{1,15}$/.test(t)) continue;
      if (ARCHIVE_RESERVED.has(t.toLowerCase())) continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k); out.push(t);
      if (out.length >= 200) break;
    }
    return out;
  }

  const api = {
    parseHandles,
    archivePageKind, summarizeIndex, keyFromDownloadUrl, parseIndexFromPath, buildSidecar, buildGalleryHtml,
    toOrig, toVideo, describeFailure, summarizeFailures, parseKeywordList, shapeOf, dHashFromGray, hamming, pickLargestFromSrcset, sanitizeSegment, humanBytes, parseUserList,
    dateParts, buildFilename, buildPath, passesFilters, perTweetLimitReached,
    isTooSmall, parseImageSize, sanitizeSettings, buildIndexCsv, csvCell,
    makeRateLimiter, inActiveHours, FOLDER_MODES: ["user", "flat", "month"],
    SETTINGS_SCHEMA, CSV_COLUMNS,
    DEFAULT_TEMPLATE, TEMPLATE_TOKENS,
  };

  root.XIDL = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
