/* 纯函数单元测试：node test/lib.test.js */
const assert = require("assert");
const L = require("../../downloader/lib.js");

let n = 0;
function t(name, fn) {
  try { fn(); n++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

// ---------- toOrig ----------
t("toOrig: 缩略图 → 原图", () => {
  const r = L.toOrig("https://pbs.twimg.com/media/GAbc-_1?format=jpg&name=small");
  assert.strictEqual(r.url, "https://pbs.twimg.com/media/GAbc-_1?format=jpg&name=orig");
  assert.strictEqual(r.key, "GAbc-_1.jpg");
});
t("toOrig: /media/ID.png 写法 与 jpeg→jpg", () => {
  assert.strictEqual(L.toOrig("https://pbs.twimg.com/media/Xy9.png").format, "png");
  assert.strictEqual(L.toOrig("https://pbs.twimg.com/media/Xy9?format=jpeg&name=900x900").format, "jpg");
});
t("toOrig: 头像/emoji/视频帧/其它域名 → null", () => {
  assert.strictEqual(L.toOrig("https://pbs.twimg.com/profile_images/1/a.jpg"), null);
  assert.strictEqual(L.toOrig("https://abs-0.twimg.com/emoji/v2/svg/1f600.svg"), null);
  assert.strictEqual(L.toOrig("https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg"), null);
  assert.strictEqual(L.toOrig("https://example.com/media/abc.jpg"), null);
  assert.strictEqual(L.toOrig(""), null);
});

// ---------- 命名 / 路径 ----------
t("buildFilename: 模板变量与非法字符", () => {
  const item = { screenName: "a/b", tweetId: "123", mediaId: "M1", format: "png", index: 1, dateMs: Date.UTC(2024, 0, 5, 12) };
  assert.strictEqual(L.buildFilename(item, {}), "123_M1.png");
  const name = L.buildFilename(item, { filenameTemplate: "{user}-{index}-{mediaId}" });
  assert.strictEqual(name, "ab-2-M1.png");
});
t("buildPath: 根目录 / 用户 / 按月", () => {
  const item = { screenName: "bob", tweetId: "1", mediaId: "M", format: "jpg", dateMs: new Date(2024, 0, 15).getTime() };
  assert.strictEqual(L.buildPath(item, {}), "X图片/bob/1_M.jpg");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", archiveByMonth: true }), "pics/bob/2024-01/1_M.jpg");
});

// ---------- 过滤 ----------
t("passesFilters: 黑白名单与转推", () => {
  assert.strictEqual(L.passesFilters({ screenName: "Spam" }, { userBlock: "@spam" }).reason, "user-blocked");
  assert.strictEqual(L.passesFilters({ screenName: "x" }, { userAllow: "a, b" }).reason, "user-not-allowed");
  assert.strictEqual(L.passesFilters({ screenName: "a" }, { userAllow: "a, b" }).ok, true);
  assert.strictEqual(L.passesFilters({ screenName: "a", isRetweet: true }, { skipRetweets: true }).reason, "retweet");
});
t("passesFilters: 缩略图尺寸(未探测)不参与最小尺寸判断", () => {
  // 回归：时间流里 <img> 只有 ~680px，曾导致 minDimension=1000 时全部被误杀
  assert.strictEqual(L.passesFilters({ screenName: "a", width: 680, height: 453 }, { minDimension: 1000 }).ok, true);
});
t("passesFilters: 探测过的原图尺寸才判最小尺寸", () => {
  const base = { screenName: "a", dimsTrusted: true };
  assert.strictEqual(L.passesFilters({ ...base, width: 800, height: 2000 }, { minDimension: 1000 }).reason, "too-small");
  assert.strictEqual(L.passesFilters({ ...base, width: 1200, height: 1000 }, { minDimension: 1000 }).ok, true);
});
t("passesFilters: 最大天数", () => {
  const old = Date.now() - 40 * 86400000;
  assert.strictEqual(L.passesFilters({ screenName: "a", dateMs: old }, { maxAgeDays: 30 }).reason, "too-old");
  assert.strictEqual(L.passesFilters({ screenName: "a", dateMs: 0 }, { maxAgeDays: 30 }).ok, true);
});
t("isTooSmall / perTweetLimitReached", () => {
  assert.strictEqual(L.isTooSmall(0, 0, 500), false);
  assert.strictEqual(L.isTooSmall(499, 2000, 500), true);
  assert.strictEqual(L.perTweetLimitReached(2, { maxPerTweet: 2 }), true);
  assert.strictEqual(L.perTweetLimitReached(5, { maxPerTweet: 0 }), false);
});

// ---------- parseImageSize ----------
const u8 = (...a) => Uint8Array.from(a);
const cat = (...parts) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const be16 = (v) => [(v >> 8) & 255, v & 255];
const le16 = (v) => [v & 255, (v >> 8) & 255];
const le24 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255];

t("parseImageSize: PNG", () => {
  const b = cat(u8(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52),
    u8(0, 0, 0x03, 0x84, 0, 0, 0x01, 0x2c)); // 900 x 300
  assert.deepStrictEqual({ ...L.parseImageSize(b) }, { width: 900, height: 300 });
});
t("parseImageSize: GIF", () => {
  const b = cat(u8(0x47, 0x49, 0x46, 0x38, 0x39, 0x61), le16(120), le16(90), u8(0, 0));
  assert.deepStrictEqual({ ...L.parseImageSize(b) }, { width: 120, height: 90 });
});
t("parseImageSize: JPEG（SOF 前有 APP 段），截断时返回 null", () => {
  const app = cat(u8(0xff, 0xe1), be16(2 + 40), new Uint8Array(40));
  const sof = cat(u8(0xff, 0xc2), be16(17), u8(8), be16(1365), be16(2048), u8(3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1));
  const full = cat(u8(0xff, 0xd8), app, sof, new Uint8Array(20));
  assert.deepStrictEqual({ ...L.parseImageSize(full) }, { width: 2048, height: 1365 });
  assert.strictEqual(L.parseImageSize(full.subarray(0, 30)), null); // 还没读到 SOF
});
t("parseImageSize: WebP VP8X", () => {
  const b = cat(u8(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0),
    le24(999), le24(699), new Uint8Array(4));
  assert.deepStrictEqual({ ...L.parseImageSize(b) }, { width: 1000, height: 700 });
});
t("parseImageSize: 垃圾数据 / 太短 → null", () => {
  assert.strictEqual(L.parseImageSize(u8(1, 2, 3)), null);
  assert.strictEqual(L.parseImageSize(new Uint8Array(64)), null);
  assert.strictEqual(L.parseImageSize(null), null);
});

// ---------- sanitizeSettings ----------
t("sanitizeSettings: 只收白名单键，限制范围，拒绝错误类型", () => {
  const r = L.sanitizeSettings({
    concurrency: 99, maxRetries: -3, retryDelayMs: 1500.4, minDimension: "1000", useApi: false,
    rootFolder: "  pics\u0000  ", enabled: false, __proto__: { evil: 1 }, constructor: "x", unknownKey: 1, userBlock: 123,
  });
  assert.strictEqual(r.patch.concurrency, 8);   // 上限从 5 提到 8
  assert.strictEqual(r.patch.maxRetries, 0);
  assert.strictEqual(r.patch.retryDelayMs, 1500);
  assert.strictEqual(r.patch.useApi, false);
  assert.strictEqual(r.patch.rootFolder, "pics");
  assert.ok(!("minDimension" in r.patch) && !("enabled" in r.patch) && !("userBlock" in r.patch));
  assert.ok(r.ignored.includes("minDimension") && r.ignored.includes("enabled") && r.ignored.includes("unknownKey"));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(r.patch, "constructor"), false);
});
t("sanitizeSettings: 支持 {settings:{...}} 包装；垃圾输入返回空", () => {
  assert.strictEqual(L.sanitizeSettings({ app: "x", settings: { concurrency: 3 } }).patch.concurrency, 3);
  for (const bad of [null, undefined, 1, "x", [], [1, 2]]) assert.deepStrictEqual(L.sanitizeSettings(bad).applied, []);
  assert.strictEqual(L.sanitizeSettings({ rootFolder: "x".repeat(900) }).patch.rootFolder.length, 500);
});

