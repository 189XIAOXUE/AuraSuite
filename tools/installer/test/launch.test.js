const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  findLaunchCandidates,
  findTargetExe,
  launchSeewo,
  isSeewoProcess,
} = require("../dist/process.js");

/** 造一个管家目录结构 */
function makeAssistantDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-launch-"));
  const assistantDir = path.join(root, "SeewoServiceAssistant");
  fs.mkdirSync(assistantDir, { recursive: true });
  fs.writeFileSync(path.join(assistantDir, "SeewoServiceAssistant.exe"), "MZ");
  fs.writeFileSync(
    path.join(assistantDir, "BootConfig.json"),
    JSON.stringify({ boot: { launcher: "SeewoServiceAssistant.exe", cmdline: "--desktop" } })
  );
  const launcherDir = path.join(root, "SeewoHugoLauncher");
  fs.mkdirSync(launcherDir, { recursive: true });
  fs.writeFileSync(path.join(launcherDir, "SeewoHugoLauncher.exe"), "MZ");
  return { root, assistantDir };
}

// ---------------------------------------------------------------------------

test("findLaunchCandidates 优先启动器, 再管家主体", () => {
  const { root, assistantDir } = makeAssistantDir();
  const candidates = findLaunchCandidates(assistantDir);

  assert.ok(candidates.length >= 2, `至少 2 个候选, 实际 ${candidates.length}`);
  assert.ok(
    candidates[0].path.endsWith("SeewoHugoLauncher.exe"),
    "首个候选应是启动器"
  );
  assert.ok(
    candidates.some((c) => c.path.endsWith("SeewoServiceAssistant.exe")),
    "应包含管家主体候选"
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("findLaunchCandidates 从 BootConfig 读取 cmdline", () => {
  const { root, assistantDir } = makeAssistantDir();
  const candidates = findLaunchCandidates(assistantDir);
  const main = candidates.find((c) =>
    c.path.endsWith("SeewoServiceAssistant.exe") && c.args.length > 0
  );
  assert.ok(main, "应有带参数的管家主体候选");
  assert.deepEqual(main.args, ["--desktop"]);

  fs.rmSync(root, { recursive: true, force: true });
});

test("findLaunchCandidates 缺 BootConfig 时用默认 --desktop", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-launch2-"));
  const assistantDir = path.join(root, "SeewoServiceAssistant");
  fs.mkdirSync(assistantDir, { recursive: true });
  fs.writeFileSync(path.join(assistantDir, "SeewoServiceAssistant.exe"), "MZ");

  const candidates = findLaunchCandidates(assistantDir);
  const main = candidates.find((c) => c.args.length > 0);
  assert.deepEqual(main.args, ["--desktop"]);

  fs.rmSync(root, { recursive: true, force: true });
});

test("findTargetExe 排除非 exe 文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-launch3-"));
  fs.writeFileSync(path.join(dir, "a.exe"), "MZ");
  fs.writeFileSync(path.join(dir, "b.txt"), "x");
  fs.mkdirSync(path.join(dir, "sub.exe"));

  const found = findTargetExe(dir);
  assert.ok(found && found.endsWith("a.exe"), "只应选文件, 不选目录");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("isSeewoProcess 覆盖管家各版本名", () => {
  assert.equal(isSeewoProcess("SeewoServiceAssistant.exe"), true);
  assert.equal(isSeewoProcess("SeewoFreezeUpdateAssist.exe"), true);
  assert.equal(isSeewoProcess("SeewoHugoLauncher.exe"), true);
  assert.equal(isSeewoProcess("notepad.exe"), false);
});
