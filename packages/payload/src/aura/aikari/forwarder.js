// @ts-check

/**
 * Aikari 转发端 —— 载荷侧。
 *
 * 控制器通过本地通道请求访问 Aikari, 但控制器不直接连 Aikari:
 * Aikari 的 WS 端点是 `wss://aikari.hugoaura.local:<port>/?auth=<token>`,
 * 其中 port 与 token 存在注册表 `Aikari\RPC` 下, 且 WS 连接由希沃管家的
 * Electron 进程发起 (走 zeron 注入的 WebSocketManager)。
 *
 * 所以转发链路是:
 *   控制器 --本地通道--> 载荷 --渲染层 WS 钩子--> Aikari --响应--> 载荷 --> 控制器
 *
 * 本模块负责:
 *   1. 从注册表读 Aikari 连接参数
 *   2. 构造 ClientAikariRequest
 *   3. 经由渲染层的 WS 发送通道发出
 *   4. 按 eventId 归位响应, 超时则拒绝
 */

const { EventEmitter } = require("events");

/** 注册表路径 (Aikari 侧写入) */
const AIKARI_RPC_REG_PATH = "Aikari\\RPC";

/** 默认端口 */
const DEFAULT_AIKARI_PORT = 22077;

/** 默认协议 */
const DEFAULT_AIKARI_PROTOCOL = "wss";

/** 事件 ID 前缀 —— 便于日志追踪 */
const EVENT_ID_PREFIX = "aurasuite-";

/**
 * Aikari 转发器。
 *
 * @extends {EventEmitter}
 */
class AikariForwarder extends EventEmitter {
  constructor(options = {}) {
    super();
    /** @type {Map<string, {resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
    this.pending = new Map();
    /** @type {(() => void) | null} */
    this.unsubscribe = null;
    /** @type {number} */
    this.counter = 0;
    /** @type {string} */
    this.protocol = options.protocol ?? DEFAULT_AIKARI_PROTOCOL;
    /** @type {number} */
    this.port = options.port ?? DEFAULT_AIKARI_PORT;
    /** @type {string} */
    this.authToken = options.authToken ?? "";
    /** @type {string} */
    this.host = options.host ?? "aikari.hugoaura.local";
  }

  /**
   * 生成事件 ID。
   * @returns {string}
   */
  nextEventId() {
    this.counter += 1;
    return `${EVENT_ID_PREFIX}${Date.now()}-${this.counter}`;
  }

  /**
   * 从注册表读取 Aikari 连接参数。
   *
   * 注册表路径: HKEY_CURRENT_USER\Software\HugoAura\Aikari\RPC
   *   - Port    (DWORD): WS 端口
   *   - AuthToken (REG_SZ): 认证令牌
   *   - Protocol (REG_SZ): ws / wss
   *
   * @param {any} registryManager RegistryManager 实例
   */
  refreshConnectionParams(registryManager) {
    try {
      const portRet = registryManager.readRegKeySync(
        "HKCU",
        `${AIKARI_RPC_REG_PATH}\\Port`
      );
      if (portRet && portRet.success && portRet.data !== null) {
        const parsed = Number(portRet.data);
        if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
          this.port = parsed;
        }
      }
    } catch {
      // 注册表不可读时保持现值
    }

    try {
      const authRet = registryManager.readRegKeySync(
        "HKCU",
        `${AIKARI_RPC_REG_PATH}\\AuthToken`
      );
      if (authRet && authRet.success && typeof authRet.data === "string") {
        this.authToken = authRet.data;
      }
    } catch {
      // 同上
    }

    try {
      const protoRet = registryManager.readRegKeySync(
        "HKCU",
        `${AIKARI_RPC_REG_PATH}\\Protocol`
      );
      if (
        protoRet &&
        protoRet.success &&
        (protoRet.data === "ws" || protoRet.data === "wss")
      ) {
        this.protocol = protoRet.data;
      }
    } catch {
      // 同上
    }

    return {
      protocol: this.protocol,
      port: this.port,
      host: this.host,
      hasToken: this.authToken.length > 0,
    };
  }

  /** 完整 WS 端点 */
  get endpoint() {
    return `${this.protocol}://${this.host}:${this.port}/?auth=${this.authToken}`;
  }

  /**
   * 处理收到的 Aikari 响应 —— 按 eventId 归位。
   *
   * @param {any} payload AikariResponse
   * @returns {boolean} 是否匹配到待决请求
   */
  handleResponse(payload) {
    if (!payload || typeof payload !== "object") return false;
    const eventId = payload.eventId;
    if (typeof eventId !== "string" || eventId === "N/A") return false;

    const entry = this.pending.get(eventId);
    if (!entry) return false;

    this.pending.delete(eventId);
    clearTimeout(entry.timer);

    if (payload.success) {
      entry.resolve({
        success: true,
        code: payload.code ?? 0,
        data: payload.data ?? {},
      });
    } else {
      entry.reject(
        new Error(
          `Aikari 调用失败 (code=${payload.code ?? -1}): ${
            payload.message ?? payload.data?.message ?? "未知错误"
          }`
        )
      );
    }
    return true;
  }

  /**
   * 转发一条请求到 Aikari 并等待响应。
   *
   * @param {string} method Aikari 方法名
   * @param {Record<string, any>} data 参数
   * @param {string} module 归属模块
   * @param {number} timeoutMs 超时
   * @param {(req: any) => void} sendFn 发送函数 (由调用方注入, 负责走渲染层 WS)
   * @returns {Promise<{success: boolean, code: number, data: any}>}
   */
  forward(method, data, module, timeoutMs, sendFn) {
    const eventId = this.nextEventId();

    const request = {
      method,
      data: data ?? {},
      eventId,
      module: module ?? "aikari",
    };

    return new Promise((resolve, reject) => {
      // 注意: 不能 unref —— 在途请求必须让进程保持存活, 否则进程会在
      // 响应到达前静默退出, 请求凭空消失。超时后定时器自然释放。
      const timer = setTimeout(() => {
        this.pending.delete(eventId);
        reject(new Error(`Aikari 请求超时: ${method}`));
      }, timeoutMs);

      this.pending.set(eventId, { resolve, reject, timer });

      try {
        sendFn(request);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(eventId);
        reject(err);
      }
    });
  }

  /** 清空所有待决请求 (通道断开时调用) */
  clearPending(reason = "通道已断开") {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }
}

module.exports = {
  AikariForwarder,
  AIKARI_RPC_REG_PATH,
  DEFAULT_AIKARI_PORT,
  DEFAULT_AIKARI_PROTOCOL,
};