// ---------- 索引 CSV ----------
t("buildIndexCsv: 表头、BOM、推文链接、引号转义", () => {
  const csv = L.buildIndexCsv([{ f: "X图片/a/1_M.jpg", n: "a", i: "1", d: Date.UTC(2024, 0, 2), x: 1, w: 100, h: 200, b: 999, t: 'say "hi", ok\nline2', a: Date.UTC(2024, 0, 3) }]);
  assert.strictEqual(csv.charCodeAt(0), 0xfeff);
  const lines = csv.slice(1).split("\r\n");
  assert.strictEqual(lines[0], L.CSV_COLUMNS.join(","));
  assert.ok(lines[1].startsWith("X图片/a/1_M.jpg,https://x.com/a/status/1,a,1,2024-01-02T00:00:00.000Z,2,100,200,999,"));
  assert.ok(csv.includes('"say ""hi"", ok\nline2"'));
});
t("buildIndexCsv: 公式注入防护（= + - @）与未知出处", () => {
  const csv = L.buildIndexCsv([{ f: "p", n: "unknown", i: "unknown", t: '=HYPERLINK("http://evil","x")' }, { f: "q", n: "u", i: "2", t: "@SUM(1)" }, { f: "r", n: "u", i: "3", t: "-1+1" }]);
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"",""x"")"'));
  assert.ok(csv.includes("'@SUM(1)"));
  assert.ok(csv.includes("'-1+1"));
  const first = csv.split("\r\n")[1].split(",");
  assert.strictEqual(first[1], "");     // 出处未知时不拼假链接
});

