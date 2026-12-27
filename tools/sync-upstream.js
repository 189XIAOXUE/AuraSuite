/**
 * 一键同步上游 (HugoAura-CE/Main-Enhanced) → AuraSuite 载荷。
 *
 * 功能:
 *   1. 自动确保 SOCKS5 中继在跑 (10801, 1080 被 Windows 保留端口段占住)
 *   2. fetch 上游 origin/dev, 与上次同步点 (tools/upstream-sync.json) 比对
 *   3. 有新提交 → 只拷贝上游真正改过的 src/aura 文件进 packages/payload/src/aura
 *      - PROTECTED: 本地深度定制的文件不覆盖, 改动了会警告人工合并
 *      - PATCHERS:  拷贝后自动重打本地补丁 (上游管家界面入口停用)
 *   4. 跑 build + test 验证
 *   5. 本地提交 (不推送 —— 推送前按固定流程先出方案给用户决断)
 *
 * 用法:
 *   node tools/sync-upstream.js            完整同步 (含构建+测试+提交)
 *   node tools/sync-upstream.js --check    只检查有没有新提交, 不改文件
 *   node tools/sync-upstream.js --no-build 同步但跳过构建/测试
 *   node tools/sync-upstream.js --no-commit 同步+构建但不提交
 */
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

// ---------------------------------------------------------------- 路径

const ROOT = path.resolve(__dirname, "..");
const UPSTREAM_REPO = path.resolve(ROOT, "..", "src");
const PAYLOAD_AURA = path.join(ROOT, "packages", "payload", "src", "aura");
const STATE_FILE = path.join(__dirname, "upstream-sync.json");
const RELAY_PORT = Number(process.env.SYNC_RELAY_PORT) || 10801;

// ---------------------------------------------------------------- 配置

/** 上游仓库内载荷源码的根路径 (git diff 输出的路径前缀) */
const UPSTREAM_PREFIX = "src/aura/";

/** 拷贝目标前缀 */
const LOCAL_PREFIX = "aura/";

/**
 * 本地深度定制文件 —— 永不自动覆盖。
 * 上游改了这些文件时只警告, 由人工决定怎么合并。
 *
 * 注: configManager.js 曾因 getEnv 大小写补丁列入保护, 上游 4f1778d 起改用
 * 独立 utils/dpapi 模块、不再直读 process.env, 补丁已无必要, 解除保护。
 */
const PROTECTED = new Set([
  // AuraSuite 接线: Aikari 服务状态
  "src/aura/init/main/ipcModules/aikariIpcHandler.js",
]);

/**
 * 拷贝后自动重打的本地补丁。
 * key: 上游文件路径; value: (content) => content
 */
const PATCHERS = new Map([
  [
    // v1.0.6 固定要求: 管家界面不留任何上游入口, 功能只走 AuraSuite 控制台
    "src/aura/ui/hookDefinitions/assistant.js",
    (content) => content.replace(/active:\s*true,/g, "active: false,"),
  ],
]);

// ---------------------------------------------------------------- 小工具

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "encoding" in opts ? opts.encoding : "utf8",
    cwd: opts.cwd || ROOT,
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function git(args, opts = {}) {
  return sh("git", args, { cwd: UPSTREAM_REPO, ...opts });
}

function log(msg) {
  console.log(`[sync-upstream] ${msg}`);
}

function relayAlive(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.setTimeout(1500);
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
    s.on("error", () => resolve(false));
  });
}

/** 中继没跑就拉起来, 返回子进程 (结束时 kill) */
async function ensureRelay() {
  if (await relayAlive(RELAY_PORT)) {
    log(`中继已在运行 (127.0.0.1:${RELAY_PORT})`);
    return null;
  }
  log(`启动 SOCKS5 中继 127.0.0.1:${RELAY_PORT} …`);
  const child = spawn(
    process.execPath,
    [path.join(__dirname, "socks-relay.js"), String(RELAY_PORT)],
    { stdio: "ignore", detached: false }
  );
  child.on("error", () => {});
  // 等端口就绪
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await relayAlive(RELAY_PORT)) return child;
  }
  throw new Error(`SOCKS5 中继启动失败 (端口 ${RELAY_PORT})`);
}

// ---------------------------------------------------------------- 状态

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

