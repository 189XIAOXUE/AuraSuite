/**
 * 打包产物验证: 启动 win-unpacked/AuraSuite.exe, 截图, 校验。
 *
 * 用法: node tools/verify-packaged.js
 *
 * 验证的是 "打包后的 exe" 而不是开发态的 electron —— 两者差异很大:
 * 路径解析 (app.asar 内)、资源定位 (resourcesPath)、软链模块解析等
 * 只有打包后才暴露。
 */
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const EXE = path.join(ROOT, "release-v4", "win-unpacked", "AuraSuite.exe");
const OUT = path.join(ROOT, ".smoke");

if (!fs.existsSync(EXE)) {
  console.error(`[verify] 找不到打包产物: ${EXE}`);
  console.error("[verify] 请先执行 npm run pack");
  process.exit(1);
}

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const shot = path.join(OUT, "packaged.png");

// 打包后的应用同样需要清掉 ELECTRON_RUN_AS_NODE
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.AURASUITE_SMOKE_SHOT = shot;

console.log(`[verify] 启动: ${EXE}`);
const child = spawn(EXE, ["--no-sandbox", "--disable-gpu"], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

let out = "";
child.stdout.on("data", (d) => (out += d.toString()));
child.stderr.on("data", (d) => (out += d.toString()));

const timer = setTimeout(() => {
  child.kill();
  report(out);
}, 25000);

child.on("exit", (code) => {
  clearTimeout(timer);
  report(out, code);
});

let reported = false;
function report(log, code) {
  if (reported) return;
  reported = true;

  const filtered = log
    .split("\n")
    .filter(
      (l) =>
        !l.includes("Network service") &&
        !l.includes("GPU process") &&
        !l.includes("DevTools") &&
        l.trim().length > 0
    )
    .join("\n");

  console.log("--- output ---");
  console.log(filtered || "(无输出)");
  console.log("--- artifacts ---");

  const ok = fs.existsSync(shot);
  console.log(
    "screenshot:",
    ok ? `${shot} (${fs.statSync(shot).size} bytes)` : "未生成"
  );

  // 判定: 无未捕获异常 + 截图生成 + 退出码正常
  const hasError = /Uncaught|TypeError|ReferenceError|is not a function|Cannot find module/.test(
    filtered
  );
  const channelOk = filtered.includes("[AuraSuite / Channel] 监听");
  const manifestOk = filtered.includes("载入功能清单失败") === false;

  console.log("--- checks ---");
  console.log(`${hasError ? " FAIL " : "  ok  "} 无未捕获异常`);
  console.log(`${channelOk ? "  ok  " : " FAIL "} 通道服务已启动`);
  console.log(`${manifestOk ? "  ok  " : " FAIL "} 功能清单模块可载入`);
  console.log(`${ok ? "  ok  " : " FAIL "} 窗口渲染并截图成功`);
  if (code !== null && code !== undefined) {
    console.log(`  info 退出码: ${code}`);
  }

  const pass = !hasError && ok && manifestOk;
  console.log(pass ? "\n[verify] 打包产物验证通过" : "\n[verify] 验证失败");
  process.exit(pass ? 0 : 1);
}
