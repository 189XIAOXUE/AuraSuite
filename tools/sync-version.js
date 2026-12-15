/**
 * 版本号单一来源 —— 构建期把根 package.json 的版本号注入到所有需要的位置。
 *
 * 背景: 版本号曾散落三处且互相不一致:
 *   - 根 package.json        "1.0.0"
 *   - packages/shared        AURASUITE_VERSION 常量
 *   - packages/payload/.../preload.js  硬编码 "v0.3.2" (还是上游 HugoAura 的值)
 *
 * 现在根 package.json 是唯一事实来源, 构建时同步到其余两处。
 *
 * 用法: node tools/sync-version.js
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const rootPkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
);
const version = rootPkg.version;

/** 把版本号写成带 v 前缀的载荷版本 */
const payloadVersion = `v${version}`;

let changed = 0;

// ---- 1. shared 的 AURASUITE_VERSION ----
const sharedPath = path.join(ROOT, "packages", "shared", "src", "index.ts");
if (fs.existsSync(sharedPath)) {
  let src = fs.readFileSync(sharedPath, "utf8");
  const next = src.replace(
    /export const AURASUITE_VERSION\s*=\s*"[^"]*";/,
    `export const AURASUITE_VERSION = "${version}";`
  );
  if (next !== src) {
    fs.writeFileSync(sharedPath, next, "utf8");
    changed += 1;
    console.log(`[version] shared: ${version}`);
  }
}

// ---- 2. payload 的 preload.js ----
const preloadPath = path.join(
  ROOT,
  "packages",
  "payload",
  "src",
  "core",
  "preload.js"
);
if (fs.existsSync(preloadPath)) {
  let src = fs.readFileSync(preloadPath, "utf8");
  const next = src.replace(
    /const __AURA_VERSION__\s*=\s*"[^"]*";/,
    `const __AURA_VERSION__ = "${payloadVersion}";`
  );
  if (next !== src) {
    fs.writeFileSync(preloadPath, next, "utf8");
    changed += 1;
    console.log(`[version] payload preload: ${payloadVersion}`);
  }
}

// ---- 3. 各子包 package.json ----
for (const pkg of ["packages/shared", "packages/controller", "packages/payload"]) {
  const p = path.join(ROOT, pkg, "package.json");
  if (!fs.existsSync(p)) continue;
  const json = JSON.parse(fs.readFileSync(p, "utf8"));
  if (json.version !== version) {
    json.version = version;
    fs.writeFileSync(p, JSON.stringify(json, null, 2) + "\n", "utf8");
    changed += 1;
    console.log(`[version] ${pkg}/package.json: ${version}`);
  }
  // workspace 依赖必须保持 "*" 或 "workspace:*" 协议 ——
  // 改成固定版本号会破坏 npm workspaces 的软链解析。
  if (
    json.dependencies?.["@aurasuite/shared"] &&
    json.dependencies["@aurasuite/shared"] !== "*" &&
    json.dependencies["@aurasuite/shared"] !== "workspace:*"
  ) {
    json.dependencies["@aurasuite/shared"] = "*";
    fs.writeFileSync(p, JSON.stringify(json, null, 2) + "\n", "utf8");
    console.log(`[version] ${pkg} 的 shared 依赖 → "*" (保持 workspace 协议)`);
  }
}

console.log(
  changed === 0
    ? `[version] 已是最新 (${version})`
    : `[version] 同步 ${changed} 处 → ${version}`
);
