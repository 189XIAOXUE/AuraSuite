// @ts-check

/**
 * Aikari 通道方法名 —— 载荷侧与控制器侧必须一致。
 *
 * 放在独立模块而非散落两处, 避免协议漂移。
 */

const METHODS = {
  /** 转发一条请求到 Aikari 并等待响应 */
  FORWARD: "aikari.forwardRequest",
  /** 查询 Aikari 状态 */
  STATUS: "aikari.getStatus",
  /** 生命周期控制 (装/卸/启停) */
  LIFECYCLE: "aikari.lifecycleControl",
  /** 生命周期查询 (isDetached / isSvcInstalled / isSvcStart) */
  LIFECYCLE_QUERY: "aikari.lifecycleQuery",
};

module.exports = { METHODS };