t("toVideo: 只认 video.twimg.com 的 https mp4；key 用媒体 ID，坏 ID 回退到文件名并清洗", () => {
  const ok = L.toVideo("https://video.twimg.com/ext_tw_video/7001/pu/vid/1280x720/hi.mp4?tag=12", "7001");
  assert.strictEqual(ok.key, "7001.mp4"); assert.strictEqual(ok.format, "mp4");
  assert.strictEqual(L.toVideo("https://video.twimg.com/tweet_video/GabC-1_x.mp4", "").key, "GabC-1_x.mp4");
  assert.strictEqual(L.toVideo("https://video.twimg.com/amplify_video/1/vid/a.mp4", "../../evil").key, "a.mp4");
  assert.strictEqual(L.toVideo("http://video.twimg.com/tweet_video/G.mp4"), null);
  assert.strictEqual(L.toVideo("https://evil.com/tweet_video/G.mp4"), null);
  assert.strictEqual(L.toVideo("https://video.twimg.com.evil.com/tweet_video/G.mp4"), null);
  assert.strictEqual(L.toVideo("https://video.twimg.com/ext_tw_video/1/pl/a.m3u8"), null);
  assert.strictEqual(L.sanitizeSettings({ downloadVideos: true }).patch.downloadVideos, true);
  assert.strictEqual(L.sanitizeSettings({ downloadVideos: "yes" }).applied.length, 0);
});

