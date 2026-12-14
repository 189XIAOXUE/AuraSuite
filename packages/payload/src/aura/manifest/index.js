// @ts-check

const { CATEGORIES, FEATURES } = require("./features");

/**
 * Manifest 引擎 —— 把纯数据的功能声明变成可读写的操作。
 *
 * 核心能力:
 *   1. 配置路径寻址 (点号 + 斜杠混合, 与 default.json 结构一致)
 *   2. 依赖求解 (某个功能是否可用, 依赖链是否满足)
 *   3. 一致性校验 (manifest 与 default.json 的默认值必须一致)
 *
 * 纯 Node, 不依赖 Electron 与全局状态, 可被控制器进程与测试直接使用。
 */

/**
 * 把配置路径切成段。
 *
 * 例: "rewrite.vendor/screenLock.enabled" → ["rewrite", "vendor/screenLock", "enabled"]
 *
 * 规则: 点号分隔顶层键, 斜杠是键名的一部分 (default.json 里
 * "vendor/screenLock" 就是单个键, 不是嵌套)。
 *
 * @param {string} configPath
 * @returns {string[]}
 */
function parsePath(configPath) {
  if (typeof configPath !== "string" || configPath.length === 0) {
    throw new Error(`非法配置路径: ${JSON.stringify(configPath)}`);
  }
  const segments = configPath.split(".").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error(`非法配置路径: ${JSON.stringify(configPath)}`);
  }
  return segments;
}

/**
 * 按路径读取配置值。
 * @param {object} config
 * @param {string} configPath
 * @returns {any}
 */
function getByPath(config, configPath) {
  const segments = parsePath(configPath);
  let cursor = config;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof cursor !== "object") return undefined;
    cursor = cursor[seg];
  }
  return cursor;
}

/**
 * 按路径写入配置值, 缺失的中间层会被创建。
 * @param {object} config
 * @param {string} configPath
 * @param {any} value
 * @returns {boolean} 是否写入成功
 */
function setByPath(config, configPath, value) {
  const segments = parsePath(configPath);
  let cursor = config;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (typeof cursor[seg] !== "object" || cursor[seg] === null) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  cursor[segments[segments.length - 1]] = value;
  return true;
}

/**
 * 按路径删除配置值 (用于清除可选子项, 如 extraBlockUrls)。
 * @param {object} config
 * @param {string} configPath
 * @returns {boolean}
 */
function deleteByPath(config, configPath) {
  const segments = parsePath(configPath);
  let cursor = config;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (typeof cursor[seg] !== "object" || cursor[seg] === null) return false;
    cursor = cursor[seg];
  }
  delete cursor[segments[segments.length - 1]];
  return true;
}

/**
 * 求某个功能的依赖链是否全部满足。
 *
 * 缺失项收集规则: 直接依赖不满足 → 记入 missing; 直接依赖本身还有未满足的
 * 依赖 → 那些更深的缺失项也一并记入。这样调用方能同时看到"缺哪个开关"
 * 与"缺的是哪条链上的哪一环"。
 *
 * @param {import("./features").FeatureEntry} feature
 * @param {object} config
 * @param {Map<string, import("./features").FeatureEntry>} byId
 * @returns {{ satisfied: boolean, missing: string[] }}
 */
function resolveRequires(feature, config, byId) {
  const missing = [];
  const requires = feature.requires ?? [];

  for (const reqId of requires) {
    const req = byId.get(reqId);
    if (!req) {
      missing.push(reqId);
      continue;
    }

    const value = getByPath(config, req.path);
    if (!value) {
      // 直接依赖本身没打开, 它就是缺失项
      missing.push(reqId);
      // 同时把这条链更深层的缺失也带上来 (若直接依赖还有其它依赖)
      const nested = resolveRequires(req, config, byId);
      for (const m of nested.missing) {
        if (!missing.includes(m)) missing.push(m);
      }
      continue;
    }

    // 直接依赖已满足, 但它自己的依赖可能不满足 (链更深处的断点)
    const nested = resolveRequires(req, config, byId);
    for (const m of nested.missing) {
      if (!missing.includes(m)) missing.push(m);
    }
  }

  return { satisfied: missing.length === 0, missing };
}

