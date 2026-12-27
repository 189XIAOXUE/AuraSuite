// @ts-check

/**
 * 载荷侧通道客户端 —— 跑在希沃管家的 Electron 主进程里。
 *
 * 拓扑: 控制器监听本地端口, 载荷反向连入并注册自己。
 *   controller (server, 监听 127.0.0.1:PORT)
 *        ▲
 *        └── payload (client, 连入 controller)
 *
 * 为什么是反向连接:
 *   - 载荷的启动时机由管家决定, 控制器可能后启动也可能先启动;
 *     反向连接让载荷主动去找控制器, 不需要控制器去"发现"管家进程。
 *   - 载荷侧只需知道端口号 (可通过命令行参数或配置下发), 不需要
 *     额外改 main.js 注入点 —— 管家升版风险更低。
 *
 * 协议: JSON Lines (每行一个 JSON 对象), 双向对称。
 *   请求: { id, method, payload }      → 响应: { id, ok, data | error }
 *   事件: { event, payload }           → 单向推送
 */

const net = require("net");
const os = require("os");
const path = require("path");
const fs = require("fs");

const DEFAULT_PORT = 22987;

/** 单条消息上限 (4 MiB) */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** 自动重连次数上限 (超过后停止, 等待下次启动或手动触发) */
const MAX_RECONNECT_ATTEMPTS = 20;

/** 控制器监听地址 */
const CONTROLLER_HOST = "127.0.0.1";

/**
 * 载荷侧的通道客户端。
 */
class PayloadChannel {
  /**
   * @param {object} [options]
   * @param {number} [options.port] 控制器监听端口
   * @param {string} [options.host]
   * @param {(event: string, payload: any) => void} [options.onEvent] 事件回调
   */
  constructor(options = {}) {
    /** @type {number} */
    this.port = options.port ?? readPortFromEnv() ?? DEFAULT_PORT;
    /** @type {string} */
    this.host = options.host ?? CONTROLLER_HOST;
    /** @type {net.Socket | null} */
    this.socket = null;
    /** @type {Map<number, {resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
    this.pending = new Map();
    /** @type {number} */
    this.nextId = 1;
    /** @type {boolean} */
    this.connected = false;
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0);

    /** @type {((event: string, payload: any) => void) | undefined} */
    this.onEvent = options.onEvent;

