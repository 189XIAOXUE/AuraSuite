/**
 * asar 格式对照实验 —— 用官方 @electron/asar 造样本, 与自研实现逐字段比对。
 *
 * 用法: node tools/asar-format-probe.js
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const asar = require(path.join(ROOT, "node_modules", "@electron", "asar"));

function hex16(buf) {
  return buf.subarray(0, 16).toString("hex");
}

function describe(label, file) {
  const b = fs.readFileSync(file);
  const u32 = (off) => b.readUInt32LE(off);
  console.log(`\n--- ${label} ---`);
  console.log("  文件大小:", b.length);
  console.log("  前16字节 hex:", hex16(b));
  console.log("  [0] =", u32(0));
  console.log("  [4] =", u32(4));
  console.log("  [8] =", u32(8));
  console.log("  [12] =", u32(12));
  const jsonLen = u32(12);
  try {
    const header = JSON.parse(b.subarray(16, 16 + jsonLen).toString("utf8"));
    console.log("  header JSON:", JSON.stringify(header).slice(0, 300));
  } catch (err) {
    console.log("  header 解析失败:", err.message);
  }
  return { size: b.length, jsonLen };
}

// ---- 造样本源目录 ----
const src = fs.mkdtempSync(path.join(os.tmpdir(), "asarsrc-"));
fs.writeFileSync(path.join(src, "main.js"), "console.log(1)");
fs.writeFileSync(path.join(src, "sub.txt"), "hello");
fs.mkdirSync(path.join(src, "nested"));
fs.writeFileSync(path.join(src, "nested", "deep.txt"), "deep");

// ---- 官方库 ----
const official = path.join(os.tmpdir(), "official-probe.asar");
try {
  asar.createPackage(src, official);
} catch (err) {
  console.log("[official] createPackage 抛错:", err.message);
}
if (fs.existsSync(official)) {
  const info = describe("官方 @electron/asar", official);
  console.log("  数据起点 = 16 + jsonLen =", 16 + info.jsonLen);
  try {
    const list = asar.listPackage(official);
    console.log("  listPackage 条目数:", list.length);
  } catch (err) {
    console.log("  listPackage 失败:", err.message);
  }
} else {
  console.log("[official] createPackage 未产出文件");
}

// ---- 自研实现 ----
const mine = path.join(os.tmpdir(), "mine-probe.asar");
const { createAsar } = require(path.join(ROOT, "tools", "installer", "dist", "asar.js"));
try {
  createAsar(src, mine);
} catch (err) {
  console.log("[mine] createAsar 抛错:", err.message);
}
if (fs.existsSync(mine)) {
  const info = describe("自研 createAsar", mine);
  console.log("  数据起点 = 16 + jsonLen =", 16 + info.jsonLen);
  try {
    const list = asar.listPackage(mine);
    console.log("  listPackage 条目数:", list.length);
  } catch (err) {
    console.log("  ✗ listPackage 失败:", err.message);
  }
}

fs.rmSync(src, { recursive: true, force: true });
