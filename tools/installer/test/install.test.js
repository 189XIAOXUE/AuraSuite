const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAsar, readAsarFile, extractAsar } = require("../dist/asar.js");
const {
  install,
  uninstall,
  checkStatus,
  InstallError,
  isAsarStructurallySound,
} = require("../dist/install.js");
const { detectTarget, resolveTargetLayout } = require("../dist/detect.js");

// ---------------------------------------------------------------------------
// 测试夹具: 构造一个假的希沃管家安装目录
// ---------------------------------------------------------------------------

/**
 * 造一个结构完整的假管家目录:
 *   <root>/SeewoService_1.0.0/SeewoServiceAssistant/
 *     SeewoServiceAssistant.exe
 *     Verify.json
 *     resources/
 *       app.asar          (含 main.js)
 *       app.asar.unpacked/
 */
function makeFakeTarget(root, mainJsContent) {
  const assistantDir = path.join(
    root,
    "SeewoService_1.0.0",
    "SeewoServiceAssistant"
  );
  const resourcesDir = path.join(assistantDir, "resources");
  fs.mkdirSync(path.join(resourcesDir, "app.asar.unpacked"), {
    recursive: true,
  });

  // 先在临时目录造 asar 源
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-fake-"));
  fs.writeFileSync(path.join(src, "main.js"), mainJsContent, "utf8");
  fs.mkdirSync(path.join(src, "assets"));
  fs.writeFileSync(path.join(src, "assets", "logo.png"), "PNGDATA");
  // 管家 asar 必须含这些目录节点, 否则 Electron 加载失败 (启动即退)
  for (const dir of ["node_modules", "addons", "config"]) {
    fs.mkdirSync(path.join(src, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(src, "node_modules", "@cvte"), { recursive: true });
  fs.writeFileSync(path.join(src, "node_modules", "@cvte", "pkg.json"), "{}");
  fs.writeFileSync(path.join(src, "package.json"), '{"name":"fake"}');
  createAsar(src, path.join(resourcesDir, "app.asar"));
  fs.rmSync(src, { recursive: true, force: true });

  fs.writeFileSync(
    path.join(assistantDir, "SeewoServiceAssistant.exe"),
    "MZ fake exe"
  );
  fs.writeFileSync(path.join(assistantDir, "Verify.json"), '[{"x":1}]');

  return { assistantDir, resourcesDir, asarPath: path.join(resourcesDir, "app.asar") };
}

/** 造一个载荷目录: payload/core/*.js + payload/aura/** */
function makeFakePayload(root) {
  const payloadDir = path.join(root, "payload");
  fs.mkdirSync(path.join(payloadDir, "core"), { recursive: true });
  fs.mkdirSync(path.join(payloadDir, "aura", "manifest"), { recursive: true });

  fs.writeFileSync(
    path.join(payloadDir, "core", "hook.js"),
    'const hook = require("./hook.js");\nmodule.exports = () => {};\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(payloadDir, "core", "preload.js"),
    "module.exports = { __AURA_VERSION__: 'v1.0.0' };\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(payloadDir, "core", "zeron.js"),
    "module.exports = (c) => c;\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(payloadDir, "aura", "manifest", "index.js"),
    "module.exports = { FEATURES: [] };\n",
    "utf8"
  );

  return payloadDir;
}

/** 与管家真实 main.js 一致的样本 (四处锚点齐全) */
const SAMPLE_MAIN_JS = [
  "var e={},t={};function n(e){return e.exports}n.d=function(e){t[e]=!0,o.l=!0,o.exports}n.m=e,n.r=n,n.o=function(e,t){n.o(e,t||0)};",
  "let f=new s(Object.assign({},{transparent:!0,frame:!1}));",
  "f.webContents=new WebContentsView({webPreferences:{enableRemoteModule:!0,devTools:!!c.canOpenDevTool},parent:this.parentWindow||null});",
].join("\n");

// ---------------------------------------------------------------------------

test("安装: 完整流程 —— 备份、注入、释放载荷、替换 asar", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-install-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));

  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  const steps = [];
  const result = await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
    onProgress: (pct, step) => steps.push([pct, step]),
  });

  assert.equal(result.ok, true);
  assert.equal(result.firstInstall, true, "首次安装应创建备份");

  // 备份存在
  assert.ok(
    fs.existsSync(path.join(fake.resourcesDir, "app.asar.bak")),
    "应创建原版备份"
  );

  // 新 asar 的 main.js 含四处注入
  const extractDir = path.join(root, "check");
  extractAsar(target.asarPath, extractDir);
  const patchedMain = fs.readFileSync(path.join(extractDir, "main.js"), "utf8");
  assert.ok(patchedMain.includes('require("./hook.js")'), "应注入 hook require");
  assert.ok(patchedMain.includes('require("./zeron.js")'), "应注入 zeron require");
  assert.ok(
    patchedMain.includes("hook({ central: n, windowName: this.wname, config: c })"),
    "应注入 hook 调用"
  );
  assert.ok(patchedMain.includes("preload: __dirname"), "应注入 preload");

  // core 三件套进了 asar 根
  for (const entry of ["hook.js", "preload.js", "zeron.js"]) {
    assert.ok(
      fs.existsSync(path.join(extractDir, entry)),
      `${entry} 应在 asar 根`
    );
  }

  // 原有资源未丢
  assert.ok(
    fs.existsSync(path.join(extractDir, "assets", "logo.png")),
    "原有资源应保留"
  );

  // 载荷已释放到 resources/aura
  assert.ok(
    fs.existsSync(
      path.join(fake.resourcesDir, "aura", "manifest", "index.js")
    ),
    "载荷应释放到 resources/aura"
  );

  // Verify.json 已置空
  assert.equal(
    fs.readFileSync(path.join(fake.assistantDir, "Verify.json"), "utf8"),
    "[]"
  );

  // 进度回调单调递增且到达 100
  const pcts = steps.map((s) => s[0]);
  assert.equal(pcts[pcts.length - 1], 100);
  for (let i = 1; i < pcts.length; i++) {
    assert.ok(pcts[i] >= pcts[i - 1], "进度应单调不减");
  }

  fs.rmSync(root, { recursive: true, force: true });
});

