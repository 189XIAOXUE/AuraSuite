/**
 * Mock 管家宿主 —— 验证「载荷 → 控制器」反向连接链路。
 *
 * 为什么要 mock:
 *   真机上的希沃管家在本环境启动即退 (原版 asar 同样如此, 与注入无关),
 *   所以「载荷反向连接控制器」这一步无法在真机上验证。
 *   本宿主用 Electron 起一个与管家同构的最小应用, 按 管家 main.js 的
 *   方式调用注入的 hook.js, 从而完整验证:
 *     注入入口 → hook 执行 → 载荷起通道 → 反向连上控制器 → 配置热更新
 *
 * 用法: node tools/mock-host.js
 */
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");

const ROOT = path.resolve(__dirname, "..");
const CHANNEL_PORT = Number(process.env.AURASUITE_PORT || 22987);
const PAYLOAD_DIR = path.join(ROOT, "packages", "payload", "src");

// ---------------------------------------------------------------------------
// 最小控制器端 —— 记录载荷连入并回应请求
// ---------------------------------------------------------------------------

const state = {
  payloadConnected: false,
  hello: null,
  requests: [],
  events: [],
  server: null,
};

function startController() {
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

        if (msg.event) {
          state.events.push(msg);
          if (msg.event === "hello") {
            state.payloadConnected = true;
            state.hello = msg.payload;
            console.log(
              `[controller] 载荷已连入: role=${msg.payload?.role} pid=${msg.payload?.pid} version=${msg.payload?.version}`
            );
            socket.write(
              JSON.stringify({ id: 0, ok: true, data: { accepted: true } }) + "\n"
            );

            // 控制器主动下发 —— 验证载荷侧的配置热更新链路
            if (!state.pushedConfig) {
              state.pushedConfig = true;
              setTimeout(() => {
                console.log(
                  "[controller] 推送配置变更 (payload.setFeature)…"
                );
                // 载荷侧协议: { id, method, payload } → { id, ok, data }
                // feature id 必须真实存在, 否则载荷抛"未知功能"
                socket.write(
                  JSON.stringify({
                    id: 1001,
                    method: "payload.setFeature",
                    payload: { id: "enableAuthOverride", value: true },
                  }) + "\n"
                );
              }, 1500);
            }
          }
          continue;
        }

        if (typeof msg.method === "string") {
          state.requests.push(msg);
          console.log(`[controller] 收到请求: ${msg.method}`);

          // 回应载荷的请求, 否则载荷侧会超时
          let data = {};
          if (msg.method === "payload.getStatus") {
            data = {
              running: true,
              injected: true,
              aikari: {
                installed: false,
                detached: false,
                connected: false,
                launched: false,
                status: "dead",
                version: "unknown",
                authToken: "",
              },
            };
          } else if (msg.method === "payload.getConfig") {
            data = {};
          }

          socket.write(
            JSON.stringify({ id: msg.id, ok: true, data }) + "\n"
          );
        } else if (typeof msg.id === "number" && !msg.method) {
          // 载荷对控制器推送的响应
          if (msg.id === 1001) {
            state.pushResponse = msg;
            console.log(
              `[controller] 收到载荷对 setFeature 的响应: ok=${msg.ok} data=${JSON.stringify(msg.data)}`
            );
          } else {
            console.log(`[controller] 收到载荷响应 id=${msg.id} ok=${msg.ok}`);
          }
        }
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(CHANNEL_PORT, "127.0.0.1", () => {
      state.server = server;
      resolve(server);
    });
  });
}

// ---------------------------------------------------------------------------
// Mock 管家主进程
// ---------------------------------------------------------------------------

/**
 * 模拟管家 main.js 的注入点:
 *   1. 顶部 require("./hook.js")
 *   2. webpack 模块加载器包裹 (zeron)
 *   3. 窗口创建时调用 hook({central, windowName, config})
 *   4. BrowserWindow 指定 preload
 *
 * 这里直接实现等价逻辑, 用真实的 hook.js。
 */
async function main() {
  console.log("[mock-host] ===== Mock 管家宿主 =====\n");

  // 1. 起控制器
  console.log(`[mock-host] 启动控制器通道 (127.0.0.1:${CHANNEL_PORT})…`);
  await startController();

  // 2. 写端口文件 —— 载荷靠它找控制器
  const portFile = path.join(
    process.env.USERPROFILE,
    "Documents",
    "HugoAura",
    "controller.port"
  );
  fs.mkdirSync(path.dirname(portFile), { recursive: true });
  fs.writeFileSync(portFile, String(CHANNEL_PORT), "utf8");
  console.log("[mock-host] 端口文件:", portFile);

  // 3. 加载 Electron —— 必须在控制器起来之后
  const electron = require("electron");
  const { app, BrowserWindow } = electron;

  console.log("[mock-host] 载入 payload hook.js…");
  const hookModule = require(path.join(PAYLOAD_DIR, "core", "hook.js"));
  const launcher = hookModule;

  // 4. 准备配置 (与管家 default.json 同构)
  const defaultConfig = JSON.parse(
    fs.readFileSync(
      path.join(PAYLOAD_DIR, "aura", "init", "shared", "default.json"),
      "utf8"
    )
  );
  console.log("[mock-host] 默认配置已载入");

  await app.whenReady();

  // 5. 起一个窗口 —— 触发 hook 的窗口创建回调
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: {
      preload: path.join(PAYLOAD_DIR, "core", "preload.js"),
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  // 6. 调用 hook (等价于管家 main.js 里的 hook({central, windowName, config}))
  console.log("[mock-host] 调用 hook launcher…");
  // central 是 webpack 的模块加载器: central(1) 返回 electron 模块
  const central = (id) => {
    if (id === 1) return electron;
    return electron;
  };
  const config = JSON.parse(JSON.stringify(defaultConfig));

  try {
    const cleanup = launcher({
      central,
      windowName: "mock-window",
      config,
    });
    console.log("[mock-host] hook 调用成功, 返回类型:", typeof cleanup);
  } catch (err) {
    console.error("[mock-host] hook 调用失败:", err.message);
    console.error(err.stack);
  }

  // 7. 等待载荷连入
  console.log("[mock-host] 等待载荷反向连接 (最多 30 秒)…");
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !state.payloadConnected) {
    await new Promise((r) => setTimeout(r, 300));
  }

  await new Promise((r) => setTimeout(r, 2500));

  // 8. 结果
  console.log("\n[mock-host] ===== 验证结果 =====");
  console.log("载荷已连入控制器:", state.payloadConnected);
  console.log("hello 负载:", JSON.stringify(state.hello));
  console.log("收到请求数:", state.requests.length);
  for (const r of state.requests.slice(0, 8)) {
    console.log(`   - ${r.method}`);
  }
  console.log("收到事件数:", state.events.length);
  console.log(
    "配置热更新:",
    state.pushResponse
      ? state.pushResponse.ok
        ? "载荷已应用并确认 (ok=true)"
        : `载荷返回失败: ${JSON.stringify(state.pushResponse.error)}`
      : "未收到载荷响应"
  );

  const ok =
    state.payloadConnected &&
    state.pushResponse !== undefined &&
    state.pushResponse.ok === true;
  console.log(
    ok
      ? "\n[mock-host] 链路验证通过 —— 注入 → hook → 载荷 → 反向连接 → 配置热更新 全通"
      : "\n[mock-host] 链路验证失败"
  );

  state.server?.close();
  app.exit(ok ? 0 : 2);
}

main().catch((err) => {
  console.error("[mock-host] 异常:", err);
  process.exit(1);
});
