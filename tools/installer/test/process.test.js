const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  isSeewoProcess,
  listAllProcesses,
  listSeewoProcesses,
  listSeewoServices,
  findTargetExe,
  isAdmin,
} = require("../dist/process.js");

// ---------------------------------------------------------------------------
// 进程名匹配 —— 真机踩坑的核心
// ---------------------------------------------------------------------------

test("isSeewoProcess 覆盖各版本管家可执行名", () => {
  // 真机实测: 管家跑的是 SeewoFreezeUpdateAssist.exe
  assert.equal(isSeewoProcess("SeewoFreezeUpdateAssist.exe"), true);
  // 上游旧版用的名字
  assert.equal(isSeewoProcess("SeewoServiceAssistant.exe"), true);
  assert.equal(isSeewoProcess("SeewoCore.exe"), true);
  assert.equal(isSeewoProcess("SeewoAbility.exe"), true);
  // Aikari 中转
  assert.equal(isSeewoProcess("Aikari-Launcher.exe"), true);
  assert.equal(isSeewoProcess("HugoAuraAikari.exe"), true);
  // 任意 Seewo 前缀都算 —— 管家各版本可执行名差异大, 宁可多杀不可漏杀
  assert.equal(isSeewoProcess("SeewoAnything.exe"), true);
});

test("isSeewoProcess 不误伤无关进程", () => {
  assert.equal(isSeewoProcess("chrome.exe"), false);
  assert.equal(isSeewoProcess("explorer.exe"), false);
  assert.equal(isSeewoProcess("System"), false);
  assert.equal(isSeewoProcess("node.exe"), false);
  assert.equal(isSeewoProcess("electron.exe"), false);
});

// ---------------------------------------------------------------------------
// 进程枚举
// ---------------------------------------------------------------------------

test("listAllProcesses 返回真实进程且不含本地化提示行", async () => {
  const all = await listAllProcesses();
  assert.ok(all.length > 20, `应列出多个进程, 实际 ${all.length}`);

  // 每条都要有合法的 pid 与名称
  for (const p of all) {
    assert.ok(Number.isInteger(p.pid) && p.pid > 0, `pid 非法: ${p.pid}`);
    assert.ok(p.name.length > 0, "进程名不应为空");
    assert.ok(!p.name.includes("�"), `进程名不应含乱码: ${p.name}`);
  }

  // 必须包含系统核心进程
  const names = all.map((p) => p.name.toLowerCase());
  assert.ok(
    names.some((n) => n === "explorer.exe" || n === "system"),
    "应包含系统核心进程"
  );
});

test("listSeewoProcesses 只返回希沃相关进程", async () => {
  const procs = await listSeewoProcesses();
  for (const p of procs) {
    assert.ok(
      isSeewoProcess(p.name),
      `不应包含非希沃进程: ${p.name}`
    );
  }
});

// ---------------------------------------------------------------------------
// 服务枚举
// ---------------------------------------------------------------------------

test("listSeewoServices 能枚举到希沃服务", async () => {
  const services = await listSeewoServices();
  // 本机可能有也可能没有希沃服务, 但调用本身不能抛错, 且返回数组
  assert.ok(Array.isArray(services));
  for (const s of services) {
    assert.ok(s.name.length > 0);
    assert.ok(typeof s.state === "string");
  }
});

test("listSeewoServices 的参数形态正确 (sc 不会报无效 type=)", async () => {
  // 回归: 曾用 ["query","type= service","state= all"] 导致 sc 报
  // "无效 type=" (错误码 87), 静默返回空数组 → 停服务逻辑形同虚设。
  // 判定标准: 若系统存在任意希沃服务, 必须能枚举到。
  const services = await listSeewoServices();
  const raw = await new Promise((resolve) => {
    const { execFile } = require("node:child_process");
    execFile(
      "sc",
      ["query"],
      { encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err ? "" : stdout)
    );
  });

  if (raw.includes("SERVICE_NAME: Seewo")) {
    assert.ok(
      services.length > 0,
      "系统存在 Seewo 服务, 但 listSeewoServices 返回空 (参数形态回归?)"
    );
  }
});

// ---------------------------------------------------------------------------
// exe 定位
// ---------------------------------------------------------------------------

test("findTargetExe 按目录扫描, 不依赖固定文件名", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-exe-"));
  fs.writeFileSync(path.join(dir, "SeewoFreezeUpdateAssist.exe"), "MZ");
  fs.writeFileSync(path.join(dir, "other.exe"), "MZ");
  fs.writeFileSync(path.join(dir, "readme.txt"), "x");

  const found = findTargetExe(dir);
  assert.ok(found, "应找到 exe");
  assert.ok(found.endsWith(".exe"));

  fs.rmSync(dir, { recursive: true, force: true });
});

test("findTargetExe 优先选管家主体而非附属 exe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-exe2-"));
  fs.writeFileSync(path.join(dir, "UpdateAssist.exe"), "MZ");
  fs.writeFileSync(path.join(dir, "SeewoServiceAssistant.exe"), "MZ");

  const found = findTargetExe(dir);
  assert.ok(found && found.includes("SeewoServiceAssistant.exe"));

  fs.rmSync(dir, { recursive: true, force: true });
});

test("findTargetExe 目录不存在时返回 null", () => {
  assert.equal(findTargetExe("C:\\不存在的目录\\xyz"), null);
});

// ---------------------------------------------------------------------------
// 权限检测
// ---------------------------------------------------------------------------

test("isAdmin 返回布尔值且不抛异常", () => {
  const admin = isAdmin();
  assert.equal(typeof admin, "boolean");
});
