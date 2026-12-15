const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAsar, extractAsar, readAsarFile, readAsarHeader } = require("../dist/asar.js");

/**
 * 交叉验证 —— 用 Electron 官方的 @electron/asar 解析我们产出的 asar。
 *
 * 为什么必须有这个测试:
 *   自研打包器与自研读取器"自洽"不代表 Electron 能读。
 *   实测踩坑: header 的 [4] 字段写成 12+jsonLen (应为 8+jsonLen),
 *   自研读取器照样能读 (它只认 [12]), 但 Electron 官方解析器会读偏,
 *   报 "Failed to read data with length of <垃圾值>",
 *   表现为管家启动即退 —— 极难定位。
 *
 * 官方库在 Node 22 下 createPackage 有 bug (lstat 时序竞争), 但
 * listPackage / extractFile 只读不写, 完全可用。
 */
const OFFICIAL_ASAR = (() => {
  try {
    return require("@electron/asar");
  } catch {
    try {
      return require(path.join(__dirname, "..", "..", "..", "node_modules", "@electron", "asar"));
    } catch {
      return null;
    }
  }
})();

// ---------------------------------------------------------------------------

function makeSrc() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-asar-"));
  fs.writeFileSync(path.join(dir, "main.js"), "console.log('hello');\n".repeat(50));
  fs.writeFileSync(path.join(dir, "data.bin"), Buffer.alloc(1024, 7));
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested", "deep.txt"), "deep content");
  fs.writeFileSync(path.join(dir, "nested", "uni.txt"), "中文内容测试");
  return dir;
}

