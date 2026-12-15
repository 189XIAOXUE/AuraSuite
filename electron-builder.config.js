/**
 * electron-builder 配置 (CommonJS)。
 *
 * 产物:
 *   release/AuraSuite-<version>-portable.exe   —— 免安装绿色版
 *   release/AuraSuite-<version>-win-x64-nsis.exe —— NSIS 安装包
 *
 * 应用内容来自 tools/bundle.js 的 esbuild 产物 (单文件, 不依赖 node_modules)。
 * 载荷 (payload) 不打进应用本体 —— 它要注入希沃管家的 app.asar,
 * 由 P3 的安装引擎在安装时从 resources/payload 释放过去。
 */
const pkg = require("./package.json");

const version = pkg.version;

module.exports = {
  appId: "cn.hugoaura.aurasuite",
  productName: "AuraSuite",
  copyright: "Copyright (C) HugoAura-CE contributors. GPL-3.0-or-later",
  directories: {
    output: "release",
    buildResources: "build",
    // 应用根 = esbuild 产物目录。内含 package.json 指向 main/index.cjs,
    // electron-builder 只需收集这一个目录, 不必遍历 workspace 的
    // node_modules (软链会被依赖收集漏掉)。
    app: "packages/controller/dist",
  },
  files: [
    "main/**/*",
    "preload/**/*",
    "renderer/**/*",
    "manifest/**/*",
    "installer/**/*",
    "payload-default.json",
    "package.json",
    "!**/*.map",
  ],
  extraResources: [
    // 注入载荷: 安装时释放到希沃管家 resources 目录
    {
      from: "packages/payload/src",
      to: "payload",
      filter: ["**/*"],
    },
    // 安装引擎 (控制器运行时 require 装载)
    {
      from: "packages/controller/dist/installer",
      to: "installer",
      filter: ["**/*"],
    },
    // 许可证必须随二进制分发 (GPL-3.0 要求)
    { from: "LICENSE", to: "LICENSE" },
    { from: "NOTICE", to: "NOTICE" },
  ],
  win: {
    target: [
      { target: "portable", arch: ["x64"] },
      { target: "nsis", arch: ["x64"] },
    ],
    artifactName: "${productName}-${version}-${arch}-${target}.${ext}",
    // 打包后应用目录名 (默认 win-unpacked)
    // 自签名会造成 SmartScreen 拦截, 这里不做签名, 保持可复现
  },
  portable: {
    artifactName: "${productName}-${version}-portable.${ext}",
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: "AuraSuite",
    artifactName: "${productName}-${version}-setup.${ext}",
  },
  compression: "normal",
  asar: true,

  /**
   * 发布配置 —— electron-builder 依此生成 app-update.yml 与 latest.yml,
   * electron-updater 运行时读取它们来实现检查/下载更新。
   *
   * provider: "github" —— 更新源指向 GitHub Releases:
   *   https://github.com/<owner>/<repo>/releases/latest/download/latest.yml
   * 公开仓库无需 token, 客户端直接下载。
   *
   * owner/repo 可用环境变量覆盖:
   *   AURASUITE_GH_OWNER / AURASUITE_GH_REPO
   *
   * CI 发布时用 --publish never 避免自动上传; 手动发布用
   *   npx electron-builder --win --publish always
   */
  publish: [
    {
      provider: "github",
      owner: process.env.AURASUITE_GH_OWNER || "HugoAura-CE",
      repo: process.env.AURASUITE_GH_REPO || "AuraSuite",
      channel: "latest",
    },
  ],
};
