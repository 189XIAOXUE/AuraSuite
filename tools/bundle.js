/**
 * esbuild 打包脚本 —— 把控制器打成自包含的单文件 JS。
 *
 * 为什么用 esbuild 而不是直接 tsc 输出 + electron-builder 收文件:
 *   1. @aurasuite/shared 是 workspace 软链, electron-builder 的依赖收集
 *      不认软链, 打包后会缺模块 ("no node modules found in collection")。
 *   2. 载荷侧 manifest 是纯 JS (要随注入跑在管家 Electron 里), 跨语言
 *      边界直接 require 源码会被 tsc 的 rootDir 约束挡住。
 *   esbuild 一次性把这些都解析进来, 产出无需 node_modules 的单文件。
 */
const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const CTRL = path.join(ROOT, "packages", "controller");
const OUT = path.join(CTRL, "dist");

/** @type {esbuild.BuildOptions} */
const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outExtension: { ".js": ".cjs" },
  sourcemap: true,
  minify: false,
  logLevel: "info",
  // electron 由运行时提供, 不能打进产物
  //
  // electron-updater 也必须外置: 它在运行时读 electron-builder 生成的
  // app-update.yml (位于 resources/), 且内部用动态 require 加载 provider
  // 实现 —— 内联进 bundle 会导致更新源配置读不到。
  // 外置后由 electron-builder 的依赖收集打进 app.asar/node_modules。
  external: ["electron", "electron-updater"],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
};

async function main() {
  fs.mkdirSync(path.join(OUT, "main"), { recursive: true });
  fs.mkdirSync(path.join(OUT, "preload"), { recursive: true });

  // ---- 主进程 ----
  await esbuild.build({
    ...common,
    entryPoints: [path.join(CTRL, "src", "main", "index.ts")],
    outfile: path.join(OUT, "main", "index.cjs"),
  });

  // ---- preload ----
  await esbuild.build({
    ...common,
    entryPoints: [path.join(CTRL, "src", "preload", "index.ts")],
    outfile: path.join(OUT, "preload", "index.cjs"),
  });

  // ---- 应用清单 (electron-builder 的 directories.app 指向本目录) ----
  const rootPkg = require(path.join(ROOT, "package.json"));
  const version = rootPkg.version;
  fs.writeFileSync(
    path.join(OUT, "package.json"),
    JSON.stringify(
      {
        name: "AuraSuite",
        version,
        description: "AuraSuite - 希沃管家增强控制台",
        license: "GPL-3.0-or-later",
        author: "HugoAura-CE contributors",
        main: "main/index.cjs",
        // electron-updater 被 esbuild 外置 (见 common.external),
        // 必须在这里声明, electron-builder 才会把它收集进 app.asar。
        // 不声明的话运行时 require 会失败, 自动更新整体不可用。
        dependencies: {
          "electron-updater": rootPkg.dependencies?.["electron-updater"] ?? "*",
        },
      },
      null,
      2
    ),
    "utf8"
  );

  console.log("[bundle] 控制器已打包为单文件");
}

main().catch((err) => {
  console.error("[bundle] 失败:", err);
  process.exit(1);
});