    /** @type {NodeJS.Timeout | null} */
    this.retryTimer = null;
    /** @type {boolean} */
    this.shouldReconnect = true;
    /** @type {Map<string, (payload: any) => any>} */
    this.methodHandlers = new Map();
  }

  /**
   * 注册控制器可调用的方法。
   * @param {string} method
   * @param {(payload: any) => any} handler
   */
  onMethod(method, handler) {
    this.methodHandlers.set(method, handler);
  }

  /** 连接控制器, 失败时按退避重试 */
  connect() {
    if (this.socket && !this.socket.destroyed) return;

    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    socket.on("connect", () => {
      this.connected = true;
      this.buffer = Buffer.alloc(0);
      // 连接成功即重置退避计数 —— 下次断线从 1s 重新起步,
      // 且重连次数配额重新计算, 避免长期运行后额度被旧失败耗尽。
      this.retryAttempts = 0;
      console.log(`[AuraSuite / Channel] connected to controller at ${this.host}:${this.port}`);
      // 握手: 告诉控制器自己是谁
      this.notify("hello", { role: "payload", pid: process.pid, version: getPayloadVersion() });
    });

    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });

    socket.on("error", (err) => {
      console.warn(`[AuraSuite / Channel] socket error: ${err.message}`);
    });

    socket.on("close", () => {
      this.connected = false;
      this.socket = null;
      // 所有未决请求直接失败, 不留悬挂 promise
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("通道已断开"));
      }
      this.pending.clear();

      if (this.shouldReconnect) this.scheduleReconnect();
    });
  }

  /**
   * 断线重连退避: 1s → 2s → 4s → 8s → 15s (上限),
   * 超过 MAX_RECONNECT_ATTEMPTS 后转入慢速保活重连 (60s 一次, 不放弃) ——
   * 控制器可能只是晚启动, 彻底停止重连会让用户误以为注入失效。
   */
  scheduleReconnect() {
    if (this.retryTimer) return;
    const attempt = Math.min(this.retryAttempts ?? 0, 4);
    const slow = (this.retryAttempts ?? 0) > MAX_RECONNECT_ATTEMPTS;
    const delay = slow ? 60000 : Math.min(15000, 1000 * 2 ** attempt);
    this.retryAttempts = (this.retryAttempts ?? 0) + 1;
    if (slow && (this.retryAttempts ?? 0) % 10 === 0) {
      console.warn(
        `[AuraSuite / Channel] 控制器长时间未上线, 降为 60s 慢速重连 (已重试 ${this.retryAttempts} 次)`
      );
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  /** 从缓冲中切出完整的 JSON Lines 消息 */
  drain() {
    let idx;
    while ((idx = this.buffer.indexOf(0x0a)) !== -1) {
      const line = this.buffer.subarray(0, idx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(idx + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (err) {
        console.warn("[AuraSuite / Channel] 收到无法解析的消息:", err);
        continue;
      }
      this.handleMessage(message);
    }

    // 防御: 未闭合的半条消息不应无限累积。
    // 上游对端若发送了不含换行的巨量数据, 这里会持续增长直至 OOM。
    // 单条消息上限设 4 MiB, 超出即视为协议错误并断开重连。
    if (this.buffer.length > MAX_MESSAGE_BYTES) {
      console.error(
        `[AuraSuite / Channel] 单条消息超过 ${MAX_MESSAGE_BYTES} 字节, 断开重连`
      );
      this.buffer = Buffer.alloc(0);
      this.socket?.destroy();
    }
  }

  /**
   * @param {any} message
   */
  handleMessage(message) {
    if (!message || typeof message !== "object") return;

    // 响应 (对我方发起的请求)
    if (typeof message.id === "number" && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error ?? "未知错误"));
      return;
    }

    // 控制器发来的方法请求
    if (typeof message.method === "string") {
      const handler = this.methodHandlers.get(message.method);
      const respond = (ok, data) => {
        try {
          this.write({
            id: message.id ?? 0,
            ok,
            data: ok ? data : undefined,
            error: ok ? undefined : data,
          });
        } catch {
          // 通道已断, 忽略
        }
      };
      if (!handler) {
        respond(false, `未知方法: ${message.method}`);
        return;
      }
      try {
        const result = handler(message.payload);
        if (result && typeof result.then === "function") {
          result.then(
            (data) => respond(true, data),
            (err) => respond(false, err && err.message ? err.message : String(err))
          );
        } else {
          respond(true, result);
        }
      } catch (err) {
        respond(false, err && err.message ? err.message : String(err));
      }
      return;
    }

    // 事件
    if (typeof message.event === "string") {
      if (this.onEvent) {
        try {
          this.onEvent(message.event, message.payload);
        } catch (err) {
          console.error(`[AuraSuite / Channel] 事件处理失败 (${message.event}):`, err);
        }
      }
    }
  }

  /** 写一条消息 */
  /**
   * @param {object} message
   */
  write(message) {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("通道未连接");
    }
    this.socket.write(JSON.stringify(message) + "\n");
  }

  /**
   * 发起请求并等待响应。
   * @param {string} method
   * @param {any} [payload]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  request(method, payload, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error("通道未连接"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, payload });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /**
   * 推送事件 (不等待响应)。
   * @param {string} event
   * @param {any} [payload]
   */
  notify(event, payload) {
    try {
      this.write({ event, payload });
    } catch {
      // 通道未就绪时静默丢弃, 事件本身不重要
    }
  }

  /** 关闭通道 */
  close() {
    this.shouldReconnect = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
  }
}

/** 从环境变量或命令行读取控制器端口 */
function readPortFromEnv() {
  const fromEnv = Number(process.env.AURASUITE_CONTROLLER_PORT);
  if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) {
    return fromEnv;
  }
  const argv = process.argv || [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--aurasuite-port" && argv[i + 1]) {
      const port = Number(argv[i + 1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    }
  }
  return undefined;
}

/** 端口配置文件路径 (%USERPROFILE%\Documents\HugoAura\controller.port) */
function portFilePath() {
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, "Documents", "HugoAura", "controller.port");
}

/** 载荷侧读取端口: 优先命令行/环境变量, 再读端口文件 */
function resolveControllerPort() {
  const direct = readPortFromEnv();
  if (direct) return direct;

  try {
    const file = portFilePath();
    if (fs.existsSync(file)) {
      const port = Number(fs.readFileSync(file, "utf8").trim());
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    }
  } catch {
    // 读不到就用默认端口
  }
  return DEFAULT_PORT;
}

function getPayloadVersion() {
  try {
    // eslint-disable-next-line global-require
    const { __AURA_VERSION__ } = require("../core/preload.js");
    return __AURA_VERSION__;
  } catch {
    return "unknown";
  }
}

module.exports = {
  PayloadChannel,
  DEFAULT_PORT,
  CONTROLLER_HOST,
  resolveControllerPort,
  portFilePath,
};
