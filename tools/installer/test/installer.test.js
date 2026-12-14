const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  extractAsar,
  createAsar,
  readAsarFile,
  readAsarHeader,
} = require("../dist/asar.js");
const { patchMainJsSource, patchMainJsFile } = require("../dist/patch.js");
const {
  findResourcesDir,
  resolveTargetLayout,
  detectTarget,
  userDataDir,
} = require("../dist/detect.js");

// ---------------------------------------------------------------------------
// asar 往返
// ---------------------------------------------------------------------------

test("asar 打包后可读回文件内容, 目录结构保持", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-asar-"));
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "nested"), { recursive: true });
  fs.writeFileSync(path.join(src, "main.js"), "console.log('hello');\n");
  fs.writeFileSync(path.join(src, "a.txt"), "A".repeat(1000));
  fs.writeFileSync(path.join(src, "nested", "b.bin"), Buffer.alloc(37, 7));

  const out = path.join(root, "app.asar");
  createAsar(src, out);

  assert.ok(fs.existsSync(out));
  const header = readAsarHeader(out);
  assert.ok(header.files["main.js"], "header 应含 main.js");
  assert.ok(header.files["nested"], "header 应含 nested 目录");
  assert.ok(header.files["nested"].files["b.bin"], "header 应含嵌套文件");

  assert.equal(readAsarFile(out, "main.js").toString("utf8"), "console.log('hello');\n");
  assert.equal(readAsarFile(out, "a.txt").length, 1000);
  assert.equal(readAsarFile(out, "nested/b.bin").length, 37);

  // 解包回来应完全一致
  const dest = path.join(root, "out");
  extractAsar(out, dest);
  assert.equal(
    fs.readFileSync(path.join(dest, "main.js"), "utf8"),
    "console.log('hello');\n"
  );
  assert.equal(fs.readFileSync(path.join(dest, "a.txt")).length, 1000);
  assert.equal(fs.readFileSync(path.join(dest, "nested", "b.bin")).length, 37);

  fs.rmSync(root, { recursive: true, force: true });
});

test("asar 读取不存在的路径时抛出明确错误", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-asar-err-"));
  const src = path.join(root, "src");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "main.js"), "x");
  const out = path.join(root, "app.asar");
  createAsar(src, out);

  assert.throws(
    () => readAsarFile(out, "not/exists.js"),
    /不存在路径/
  );
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// main.js 注入锚点
// ---------------------------------------------------------------------------

/**
 * 构造一份与上游管家 main.js 结构一致的最小样本。
 *
 * 关键: zeron 锚点 "o.l=!0,o.exports}n.m=e" 要求 webpack runtime 的
 * n.d 定义与 n.m 赋值紧邻 (中间只隔一个 }), 这正是上游管家 main.js
 * 压缩后的形态。样本必须保持这个形态, 否则测的是假锚点。
 */
const sampleMainJs = () =>
  [
    "var e={},t={};function n(e){return e.exports}n.d=function(e){t[e]=!0,o.l=!0,o.exports}n.m=e,n.r=n,n.o=function(e,t){n.o(e,t||0)};",
    "let f=new s(Object.assign({},{transparent:!0,frame:!1}));",
    "f.webContents=new WebContentsView({webPreferences:{enableRemoteModule:!0,devTools:!!c.canOpenDevTool},parent:this.parentWindow||null});",
  ].join("\n");

test("四个注入锚点全部命中并产出可用的注入结果", () => {
  const { content, report } = patchMainJsSource(sampleMainJs());

  assert.equal(report.ok, true, `锚点应全部命中: ${JSON.stringify(report.anchors)}`);
  assert.equal(report.anchors.length, 4);
  assert.ok(report.anchors.every((a) => a.applied));

  assert.ok(content.includes('const hook = require("./hook.js");'), "应注入 hook require");
  assert.ok(content.includes('require("./zeron.js")'), "应注入 zeron require");
  assert.ok(
    content.includes("hook({ central: n, windowName: this.wname, config: c })"),
    "应注入 hook 调用"
  );
  assert.ok(content.includes('preload: __dirname + "\\\\preload.js"'), "应注入 preload");
});

test("锚点缺失时逐条报告失败, 不抛异常", () => {
  const { content, report } = patchMainJsSource("var x = 1;\n");
  assert.equal(report.ok, false);
  assert.equal(report.changed, true, "require-hook 仍应被应用 (它是前置插入)");
  const failed = report.anchors.filter((a) => !a.applied);
  assert.equal(failed.length, 3);
  assert.ok(failed.every((a) => a.error && a.error.length > 0), "失败项应带诊断信息");
  assert.ok(content.includes('require("./hook.js")'));
});

test("重复注入是幂等的 (不产生第二个 require)", () => {
  const once = patchMainJsSource(sampleMainJs()).content;
  const twice = patchMainJsSource(once).content;
  assert.equal(
    (twice.match(/require\("\.\/hook\.js"\)/g) || []).length,
    1,
    "hook require 不应重复出现"
  );
  assert.equal(
    (twice.match(/require\("\.\/zeron\.js"\)/g) || []).length,
    1,
    "zeron require 不应重复出现"
  );
});

test("patchMainJsFile 只在全部锚点成功时写回磁盘", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-patch-"));
  const good = path.join(root, "good.js");
  fs.writeFileSync(good, sampleMainJs(), "utf8");
  const reportGood = patchMainJsFile(good);
  assert.equal(reportGood.ok, true);
  assert.ok(fs.readFileSync(good, "utf8").includes('require("./hook.js")'));

  const bad = path.join(root, "bad.js");
  fs.writeFileSync(bad, "nothing to match here", "utf8");
  const reportBad = patchMainJsFile(bad);
  assert.equal(reportBad.ok, false);
  assert.equal(
    fs.readFileSync(bad, "utf8"),
    "nothing to match here",
    "锚点失败时不应改写文件"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 目标目录探测
// ---------------------------------------------------------------------------

test("findResourcesDir 按 glob 命中 resources 目录", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-detect-"));
  const target = path.join(
    root,
    "SeewoService_1.0.0",
    "SeewoServiceAssistant",
    "resources"
  );
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "app.asar"), "fake");

  const found = findResourcesDir(root);
  assert.ok(found, "应找到 resources 目录");
  assert.ok(found.endsWith("resources"));

  const layout = resolveTargetLayout(found);
  assert.ok(layout, "布局应可解析");
  assert.equal(layout.asarPath, path.join(target, "app.asar"));
  assert.equal(layout.assistantDir, path.join(root, "SeewoService_1.0.0", "SeewoServiceAssistant"));
  assert.equal(layout.unpackedDir, path.join(target, "app.asar.unpacked"));

  const detected = detectTarget(root);
  assert.ok(detected, "detectTarget 应命中");

  fs.rmSync(root, { recursive: true, force: true });
});

test("resources 目录缺 app.asar 时不认作有效目标", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-detect2-"));
  const target = path.join(root, "SeewoService_2.0.0", "SeewoServiceAssistant", "resources");
  fs.mkdirSync(target, { recursive: true });

  assert.equal(resolveTargetLayout(target), null);
  assert.equal(detectTarget(root), null);

  fs.rmSync(root, { recursive: true, force: true });
});

test("userDataDir 指向 Documents/HugoAura", () => {
  assert.equal(
    userDataDir("HugoAura", "/home/tester"),
    path.join("/home/tester", "Documents", "HugoAura")
  );
});
