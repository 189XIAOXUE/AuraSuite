/**
 * Mock 宿主验证的启动器 —— 负责 unset ELECTRON_RUN_AS_NODE 并调用 Electron。
 *
 * 为什么要这个包装:
 *   本机环境里 ELECTRON_RUN_AS_NODE=1, 直接跑 electron.exe 会退化成纯 Node,
 *   require("electron") 拿到的是 npm shim 的路径字符串而非 API 对象。
 *
 * 用法: node tools/run-mock-host.js
 */
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

const electronPath = require("electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(
  electronPath,
  [
    path.join(ROOT, "tools", "mock-host.js"),
    "--no-sandbox",
    "--disable-gpu",
  ],
  { env, stdio: "inherit", timeout: 120000 }
);

process.exit(result.status ?? 1);
