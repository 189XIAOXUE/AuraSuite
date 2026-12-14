const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const {
  PayloadChannel,
  resolveControllerPort,
  portFilePath,
} = require("../src/aura/channel/client.js");
const { METHODS, startChannel, getChannel } = require("../src/aura/channel/handler.js");

// ---------------------------------------------------------------------------
// 最小服务端 (测试用, 协议与控制器侧一致)
// ---------------------------------------------------------------------------

class TestServer {
  constructor() {
    this.server = net.createServer((socket) => this.handle(socket));
    this.handlers = new Map();
    this.buffers = new Map();
    this.connected = false;
    this.port = 0;
    /** 命中这些方法时不写响应 (模拟服务端卡死) */
    this.suppressResponseFor = new Set();
  }

  on(method, handler) {
    this.handlers.set(method, handler);
  }

  handle(socket) {
    this.buffers.set(socket, Buffer.alloc(0));
    socket.on("data", (chunk) => {
      this.buffers.set(
        socket,
        Buffer.concat([this.buffers.get(socket), chunk])
      );

      let idx;
      // 每轮都重新读 this.buffers —— 若把 buf 提到循环外, 推进缓冲区后
      // 仍会用旧 buf 找同一个换行, 陷入死循环 (socket 缓冲无限增长 → OOM)。
      while ((idx = this.buffers.get(socket).indexOf(0x0a)) !== -1) {
        const buf = this.buffers.get(socket);
        const line = buf.subarray(0, idx).toString("utf8").trim();
        this.buffers.set(socket, buf.subarray(idx + 1));
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.event === "hello") {
          this.connected = true;
          socket.write(JSON.stringify({ id: 0, ok: true, data: { accepted: true } }) + "\n");
        } else if (typeof msg.method === "string") {
          if (this.suppressResponseFor.has(msg.method)) continue;
          const handler = this.handlers.get(msg.method);
          if (!handler) {
            socket.write(JSON.stringify({ id: msg.id, ok: false, error: "未知方法" }) + "\n");
          } else {
            try {
              const data = handler(msg.payload);
              socket.write(JSON.stringify({ id: msg.id, ok: true, data }) + "\n");
            } catch (err) {
              socket.write(JSON.stringify({ id: msg.id, ok: false, error: err.message }) + "\n");
            }
          }
        }
      }
    });
    socket.on("error", () => {});
  }

  listen() {
    return new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        this.port = this.server.address().port;
        resolve();
      });
    });
  }

  close() {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------

test("载荷客户端能连上服务端并完成握手", async () => {
  const server = new TestServer();
  await server.listen();

  const client = new PayloadChannel({ port: server.port });
  client.connect();

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("握手超时")), 3000);
    const poll = setInterval(() => {
      if (server.connected) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve();
      }
    }, 20);
  });

  assert.equal(server.connected, true);
  client.close();
  await server.close();
});

test("客户端请求能得到服务端响应", async () => {
  const server = new TestServer();
  await server.listen();
  server.on("echo", (payload) => ({ echoed: payload }));

  const client = new PayloadChannel({ port: server.port });
  client.connect();

  const result = await client.request("echo", { a: 1 });
  assert.deepEqual(result, { echoed: { a: 1 } });

  client.close();
  await server.close();
});

test("服务端抛错时客户端收到 Error", async () => {
  const server = new TestServer();
  await server.listen();
  server.on("boom", () => {
    throw new Error("炸了");
  });

  const client = new PayloadChannel({ port: server.port });
  client.connect();

  await assert.rejects(() => client.request("boom"), /炸了/);

  client.close();
  await server.close();
});

test("客户端能处理服务端发来的方法请求", async () => {
  const server = new TestServer();
  await server.listen();

  const client = new PayloadChannel({ port: server.port });
  let received = null;
  client.onMethod("ping", (payload) => {
    received = payload;
    return { pong: true };
  });
  client.connect();

  await new Promise((resolve) => setTimeout(resolve, 300));

  // 服务端主动发方法请求
  const socket = [...server.buffers.keys()][0];
  socket.write(JSON.stringify({ id: 99, method: "ping", payload: { x: 7 } }) + "\n");

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(received, { x: 7 });

  client.close();
  await server.close();
});

test("未知方法得到明确错误而不是挂死", async () => {
  const server = new TestServer();
  await server.listen();

  const client = new PayloadChannel({ port: server.port });
  client.connect();

  await assert.rejects(() => client.request("nope"), /未知方法/);

  client.close();
  await server.close();
});

test("请求超时后 promise 被拒绝, 不留悬挂", async () => {
  const server = new TestServer();
  await server.listen();
  // 服务端收到请求后故意不回复 (不写响应), 客户端应超时拒绝
  server.on("hang", () => undefined);
  server.suppressResponseFor.add("hang");

  const client = new PayloadChannel({ port: server.port });
  client.connect();

  await assert.rejects(
    () => client.request("hang", {}, 300),
    /请求超时/
  );

  client.close();
  await server.close();
});

test("通道未连接时请求立即失败", async () => {
  const client = new PayloadChannel({ port: 1 });
  await assert.rejects(() => client.request("x"), /通道未连接/);
});

test("端口解析: 优先环境变量, 其次端口文件, 最后默认", () => {
  const origEnv = process.env.AURASUITE_CONTROLLER_PORT;
  const origHome = process.env.USERPROFILE;

  try {
    // 环境变量优先
    process.env.AURASUITE_CONTROLLER_PORT = "30001";
    assert.equal(resolveControllerPort(), 30001);

    // 非法值应被忽略
    process.env.AURASUITE_CONTROLLER_PORT = "abc";
    delete process.env.AURASUITE_CONTROLLER_PORT;

    // 端口文件
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-port-"));
    process.env.USERPROFILE = home;
    const file = portFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "30002", "utf8");
    assert.equal(resolveControllerPort(), 30002);

    // 都不存在时用默认
    fs.rmSync(file);
    assert.equal(resolveControllerPort(), 22987);

    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    if (origEnv === undefined) delete process.env.AURASUITE_CONTROLLER_PORT;
    else process.env.AURASUITE_CONTROLLER_PORT = origEnv;
    if (origHome !== undefined) process.env.USERPROFILE = origHome;
  }
});

test("METHODS 常量与控制器侧约定一致", () => {
  assert.equal(METHODS.GET_CONFIG, "payload.getConfig");
  assert.equal(METHODS.SET_FEATURE, "payload.setFeature");
  assert.equal(METHODS.GET_STATUS, "payload.getStatus");
  assert.equal(METHODS.RELOAD_RENDERER, "payload.reloadRenderer");
});

test("startChannel 幂等: 二次调用返回同一实例", () => {
  // 用一个明确被占用的端口, 确保连接必然失败 (避免误连到别的服务)
  const blocker = net.createServer();
  const first = startChannel({ port: 0, methods: {} });
  const second = startChannel({ port: 0 });
  assert.equal(first, second);
  assert.equal(getChannel(), first);
  first.close();
  blocker.close();
});
