const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// 仓库根: packages/controller/test/ → 上三级
const ROOT = path.resolve(__dirname, "..", "..", "..");

/**
 * 版本号一致性 —— 防止 "改了 A 忘了 B" 的经典漂移。
 *
 * 版本号事实来源: 根 package.json
 */

// ---------------------------------------------------------------------------

test("shared 的 AURASUITE_VERSION 与根 package.json 一致", () => {
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  const shared = fs.readFileSync(
    path.join(ROOT, "packages", "shared", "src", "index.ts"),
    "utf8"
  );
  const m = shared.match(/export const AURASUITE_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(m, "应能解析出 AURASUITE_VERSION");
  assert.equal(m[1], rootPkg.version, "版本号应与根 package.json 一致");
});

test("payload 的 __AURA_VERSION__ 与根 package.json 一致", () => {
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  const preload = fs.readFileSync(
    path.join(ROOT, "packages", "payload", "src", "core", "preload.js"),
    "utf8"
  );
  const m = preload.match(/const __AURA_VERSION__\s*=\s*"([^"]+)"/);
  assert.ok(m, "应能解析出 __AURA_VERSION__");
  assert.equal(
    m[1],
    `v${rootPkg.version}`,
    "载荷版本号应为 v + 根版本号"
  );
  assert.ok(
    !m[1].startsWith("v0.3"),
    "不应残留上游 HugoAura 的版本号"
  );
});

test("各子包 package.json 版本号一致", () => {
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  for (const pkg of ["packages/shared", "packages/controller", "packages/payload"]) {
    const p = path.join(ROOT, pkg, "package.json");
    if (!fs.existsSync(p)) continue;
    const json = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.equal(json.version, rootPkg.version, `${pkg} 版本号应一致`);
  }
});

test("子包对 @aurasuite/shared 的依赖使用 workspace 协议", () => {
  const p = path.join(ROOT, "packages", "controller", "package.json");
  const json = JSON.parse(fs.readFileSync(p, "utf8"));
  const dep =
    json.dependencies?.["@aurasuite/shared"] ??
    json.devDependencies?.["@aurasuite/shared"];
  assert.ok(dep, "应声明对 shared 的依赖");
  // workspace 协议: npm 用软链链接, 固定版本号会导致链接解析失败
  assert.ok(
    dep === "*" || dep === "workspace:*",
    `依赖应为 "*" 或 "workspace:*", 实际 ${dep}`
  );
});

test("版本号符合 semver", () => {
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  assert.match(
    rootPkg.version,
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/,
    "版本号应为 semver"
  );
});
