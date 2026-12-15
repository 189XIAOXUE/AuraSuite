/**
 * 对比两个 asar 的条目差异 —— 诊断打包是否丢文件。
 *
 * 用法: node tools/asar-diff.js <原版> <新版>
 */
const path = require("node:path");
const fs = require("node:fs");

const ROOT = path.resolve(__dirname, "..");
const asar = require(path.join(ROOT, "node_modules", "@electron", "asar"));

const a = process.argv[2];
const b = process.argv[3];
if (!a || !b) {
  console.error("用法: node tools/asar-diff.js <原版.asar> <新版.asar>");
  process.exit(1);
}

const norm = (list) =>
  new Set(list.map((p) => p.split(path.sep).join("/")));

const setA = norm(asar.listPackage(a));
const setB = norm(asar.listPackage(b));

console.log("原版条目:", setA.size);
console.log("新版条目:", setB.size);

const missing = [...setA].filter((x) => !setB.has(x));
const added = [...setB].filter((x) => !setA.has(x));

console.log("\n丢失:", missing.length);
for (const m of missing.slice(0, 30)) console.log("   -", m);
if (missing.length > 30) console.log(`   ... 还有 ${missing.length - 30} 个`);

console.log("\n新增:", added.length);
for (const m of added.slice(0, 30)) console.log("   +", m);
if (added.length > 30) console.log(`   ... 还有 ${added.length - 30} 个`);