/**
 * 取得功能在当前配置下的完整状态。
 *
 * @param {import("./features").FeatureEntry} feature
 * @param {object} config
 * @param {Map<string, import("./features").FeatureEntry>} byId
 */
function featureState(feature, config, byId) {
  const raw = getByPath(config, feature.path);
  const requires = resolveRequires(feature, config, byId);
  return {
    id: feature.id,
    value: raw === undefined ? feature.defaultValue : raw,
    /** 配置中不存在该键 (用默认值兜底) */
    missing: raw === undefined,
    /** 依赖是否满足, 不满足时 UI 应禁用该项 */
    enabled: requires.satisfied,
    /** 未满足的依赖 id */
    missingRequires: requires.missing,
  };
}

/** 全部功能按 id 索引 */
const FEATURE_INDEX = new Map(FEATURES.map((f) => [f.id, f]));

/**
 * 生成完整清单 (控制器与 UI 共用的输出形态)。
 * @param {object} config
 */
function buildManifest(config) {
  const categories = CATEGORIES.map((cat) => ({
    ...cat,
    features: FEATURES.filter((f) => f.category === cat.id).map((f) => ({
      ...f,
      state: featureState(f, config, FEATURE_INDEX),
    })),
  })).filter((cat) => cat.features.length > 0);

  return {
    categories,
    features: FEATURES.map((f) => ({
      ...f,
      state: featureState(f, config, FEATURE_INDEX),
    })),
  };
}

/**
 * 校验 manifest 与默认配置的一致性。
 *
 * 目的: 防止 manifest 声明的默认值与 default.json 实际值漂移 ——
 * 这是上游 "改了 A 忘了 B" 类 bug 的主要来源。
 *
 * @param {object} defaultConfig
 * @returns {{ ok: boolean, problems: string[] }}
 */
function validateAgainstDefaults(defaultConfig) {
  const problems = [];

  // 1. id 唯一
  const seen = new Set();
  for (const f of FEATURES) {
    if (seen.has(f.id)) problems.push(`重复的功能 id: ${f.id}`);
    seen.add(f.id);
  }

  // 2. 依赖 id 必须存在
  for (const f of FEATURES) {
    for (const req of f.requires ?? []) {
      if (!FEATURE_INDEX.has(req)) {
        problems.push(`${f.id} 依赖了不存在的功能: ${req}`);
      }
    }
  }

  // 3. 默认值必须与 default.json 一致
  //    仅校验 source === "local" 的条目: aikari 类配置由远程服务下发,
  //    不落在 default.json 里, 拿它比对没有意义。
  for (const f of FEATURES) {
    if ((f.source ?? "local") !== "local") continue;
    const actual = getByPath(defaultConfig, f.path);
    if (actual === undefined) {
      problems.push(`${f.id} 的配置路径在 default.json 中不存在: ${f.path}`);
      continue;
    }
    if (actual !== f.defaultValue) {
      problems.push(
        `${f.id} 默认值不一致: manifest=${JSON.stringify(
          f.defaultValue
        )} default.json=${JSON.stringify(actual)} (${f.path})`
      );
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * 以 manifest 为准生成一份默认配置 (供新装用户初始化)。
 * 注意: 只写 manifest 声明过的键, 不动 default.json 里的其它键。
 *
 * @param {object} baseConfig default.json 的副本
 * @returns {object}
 */
function applyDefaults(baseConfig) {
  const config = JSON.parse(JSON.stringify(baseConfig));
  for (const f of FEATURES) {
    if ((f.source ?? "local") !== "local") continue;
    const current = getByPath(config, f.path);
    if (current === undefined) {
      setByPath(config, f.path, f.defaultValue);
    }
  }
  return config;
}

module.exports = {
  CATEGORIES,
  FEATURES,
  FEATURE_INDEX,
  parsePath,
  getByPath,
  setByPath,
  deleteByPath,
  resolveRequires,
  featureState,
  buildManifest,
  validateAgainstDefaults,
  applyDefaults,
};
