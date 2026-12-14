/**
 * 构建后处理: 把非 TS 的静态资源复制到 dist。
 *
 * TS 只编译 .ts, renderer 的 HTML / CSS / JS 是静态资源, 需要单独搬运。
 * 用法: node tools/copy-assets.js
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

/** 需要复制静态资源的包 */
const TARGETS = [
  {
    pkg: path.join(ROOT, "packages", "controller"),
    // 资源目录相对 src
    dirs: ["renderer"],
  },
];

/**
 * 载荷侧的运行时 JS 模块 (纯 JS, 因为要随注入载荷一起跑在希沃管家的
 * Electron 里, 不能是编译产物)。
 *
 * 控制器需要其中的 manifest (功能清单) 来渲染 UI。跨包直接 require
 * 源码会破坏 controller 的 rootDir 约束, 因此构建期复制一份到 dist。
 */
const PAYLOAD_MODULES = [
  {
    from: path.join(ROOT, "packages", "payload", "src", "aura", "manifest"),
    to: path.join(ROOT, "packages", "controller", "dist", "manifest"),
  },
];

/** 单文件搬运: payload 的默认配置 → controller/dist/payload-default.json */
const PAYLOAD_FILES = [
  {
    from: path.join(
      ROOT,
      "packages",
      "payload",
      "src",
      "aura",
      "init",
      "shared",
      "default.json"
    ),
    to: path.join(ROOT, "packages", "controller", "dist", "payload-default.json"),
  },
];

/**
 * 安装引擎 (TS 编译产物) → controller/dist/installer/
 *
 * 控制器通过运行时 require 装载它 (见 packages/controller/src/main/installer.ts)。
 * 跨包直接 import 源码会破坏 controller 的 rootDir 约束, 因此走复制。
 */
const INSTALLER_DIST = [
  {
    from: path.join(ROOT, "tools", "installer", "dist"),
    to: path.join(ROOT, "packages", "controller", "dist", "installer"),
  },
];

let copied = 0;

for (const target of TARGETS) {
  for (const dir of target.dirs) {
    const srcDir = path.join(target.pkg, "src", dir);
    const outDir = path.join(target.pkg, "dist", dir);
    if (!fs.existsSync(srcDir)) continue;

    fs.mkdirSync(outDir, { recursive: true });

    const walk = (src, out) => {
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const o = path.join(out, entry.name);
        if (entry.isDirectory()) {
          fs.mkdirSync(o, { recursive: true });
          walk(s, o);
        } else if (entry.isFile()) {
          fs.copyFileSync(s, o);
          copied += 1;
        }
      }
    };

    walk(srcDir, outDir);
    console.log(`[assets] ${path.relative(ROOT, srcDir)} -> ${path.relative(ROOT, outDir)}`);
  }
}

for (const mod of PAYLOAD_MODULES) {
  if (!fs.existsSync(mod.from)) {
    console.warn(`[assets] 跳过 (不存在): ${path.relative(ROOT, mod.from)}`);
    continue;
  }
  fs.mkdirSync(mod.to, { recursive: true });

  const walk = (src, out) => {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const o = path.join(out, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(o, { recursive: true });
        walk(s, o);
      } else if (entry.isFile()) {
        fs.copyFileSync(s, o);
        copied += 1;
      }
    }
  };

  walk(mod.from, mod.to);
  console.log(
    `[assets] ${path.relative(ROOT, mod.from)} -> ${path.relative(ROOT, mod.to)}`
  );
}

for (const file of PAYLOAD_FILES) {
  if (!fs.existsSync(file.from)) {
    console.warn(`[assets] 跳过 (不存在): ${path.relative(ROOT, file.from)}`);
    continue;
  }
  fs.mkdirSync(path.dirname(file.to), { recursive: true });
  fs.copyFileSync(file.from, file.to);
  copied += 1;
  console.log(
    `[assets] ${path.relative(ROOT, file.from)} -> ${path.relative(ROOT, file.to)}`
  );
}

for (const mod of INSTALLER_DIST) {
  if (!fs.existsSync(mod.from)) {
    console.warn(`[assets] 跳过 (不存在): ${path.relative(ROOT, mod.from)}`);
    continue;
  }
  fs.mkdirSync(mod.to, { recursive: true });

  const walk = (src, out) => {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const o = path.join(out, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(o, { recursive: true });
        walk(s, o);
      } else if (entry.isFile()) {
        fs.copyFileSync(s, o);
        copied += 1;
      }
    }
  };

  walk(mod.from, mod.to);
  console.log(
    `[assets] ${path.relative(ROOT, mod.from)} -> ${path.relative(ROOT, mod.to)}`
  );
}

console.log(`[assets] copied ${copied} file(s)`);