t("自动筛选：互动量只看已知字段（null 放行）、关键词包含/排除、形状", () => {
  const base = { screenName: "u", text: "Sunset #摄影 beach", dimsTrusted: true, width: 1600, height: 900 };
  const ok = (extra, s) => L.passesFilters({ ...base, ...extra }, s);
  assert.strictEqual(ok({ stats: { likes: 5, retweets: 0, views: null } }, { minLikes: 10 }).reason, "low-likes");
  assert.ok(ok({ stats: { likes: 50, retweets: 0, views: null } }, { minLikes: 10, minViews: 1000 }).ok);   // views 未知 → 放行
  assert.ok(ok({}, { minLikes: 10 }).ok);                                                                   // DOM 条目没有 stats → 放行
  assert.strictEqual(ok({ stats: { likes: 50, retweets: 1, views: 10 } }, { minRetweets: 5 }).reason, "low-retweets");
  assert.strictEqual(ok({ stats: { likes: 50, retweets: 9, views: 10 } }, { minViews: 100 }).reason, "low-views");
  assert.ok(ok({}, { includeKeywords: "#摄影, portrait" }).ok);
  assert.strictEqual(ok({}, { includeKeywords: "portrait" }).reason, "keyword-missing");
  assert.strictEqual(ok({ text: "" }, { includeKeywords: "x" }).reason, "keyword-missing");
  assert.strictEqual(ok({}, { excludeKeywords: "广告\nBEACH" }).reason, "keyword-excluded");     // 不区分大小写、换行分隔
  assert.deepStrictEqual(L.parseKeywordList(" A, b，a\n\n、c ;d "), ["a", "b", "c", "d"]);
  assert.strictEqual(L.shapeOf(1600, 900), "landscape");
  assert.strictEqual(L.shapeOf(900, 1600), "portrait");
  assert.strictEqual(L.shapeOf(1000, 1050), "square");
  assert.strictEqual(L.shapeOf(500, 1500), "tall");
  assert.strictEqual(L.shapeOf(0, 10), null);
  assert.ok(ok({}, { shapeMode: "landscape" }).ok);
  assert.strictEqual(ok({}, { shapeMode: "portrait" }).reason, "shape");
  assert.strictEqual(ok({ width: 500, height: 1500 }, { shapeMode: "no-tall" }).reason, "shape");
  assert.ok(ok({ width: 900, height: 1600 }, { shapeMode: "no-tall" }).ok);
  assert.ok(ok({ dimsTrusted: false, width: 500, height: 1500 }, { shapeMode: "landscape" }).ok);        // 尺寸不可信 → 不按形状过滤
});

t("dHash：相同输入距离 0；小扰动距离小；不同图距离大；设置校验 enum 与换行", () => {
  const mk = (seed, noise = 0) => { const g = []; for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) g.push(((x * 17 + y * 29) * (seed + 1) * 7 + (x * y + seed) * 13) % 251 + (noise && (x + y) % 5 === 0 ? 1 : 0)); return g; };
  const a = L.dHashFromGray(mk(1)), a2 = L.dHashFromGray(mk(1, 1)), b = L.dHashFromGray(mk(2));
  assert.strictEqual(L.hamming(a, L.dHashFromGray(mk(1))), 0);
  assert.ok(L.hamming(a, a2) <= 4, "noise distance " + L.hamming(a, a2));
  assert.ok(L.hamming(a, b) > 8, "different distance " + L.hamming(a, b));
  assert.strictEqual(L.hamming([0xffffffff, 0], [0, 0]), 32);
  const r = L.sanitizeSettings({ shapeMode: "weird", similarDistance: 99, includeKeywords: "a\nb", minLikes: -5, dedupeSimilar: true });
  assert.ok(r.ignored.includes("shapeMode"));
  assert.strictEqual(r.patch.similarDistance, 16);
  assert.strictEqual(r.patch.includeKeywords, "a,b");
  assert.strictEqual(r.patch.minLikes, 0);
  assert.strictEqual(L.sanitizeSettings({ shapeMode: "no-tall" }).patch.shapeMode, "no-tall");
});

t("增量归档阈值：0..1000 取整并限幅，非数字被忽略", () => {
  assert.strictEqual(L.sanitizeSettings({ archiveStopKnown: 30.4 }).patch.archiveStopKnown, 30);
  assert.strictEqual(L.sanitizeSettings({ archiveStopKnown: 99999 }).patch.archiveStopKnown, 1000);
  assert.strictEqual(L.sanitizeSettings({ archiveStopKnown: -3 }).patch.archiveStopKnown, 0);
  assert.ok(L.sanitizeSettings({ archiveStopKnown: "30" }).ignored.includes("archiveStopKnown"));
});

