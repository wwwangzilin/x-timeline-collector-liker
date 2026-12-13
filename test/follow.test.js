/* 手动点赞顺便关注：挑菜单项的纯函数。 node test/follow.test.js */
const assert = require("assert");
const { pickFollowMenuItem: pick } = require("../follow.js");
let n = 0;
function t(name, fn) {
  try { fn(); n++; console.log("  ok  " + name); } catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}
const r = (texts, h) => { const x = pick(texts, h); return [x.state, x.index]; };
const eq = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));

t("中文/英文/日文菜单：找到「关注 @作者」", () => {
  eq(r(["对 @bob 静音", "关注 @alice", "屏蔽 @alice"], "alice"), ["follow", 1]);
  eq(r(["Not interested", "Follow @alice", "Block @alice"], "alice"), ["follow", 1]);
  eq(r(["@alice さんをフォロー", "@alice さんをブロック"], "alice"), ["follow", 0]);
});

t("已关注：只有「取消关注」→ following，不会点它", () => {
  eq(r(["取消关注 @alice", "屏蔽 @alice"], "alice"), ["following", -1]);
  eq(r(["Unfollow @alice", "Mute @alice"], "alice"), ["following", -1]);
});

t("句柄边界：alice 不会误中 @alice_bob，大小写不敏感", () => {
  eq(r(["Follow @alice_bob"], "alice"), ["none", -1]);
  eq(r(["关注 @Alice"], "alice"), ["follow", 0]);
  eq(r(["Follow @alice"], "@alice"), ["follow", 0]);
});

t("没有关注项（自己的推文 / 菜单结构变了 / 空输入）→ none", () => {
  eq(r(["删除", "编辑互动设置", "添加/移除书签"], "me"), ["none", -1]);
  eq(r([], "alice"), ["none", -1]);
  eq(r(["Follow @alice"], ""), ["none", -1]);
  eq(r(null, "alice"), ["none", -1]);
});

t("同时出现「关注」和「取消关注」时以「取消关注」为准之外，仍能找到真正的关注项", () => {
  eq(r(["取消关注 @bob", "关注 @alice"], "alice"), ["follow", 1]);
  eq(r(["关注 @alice", "取消关注 @bob"], "bob"), ["following", -1]);
});

console.log(`\nfollow: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
