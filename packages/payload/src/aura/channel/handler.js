// @ts-check

/**
 * 载荷侧的通道方法实现 —— 响应控制器发来的请求。
 *
 * 这些方法运行在希沃管家的 Electron 主进程里, 是控制器与载荷之间
 * 唯一的语义边界。
 *
 * 方法名与控制器侧 bridge.ts 的 PAYLOAD_METHODS 保持一致。
 */

const { PayloadChannel, resolveControllerPort } = require("./client");

/** 方法名 —— 必须与控制器侧 PAYLOAD_METHODS 一致 */
const METHODS = {
  GET_CONFIG: "payload.getConfig",
  SET_FEATURE: "payload.setFeature",
  GET_STATUS: "payload.getStatus",
  RELOAD_RENDERER: "payload.reloadRenderer",
  RESTART_APP: "payload.restartApp",
};

/** @type {PayloadChannel | null} */
let channel = null;

/**
 * 启动通道客户端并注册全部方法。
 *
 * @param {object} [options]
 * @param {(event: string, payload: any) => void} [options.onEvent]
 * @param {object} [options.methods] 方法实现表, 键为方法名
 * @returns {PayloadChannel}
 */
function startChannel(options = {}) {
  if (channel) return channel;

  const c = new PayloadChannel({
    port: resolveControllerPort(),
    onEvent: options.onEvent,
  });

  // 控制器 → 载荷 的方法实现 (由调用方注入, 避免本模块依赖业务逻辑)
  const methods = options.methods ?? {};
  for (const [name, handler] of Object.entries(methods)) {
    c.onMethod(name, handler);
  }

  channel = c;
  c.connect();
  return c;
}

/** 主动向控制器推送事件 */
function notifyController(event, payload) {
  channel?.notify(event, payload);
}

/** 当前通道实例 (未启动时为 null) */
function getChannel() {
  return channel;
}

module.exports = {
  METHODS,
  startChannel,
  notifyController,
  getChannel,
};