t("describeFailure / summarizeFailures：常见错误码归类", () => {
  assert.strictEqual(L.describeFailure("SERVER_FORBIDDEN").code, "forbidden");
  assert.strictEqual(L.describeFailure("SERVER_BAD_CONTENT").code, "gone");
  assert.strictEqual(L.describeFailure("NETWORK_TIMEOUT").code, "network");
  assert.strictEqual(L.describeFailure("Invalid filename").code, "filename");
  assert.strictEqual(L.describeFailure("FILE_NO_SPACE").code, "disk");
  assert.strictEqual(L.describeFailure("FILE_NAME_TOO_LONG").code, "filename");
  assert.strictEqual(L.describeFailure("").code, "other");
  const s = L.summarizeFailures([{ reason: "NETWORK_FAILED" }, { reason: "SERVER_FORBIDDEN" }, { reason: "SERVER_FORBIDDEN" }]);
  assert.deepStrictEqual(s.map((x) => x.count), [2, 1]);
});

// ---------- 归档页面 / 统计 / 历史恢复 / 画廊 ----------
t("archivePageKind: 主页/媒体/书签/列表/搜索", () => {
  assert.strictEqual(L.archivePageKind("/alice", "").kind, "profile");
  assert.strictEqual(L.archivePageKind("/alice/media", "").media, true);
  assert.strictEqual(L.archivePageKind("/home", ""), null);
  const b = L.archivePageKind("/i/bookmarks", "");
  assert.strictEqual(b.kind, "bookmarks"); assert.strictEqual(b.byTweetDate, false);
  assert.strictEqual(L.archivePageKind("/i/lists/123456", "").kind, "list");
  assert.strictEqual(L.archivePageKind("/i/lists/abc", ""), null);
  assert.strictEqual(L.archivePageKind("/search", ""), null);
  assert.strictEqual(L.archivePageKind("/search", "?q=cat").byTweetDate, false);
  assert.strictEqual(L.archivePageKind("/search", "?q=cat&f=live").byTweetDate, true);
  assert.strictEqual(L.archivePageKind("/alice/status/1", ""), null);
});
t("summarizeIndex: 作者榜 / 每天 / 体积 / 视频", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const recs = [
    { f: "X图片/a/1_1.jpg", n: "a", b: 100, a: now },
    { f: "X图片/a/2_1.jpg", n: "a", b: 50, a: now - 86400000 },
    { f: "X图片/b/3_1.mp4", n: "b", b: 400, a: now - 86400000 },
    { f: "x", n: "unknown", b: 1, a: now - 40 * 86400000 },
  ];
  const s = L.summarizeIndex(recs, now, { tzOffsetMin: 0, days: 3 });
  assert.strictEqual(s.total, 4); assert.strictEqual(s.bytes, 551); assert.strictEqual(s.videos, 1);
  assert.strictEqual(s.authorCount, 3);
  assert.strictEqual(s.topAuthors[0].name, "a");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.perDay.map((x) => x.count))), [0, 2, 1]);
  assert.strictEqual(s.perDay[2].day, "2026-12-13");
});
t("keyFromDownloadUrl / parseIndexFromPath", () => {
  assert.strictEqual(L.keyFromDownloadUrl("https://pbs.twimg.com/media/GAbc-_1?format=jpg&name=orig"), "GAbc-_1.jpg");
  assert.strictEqual(L.keyFromDownloadUrl("https://example.com/a.jpg"), null);
  const r = L.parseIndexFromPath("C:\\Users\\me\\Downloads\\X图片\\alice\\1234567890_GAbc.jpg", "X图片");
  assert.strictEqual(r.f, "X图片/alice/1234567890_GAbc.jpg");
  assert.strictEqual(r.n, "alice"); assert.strictEqual(r.i, "1234567890");
  assert.strictEqual(L.parseIndexFromPath("/home/me/other/a.jpg", "X图片"), null);
});
t("buildSidecar / buildGalleryHtml", () => {
  const j = JSON.parse(L.buildSidecar({ f: "X图片/a/1_1.jpg", n: "a", i: "99", d: 0, x: 1, t: "hi", b: 5, a: 1700000000000 }));
  assert.strictEqual(j.tweetUrl, "https://x.com/a/status/99"); assert.strictEqual(j.index, 2);
  const html = L.buildGalleryHtml([{ f: "X图片/a/1_1.jpg", n: "a", i: "99", t: "</script><b>x" }], { title: "T<1>" });
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(!/<\/script><b>/.test(html), "正文里的 </script> 必须被转义");
  assert.ok(html.includes("T&lt;1&gt;"));
  new Function(html.match(/<script>([\s\S]*)<\/script>/)[1].replace(/document\./g, "({getElementById:()=>({appendChild(){},style:{}}),createElement:()=>({}),createTextNode:()=>({})})."));
});


