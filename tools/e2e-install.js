/**
 * 安装引擎端到端演练 —— 在真实目录结构上跑完整安装/卸载。
 *
 * 用法: node tools/e2e-install.js
 *
 * 构造一个与真实希沃管家同构的假安装目录, 走完:
 *   安装 → 校验注入结果 → 卸载 → 校验还原
 * 并输出每一步的实测数据。
 */
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const INSTALLER = path.join(ROOT, "tools", "installer", "dist");

const { createAsar, extractAsar } = require(path.join(INSTALLER, "asar.js"));
const { install, uninstall, checkStatus } = require(path.join(
  INSTALLER,
  "install.js"
));
const { detectTarget } = require(path.join(INSTALLER, "detect.js"));

let failures = 0;
function check(name, ok, extra = "") {
  console.log(
    `${ok ? "  ok  " : " FAIL "} ${name}${extra ? " — " + extra : ""}`
  );
  if (!ok) failures += 1;
}

const SAMPLE_MAIN_JS = [
  "var e={},t={};function n(e){return e.exports}n.d=function(e){t[e]=!0,o.l=!0,o.exports}n.m=e,n.r=n,n.o=function(e,t){n.o(e,t||0)};",
  "let f=new s(Object.assign({},{transparent:!0,frame:!1}));",
  "f.webContents=new WebContentsView({webPreferences:{enableRemoteModule:!0,devTools:!!c.canOpenDevTool},parent:this.parentWindow||null});",
].join("\n");

/** 真实载荷目录: packages/payload/src */
const PAYLOAD_DIR = path.join(ROOT, "packages", "payload", "src");

(async () => {
  console.log("[e2e-install] 构造假管家安装目录…");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-e2e-"));
  const assistantDir = path.join(
    root,
    "SeewoService_1.6.7.4018",
    "SeewoServiceAssistant"
  );
  const resourcesDir = path.join(assistantDir, "resources");
  fs.mkdirSync(path.join(resourcesDir, "app.asar.unpacked"), {
    recursive: true,
  });

  const src = path.join(root, "asarsrc");
  fs.mkdirSync(path.join(src, "assets"), { recursive: true });
  fs.writeFileSync(path.join(src, "main.js"), SAMPLE_MAIN_JS, "utf8");
  fs.writeFileSync(path.join(src, "assets", "icon.png"), "ICONDATA");
  fs.writeFileSync(path.join(src, "package.json"), '{"name":"fake"}');
  // 管家 asar 必须含这些目录节点, 否则结构校验会判定为损坏
  for (const dir of ["node_modules", "addons", "config"]) {
    fs.mkdirSync(path.join(src, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(src, "node_modules", "@cvte"), { recursive: true });
  fs.writeFileSync(path.join(src, "node_modules", "@cvte", "pkg.json"), "{}");
  createAsar(src, path.join(resourcesDir, "app.asar"));
  fs.writeFileSync(path.join(assistantDir, "SeewoServiceAssistant.exe"), "MZ");
  fs.writeFileSync(path.join(assistantDir, "Verify.json"), '[{"k":1}]');

  const originalAsar = fs.readFileSync(path.join(resourcesDir, "app.asar"));

  // ---- 探测 ----
  console.log("[e2e-install] 探测目标…");
  const target = detectTarget(root);
  check("探测到目标目录", target !== null);
  if (!target) {
    process.exit(1);
  }
  console.log(
    `         resources: ${path.relative(root, target.resourcesDir)}`
  );

  // ---- 状态 ----
  let status = await checkStatus(target);
  check("初始状态: 未安装", status.installed === false);
  check("初始状态: 无备份", status.hasBackup === false);

  // ---- 安装 ----
  console.log("[e2e-install] 执行安装…");
  const steps = [];
  const result = await install({
    payloadDir: PAYLOAD_DIR,
    target,
    killProcessesFirst: false,
    restartAfter: false,
    onProgress: (pct, step) => steps.push(`${pct}% ${step}`),
  });

  check("安装成功", result.ok === true);
  check("标记为首次安装", result.firstInstall === true);
  check("创建了备份", fs.existsSync(result.backupPath));
  console.log(`         耗时 ${result.elapsedMs}ms, ${steps.length} 个进度步骤`);
  console.log(`         末步: ${steps[steps.length - 1]}`);

  // ---- 校验注入 ----
  console.log("[e2e-install] 校验注入结果…");
  const checkDir = path.join(root, "check");
  extractAsar(target.asarPath, checkDir);
  const patchedMain = fs.readFileSync(path.join(checkDir, "main.js"), "utf8");

  check(
    "main.js 含 hook require",
    patchedMain.includes('require("./hook.js")')
  );
  check(
    "main.js 含 zeron require",
    patchedMain.includes('require("./zeron.js")')
  );
  check(
    "main.js 含 hook 调用",
    patchedMain.includes("hook({ central: n")
  );
  check("main.js 含 preload 注入", patchedMain.includes("preload: __dirname"));

  for (const entry of ["hook.js", "preload.js", "zeron.js"]) {
    check(
      `asar 根含 ${entry}`,
      fs.existsSync(path.join(checkDir, entry))
    );
  }
  check(
    "原有资源保留",
    fs.existsSync(path.join(checkDir, "assets", "icon.png"))
  );

  check(
    "载荷已释放到 resources/aura",
    fs.existsSync(path.join(resourcesDir, "aura", "manifest", "index.js"))
  );
  check(
    "载荷 core 已释放",
    fs.existsSync(path.join(resourcesDir, "aura", "channel", "client.js"))
  );
  check(
    "Verify.json 已置空",
    fs.readFileSync(path.join(assistantDir, "Verify.json"), "utf8") === "[]"
  );

  // ---- 状态 ----
  status = await checkStatus(target);
  check("安装后状态: 已注入", status.installed === true);
  check("安装后状态: 有备份", status.hasBackup === true);

  // ---- 二次安装幂等 ----
  console.log("[e2e-install] 二次安装 (幂等性)…");
  const second = await install({
    payloadDir: PAYLOAD_DIR,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });
  check("二次安装成功", second.ok === true);
  check("二次安装不视为首次", second.firstInstall === false);

  extractAsar(target.asarPath, checkDir);
  const main2 = fs.readFileSync(path.join(checkDir, "main.js"), "utf8");
  check(
    "二次安装未重复注入 hook",
    (main2.match(/require\("\.\/hook\.js"\)/g) || []).length === 1
  );

  // ---- 卸载 ----
  console.log("[e2e-install] 执行卸载…");
  const un = await uninstall(target);
  check("卸载成功", un.ok === true);

  const restored = fs.readFileSync(path.join(resourcesDir, "app.asar"));
  check(
    "原版 asar 已还原 (字节级一致)",
    Buffer.compare(restored, originalAsar) === 0,
    `原 ${originalAsar.length}B / 还原 ${restored.length}B`
  );
  check(
    "载荷目录已清除",
    !fs.existsSync(path.join(resourcesDir, "aura"))
  );

  // ---- 清理 ----
  fs.rmSync(root, { recursive: true, force: true });

  console.log(
    failures === 0
      ? "\n[e2e-install] 全部通过"
      : `\n[e2e-install] ${failures} 项失败`
  );
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error("[e2e-install] 异常:", err);
  process.exit(1);
});