/** git blob 是否存在 (origin/dev:路径) */
function blobExists(rel) {
  try {
    git(["cat-file", "-e", `origin/dev:${rel}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取 origin/dev 里的文件内容 (Buffer, 二进制安全)。
 *
 * 之所以不拷工作树: src 仓库工作树可能停在旧提交, 直接读盘会拷到旧代码。
 * 统一从 git 对象库读, 与 lastSync..head 的 diff 严格一致。
 */
function readBlob(rel) {
  return git(["show", `origin/dev:${rel}`], { encoding: undefined });
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const noBuild = args.includes("--no-build");
  const noCommit = args.includes("--no-commit");

  const relay = await ensureRelay();
  try {
    const proxy = `socks5h://127.0.0.1:${RELAY_PORT}`;

    // 1. fetch 上游
    log("拉取上游 origin/dev …");
    try {
      git(["-c", `http.proxy=${proxy}`, "fetch", "origin", "--prune"]);
    } catch (e) {
      throw new Error(
        `fetch 失败 (${e.message.split("\n")[0]}) —— 检查网络/中继后重试`
      );
    }

    const head = git(["rev-parse", "origin/dev"]).trim();
    const state = loadState();
    const lastSync = state ? state.lastSync : head; // 无状态文件 = 首次, 以当前为准

    if (head === lastSync) {
      log(`上游无新提交 (origin/dev = ${head.slice(0, 7)}), 已是最新。`);
      return;
    }

    // 2. 列出上游改动的载荷文件
    const changed = git(["diff", "--name-only", lastSync, head])
      .split("\n")
      .filter((p) => p.startsWith(UPSTREAM_PREFIX))
      .map((p) => p.trim())
      .filter(Boolean);

    const commits = git([
      "log",
      "--oneline",
      `${lastSync}..${head}`,
    ]).trim();

    log(`上游新提交 ${head.slice(0, 7)} (自 ${lastSync.slice(0, 7)}):`);
    for (const c of commits.split("\n")) log(`  ${c}`);
    log(`载荷相关改动 ${changed.length} 个文件:`);
    for (const f of changed) log(`  ${f}`);

    if (checkOnly) {
      log("--check 模式: 不修改文件。去掉 --check 执行完整同步。");
      return;
    }

    // 3. 逐文件同步
    const copied = [];
    const patched = [];
    const conflicts = [];

    for (const rel of changed) {
      if (PROTECTED.has(rel)) {
        conflicts.push(rel);
        continue;
      }
      const src = path.join(UPSTREAM_REPO, rel);
      const dst = path.join(PAYLOAD_AURA, rel.slice(UPSTREAM_PREFIX.length));
      if (!blobExists(rel)) {
        // 上游删除了该文件 → 同步删除
        if (fs.existsSync(dst)) {
          fs.unlinkSync(dst);
          log(`删除 ${path.relative(ROOT, dst)}`);
        }
        continue;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const patcher = PATCHERS.get(rel);
      if (patcher) {
        // 文本 + 有本地补丁: utf8 读入打补丁后写回
        const content = patcher(readBlob(rel).toString("utf8"));
        fs.writeFileSync(dst, content, "utf8");
        patched.push(rel);
      } else {
        // 二进制安全: Buffer 直写 (png 字体等资源文件也照拷)
        fs.writeFileSync(dst, readBlob(rel));
      }
      copied.push(rel);
      log(`同步 ${path.relative(ROOT, dst)}`);
    }

    saveState({ lastSync: head, syncedAt: new Date().toISOString() });

    if (conflicts.length) {
      log("⚠ 以下文件本地有深度定制, 上游也改了 —— 未覆盖, 需人工合并:");
      for (const f of conflicts) log(`  ${f}`);
    }
    if (patched.length) {
      log(`已自动重打本地补丁: ${patched.join(", ")}`);
    }

    if (copied.length === 0 && patched.length === 0) {
      log("载荷文件无变化 (上游只动了非载荷路径), 完成。");
      return;
    }

    // 4. 构建 + 测试
    if (!noBuild) {
      log("构建 …");
      sh("npm", ["run", "build"], { cwd: ROOT, inherit: true });
      log("单元测试 …");
      sh("npm", ["test"], { cwd: ROOT, inherit: true });
    }

    // 5. 本地提交 (不推送)
    if (!noCommit) {
      const version = JSON.parse(
        fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
      ).version;
      const next = bumpPatch(version);
      sh("node", ["tools/sync-version.js"], { cwd: ROOT });
      // 版本号写回各 package.json
      for (const f of [
        "package.json",
        "packages/shared/package.json",
        "packages/controller/package.json",
        "packages/payload/package.json",
        "tools/installer/package.json",
      ]) {
        const p = path.join(ROOT, f);
        if (fs.existsSync(p)) {
          fs.writeFileSync(
            p,
            fs
              .readFileSync(p, "utf8")
              .replace(new RegExp(`"version": "${version}"`), `"version": "${next}"`)
          );
        }
      }
      sh("git", ["add", "-A"], { cwd: ROOT });
      const range = `${lastSync.slice(0, 7)}..${head.slice(0, 7)}`;
      const msg = `[Sync] 同步上游 ${range} (${changed.length} 文件) + 版本 ${next}`;
      sh("git", ["commit", "-m", msg], { cwd: ROOT, inherit: true });
      log(`已本地提交: ${msg}`);
      log("按固定流程: 推送前先给用户出方案决断 —— 本次不推送。");
    }

    log("同步完成。");
  } finally {
    if (relay) relay.kill();
  }
}

function bumpPatch(v) {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return v;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

main().catch((e) => {
  console.error(`[sync-upstream] 失败: ${e.message}`);
  process.exitCode = 1;
});