// ---------- folderMode ----------
t("buildPath: folderMode 三种结构 + 老 archiveByMonth 兼容", () => {
  const item = { screenName: "alice", tweetId: "1", mediaId: "M", format: "jpg", dateMs: Date.UTC(2024, 0, 2), index: 0 };
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics" }), "pics/bob/1_M.jpg".replace("bob", "alice"), "默认按用户名");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", folderMode: "flat" }), "pics/1_M.jpg", "flat 全放一起");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", folderMode: "month" }), "pics/alice/2024-01/1_M.jpg", "month 同人按月");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", archiveByMonth: true }), "pics/alice/2024-01/1_M.jpg", "老开关等价 month");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", folderMode: "乱写" }), "pics/alice/1_M.jpg", "非法值回退 user");
  assert.strictEqual(L.buildPath(item, { rootFolder: "pics", archiveByMonth: true, folderMode: "flat" }), "pics/1_M.jpg", "folderMode 优先");
});

// ---------- 限速 ----------
t("makeRateLimiter: 窗口滑动 / waitMs / 0=不限", () => {
  const r = L.makeRateLimiter(2), t0 = 1e6;
  assert.ok(r.allow(t0) && r.allow(t0 + 1), "前两张放行");
  assert.ok(!r.allow(t0 + 2), "第三张被挡");
  assert.strictEqual(r.waitMs(t0 + 2), 60000 - 2, "等待窗口剩余");
  assert.ok(r.allow(t0 + 60001), "窗口滑过后放行");
  assert.ok(L.makeRateLimiter(0).allow(1) && L.makeRateLimiter(-1).allow(1), "0/负数=不限");
});

// ---------- 运行时段 ----------
t("inActiveHours: 空/普通/跨夜/多段/非法", () => {
  const at = (h) => new Date(2024, 0, 1, h, 0);
  assert.ok(L.inActiveHours("", at(3)), "空=全天");
  assert.ok(L.inActiveHours("9-23", at(9)) && L.inActiveHours("9-23", at(22)), "9-23 含 9..22");
  assert.ok(!L.inActiveHours("9-23", at(23)), "左闭右开，不含 23");
  assert.ok(L.inActiveHours("22-6", at(23)) && L.inActiveHours("22-6", at(3)), "跨夜");
  assert.ok(!L.inActiveHours("22-6", at(12)), "跨夜不含中午");
  assert.ok(!L.inActiveHours("abc", at(10)), "非法串=不运行（安全）");
});

// ---------- 设置校验覆盖新键 ----------
t("sanitizeSettings: folderMode / ratePerMinute / activeHours", () => {
  const a = L.sanitizeSettings({ folderMode: "flat", ratePerMinute: 9999, activeHours: " 9-23 " });
  assert.deepStrictEqual(a.applied.sort(), ["activeHours", "folderMode", "ratePerMinute"]);
  assert.strictEqual(a.patch.folderMode, "flat");
  assert.strictEqual(a.patch.ratePerMinute, 600, "超上限被夹到 600");
  const b = L.sanitizeSettings({ folderMode: "nope" });
  assert.deepStrictEqual(b.ignored, ["folderMode"], "非法枚举被忽略");
});

console.log(`\nlib: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
