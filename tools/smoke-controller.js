/**
 * 控制器冒烟测试: 启动 Electron, 打开控制台窗口, 截图, 校验渲染结果。
 *
 * 用法: node tools/smoke-controller.js
 */
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const ELECTRON = path.join(
  ROOT,
  "node_modules",
  "electron",
  "dist",
  "electron.exe"
);
const OUT = path.join(ROOT, ".smoke");

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const shot = path.join(OUT, "controller.png");

const args = [
  path.join(ROOT, "packages", "controller"),
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
];

// WorkBuddy 自身是 Electron 应用, 进程环境里带着 ELECTRON_RUN_AS_NODE=1。
// 该变量存在时, electron.exe 会以纯 Node 模式运行 (无 app / BrowserWindow),
// 且内置的 "electron" 模块被 npm 包顶掉。因此这里必须把它彻底删掉, 而不是
// 置空 —— 置空同样会被判定为"已设置"。
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.AURASUITE_SMOKE_SHOT = shot;
// 可选: 先导航到指定分类再截图 (命令行参数: node tools/smoke-controller.js "安装管理")
const nav = process.argv[2];
if (nav) env.AURASUITE_SMOKE_NAV = nav;

const child = spawn(ELECTRON, args, { env, stdio: ["ignore", "pipe", "pipe"] });

let out = "";
child.stdout.on("data", (d) => (out += d.toString()));
child.stderr.on("data", (d) => (out += d.toString()));

const timer = setTimeout(() => {
  child.kill();
  report(out, shot);
  process.exit(0);
}, 20000);

child.on("exit", (code) => {
  clearTimeout(timer);
  report(out, shot);
  process.exit(code ?? 0);
});

function report(log, shotPath) {
  const filtered = log
    .split("\n")
    .filter(
      (l) =>
        !l.includes("Network service") &&
        !l.includes("GPU process") &&
        l.trim().length > 0
    )
    .join("\n");
  console.log("--- output ---");
  console.log(filtered);
  console.log("--- artifacts ---");
  console.log(
    "screenshot:",
    fs.existsSync(shotPath)
      ? `${shotPath} (${fs.statSync(shotPath).size} bytes)`
      : "未生成"
  );
}
