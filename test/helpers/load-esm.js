/* 在隔离的 vm 上下文里加载真正的 ES module（扩展的后台是 module service worker）。
   需要 node --experimental-vm-modules。 */
const vm = require("vm");
const fs = require("fs");
const path = require("path");

if (typeof vm.SourceTextModule !== "function") {
  console.error("需要使用 node --experimental-vm-modules 运行此测试");
  process.exit(2);
}

/** 以 entryPath 为入口，在 context 里链接并执行；相对路径的 import 从磁盘读取。 */
async function loadModule(entryPath, context) {
  const cache = new Map();
  const make = (abs) => {
    if (cache.has(abs)) return cache.get(abs);
    const mod = new vm.SourceTextModule(fs.readFileSync(abs, "utf8"), { identifier: abs, context });
    cache.set(abs, mod);
    return mod;
  };
  const linker = (specifier, referencing) => make(path.resolve(path.dirname(referencing.identifier), specifier));
  const entry = make(path.resolve(entryPath));
  await entry.link(linker);
  await entry.evaluate();
  return entry;
}

module.exports = { loadModule };
