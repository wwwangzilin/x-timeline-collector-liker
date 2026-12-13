/* 自检诊断的纯函数。 node test/diagnose.test.js */
const assert = require("assert");
const D = require("../diagnose.js");
let n = 0;
function t(name, fn) {
  try { fn(); n++; console.log("  ok  " + name); } catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}
const eq = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));

t("normalizeChecks：丢弃坏条目，未知状态降为 warn，detail 截断", () => {
  const r = D.normalizeChecks([
    { id: "a", label: "A", status: "ok", detail: "fine" },
    { id: "b", label: "B", status: "weird", detail: "x".repeat(1000) },
    { id: 3, label: "bad id", status: "ok" },
    null, "str", { id: "c" },
    { id: "d", label: "D", status: "fail" },
  ]);
  eq(r.map((c) => [c.id, c.status]), [["a", "ok"], ["b", "warn"], ["d", "fail"]]);
  assert.strictEqual(r[1].detail.length, 240);
  assert.strictEqual(r[2].detail, "");
  eq(D.normalizeChecks(undefined), []);
});

t("summarize：有 fail 就是 fail，其次 warn，全 ok 才是 ok", () => {
  const mk = (...s) => s.map((st, i) => ({ id: "x" + i, label: "l", status: st, detail: "" }));
  eq(D.summarize(mk("ok", "ok")), { ok: 2, warn: 0, fail: 0, level: "ok" });
  eq(D.summarize(mk("ok", "warn")).level, "warn");
  eq(D.summarize(mk("ok", "warn", "fail")), { ok: 1, warn: 1, fail: 1, level: "fail" });
  eq(D.summarize([]).level, "ok");
});

t("maskPath：账号名和推文 ID 被替换，保留的功能路径不动", () => {
  assert.strictEqual(D.maskPath("/alice"), "/:user");
  assert.strictEqual(D.maskPath("/alice/status/1234567890123"), "/:user/status/:id");
  assert.strictEqual(D.maskPath("/alice/media"), "/:user/media");
  assert.strictEqual(D.maskPath("/home"), "/home");
  assert.strictEqual(D.maskPath("/i/bookmarks"), "/i/bookmarks");
  assert.strictEqual(D.maskPath("/search"), "/search");
  assert.strictEqual(D.maskPath("/"), "/");
  assert.strictEqual(D.maskPath(undefined), "/");
});

t("formatReport：异常排在前面，带版本/浏览器/脱敏路径，不泄露账号", () => {
  const checks = D.normalizeChecks([
    { id: "a", label: "作者名", status: "ok", detail: "8/8 条" },
    { id: "b", label: "接口数据解析", status: "fail", detail: "提取不出来" },
    { id: "c", label: "正文", status: "warn", detail: "纯图片推文" },
  ]);
  const text = D.formatReport(checks, { version: "4.7.0", userAgent: "Chrome/130.0.0.0", pageType: "profile", path: "/secret_user/status/99999999", time: "2026-12-13T00:00:00Z" });
  const lines = text.split("\n");
  assert.ok(lines[0].includes("自检报告"));
  assert.ok(text.includes("版本: 4.7.0") && text.includes("Chrome/130.0.0.0"));
  assert.ok(text.includes("/:user/status/:id") && !text.includes("secret_user"));
  assert.ok(text.includes("正常 1 · 注意 1 · 异常 1"));
  const idxFail = lines.findIndex((l) => l.startsWith("[异常]")), idxWarn = lines.findIndex((l) => l.startsWith("[注意]")), idxOk = lines.findIndex((l) => l.startsWith("[正常]"));
  assert.ok(idxFail > 0 && idxFail < idxWarn && idxWarn < idxOk);
  assert.ok(lines[idxFail].includes("接口数据解析 —— 提取不出来"));
});

t("noResponse：给出「刷新页面」的处理建议", () => {
  const c = D.noResponse("dl", "图片下载器");
  assert.strictEqual(c.status, "fail");
  assert.ok(c.detail.includes("刷新"));
});

console.log(`\ndiagnose: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