test("安装: 二次安装不覆盖原版备份", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-install2-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  await install({ payloadDir, target, killProcessesFirst: false, restartAfter: false });
  const backupAfterFirst = fs.readFileSync(
    path.join(fake.resourcesDir, "app.asar.bak"),
    "utf8"
  );

  const second = await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });
  assert.equal(second.firstInstall, false, "二次安装不应视为首次");
  assert.equal(
    fs.readFileSync(path.join(fake.resourcesDir, "app.asar.bak"), "utf8"),
    backupAfterFirst,
    "备份不应被二次安装覆盖"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("安装: 二次安装不会重复注入 main.js", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-install3-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  await install({ payloadDir, target, killProcessesFirst: false, restartAfter: false });
  await install({ payloadDir, target, killProcessesFirst: false, restartAfter: false });

  const extractDir = path.join(root, "check");
  extractAsar(target.asarPath, extractDir);
  const main = fs.readFileSync(path.join(extractDir, "main.js"), "utf8");
  assert.equal(
    (main.match(/require\("\.\/hook\.js"\)/g) || []).length,
    1,
    "hook require 不应重复"
  );
  assert.equal(
    (main.match(/require\("\.\/zeron\.js"\)/g) || []).length,
    1,
    "zeron require 不应重复"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("安装: 锚点失效时报明确错误, 且不破坏原 asar", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-install4-"));
  // main.js 结构与预期不符 (管家可能已升版)
  const fake = makeFakeTarget(root, "var x = 1; // 完全不同的结构");
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  const original = fs.readFileSync(fake.asarPath);

  await assert.rejects(
    () => install({ payloadDir, target, killProcessesFirst: false, restartAfter: false }),
    (err) => {
      assert.ok(err instanceof InstallError);
      assert.match(err.message, /注入失败/);
      assert.match(err.message, /版本可能已更新/);
      return true;
    }
  );

  assert.ok(
    Buffer.compare(fs.readFileSync(fake.asarPath), original) === 0,
    "失败后原 asar 应保持不变"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("安装: 载荷缺 core 目录时报错", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-install5-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const badPayload = path.join(root, "bad");
  fs.mkdirSync(badPayload, { recursive: true });

  await assert.rejects(
    () =>
      install({
        payloadDir: badPayload,
        target: {
          assistantDir: fake.assistantDir,
          resourcesDir: fake.resourcesDir,
          asarPath: fake.asarPath,
          unpackedDir: "",
        },
        killProcessesFirst: false,
        restartAfter: false,
      }),
    /缺少 core 目录/
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("卸载: 从备份还原原版 asar 并清除载荷", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-uninstall-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  const original = fs.readFileSync(fake.asarPath);
  await install({ payloadDir, target, killProcessesFirst: false, restartAfter: false });

  // 确认已被修改
  const patched = fs.readFileSync(fake.asarPath);
  assert.ok(Buffer.compare(original, patched) !== 0, "安装后 asar 应已改变");

  const result = await uninstall(target);
  assert.equal(result.ok, true);

  // 还原后内容与原版一致
  assert.ok(
    Buffer.compare(fs.readFileSync(fake.asarPath), original) === 0,
    "卸载后应还原原版 asar"
  );

  // 载荷目录已清除
  assert.equal(
    fs.existsSync(path.join(fake.resourcesDir, "aura")),
    false,
    "卸载后载荷目录应被清除"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("卸载: 无备份时报错而非静默损坏", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-uninstall2-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: "",
  };

  await assert.rejects(
    () => uninstall(target),
    /未找到原版备份/
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("状态检查: 未安装时反映真实状态", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-status-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: "",
  };

  let status = await checkStatus(target);
  assert.equal(status.installed, false);
  assert.equal(status.hasBackup, false);

  const payloadDir = makeFakePayload(path.join(root, "src"));
  await install({ payloadDir, target, killProcessesFirst: false, restartAfter: false });

  status = await checkStatus(target);
  assert.equal(status.installed, true);
  assert.equal(status.hasBackup, true);
  assert.equal(status.payloadPresent, true);

  fs.rmSync(root, { recursive: true, force: true });
});

test("探测: 假目录能被 detectTarget 找到并解析出布局", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-detect3-"));
  makeFakeTarget(root, SAMPLE_MAIN_JS);

  const found = detectTarget(root);
  assert.ok(found, "应探测到目标");
  assert.ok(found.resourcesDir.endsWith("resources"));
  assert.ok(found.assistantDir.endsWith("SeewoServiceAssistant"));
  assert.ok(fs.existsSync(found.asarPath));

  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 跨设备替换回归
// ---------------------------------------------------------------------------

test("安装: asar 替换全程在目标目录内, 不跨卷", async () => {
  // 真机踩坑: 曾经从系统临时目录 rename 到 Program Files, 报
  // "EXDEV: cross-device link not permitted"。这里断言目标目录内
  // 不残留 .new / .replaced 临时文件, 且替换后目录干净。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-xdev-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: path.join(fake.resourcesDir, "app.asar.unpacked"),
  };

  await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });

  const leftovers = fs
    .readdirSync(fake.resourcesDir)
    .filter((f) => f.endsWith(".new") || f.endsWith(".replaced"));
  assert.deepEqual(leftovers, [], "不应残留替换临时文件");

  fs.rmSync(root, { recursive: true, force: true });
});

test("安装: 备份文件在目标目录内且为原版", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-bak-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: "",
  };

  const original = fs.readFileSync(fake.asarPath);
  await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });

  const backup = path.join(fake.resourcesDir, "app.asar.bak");
  assert.ok(fs.existsSync(backup), "备份应在目标目录内");
  assert.ok(
    Buffer.compare(fs.readFileSync(backup), original) === 0,
    "备份内容应与原版一致"
  );

  // 备份中不应含注入
  const backupDir = path.join(root, "bakcheck");
  extractAsar(backup, backupDir);
  const backupMain = fs.readFileSync(path.join(backupDir, "main.js"), "utf8");
  assert.ok(
    !backupMain.includes('require("./hook.js")'),
    "备份不应含注入, 否则无法还原"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 坏 asar 自我修复
// ---------------------------------------------------------------------------

test("安装: 二次安装从原版备份重建, 不会在损坏产物上叠加", async () => {
  // 实测踩坑: 早期实现从"当前 app.asar"解包。若当前 asar 已损坏
  // (缺 node_modules / assets 目录节点), 解包后目录消失, 重新打包
  // 只会更坏 —— 每次安装都在丢内容, 且不可逆。
  //
  // 修复: 解包源改为原版备份 (app.asar.bak), 它永不被覆盖。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-repair-"));
  const fake = makeFakeTarget(root, SAMPLE_MAIN_JS);
  const payloadDir = makeFakePayload(path.join(root, "src"));
  const target = {
    assistantDir: fake.assistantDir,
    resourcesDir: fake.resourcesDir,
    asarPath: fake.asarPath,
    unpackedDir: "",
  };

  await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });

  // 模拟损坏: 把当前 asar 换成"缺目录"的版本
  const brokenSrc = path.join(root, "brokensrc");
  fs.mkdirSync(brokenSrc, { recursive: true });
  fs.writeFileSync(path.join(brokenSrc, "main.js"), SAMPLE_MAIN_JS);
  fs.writeFileSync(path.join(brokenSrc, "package.json"), "{}");
  createAsar(brokenSrc, fake.asarPath);
  assert.equal(
    isAsarStructurallySound(fake.asarPath),
    false,
    "构造的损坏 asar 应被判定为不健全"
  );

  // 再次安装 —— 应从备份重建, 恢复全部目录
  await install({
    payloadDir,
    target,
    killProcessesFirst: false,
    restartAfter: false,
  });

  assert.equal(
    isAsarStructurallySound(fake.asarPath),
    true,
    "二次安装后 asar 应恢复健全 (含 node_modules/assets 等目录)"
  );

  const checkDir = path.join(root, "check");
  extractAsar(fake.asarPath, checkDir);
  const main = fs.readFileSync(path.join(checkDir, "main.js"), "utf8");
  assert.ok(
    main.includes('require("./hook.js")'),
    "重建后仍应含注入"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("isAsarStructurallySound: 缺关键目录即判为不健全", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-sound-"));

  // 完整结构 → 健全
  const good = path.join(root, "good");
  fs.mkdirSync(path.join(good, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(good, "assets"), { recursive: true });
  fs.mkdirSync(path.join(good, "addons"), { recursive: true });
  fs.mkdirSync(path.join(good, "config"), { recursive: true });
  fs.writeFileSync(path.join(good, "main.js"), "console.log(1)");
  const goodAsar = path.join(root, "good.asar");
  createAsar(good, goodAsar);
  assert.equal(isAsarStructurallySound(goodAsar), true);

  // 缺 node_modules → 不健全
  const bad = path.join(root, "bad");
  fs.mkdirSync(path.join(bad, "assets"), { recursive: true });
  fs.mkdirSync(path.join(bad, "addons"), { recursive: true });
  fs.mkdirSync(path.join(bad, "config"), { recursive: true });
  fs.writeFileSync(path.join(bad, "main.js"), "console.log(1)");
  const badAsar = path.join(root, "bad.asar");
  createAsar(bad, badAsar);
  assert.equal(isAsarStructurallySound(badAsar), false);

  // 文件不存在 → 不健全
  assert.equal(isAsarStructurallySound(path.join(root, "nope.asar")), false);

  fs.rmSync(root, { recursive: true, force: true });
});
