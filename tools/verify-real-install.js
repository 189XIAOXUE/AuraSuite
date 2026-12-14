/**
 * 真机状态核验 —— 检查 app.asar 与备份的一致性, 以及注入是否可回滚。
 *
 * 用法: node tools/verify-real-install.js
 */
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const { readAsarFile } = require(path.join(ROOT, "tools/installer/dist/asar.js"));

const target = detectTarget();
if (!target) {
  console.error("[verify] 未探测到希沃管家");
  process.exit(1);
}

const backupPath = path.join(target.resourcesDir, "app.asar.bak");

const sha = (p) =>
  crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);

console.log("[verify] 当前 app.asar:", sha(target.asarPath));
console.log("[verify] 备份 app.asar.bak:", fs.existsSync(backupPath) ? sha(backupPath) : "(不存在)");

// 备份必须是"未注入"版本
if (fs.existsSync(backupPath)) {
  const backupMain = readAsarFile(backupPath, "main.js").toString("utf8");
  const hasHook = backupMain.includes('require("./hook.js")');
  console.log(
    "[verify] 备份中是否含注入:",
    hasHook ? "是 (备份不是原版!)" : "否 (备份为原版, 可安全还原)"
  );
  if (hasHook) {
    console.error("[verify] 警告: 备份已被污染, 卸载将无法还原到原版");
    process.exit(2);
  }
}

// 当前版本必须含注入
const curMain = readAsarFile(target.asarPath, "main.js").toString("utf8");
console.log("[verify] 当前是否含注入:", curMain.includes('require("./hook.js")') ? "是" : "否");

// 载荷目录
const auraDir = path.join(target.resourcesDir, "aura");
console.log("[verify] 载荷目录:", fs.existsSync(auraDir) ? "存在" : "不存在");
if (fs.existsSync(auraDir)) {
  const entries = fs.readdirSync(auraDir);
  console.log("[verify] 载荷子项:", entries.join(", "));
}

console.log("\n[verify] 核验完成");