test("官方库能解析我们产出的 asar (交叉验证)", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  const src = makeSrc();
  const out = path.join(src, "..", `probe-${Date.now()}.asar`);

  createAsar(src, out);

  let list;
  try {
    list = OFFICIAL_ASAR.listPackage(out);
  } catch (err) {
    fs.rmSync(src, { recursive: true, force: true });
    assert.fail(`官方库无法解析我们产出的 asar: ${err.message}`);
  }

  // 官方 listPackage 返回的是反斜杠路径 (如 "\\nested\\deep.txt")
  const norm = (p) => p.replace(/\\/g, "/");
  const paths = list.map(norm);

  assert.ok(paths.includes("/main.js"), "应包含 main.js");
  assert.ok(paths.includes("/data.bin"));
  assert.ok(paths.includes("/nested/deep.txt"));
  assert.ok(paths.includes("/nested/uni.txt"));

  // 官方库读出的内容必须与源文件一致
  const officialMain = OFFICIAL_ASAR.extractFile(out, "main.js").toString("utf8");
  const sourceMain = fs.readFileSync(path.join(src, "main.js"), "utf8");
  assert.equal(officialMain, sourceMain, "官方库读出的 main.js 内容应一致");

  const officialUni = OFFICIAL_ASAR.extractFile(out, "nested/uni.txt").toString("utf8");
  assert.equal(officialUni, "中文内容测试", "中文内容应正确");

  const officialBin = OFFICIAL_ASAR.extractFile(out, "data.bin");
  assert.equal(officialBin.length, 1024);
  assert.equal(officialBin[0], 7);

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("header 布局与官方一致: [4]=8+jsonLen, [8]=4+jsonLen", () => {
  const src = makeSrc();
  const out = path.join(src, "..", `layout-${Date.now()}.asar`);
  createAsar(src, out);

  const buf = fs.readFileSync(out);
  const jsonLen = buf.readUInt32LE(12);

  assert.equal(buf.readUInt32LE(0), 4, "[0] 应为 4");
  assert.equal(
    buf.readUInt32LE(4),
    8 + jsonLen,
    "[4] 应为 8+jsonLen (官方按此分配 header 缓冲)"
  );
  assert.equal(buf.readUInt32LE(8), 4 + jsonLen, "[8] 应为 4+jsonLen");
  assert.equal(buf.readUInt32LE(12), jsonLen);

  // payload 起点自洽: 16+jsonLen 必须等于 8+[4]
  assert.equal(
    16 + jsonLen,
    8 + buf.readUInt32LE(4),
    "payload 起点两种算法必须一致"
  );

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("自研读取器与官方读取器读出相同内容", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  const src = makeSrc();
  const out = path.join(src, "..", `cross-${Date.now()}.asar`);
  createAsar(src, out);

  const mine = readAsarFile(out, "main.js").toString("utf8");
  const official = OFFICIAL_ASAR.extractFile(out, "main.js").toString("utf8");
  assert.equal(mine, official);

  const mineNested = readAsarFile(out, "nested/deep.txt").toString("utf8");
  const officialNested = OFFICIAL_ASAR.extractFile(out, "nested/deep.txt").toString("utf8");
  assert.equal(mineNested, officialNested);

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("官方库能完整解包我们产出的 asar", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  const src = makeSrc();
  const out = path.join(src, "..", `extract-${Date.now()}.asar`);
  const dest = path.join(src, "..", `extract-dest-${Date.now()}`);
  createAsar(src, out);

  OFFICIAL_ASAR.extractAll(out, dest);

  assert.ok(fs.existsSync(path.join(dest, "main.js")));
  assert.ok(fs.existsSync(path.join(dest, "nested", "deep.txt")));
  assert.equal(
    fs.readFileSync(path.join(dest, "nested", "uni.txt"), "utf8"),
    "中文内容测试"
  );

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("目录节点必须保留 (丢掉 node_modules 会导致 Electron 加载失败)", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  const src = makeSrc();
  // 模拟管家 asar 的结构: 顶层有 node_modules / assets 等目录
  fs.mkdirSync(path.join(src, "node_modules", "@cvte"), { recursive: true });
  fs.writeFileSync(path.join(src, "node_modules", "@cvte", "pkg.json"), "{}");
  fs.mkdirSync(path.join(src, "assets"));
  fs.writeFileSync(path.join(src, "assets", "logo.png"), "PNG");

  const out = path.join(src, "..", `dirs-${Date.now()}.asar`);
  createAsar(src, out);

  const paths = OFFICIAL_ASAR.listPackage(out).map((p) =>
    p.split(path.sep).join("/")
  );

  // 目录节点必须在列表里 (否则 Electron 无法进入该目录)
  assert.ok(paths.includes("/node_modules"), "应保留 node_modules 目录节点");
  assert.ok(paths.includes("/assets"), "应保留 assets 目录节点");
  assert.ok(
    paths.includes("/node_modules/@cvte"),
    "应保留嵌套目录节点"
  );

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("空目录也必须保留在 header 里", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  const src = makeSrc();
  fs.mkdirSync(path.join(src, "emptyDir"), { recursive: true });

  const out = path.join(src, "..", `empty-${Date.now()}.asar`);
  createAsar(src, out);

  const paths = OFFICIAL_ASAR.listPackage(out).map((p) =>
    p.split(path.sep).join("/")
  );
  assert.ok(paths.includes("/emptyDir"), "空目录也应出现在 header 里");

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
});

test("往返一致性: 解包 → 重打包, 条目集合必须完全相同", (t) => {
  if (!OFFICIAL_ASAR) {
    t.skip("未安装 @electron/asar");
    return;
  }
  // 构造一个含空目录、嵌套目录、大文件的源
  const src = makeSrc();
  fs.mkdirSync(path.join(src, "emptyDir"), { recursive: true });
  fs.mkdirSync(path.join(src, "node_modules", "@cvte"), { recursive: true });
  fs.writeFileSync(path.join(src, "node_modules", "@cvte", "a.json"), "{}");
  fs.mkdirSync(path.join(src, "assets", "img"), { recursive: true });

  const first = path.join(src, "..", `rt1-${Date.now()}.asar`);
  createAsar(src, first);

  // 解包
  const extracted = path.join(src, "..", `rt-extract-${Date.now()}`);
  extractAsar(first, extracted);

  // 重打包
  const second = path.join(src, "..", `rt2-${Date.now()}.asar`);
  createAsar(extracted, second);

  const norm = (f) =>
    OFFICIAL_ASAR.listPackage(f)
      .map((p) => p.split(path.sep).join("/"))
      .sort();
  const listA = norm(first);
  const listB = norm(second);

  const missing = listA.filter((x) => !listB.includes(x));
  const added = listB.filter((x) => !listA.includes(x));

  assert.deepEqual(missing, [], "重打包后不应丢失条目");
  assert.deepEqual(added, [], "重打包后不应多出条目");

  // 文件内容也要一致
  assert.equal(
    OFFICIAL_ASAR.extractFile(second, "main.js").toString("utf8"),
    fs.readFileSync(path.join(src, "main.js"), "utf8")
  );

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(extracted, { recursive: true, force: true });
  fs.rmSync(first, { force: true });
  fs.rmSync(second, { force: true });
});
