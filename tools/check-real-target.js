/**
 * 真机锚点只读校验 —— 不修改希沃管家, 只检查 main.js 能否被注入。
 *
 * 用法: node tools/check-real-target.js
 */
const path = require("node:path");
const fs = require("node:fs");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const { readAsarFile } = require(path.join(ROOT, "tools/installer/dist/asar.js"));
const { patchMainJsSource } = require(path.join(ROOT, "tools/installer/dist/patch.js"));

const target = detectTarget();
if (!target) {
  console.error("[check] 未探测到希沃管家");
  process.exit(1);
}

console.log("[check] 目标:", target.resourcesDir);
console.log(
  "[check] asar 大小:",
  (fs.statSync(target.asarPath).size / 1024 / 1024).toFixed(2),
  "MB"
);

let src;
try {
  src = readAsarFile(target.asarPath, "main.js").toString("utf8");
} catch (err) {
  console.error("[check] 读取 main.js 失败:", err.message);
  process.exit(1);
}

console.log("[check] main.js 大小:", (src.length / 1024).toFixed(1), "KB");

const { report } = patchMainJsSource(src);
console.log("[check] 锚点匹配:");
let allOk = true;
for (const a of report.anchors) {
  console.log(`   ${a.applied ? "✓" : "✗"} ${a.id} — ${a.desc}`);
  if (!a.applied) {
    allOk = false;
    console.log(`     原因: ${a.error}`);
  }
}

// 看看实际长什么样, 便于人工适配新锚点
if (!allOk) {
  console.log("\n[check] 关键片段上下文:");
  for (const needle of [
    "o.l=!0,o.exports",
    "let f=new s(Object.assign",
    "enableRemoteModule",
    "parent:this.parentWindow",
  ]) {
    const idx = src.indexOf(needle);
    if (idx >= 0) {
      console.log(`   [${needle}] @${idx}: …${src.slice(Math.max(0, idx - 40), idx + 80)}…`);
    } else {
      console.log(`   [${needle}] 未找到`);
    }
  }
}

console.log(allOk ? "\n[check] 全部锚点可注入" : "\n[check] 存在失效锚点, 需适配");
process.exit(allOk ? 0 : 2);
