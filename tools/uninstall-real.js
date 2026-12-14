/**
 * 真机卸载演练 —— 验证能从备份字节级还原原版 app.asar。
 *
 * 用法: node tools/uninstall-real.js
 */
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const { uninstall } = require(path.join(ROOT, "tools/installer/dist/install.js"));

const sha = (p) =>
  crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);

(async () => {
  const target = detectTarget();
  if (!target) {
    console.error("[uninstall] 未探测到希沃管家");
    process.exit(1);
  }

  const backupPath = path.join(target.resourcesDir, "app.asar.bak");
  if (!fs.existsSync(backupPath)) {
    console.error("[uninstall] 无备份, 无法卸载");
    process.exit(1);
  }

  const backupHash = sha(backupPath);
  const beforeHash = sha(target.asarPath);
  console.log("[uninstall] 卸载前 app.asar:", beforeHash);
  console.log("[uninstall] 备份原版哈希:", backupHash);

  const result = await uninstall(target);
  console.log("\n[uninstall] 结果:");
  console.log("   ok:", result.ok);
  console.log("   结束进程:", result.killedProcesses);
  console.log("   停止服务:", JSON.stringify(result.stoppedServices));

  const afterHash = sha(target.asarPath);
  console.log("\n[uninstall] 卸载后 app.asar:", afterHash);
  console.log(
    "[uninstall] 字节级还原:",
    afterHash === backupHash ? "是 (与备份完全一致)" : "否"
  );

  const auraDir = path.join(target.resourcesDir, "aura");
  console.log(
    "[uninstall] 载荷目录:",
    fs.existsSync(auraDir) ? "仍存在 (异常)" : "已清除"
  );

  const pass =
    afterHash === backupHash && !fs.existsSync(auraDir);
  console.log(pass ? "\n[uninstall] 卸载验证通过" : "\n[uninstall] 卸载验证失败");
  process.exit(pass ? 0 : 1);
})().catch((err) => {
  console.error("[uninstall] 异常:", err.message);
  process.exit(1);
});
