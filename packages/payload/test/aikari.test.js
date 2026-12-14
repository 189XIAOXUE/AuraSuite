const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AikariForwarder,
  AIKARI_RPC_REG_PATH,
  DEFAULT_AIKARI_PORT,
} = require("../src/aura/aikari/forwarder.js");
const { METHODS } = require("../src/aura/aikari/methods.js");

// ---------------------------------------------------------------------------
// 事件 ID 与请求构造
// ---------------------------------------------------------------------------

test("事件 ID 唯一且带可追踪前缀", () => {
  const f = new AikariForwarder();
  const ids = new Set();
  for (let i = 0; i < 100; i++) {
    const id = f.nextEventId();
    assert.ok(id.startsWith("aurasuite-"), `事件 ID 应带前缀: ${id}`);
    assert.ok(!ids.has(id), "事件 ID 不应重复");
    ids.add(id);
  }
});

// ---------------------------------------------------------------------------
// 注册表参数读取
// ---------------------------------------------------------------------------

test("从注册表读取端口/令牌/协议", () => {
  const f = new AikariForwarder();
  const reg = {
    readRegKeySync(base, key) {
      const map = {
        [`${AIKARI_RPC_REG_PATH}\\Port`]: { success: true, data: 22123 },
        [`${AIKARI_RPC_REG_PATH}\\AuthToken`]: { success: true, data: "tok-abc" },
        [`${AIKARI_RPC_REG_PATH}\\Protocol`]: { success: true, data: "ws" },
      };
      return map[key] ?? { success: false, data: null };
    },
  };

  const params = f.refreshConnectionParams(reg);
  assert.equal(params.port, 22123);
  assert.equal(params.hasToken, true);
  assert.equal(params.protocol, "ws");
  assert.equal(f.endpoint, "ws://aikari.hugoaura.local:22123/?auth=tok-abc");
});

test("注册表不可读时保持默认值, 不抛异常", () => {
  const f = new AikariForwarder();
  const reg = {
    readRegKeySync() {
      throw new Error("注册表不可访问");
    },
  };
  const params = f.refreshConnectionParams(reg);
  assert.equal(params.port, DEFAULT_AIKARI_PORT);
  assert.equal(params.hasToken, false);
});

test("注册表返回非法端口时被忽略", () => {
  const f = new AikariForwarder();
  const reg = {
    readRegKeySync(base, key) {
      if (key.endsWith("\\Port")) return { success: true, data: 999999 };
      return { success: false, data: null };
    },
  };
  assert.equal(f.refreshConnectionParams(reg).port, DEFAULT_AIKARI_PORT);
});

test("注册表返回非法协议时被忽略", () => {
  const f = new AikariForwarder();
  const reg = {
    readRegKeySync(base, key) {
      if (key.endsWith("\\Protocol")) return { success: true, data: "ftp" };
      return { success: false, data: null };
    },
  };
  assert.equal(f.refreshConnectionParams(reg).protocol, "wss");
});

// ---------------------------------------------------------------------------
// 请求转发与响应归位
// ---------------------------------------------------------------------------

test("转发请求后能按 eventId 归位响应", async () => {
  const f = new AikariForwarder();
  let sent = null;

  const promise = f.forward(
    "getVersion",
    { foo: 1 },
    "aikari",
    2000,
    (req) => {
      sent = req;
    }
  );

  assert.ok(sent, "应发出请求");
  assert.equal(sent.method, "getVersion");
  assert.deepEqual(sent.data, { foo: 1 });
  assert.equal(sent.module, "aikari");
  assert.ok(sent.eventId);

  f.handleResponse({
    success: true,
    code: 0,
    data: { version: "1.2.3" },
    eventId: sent.eventId,
  });

  const result = await promise;
  assert.equal(result.success, true);
  assert.equal(result.code, 0);
  assert.deepEqual(result.data, { version: "1.2.3" });
});

test("Aikari 返回失败时 promise 拒绝并带错误信息", async () => {
  const f = new AikariForwarder();
  let sent = null;
  const promise = f.forward("bad", {}, "aikari", 2000, (req) => {
    sent = req;
  });

  f.handleResponse({
    success: false,
    code: 404,
    data: { message: "方法不存在" },
    eventId: sent.eventId,
  });

  await assert.rejects(() => promise, /方法不存在/);
});

test("eventId 不匹配的响应被忽略, 不影响待决请求", async () => {
  const f = new AikariForwarder();
  let sent = null;
  const promise = f.forward("m", {}, "aikari", 2000, (req) => {
    sent = req;
  });

  // 无关的响应
  assert.equal(
    f.handleResponse({ success: true, code: 0, data: {}, eventId: "other" }),
    false
  );
  // push 消息 (无 eventId 或 N/A)
  assert.equal(
    f.handleResponse({ success: true, code: 0, data: {}, eventId: "N/A" }),
    false
  );

  // 正确响应仍然生效
  f.handleResponse({
    success: true,
    code: 0,
    data: { ok: 1 },
    eventId: sent.eventId,
  });
  assert.deepEqual((await promise).data, { ok: 1 });
});

test("请求超时被拒绝, 不留悬挂", async () => {
  const f = new AikariForwarder();
  await assert.rejects(
    () => f.forward("slow", {}, "aikari", 200, () => {}),
    /请求超时/
  );
  assert.equal(f.pending.size, 0, "超时应清理待决表");
});

test("发送函数抛异常时 promise 立即拒绝", async () => {
  const f = new AikariForwarder();
  await assert.rejects(
    () =>
      f.forward("m", {}, "aikari", 2000, () => {
        throw new Error("通道未就绪");
      }),
    /通道未就绪/
  );
  assert.equal(f.pending.size, 0);
});

test("clearPending 拒绝所有待决请求", async () => {
  const f = new AikariForwarder();
  const p1 = f.forward("a", {}, "aikari", 5000, () => {});
  const p2 = f.forward("b", {}, "aikari", 5000, () => {});

  f.clearPending("载荷退出");

  await assert.rejects(() => p1, /载荷退出/);
  await assert.rejects(() => p2, /载荷退出/);
  assert.equal(f.pending.size, 0);
});

test("METHODS 常量与控制器侧一致", () => {
  assert.equal(METHODS.FORWARD, "aikari.forwardRequest");
  assert.equal(METHODS.STATUS, "aikari.getStatus");
  assert.equal(METHODS.LIFECYCLE, "aikari.lifecycleControl");
  assert.equal(METHODS.LIFECYCLE_QUERY, "aikari.lifecycleQuery");
});
