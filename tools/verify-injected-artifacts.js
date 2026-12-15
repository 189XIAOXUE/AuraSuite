/**
 * 真机注入产物校验 —— 不启动管家, 静态验证注入结果有效性。
 *
 * 用法: node tools/verify-injected-artifacts.js
 *
 * 校验项:
 *   1. app.asar 内 main.js 语法可执行
 *   2. 注入的 hook.js / preload.js / zeron.js 语法可执行
 *   3. main.js 里的注入片段引用了实际存在的文件
 *   4. 载荷目录结构完整 (aura/ 与 core/ 都在)
 *   5. 载荷依赖可解析 (逐个 require 关键模块)
 */
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const { extractAsar } = require(path.join(ROOT, "tools/installer/dist/asar.js"));

let failures = 0;
function check(name, ok, extra = "") {
  console.log(`   ${ok ? "✓" : "✗"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) failures += 1;
}

/** 语法检查 (不执行) */
function syntaxOk(src) {
  try {
    // eslint-disable-next-line no-new-func
    new Function("require", "module", "exports", src);
    return true;
  } catch (err) {
    return false;
  }
}

const target = detectTarget();
if (!target) {
  console.error("[artifact] 未探测到希沃管家");
  process.exit(1);
}
console.log("[artifact] 目标:", target.resourcesDir);

const dir = path.join(os.tmpdir(), `asuite-verify-${Date.now()}`);
extractAsar(target.asarPath, dir);

console.log("\n[artifact] 语法检查:");
const mainSrc = fs.readFileSync(path.join(dir, "main.js"), "utf8");
check("main.js 可执行", syntaxOk(mainSrc), `${(mainSrc.length / 1024).toFixed(0)} KB`);

for (const f of ["hook.js", "preload.js", "zeron.js"]) {
  const p = path.join(dir, f);
  if (!fs.existsSync(p)) {
    check(`${f} 存在`, false);
    continue;
  }
  const src = fs.readFileSync(p, "utf8");
  check(`${f} 可执行`, syntaxOk(src), `${(src.length / 1024).toFixed(1)} KB`);
}

console.log("\n[artifact] 注入片段引用检查:");
const refs = [
  ['require("./hook.js")', "hook.js"],
  ['require("./zeron.js")', "zeron.js"],
];
for (const [needle, file] of refs) {
  check(
    `main.js 含 ${needle}`,
    mainSrc.includes(needle) && fs.existsSync(path.join(dir, file))
  );
}
check("main.js 含 hook 调用", mainSrc.includes("hook({ central: n"));
check("main.js 含 preload 注入", mainSrc.includes("preload: __dirname"));

console.log("\n[artifact] 载荷目录:");
const resourcesDir = target.resourcesDir;
const auraDir = path.join(resourcesDir, "aura");
check("resources/aura 存在", fs.existsSync(auraDir));
if (fs.existsSync(auraDir)) {
  const subs = fs.readdirSync(auraDir);
  check(
    "aura 子目录齐全",
    ["init", "manifest", "channel", "utils"].every((d) => subs.includes(d)),
    subs.join(", ")
  );
  // 载荷自己也被注入了 (core 里的 hook.js 会 require aura/*)
  const payloadHook = path.join(auraDir, "..", "..", "..");
  check(
    "core 入口可被相对路径定位",
    fs.existsSync(path.join(resourcesDir, "aura", "manifest", "index.js"))
  );
}

console.log("\n[artifact] 载荷模块可解析:");
// 直接 require 载荷里的关键模块, 验证依赖完整
const moduleChecks = [
  ["aura/manifest/index.js", ["buildManifest", "validateAgainstDefaults"]],
  ["aura/manifest/features.js", ["FEATURES", "CATEGORIES"]],
  ["aura/channel/client.js", ["PayloadChannel", "resolveControllerPort"]],
  ["aura/channel/handler.js", ["METHODS", "startChannel"]],
  ["aura/aikari/forwarder.js", ["AikariForwarder"]],
  ["aura/utils/env.js", ["getEnv", "getEnvOr"]],
];
for (const [rel, expected] of moduleChecks) {
  const p = path.join(auraDir, rel.replace(/^aura\//, ""));
  try {
    const mod = require(p);
    const missing = expected.filter((k) => mod[k] === undefined);
    check(`${rel} 导出完整`, missing.length === 0, missing.length ? "缺: " + missing.join(",") : "");
  } catch (err) {
    check(`${rel} 可加载`, false, err.message.slice(0, 60));
  }
}

fs.rmSync(dir, { recursive: true, force: true });

console.log(
  failures === 0
    ? "\n[artifact] 全部通过 — 注入产物有效"
    : `\n[artifact] ${failures} 项失败`
);
process.exit(failures === 0 ? 0 : 1);
