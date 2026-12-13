/* 清单检查：manifest 里引用的每个文件都存在；popup 引用的脚本存在；JSON 合法；权限与用到的 API 对得上。
   node test/manifest.test.js */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const m = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const exists = (p) => fs.existsSync(path.join(ROOT, p));
let n = 0;
function t(name, fn) {
  try { fn(); n++; console.log("  ok  " + name); } catch (e) { console.error("FAIL  " + name + "\n" + (e.stack || e)); process.exitCode = 1; }
}

t("manifest 引用的文件都存在", () => {
  const files = [m.background.service_worker, m.action.default_popup, ...Object.values(m.icons), ...Object.values(m.action.default_icon)];
  for (const cs of m.content_scripts) files.push(...cs.js, ...(cs.css || []));
  for (const r of m.declarative_net_request.rule_resources) files.push(r.path);
  const missing = files.filter((f) => !exists(f));
  assert.deepStrictEqual(missing, []);
});

t("popup.html 引用的脚本存在", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((x) => x[1]);
  assert.ok(["diagnose.js", "popup.js", "popup-downloader.js", "popup-diagnose.js", "popup-tools.js"].every((f) => srcs.includes(f)));
  const rel = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  const covered = (f) => rel.includes(f) || (f.includes("/") && new RegExp("cp -r [^\\n]*\\b" + f.split("/")[0] + "\\b").test(rel));
  for (const f of srcs) assert.ok(covered(f), "release.yml 没有打包：" + f);
  assert.deepStrictEqual(srcs.filter((s) => !exists(s)), []);
});

t("popup.html 引用的样式表存在，且发布清单里带上了它", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  const css = [...html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)].map((x) => x[1]);
  assert.ok(css.includes("popup.css"));
  for (const f of css) assert.ok(fs.existsSync(path.join(ROOT, f)), "缺少样式表：" + f);
  const rel = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  for (const f of css) assert.ok(rel.includes(f), "release.yml 没有打包：" + f);
});

t("popup 里下载器区块用到的元素 id 都在 HTML 里", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "popup-downloader.js"), "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((x) => x[1]));
  const used = new Set([...js.matchAll(/\$\('([A-Za-z_]+)'\)/g)].map((x) => x[1]));
  for (const k of ["enabled", "useApi", "shareAuthorLists", "skipRetweets", "folderMode", "rootFolder", "filenameTemplate", "concurrency", "minDimension", "maxAgeDays", "maxPerTweet", "ratePerMinute", "activeHours"]) used.add("dl_" + k);
  assert.deepStrictEqual([...used].filter((id) => !ids.has(id)), []);
});

t("后台 import 的模块都存在", () => {
  for (const file of ["background.js", "downloader/bg.js"]) {
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const x of src.matchAll(/^\s*import\s+(?:[^'"]*?from\s+)?['"]([^'"]+)['"]/gm)) {
      assert.ok(fs.existsSync(path.join(ROOT, path.dirname(file), x[1])), `${file} 引用了不存在的 ${x[1]}`);
    }
  }
});

t("用到的 API 都有对应权限（scripting / downloads / alarms / contextMenus / notifications / commands / storage）", () => {
  const all = ["background.js", "downloader/bg.js"].map((f) => fs.readFileSync(path.join(ROOT, f), "utf8")).join("\n");
  const need = { scripting: /chrome\.scripting\./, downloads: /chrome\.downloads\./, alarms: /chrome\.alarms\./, contextMenus: /chrome\.contextMenus\./,
    notifications: /chrome\.notifications/, commands: /chrome\.commands\./, storage: /chrome\.storage\./ };
  for (const [perm, re] of Object.entries(need)) if (re.test(all)) assert.ok(m.permissions.includes(perm), "缺少权限：" + perm);
  if (/chrome\.downloads\.setUiOptions/.test(all)) assert.ok(m.permissions.includes("downloads.ui"), "缺少权限：downloads.ui");
  assert.ok(m.permissions.includes("declarativeNetRequestWithHostAccess"));
  assert.ok(m.permissions.includes("unlimitedStorage"));
});

t("MAIN world 注入脚本在 document_start、隔离脚本在 document_idle；快捷键没有重复", () => {
  const main = m.content_scripts.filter((c) => c.world === "MAIN");
  assert.strictEqual(main.length, 1);
  assert.strictEqual(main[0].run_at, "document_start");
  assert.ok(m.content_scripts.filter((c) => c.world !== "MAIN").every((c) => c.run_at === "document_idle"));
  const keys = Object.values(m.commands).map((c) => c.suggested_key.default);
  assert.strictEqual(new Set(keys).size, keys.length);
  // 页内快捷键（下载器）不能与浏览器级命令冲突：Alt+Shift+X 归「打开 popup」
  const dl = fs.readFileSync(path.join(ROOT, "downloader/content.js"), "utf8");
  assert.ok(!/k === "x"/.test(dl));
});

t("popup-diagnose.js 用到的元素 id 都在 HTML 里", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "popup-diagnose.js"), "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((x) => x[1]));
  const used = new Set([...js.matchAll(/\$\('([A-Za-z_]+)'\)/g)].map((x) => x[1]));
  assert.ok(used.size >= 5, "应当能解析出若干个 id");
  assert.deepStrictEqual([...used].filter((id) => !ids.has(id)), []);
});

t("popup-tools.js 用到的元素 id 都在 HTML 里；它依赖的 lib.js 已在 popup 里加载", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "popup-tools.js"), "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((x) => x[1]));
  const used = new Set([...js.matchAll(/\$\('([A-Za-z_]+)'\)/g)].map((x) => x[1]));
  assert.ok(used.size >= 10);
  assert.deepStrictEqual([...used].filter((id) => !ids.has(id)), []);
  assert.ok(html.indexOf("downloader/lib.js") > 0 && html.indexOf("downloader/lib.js") < html.indexOf("popup-tools.js"));
});

console.log(`\nmanifest: ${n} 项通过${process.exitCode ? "，有失败" : ""}`);
