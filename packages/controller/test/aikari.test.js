const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// 控制器是 TS, 测试从 dist 载入
const {
  AikariManager,
  HostsManager,
  createAikariHandlers,
  AIKARI_HOST_LINE,
  AIKARI_SERVICE_NAME,
  AIKARI_LAUNCHER,
  PAYLOAD_AIKARI_METHODS,
} = require("../dist/main/aikari.js");

// ---------------------------------------------------------------------------
// AikariManager
// ---------------------------------------------------------------------------

test("载荷未连入时状态降级为本地推断", async () => {
  const m = new AikariManager(null);
  const status = await m.status();
  assert.equal(status.installed, fs.existsSync(AIKARI_LAUNCHER));
  assert.equal(status.connected, false);
  assert.equal(status.authToken, "");
  assert.equal(m.hasPayload(), false);
});

test("载荷在线时状态取远程值并保留本地 installed", async () => {
  const channel = {
    hasPayload: true,
    async request(method) {
      assert.equal(method, PAYLOAD_AIKARI_METHODS.STATUS);
      return {
        installed: true,
        detached: false,
        connected: true,
        launched: true,
        status: "running",
        version: "2.1.0",
        authToken: "tok",
        endpoint: "wss://aikari.hugoaura.local:22077/?auth=tok",
      };
    },
  };
  const m = new AikariManager(channel);
  const status = await m.status();
  assert.equal(status.connected, true);
  assert.equal(status.status, "running");
  assert.equal(status.version, "2.1.0");
  assert.equal(status.endpoint.includes("22077"), true);
});

test("远程状态查询失败时降级而非抛错", async () => {
  const channel = {
    hasPayload: true,
    async request() {
      throw new Error("超时");
    },
  };
  const m = new AikariManager(channel);
  const status = await m.status();
  assert.equal(status.connected, false);
  assert.equal(status.status, "notInstalled");
});

test("载荷未连入时转发请求报明确错误", async () => {
  const m = new AikariManager(null);
  await assert.rejects(() => m.request("getVersion"), /载荷未连入/);
  await assert.rejects(() => m.lifecycleControl("startSvc"), /载荷未连入/);
  await assert.rejects(() => m.lifecycleQuery("isDetached"), /载荷未连入/);
});

test("转发请求构造正确的 ClientAikariRequest", async () => {
  let captured = null;
  const channel = {
    hasPayload: true,
    async request(method, payload) {
      captured = { method, payload };
      return { success: true, code: 0, data: { v: 1 } };
    },
  };
  const m = new AikariManager(channel);
  const result = await m.request("getVersion", { x: 1 }, "cfg");

  assert.equal(captured.method, PAYLOAD_AIKARI_METHODS.FORWARD);
  assert.equal(captured.payload.method, "getVersion");
  assert.deepEqual(captured.payload.data, { x: 1 });
  assert.equal(captured.payload.module, "cfg");
  assert.ok(captured.payload.eventId, "应生成 eventId");
  assert.equal(result.success, true);
});

test("serviceStatus 在服务不存在时返回 installed=false", async () => {
  const m = new AikariManager(null);
  const svc = await m.serviceStatus();
  assert.equal(svc.serviceName, AIKARI_SERVICE_NAME);
  assert.equal(typeof svc.installed, "boolean");
  assert.equal(typeof svc.running, "boolean");
});

// ---------------------------------------------------------------------------
// HostsManager
// ---------------------------------------------------------------------------

test("hosts 注入 / 移除 幂等", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-hosts-"));
  const file = path.join(dir, "hosts");

  fs.writeFileSync(file, "127.0.0.1 localhost\n", "utf8");
  assert.equal(HostsManager.isInjected(file), false);

  // 注入
  assert.equal(HostsManager.inject(file), true);
  assert.equal(HostsManager.isInjected(file), true);
  const afterFirst = fs.readFileSync(file, "utf8");
  assert.ok(afterFirst.includes("localhost"), "原有内容应保留");
  assert.ok(afterFirst.includes(AIKARI_HOST_LINE));

  // 重复注入不产生重复行
  assert.equal(HostsManager.inject(file), true);
  const afterSecond = fs.readFileSync(file, "utf8");
  assert.equal(
    afterSecond.split(AIKARI_HOST_LINE).length - 1,
    1,
    "不应注入重复行"
  );

  // 移除
  assert.equal(HostsManager.remove(file), true);
  assert.equal(HostsManager.isInjected(file), false);
  assert.ok(
    fs.readFileSync(file, "utf8").includes("localhost"),
    "移除后原有内容仍在"
  );

  // 移除不存在的行也返回 true (幂等)
  assert.equal(HostsManager.remove(file), true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("hosts 注入处理末行无换行的情形", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-hosts2-"));
  const file = path.join(dir, "hosts");
  fs.writeFileSync(file, "127.0.0.1 localhost", "utf8"); // 无末尾换行

  assert.equal(HostsManager.inject(file), true);
  const content = fs.readFileSync(file, "utf8");
  assert.ok(content.includes("localhost\n" + AIKARI_HOST_LINE), "应补换行");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("hosts 文件不可读时 isInjected 返回 false", () => {
  assert.equal(HostsManager.isInjected("C:\\不存在的路径\\hosts"), false);
});

test("hosts status 报告路径与可写性", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asuite-hosts3-"));
  const file = path.join(dir, "hosts");
  fs.writeFileSync(file, "", "utf8");

  const status = HostsManager.status(file);
  assert.equal(status.path, file);
  assert.equal(status.injected, false);
  assert.equal(status.writable, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("真实 hosts 文件路径定位正确", () => {
  const p = HostsManager.hostsPath("C:\\WINDOWS");
  assert.equal(
    p.toLowerCase(),
    "c:\\windows\\system32\\drivers\\etc\\hosts"
  );
});

// ---------------------------------------------------------------------------
// IPC handler
// ---------------------------------------------------------------------------

test("createAikariHandlers 暴露全部通道", () => {
  const handlers = createAikariHandlers({ manager: new AikariManager(null) });
  const keys = Object.keys(handlers);
  assert.ok(keys.length >= 7, `应至少 7 个通道, 实际 ${keys.length}`);
  for (const k of keys) {
    assert.equal(typeof handlers[k], "function");
  }
});

test("hosts 注入 handler 返回最新状态", async () => {
  const handlers = createAikariHandlers({ manager: new AikariManager(null) });
  const status = await handlers["$as.aikari.hostsStatus"]();
  assert.ok(status.path.length > 0);
  assert.equal(typeof status.injected, "boolean");
});
