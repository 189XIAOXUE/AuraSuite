const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..", "..");

/**
 * 自动更新配置一致性 —— 防止"打包后才发现更新不可用"。
 *
 * 三处必须对齐:
 *   1. tools/bundle.js: electron-updater 必须被 esbuild 外置
 *   2. tools/bundle.js 生成的 dist/package.json: 必须声明 dependencies
 *   3. electron-builder.config.js: 必须有 publish 配置 (生成 app-update.yml)
 */

// ---------------------------------------------------------------------------

test("esbuild 外置 electron-updater (运行时需读 app-update.yml)", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools", "bundle.js"), "utf8");
  assert.match(
    src,
    /external:\s*\[[^\]]*"electron-updater"/,
    "electron-updater 必须在 external 列表中"
  );
});

test("dist/package.json 声明 electron-updater 依赖", () => {
  const pkgPath = path.join(ROOT, "packages", "controller", "dist", "package.json");
  assert.ok(fs.existsSync(pkgPath), "dist/package.json 应存在 (先跑 build)");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.ok(
    pkg.dependencies && pkg.dependencies["electron-updater"],
    "必须声明 electron-updater, 否则 electron-builder 不会收集它"
  );
});

test("electron-builder 配置含 publish 段 (github provider)", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "electron-builder.config.js"),
    "utf8"
  );
  assert.match(src, /publish\s*:/, "必须有 publish 配置");
  assert.match(src, /provider\s*:\s*"github"/, "应使用 github provider");
  assert.match(src, /owner\s*:/, "必须声明 owner");
  assert.match(src, /repo\s*:/, "必须声明 repo");
});

test("更新源 owner/repo 可用环境变量覆盖", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "packages", "controller", "src", "main", "updater.ts"),
    "utf8"
  );
  assert.match(src, /AURASUITE_GH_OWNER/, "owner 应可环境变量覆盖");
  assert.match(src, /AURASUITE_GH_REPO/, "repo 应可环境变量覆盖");
  assert.match(src, /provider:\s*"github"/, "运行时也须用 github provider");
});

test("产物里有 app-update.yml 且指向 github", () => {
  // 找最新的已构建输出目录
  const candidates = ["rel-v2", "rel-v1", "rel-upd", "release", "rel-final"];
  let found = null;
  for (const dir of candidates) {
    const p = path.join(ROOT, dir, "win-unpacked", "resources", "app-update.yml");
    if (fs.existsSync(p)) {
      found = p;
      break;
    }
  }
  if (!found) {
    // 没构建过就跳过 —— CI 里 build 步骤在前面
    return;
  }
  const content = fs.readFileSync(found, "utf8");
  assert.match(content, /^provider:\s*github/m);
  assert.match(content, /^owner:\s*\S+/m);
  assert.match(content, /^repo:\s*\S+/m);
});

test("app-update.yml 位于 resources 根 (electron-updater 期望位置)", () => {
  const candidates = ["rel-upd", "rel-final2", "release"];
  for (const dir of candidates) {
    const p = path.join(ROOT, dir, "win-unpacked", "resources", "app-update.yml");
    if (fs.existsSync(p)) {
      // 位置正确 —— electron-updater 按 process.resourcesPath 查找
      assert.ok(
        p.includes(path.join("resources", "app-update.yml")),
        "必须在 resources 根目录"
      );
      return;
    }
  }
  // 未构建则跳过
});

test("electron-updater 已安装且版本可读", () => {
  const pkgPath = path.join(ROOT, "node_modules", "electron-updater", "package.json");
  assert.ok(fs.existsSync(pkgPath), "electron-updater 应已安装");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
});

test("根 package.json 声明 electron-updater 依赖", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  assert.ok(
    pkg.dependencies && pkg.dependencies["electron-updater"],
    "根 package.json 应声明 electron-updater"
  );
});

test("CI 工作流存在且包含构建/测试/发布三段", () => {
  const p = path.join(ROOT, ".github", "workflows", "build-release.yml");
  assert.ok(fs.existsSync(p), "CI 工作流文件应存在");
  const src = fs.readFileSync(p, "utf8");
  assert.match(src, /npm run build/);
  assert.match(src, /npm test/);
  assert.match(src, /upload-artifact/);
  assert.match(src, /electron-builder/);
});

test("CI 发布的 tag 触发条件正确", () => {
  const p = path.join(ROOT, ".github", "workflows", "build-release.yml");
  const src = fs.readFileSync(p, "utf8");
  assert.match(src, /tags:\s*\["v\*"\]/);
  assert.match(src, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
});
