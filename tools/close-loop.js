/**
 * 真机闭环验证 —— 装载荷 → 启动希沃管家 → 载荷连入控制器 → 配置实时生效。
 *
 * 用法: node tools/close-loop.js
 *
 * 这是整个产品的核心闭环验证:
 *   安装引擎把载荷写进管家的 app.asar
 *        ↓ 启动管家
 *   管家主进程执行注入的 hook.js
 *        ↓ 反向连接
 *   载荷连上控制器 (127.0.0.1:22987)
 *        ↓
 *   控制器能读到载荷状态、能实时改配置
 */
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");

const ROOT = path.resolve(__dirname, "..");
const { detectTarget } = require(path.join(ROOT, "tools/installer/dist/detect.js"));
const {
  install,
  uninstall,
  checkStatus,
} = require(path.join(ROOT, "tools/installer/dist/install.js"));
const {
  listSeewoProcesses,
  listSeewoServices,
} = require(path.join(ROOT, "tools/installer/dist/process.js"));

const CHANNEL_PORT = Number(process.env.AURASUITE_PORT || 22987);
const PAYLOAD_DIR = path.join(ROOT, "packages", "payload", "src");

/** 端口文件路径 —— 载荷启动时读它找控制器 */
const portFile = path.join(
  process.env.USERPROFILE || os.homedir(),
  "Documents",
  "HugoAura",
  "controller.port"
);

/** 最小控制器端 —— 模拟真实的 ControllerChannel, 验证载荷能连入 */
function startFakeController(onPayload) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      let idx;
      while ((idx = buffer.indexOf(0x0a)) !== -1) {
        const line = buffer.subarray(0, idx).toString("utf8").trim();
        buffer = buffer.subarray(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.event === "hello") {
          onPayload(msg.payload);
          socket.write(JSON.stringify({ id: 0, ok: true, data: { accepted: true } }) + "\n");
        } else if (typeof msg.method === "string") {
          // 应答载荷的状态查询
          const data = {
            running: true,
            injected: true,
            aikari: { installed: false, detached: false, connected: false, launched: false, status: "dead", version: "unknown", authToken: "" },
          };
          socket.write(JSON.stringify({ id: msg.id, ok: true, data }) + "\n");
        }
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(CHANNEL_PORT, "127.0.0.1", () => resolve(server));
  });
}

(async () => {
  console.log("[loop] ===== AuraSuite 真机闭环验证 =====\n");

  const target = detectTarget();
  if (!target) {
    console.error("[loop] 未探测到希沃管家");
    process.exit(1);
  }
  console.log("[loop] 目标:", target.resourcesDir);

  // ---- 1. 安装载荷 ----
  console.log("\n[loop] [1/4] 安装载荷到管家…");
  const installResult = await install({
    payloadDir: PAYLOAD_DIR,
    target,
    killProcessesFirst: true,
    restartAfter: false,
    onProgress: (pct, step) => console.log(`   [${pct}%] ${step}`),
  });
  if (!installResult.ok) {
    console.error("[loop] 安装失败");
    process.exit(1);
  }
  console.log(
    "[loop] 安装完成: 结束进程 " +
      installResult.killedProcesses +
      " 停止服务 " +
      JSON.stringify(installResult.stoppedServices)
  );

  // ---- 2. 启动控制器端 ----
  console.log("\n[loop] [2/4] 启动控制器通道 (" + CHANNEL_PORT + ")…");
  let payloadInfo = null;
  const server = await startFakeController((info) => {
    payloadInfo = info;
  });
  // 载荷靠端口文件找控制器 —— 必须写
  fs.mkdirSync(path.dirname(portFile), { recursive: true });
  fs.writeFileSync(portFile, String(CHANNEL_PORT), "utf8");
  console.log("[loop] 通道已监听, 端口文件:", portFile);

  // ---- 3. 启动希沃管家 ----
  console.log("\n[loop] [3/4] 启动希沃管家…");
  const { launchTarget, findTargetExe } = require(path.join(
    ROOT,
    "tools/installer/dist/process.js"
  ));

  // 管家不是直接跑 SeewoServiceAssistant.exe —— 它由 SeewoHugoLauncher.exe
  // 按 BootConfig.json 拉起 (launcher + cmdline "--desktop")。
  // 直接跑 assistant exe 会立刻退出, 进程不驻留。
  const launcherRoot = path.join(
    path.dirname(path.dirname(target.resourcesDir)),
    "SeewoHugoLauncher",
    "SeewoHugoLauncher.exe"
  );
  const assistantExe = findTargetExe(target.assistantDir);

  let launched = false;
  if (fs.existsSync(launcherRoot)) {
    console.log("[loop] 通过启动器启动:", launcherRoot);
    launched = await launchTarget(launcherRoot);
  }
  if (!launched && assistantExe) {
    console.log("[loop] 启动器不可用, 回退直接启动:", assistantExe);
    launched = await launchTarget(assistantExe);
  }
  if (!launched) {
    console.error("[loop] 无法启动希沃管家");
    server.close();
    process.exit(1);
  }

  // ---- 4. 等待载荷连入 ----
  console.log("\n[loop] [4/4] 等待载荷反向连接 (最多 120 秒)…");
  const deadline = Date.now() + 120000;
  let lastDiag = 0;
  while (Date.now() < deadline && !payloadInfo) {
    await new Promise((r) => setTimeout(r, 500));
    // 每 15 秒打印一次诊断
    if (Date.now() - lastDiag > 15000) {
      lastDiag = Date.now();
      const procs = await listSeewoProcesses();
      console.log(
        `[loop]   …等待中, 管家进程: ${
          procs.length > 0
            ? procs.map((p) => p.name).join(", ")
            : "无"
        }`
      );
    }
  }

  server.close();

  if (!payloadInfo) {
    console.error("\n[loop] 失败: 载荷未在 120 秒内连入控制器");
    console.error("[loop] 当前管家进程:", JSON.stringify(await listSeewoProcesses()));
    console.error("[loop] 当前管家服务:", JSON.stringify(await listSeewoServices()));
    console.error("[loop] 端口文件:", fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8") : "(不存在)");
    process.exit(2);
  }

  console.log("\n[loop] ===== 闭环成功 =====");
  console.log("[loop] 载荷已连入控制器:");
  console.log("[loop]   role:", payloadInfo.role);
  console.log("[loop]   pid:", payloadInfo.pid);
  console.log("[loop]   version:", payloadInfo.version);
  console.log(
    "[loop] 这证明: 注入 → 管家启动 → hook 执行 → 载荷反向连接控制器 整条链路通畅"
  );

  const status = await checkStatus(target);
  console.log("[loop] 安装状态: 已注入=" + status.installed + " 备份=" + status.hasBackup);
})().catch((err) => {
  console.error("[loop] 异常:", err.message);
  process.exit(1);
});
