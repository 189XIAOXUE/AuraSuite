/**
 * 真机安装演练 —— 对真实希沃管家执行安装并校验。
 *
 * 用法: node tools/install-real.js [--yes]
 *
 * 风险: 会真实修改希沃管家的 app.asar (原版会备份为 app.asar.bak,
 * 卸载可字节级还原)。
 */
const path = require("node:path");
const fs = require("node:fs");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const {
  install,
  uninstall,
  checkStatus,
} = require(path.join(ROOT, "tools/installer/dist/install.js"));
const { extractAsar } = require(path.join(ROOT, "tools/installer/dist/asar.js"));

const PAYLOAD_DIR = path.join(ROOT, "packages", "payload", "src");

(async () => {
  const target = detectTarget();
  if (!target) {
    console.error("[real] 未探测到希沃管家");
    process.exit(1);
  }
  console.log("[real] 目标:", target.resourcesDir);

  const before = await checkStatus(target);
  console.log(
    "[real] 安装前: 已注入=" + before.installed +
      " 备份=" + before.hasBackup +
      " 进程=" + (before.targetRunning ? "运行中" : "未运行")
  );

  const steps = [];
  console.log("[real] 开始安装…");
  const result = await install({
    payloadDir: PAYLOAD_DIR,
    target,
    killProcessesFirst: true,
    restartAfter: false,
    onProgress: (pct, step) => {
      steps.push(`${pct}% ${step}`);
      console.log(`   [${pct}%] ${step}`);
    },
  });

  console.log("\n[real] 安装结果:");
  console.log("   ok:", result.ok);
  console.log("   首次安装:", result.firstInstall);
  console.log("   结束进程:", result.killedProcesses);
  console.log("   停止服务:", JSON.stringify(result.stoppedServices));
  console.log("   备份:", result.backupPath);
  console.log("   耗时:", result.elapsedMs, "ms");

  // 校验注入结果
  const checkDir = path.join(process.env.TEMP || ".", `asuite-verify-${Date.now()}`);
  extractAsar(target.asarPath, checkDir);
  const main = fs.readFileSync(path.join(checkDir, "main.js"), "utf8");

  console.log("\n[real] 注入校验:");
  const checks = [
    ["hook require", main.includes('require("./hook.js")')],
    ["zeron require", main.includes('require("./zeron.js")')],
    ["hook 调用", main.includes("hook({ central: n")],
    ["preload 注入", main.includes("preload: __dirname")],
    ["core/hook.js 就位", fs.existsSync(path.join(checkDir, "hook.js"))],
    ["core/preload.js 就位", fs.existsSync(path.join(checkDir, "preload.js"))],
    ["core/zeron.js 就位", fs.existsSync(path.join(checkDir, "zeron.js"))],
    [
      "载荷释放到 resources/aura",
      fs.existsSync(path.join(target.resourcesDir, "aura", "manifest", "index.js")),
    ],
  ];
  for (const [name, ok] of checks) {
    console.log(`   ${ok ? "✓" : "✗"} ${name}`);
  }

  fs.rmSync(checkDir, { recursive: true, force: true });

  const after = await checkStatus(target);
  console.log(
    "\n[real] 安装后: 已注入=" + after.installed + " 备份=" + after.hasBackup
  );

  const failed = checks.filter(([, ok]) => !ok);
  if (failed.length > 0) {
    console.error(`\n[real] ${failed.length} 项校验失败`);
    process.exit(1);
  }
  console.log("\n[real] 安装成功, 全部校验通过");
})().catch((err) => {
  console.error("[real] 异常:", err.message);
  process.exit(1);
});
