/**
 * 文件系统选择器 —— 绕开 Electron 的 asar 补丁。
 *
 * 实测踩坑 (真机 SeewoService_1.6.7.4018):
 *   安装器在 AuraSuite 控制器 (Electron 主进程) 内运行。Electron 会给
 *   fs 打补丁: 凡是路径含 ".asar" 的读写都被改走 asar 协议解析。安装器
 *   操作的恰恰就是 app.asar / app.asar.new 这类真实磁盘文件, 结果被
 *   Electron 当作"asar 包内的文件"去查 header, 报:
 *
 *     ENOENT, not found in C:\...\resources\app.asar
 *
 *   解法: Electron 主进程里用 original-fs (未打补丁的原始 fs), 普通
 *   Node 环境 (单元测试 / CLI) 自动回退到 node:fs。
 */

import * as nodeFs from "fs";

type FsLike = typeof nodeFs;

function pickFs(): FsLike {
  // Electron 主进程内置 original-fs; require 失败说明是纯 Node, 直接用。
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const originalFs = require("original-fs");
    if (originalFs && typeof originalFs.readFileSync === "function") {
      return originalFs as FsLike;
    }
  } catch {
    /* 非 Electron 环境 */
  }
  return nodeFs;
}

export const fs: FsLike = pickFs();
