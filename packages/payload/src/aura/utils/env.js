// @ts-check

/**
 * 环境变量读取工具。
 *
 * 背景: Windows 上 `process.env` 原生是大小写不敏感的, 但一旦被展开成普通
 * 对象 (例如测试用 vm sandbox 的 `{ ...process.env }`, 或某些打包器/序列化
 * 场景), 键名就变成原样保留 —— 而真实系统环境块里的键名并不保证是
 * `SystemRoot`, 可能是 `SYSTEMROOT`。此时 `process.env.SystemRoot` 直接
 * 返回 undefined, 导致 configManager 误判 "DPAPI 不可用"。
 *
 * 因此所有需要按 Windows 规范名读取的环境变量都必须走这里, 做大小写无关
 * 查找并回退到 `process.env` 的原生访问 (原生访问始终大小写不敏感)。
 */

/**
 * @param {string} name 变量名 (建议用 Windows 规范拼写)
 * @returns {string | undefined}
 */
const getEnv = (name) => {
  const env = process.env;
  if (!env) return undefined;

  // 1) 原生访问: 真实 process.env 在 Windows 上大小写不敏感, 优先使用
  const direct = env[name];
  if (direct !== undefined && direct !== "") return direct;

  // 2) 展开后的普通对象: 逐键做大小写无关匹配
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      const value = env[key];
      if (value !== undefined && value !== "") return value;
    }
  }

  return undefined;
};

/**
 * @param {string} name
 * @param {string} fallback
 * @returns {string}
 */
const getEnvOr = (name, fallback) => {
  const value = getEnv(name);
  return value === undefined || value === "" ? fallback : value;
};

module.exports = { getEnv, getEnvOr };
