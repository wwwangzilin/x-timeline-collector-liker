/* 接口提取器 + fetch 钩子测试：node test/inject.test.js
   注意：下面的 JSON 夹具是按 X GraphQL 响应的已知结构手写的最小样本，不是抓来的真实数据；
   X 改结构时请用真实响应更新夹具。 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { extractMediaFromGraphQL, toOrigUrl } = require("../../downloader/inject.js");

let n = 0;
async function t(name, fn) {
  try { await fn(); n++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

const photo = (id, w = 2000, h = 1500, ext = "jpg") => ({ type: "photo", id_str: "m" + id, media_url_https: `https://pbs.twimg.com/media/${id}.${ext}`, original_info: { width: w, height: h } });
const video = (id) => ({ type: "video", media_url_https: `https://pbs.twimg.com/ext_tw_video_thumb/${id}/pu/img/x.jpg` });
const user = (name, shape = "legacy") => ({ result: shape === "legacy" ? { legacy: { screen_name: name } } : { core: { screen_name: name }, legacy: {} } });
const tweet = (id, name, media, extra = {}, shape = "legacy", date = "Wed Oct 10 20:19:24 +0000 2018") => ({
  __typename: "Tweet", rest_id: id, core: { user_results: user(name, shape) },
  legacy: { id_str: id, created_at: date, extended_entities: { media }, ...extra },
});
const entry = (id, result) => ({ entryId: "tweet-" + id, content: { itemContent: { tweet_results: { result } } } });
const wrap = (entries, pinned) => ({ data: { user: { result: { timeline_v2: { timeline: { instructions: [
  ...(pinned ? [{ type: "TimelinePinEntry", entry: pinned }] : []),
  { type: "TimelineAddEntries", entries },
] } } } } } });

const byTweet = (items, id) => items.filter((i) => i.tweetId === id);

(async () => {
  await t("多图推文：5 张全部取到，序号 0..4，带原图尺寸与时间", () => {
    const j = wrap([entry("1", tweet("1", "alice", [photo("A0"), photo("A1"), photo("A2"), photo("A3"), photo("A4", 640, 4000)]))]);
    const r = extractMediaFromGraphQL(j);
    assert.strictEqual(r.length, 5);
    assert.deepStrictEqual(r.map((x) => x.index), [0, 1, 2, 3, 4]);
    assert.strictEqual(r[4].width, 640); assert.strictEqual(r[4].height, 4000);
    assert.strictEqual(r[0].url, "https://pbs.twimg.com/media/A0?format=jpg&name=orig");
    assert.strictEqual(r[0].screenName, "alice");
    assert.strictEqual(r[0].dateMs, Date.parse("Wed Oct 10 20:19:24 +0000 2018"));
    assert.ok(r.every((x) => x.dateTrack && !x.isRetweet && !x.isQuote && !x.pinned && x.fromApi));
  });

  await t("视频/动图不收；png 扩展名保留", () => {
    const j = wrap([entry("2", tweet("2", "bob", [video("V1"), photo("P1", 10, 10, "png")]))]);
    const r = extractMediaFromGraphQL(j);
    assert.strictEqual(r.length, 1);
    assert.ok(r[0].url.includes("format=png"));
    assert.strictEqual(r[0].index, 0);   // 序号只数图片
  });

  await t("转推：外壳不算，原推图片标记为转推，作者是原作者", () => {
    const original = tweet("30", "orig_author", [photo("R1"), photo("R2")]);
    const shell = tweet("31", "retweeter", [photo("R1")], { retweeted_status_result: { result: original } });
    const r = extractMediaFromGraphQL(wrap([entry("31", shell)]));
    assert.strictEqual(r.length, 2);
    assert.ok(r.every((x) => x.isRetweet && x.screenName === "orig_author" && x.tweetId === "30" && !x.dateTrack));
  });

  await t("置顶 / 引用：被标记且不参与时间追踪", () => {
    const quoted = tweet("41", "someone", [photo("Q1")], {}, "legacy", "Mon Jan 01 00:00:00 +0000 2018");
    const outer = tweet("40", "carol", [photo("O1")], { quoted_status_result: { result: quoted } });
    const pinned = tweet("42", "carol", [photo("PIN1")], {}, "legacy", "Mon Jan 01 00:00:00 +0000 2015");
    const r = extractMediaFromGraphQL(wrap([entry("40", outer)], entry("42", pinned)));
    const q = byTweet(r, "41")[0], o = byTweet(r, "40")[0], p = byTweet(r, "42")[0];
    assert.ok(q.isQuote && !q.dateTrack && q.screenName === "someone");
    assert.ok(!o.isQuote && o.dateTrack);
    assert.ok(p.pinned && !p.dateTrack);
  });

  await t("TweetWithVisibilityResults 包装 + 新结构 core.screen_name + 媒体页 module", () => {
    const inner = tweet("50", "dave", [photo("W1")], {}, "core");
    const j = { data: { user: { result: { timeline: { timeline: { instructions: [
      { type: "TimelineAddToModule", moduleItems: [
        { item: { itemContent: { tweet_results: { result: { __typename: "TweetWithVisibilityResults", tweet: inner } } } } },
      ] },
    ] } } } } } };
    const r = extractMediaFromGraphQL(j);
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].screenName, "dave");
  });

  await t("取不到作者时 screenName 为空（由 content.js 丢弃并退回 DOM）", () => {
    const tw = tweet("60", "x", [photo("N1")]); delete tw.core;
    const r = extractMediaFromGraphQL(wrap([entry("60", tw)]));
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].screenName, "");
  });

  await t("同一张图重复出现只记一次；垃圾输入不抛错", () => {
    const tw = tweet("70", "erin", [photo("D1")]);
    const r = extractMediaFromGraphQL(wrap([entry("70", tw), entry("70", tw)]));
    assert.strictEqual(r.length, 1);
    for (const bad of [null, undefined, 1, "x", [], {}, [null, [[]]]]) assert.deepStrictEqual(extractMediaFromGraphQL(bad), []);
  });

  await t("toOrigUrl：只认 pbs.twimg.com/media", () => {
    assert.strictEqual(toOrigUrl("https://pbs.twimg.com/media/Ab_1-x.jpg"), "https://pbs.twimg.com/media/Ab_1-x?format=jpg&name=orig");
    assert.strictEqual(toOrigUrl("https://pbs.twimg.com/profile_images/1/a.jpg"), null);
    assert.strictEqual(toOrigUrl("https://evil.com/media/a.jpg"), null);
  });

  // ---------- fetch 钩子（用假 window 模拟）----------
  function hookEnv() {
    const posted = [], handlers = [];
    const ctx = {};
    ctx.window = ctx; ctx.document = {}; ctx.location = { origin: "https://x.com" };
    ctx.addEventListener = (type, f) => { if (type === "message") handlers.push(f); };
    ctx.postMessage = (msg) => posted.push(msg);
    ctx.XMLHttpRequest = function () {}; ctx.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
    ctx.JSON = JSON; ctx.Symbol = Symbol; ctx.Object = Object; ctx.Date = Date; ctx.Set = Set; ctx.Array = Array; ctx.Promise = Promise;
    ctx.fetched = [];
    ctx.fetch = function (url) {
      const body = ctx.nextBody;
      return Promise.resolve({ clone: () => ({ text: () => Promise.resolve(body) }), text: () => Promise.resolve(body), url });
    };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "downloader", "inject.js"), "utf8"), ctx);
    return { ctx, posted, ping: () => {
      const win = vm.runInContext("window", ctx);
      handlers.forEach((h) => h({ source: win, data: { __xidl: "ping" } }));
      return posted.filter((m) => m.__xidl === "pong").pop();
    }, ready: () => {
      const win = vm.runInContext("window", ctx);   // 脚本里的 window 就是它；source 必须与之全等才会被接受（与真实浏览器一致）
      handlers.forEach((h) => h({ source: win, data: { __xidl: "ready" } }));
    } };
  }
  const gqlBody = JSON.stringify(wrap([entry("80", tweet("80", "fay", [photo("H1"), photo("H2")]))]));
  const tick = () => new Promise((r) => setTimeout(r, 10));

  await t("钩子：ready 之前缓存，ready 后冲刷；之后实时投递；原响应不受影响", async () => {
    const env = hookEnv();
    env.ctx.nextBody = gqlBody;
    const res = await env.ctx.fetch("https://x.com/i/api/graphql/abc/UserTweets?x=1");
    assert.strictEqual(await res.text(), gqlBody);        // 页面自己仍能读到完整响应
    await tick();
    assert.strictEqual(env.posted.length, 0);              // 还没 ready，先缓存
    env.ready();
    assert.strictEqual(env.posted.length, 1);
    assert.strictEqual(env.posted[0].items.length, 2);
    assert.strictEqual(env.posted[0].__xidl, "media");
    await env.ctx.fetch("https://x.com/i/api/graphql/abc/UserMedia");
    await tick();
    assert.strictEqual(env.posted.length, 2);
  });

  await t("钩子：非 graphql 请求、无图响应、非 JSON 都不投递也不抛错", async () => {
    const env = hookEnv();
    env.ready();
    env.ctx.nextBody = gqlBody;
    await env.ctx.fetch("https://x.com/i/api/1.1/other.json"); await tick();
    env.ctx.nextBody = JSON.stringify({ data: { hello: 1 } });
    await env.ctx.fetch("https://x.com/i/api/graphql/abc/Foo"); await tick();
    env.ctx.nextBody = "not json media_url_https";
    await env.ctx.fetch("https://x.com/i/api/graphql/abc/Foo"); await tick();
    assert.strictEqual(env.posted.length, 0);
  });

  await t("自检：ping 得到 pong，计数只算 graphql 响应、带图响应、成功提取的图片；不影响投递", async () => {
    const env = hookEnv();
    env.ready();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(env.ping().diag)), { gql: 0, withMedia: 0, parsed: 0 });
    env.ctx.nextBody = gqlBody; await env.ctx.fetch("https://x.com/i/api/graphql/abc/UserTweets"); await tick();
    env.ctx.nextBody = JSON.stringify({ data: { hello: 1 } }); await env.ctx.fetch("https://x.com/i/api/graphql/abc/Foo"); await tick();
    env.ctx.nextBody = '{"media_url_https": broken-json'; await env.ctx.fetch("https://x.com/i/api/graphql/abc/Bar"); await tick();   // 带图但解析失败
    env.ctx.nextBody = gqlBody; await env.ctx.fetch("https://x.com/i/api/1.1/other.json"); await tick();   // 非 graphql：不计
    assert.deepStrictEqual(JSON.parse(JSON.stringify(env.ping().diag)), { gql: 3, withMedia: 2, parsed: 2 });
    assert.strictEqual(env.posted.filter((m) => m.__xidl === "media").length, 1);                          // ping 不会多投递图片
  });

  await t("视频/GIF：挑码率最高的 mp4，忽略 m3u8；无 mp4 变体则跳过；序号与图片共用", () => {
    const vid = { type: "video", id_str: "7001", media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/7001/pu/img/x.jpg",
      original_info: { width: 1280, height: 720 },
      video_info: { variants: [
        { content_type: "application/x-mpegURL", url: "https://video.twimg.com/ext_tw_video/7001/pu/pl/a.m3u8" },
        { bitrate: 632000, content_type: "video/mp4", url: "https://video.twimg.com/ext_tw_video/7001/pu/vid/480x270/lo.mp4" },
        { bitrate: 2176000, content_type: "video/mp4", url: "https://video.twimg.com/ext_tw_video/7001/pu/vid/1280x720/hi.mp4" },
      ] } };
    const gif = { type: "animated_gif", id_str: "7002", media_url_https: "https://pbs.twimg.com/tweet_video_thumb/G.jpg",
      video_info: { variants: [{ bitrate: 0, content_type: "video/mp4", url: "https://video.twimg.com/tweet_video/G.mp4" }] } };
    const noMp4 = { type: "video", id_str: "7003", video_info: { variants: [{ content_type: "application/x-mpegURL", url: "https://video.twimg.com/x.m3u8" }] } };
    const r = extractMediaFromGraphQL(wrap([entry("3", tweet("3", "carol", [photo("P9"), vid, gif, noMp4]))]));
    assert.strictEqual(r.length, 3);
    const v = r.find((x) => x.kind === "video"), g = r.find((x) => x.kind === "gif");
    assert.ok(v.url.endsWith("/1280x720/hi.mp4"));
    assert.strictEqual(v.mediaId, "7001"); assert.strictEqual(v.width, 1280);
    assert.ok(g.url.endsWith("/tweet_video/G.mp4"));
    assert.deepStrictEqual(r.map((x) => x.index).sort(), [0, 1, 2]);
  });

  await t("互动量：点赞/转发/回复/浏览；缺失字段为 null（不是 0）", () => {
    const tw = tweet("8", "dave", [photo("S1")], { favorite_count: 120, retweet_count: 7, reply_count: 3 });
    tw.views = { count: "45678" };
    const tw2 = tweet("9", "dave", [photo("S2")], {});
    const r = extractMediaFromGraphQL(wrap([entry("8", tw), entry("9", tw2)]));
    assert.deepStrictEqual(byTweet(r, "8")[0].stats, { likes: 120, retweets: 7, replies: 3, views: 45678 });
    assert.deepStrictEqual(byTweet(r, "9")[0].stats, { likes: null, retweets: null, replies: null, views: null });
  });

  console.log(`\ninject: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
})();
