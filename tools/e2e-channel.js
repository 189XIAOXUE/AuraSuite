/**
 * 端到端验证: 控制器通道服务端 (TS) 与载荷通道客户端 (JS) 真实通信。
 *
 * 用法: node tools/e2e-channel.js
 *
 * 这个脚本刻意跨越了 "TS 控制器" 与 "JS 载荷" 的语言边界, 验证两侧
 * 协议实现完全对齐 —— 单测各测各的, 只有这里能发现协议漂移。
 */
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "packages", "controller", "dist");

if (!fs.existsSync(path.join(DIST, "main", "channel.js"))) {
  console.error("[e2e] 控制器未构建, 请先执行 npm run build");
  process.exit(1);
}

// 载荷侧是纯 JS, 直接 require 源码
const {
  PayloadChannel,
} = require(path.join(
  ROOT,
  "packages",
  "payload",
  "src",
  "aura",
  "channel",
  "client.js"
));

let failures = 0;
function check(name, ok, extra = "") {
  console.log(
    `${ok ? "  ok  " : " FAIL "} ${name}${extra ? " — " + extra : ""}`
  );
  if (!ok) failures += 1;
}

(async () => {
  const { ControllerChannel } = require(path.join(DIST, "main", "channel.js"));

  // ---- 1. 启动控制器服务端 ----
  const serverEvents = [];
  const channel = new ControllerChannel({
    port: 0, // 由系统分配, 避免端口冲突
    onPayloadConnected: (info) => {
      check(
        "载荷连入被服务端感知",
        info.pid > 0,
        `pid=${info.pid} v${info.version}`
      );
    },
  });
  channel.subscribe("hello", (p) => serverEvents.push(p));
  channel.subscribe("configChanged", (p) => serverEvents.push(p));
  channel.subscribe("auditAppended", (p) => serverEvents.push(p));

  await channel.listen();
  check("服务端监听成功", channel.port > 0, `端口 ${channel.port}`);

  // ---- 2. 注册服务端方法 (供载荷调用) ----
  channel.on("payload.getStatus", () => ({
    running: true,
    injected: true,
    aikari: { status: "running", version: "1.2.3" },
  }));
  channel.on("payload.getConfig", () => ({ rewrite: { enabled: true } }));

  // ---- 3. 载荷客户端连入 ----
  const clientEvents = [];
  const client = new PayloadChannel({
    port: channel.port,
    onEvent: (event, payload) => clientEvents.push({ event, payload }),
  });
  client.onMethod("controller.ping", (payload) => ({ pong: true, echo: payload }));

  client.connect();

  const connected = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000);
    const poll = setInterval(() => {
      if (channel.hasPayload) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve(true);
      }
    }, 20);
  });
  check("载荷连入服务端", connected);

  // ---- 4. 载荷 → 服务端: 请求 ----
  const status = await client.request("payload.getStatus");
  check(
    "载荷能取到服务端方法结果",
    status && status.running === true && status.aikari.status === "running",
    JSON.stringify(status)
  );

  const config = await client.request("payload.getConfig");
  check(
    "载荷能取到服务端配置",
    config && config.rewrite && config.rewrite.enabled === true,
    JSON.stringify(config)
  );

  // ---- 5. 服务端 → 载荷: 方法请求 (反向) ----
  const pong = await channel.request("controller.ping", { n: 42 });
  check(
    "服务端能反向调用载荷方法",
    pong && pong.pong === true && pong.echo && pong.echo.n === 42,
    JSON.stringify(pong)
  );

  // ---- 6. 事件: 载荷 → 服务端 ----
  await new Promise((resolve) => setTimeout(resolve, 200));
  const hello = serverEvents.find((e) => e && e.role === "payload");
  check(
    "载荷握手事件送达服务端",
    Boolean(hello),
    JSON.stringify(hello ?? null)
  );

  // ---- 7. 事件: 服务端 → 载荷 ----
  channel.broadcast("configChanged", { id: "testFeature", value: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const cfgEvent = clientEvents.find((e) => e.event === "configChanged");
  check(
    "服务端广播事件到达载荷",
    Boolean(cfgEvent) && cfgEvent.payload.value === true,
    JSON.stringify(cfgEvent ?? null)
  );

  // ---- 8. 载荷 → 服务端: 事件 ----
  client.notify("auditAppended", { count: 3 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const auditEvent = serverEvents.find((e) => e && e.count === 3);
  check(
    "载荷事件送达服务端",
    Boolean(auditEvent),
    JSON.stringify(auditEvent ?? null)
  );

  // ---- 清理 ----
  client.close();
  await channel.close();

  console.log(
    failures === 0 ? "\n[e2e] 全部通过" : `\n[e2e] ${failures} 项失败`
  );
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error("[e2e] 异常:", err);
  process.exit(1);
});
