import * as fs from "fs";
import * as path from "path";
import {
  CONTROLLER_TO_PAYLOAD,
  type FeatureManifest,
  type AuditRecord,
  type TargetStatus,
  type AuraConfig,
} from "@aurasuite/shared";
import type { ControllerChannel } from "./channel";

/**
 * 控制器侧的载荷桥接。
 *
 * 双源设计:
 *   - 本地配置 (config.json): 控制器可直接读写, 开关即时生效于磁盘
 *   - 远程能力 (审计日志、状态): 需载荷连入后通过通道请求
 *
 * 载荷未连入时, 依赖载荷的部分降级返回空值而不是报错, 保证控制台可用。
 */

/** 载荷侧 manifest 引擎 (构建期由 tools/copy-assets.js 复制到 dist) */
interface ManifestFeature {
  id: string;
  category: string;
  categoryName: string;
  name: string;
  description: string;
  type: string;
  defaultValue: unknown;
  path: string;
  requires?: string[];
  restart?: boolean;
  reload?: boolean;
  impl: string;
  module?: string;
  templates?: string[];
  templateLabels?: string[];
  tip?: string;
  source?: "local" | "aikari";
  aikariRequired?: boolean;
  restartAikari?: boolean;
  state: {
    id: string;
    value: unknown;
    missing: boolean;
    enabled: boolean;
    missingRequires: string[];
  };
}

interface ManifestCategory {
  id: string;
  name: string;
  order: number;
  features: ManifestFeature[];
}

/**
 * 载荷侧 manifest 引擎。
 *
 * 载荷是纯 JS (要随注入跑在希沃管家的 Electron 里), 控制器是 TS,
 * 跨包 require 源码会破坏 rootDir 约束 —— 构建期由 tools/copy-assets.js
 * 把 manifest 复制到 controller/dist/manifest/, 此处直接取用。
 *
 * 必须用运行时 require 而不是顶层 import: esbuild 打包时会静态解析
 * require 并把纯 JS 源码内联进 bundle, 那样 manifest 就无法再从磁盘
 * 读取 (而 manifest 需要保持"纯数据源 + 可单独校验"的性质)。
 * 用 eval("require") 绕开 esbuild 的静态分析。
 */
const manifestEngine = ((): {
  buildManifest(config: AuraConfig): {
    categories: ManifestCategory[];
    features: ManifestFeature[];
  };
  validateAgainstDefaults(config: AuraConfig): {
    ok: boolean;
    problems: string[];
  };
  applyDefaults(config: AuraConfig): AuraConfig;
  setByPath(config: AuraConfig, path: string, value: unknown): boolean;
  getByPath(config: AuraConfig, path: string): unknown;
  FEATURE_INDEX: Map<string, ManifestFeature>;
} => {
  // 开发态: controller/dist/main → controller/dist/manifest
  // 打包态: app.asar 内同构; 兜底 resources/manifest
  const candidates = [
    path.join(__dirname, "..", "manifest", "index.js"),
    path.join(__dirname, "..", "..", "manifest", "index.js"),
    path.join(process.resourcesPath ?? "", "manifest", "index.js"),
  ];
  // eslint-disable-next-line no-eval
  const dynamicRequire = eval("require") as NodeRequire;
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return dynamicRequire(candidate);
    } catch (err) {
      lastError = err;
    }
  }
  console.error("[AuraSuite] 载入功能清单失败:", lastError);
  throw new Error("功能清单模块不可用");
})();

// ---------------------------------------------------------------------------
// 配置目录
// ---------------------------------------------------------------------------

/** 用户数据目录 (%USERPROFILE%\Documents\HugoAura) */
export function resolveAuraDir(home: string = process.env.USERPROFILE ?? ""): string {
  return path.join(home, "Documents", "HugoAura");
}

/** 读取配置文件 (明文 JSON) */
export function readConfigFile(auraDir: string): AuraConfig | null {
  const configPath = path.join(auraDir, "config.json");
  try {
    if (!fs.existsSync(configPath)) return null;
    return JSON.parse(fs.readFileSync(configPath, "utf8")) as AuraConfig;
  } catch {
    return null;
  }
}

/** 写回配置文件 (先写临时文件再 rename, 避免半截文件) */
export function writeConfigFile(auraDir: string, config: AuraConfig): boolean {
  try {
    fs.mkdirSync(auraDir, { recursive: true });
    const configPath = path.join(auraDir, "config.json");
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), "utf8");
    fs.renameSync(tmpPath, configPath);
    return true;
  } catch {
    return false;
  }
}

/** 审计日志文件名白名单 (防目录穿越) */
const AUDIT_FILES = ["cloudCommandAudit.log", "screenPeekAudit.log"];

/** 读取审计日志 (本地直读, 不需载荷在线) */
export function readAuditLog(
  auraDir: string,
  fileName: string = "cloudCommandAudit.log"
): AuditRecord[] {
  const safe = AUDIT_FILES.includes(fileName) ? fileName : AUDIT_FILES[0];
  const logPath = path.join(auraDir, "logs", safe);
  try {
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as AuditRecord;
        } catch {
          return null;
        }
      })
      .filter((r): r is AuditRecord => r !== null);
  } catch {
    return [];
  }
}

/** 清空审计日志 */
export function clearAuditLog(
  auraDir: string,
  fileName: string = "cloudCommandAudit.log"
): boolean {
  const safe = AUDIT_FILES.includes(fileName) ? fileName : AUDIT_FILES[0];
  const logPath = path.join(auraDir, "logs", safe);
  try {
    if (fs.existsSync(logPath)) fs.rmSync(logPath);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 载荷通道方法 (载荷侧实现, 控制器侧调用)
// ---------------------------------------------------------------------------

/** 载荷向控制器上报的事件 */
export const PAYLOAD_EVENTS = {
  CONFIG_CHANGED: "configChanged",
  AUDIT_APPENDED: "auditAppended",
  STATUS_CHANGED: "statusChanged",
} as const;

/** 控制器向载荷请求的方法 */
export const PAYLOAD_METHODS = {
  GET_CONFIG: "payload.getConfig",
  SET_FEATURE: "payload.setFeature",
  GET_STATUS: "payload.getStatus",
  RELOAD_RENDERER: "payload.reloadRenderer",
  RESTART_APP: "payload.restartApp",
} as const;

// ---------------------------------------------------------------------------
// 桥接
// ---------------------------------------------------------------------------

export interface BridgeDeps {
  /** 通道 (未启动时为 null) */
  channel: ControllerChannel | null;
  auraDir: string;
  version: string;
  defaultConfig: AuraConfig;
  /** 载荷不可用时的进程级重启兜底 (清杀+恢复服务+拉起) */
  restartTargetProcess?: () => Promise<{
    ok: boolean;
    stoppedServices: string[];
    remaining: string[];
  }>;
  /**
   * 目标本机探测 (管家进程/载荷落盘状态) —— 与载荷通道无关,
   * 顶栏状态不再依赖"载荷已连入"才显示运行/注入。
   */
  targetProbe?: () => Promise<{
    targetRunning: boolean;
    payloadPresent: boolean;
  } | null>;
}

export function createBridgeHandlers(deps: BridgeDeps) {
  /** 当前生效的配置: 优先读磁盘, 读不到用默认配置 */
  const currentConfig = (): AuraConfig =>
    readConfigFile(deps.auraDir) ?? deps.defaultConfig;

  /** 载荷是否在线 */
  const payloadOnline = (): boolean => deps.channel?.hasPayload ?? false;

  return {
    [CONTROLLER_TO_PAYLOAD.GET_MANIFEST]: async (): Promise<FeatureManifest> => {
      const built = manifestEngine.buildManifest(currentConfig());
      return {
        version: deps.version,
        categories: built.categories,
        features: built.features,
        validation: manifestEngine.validateAgainstDefaults(deps.defaultConfig),
        payloadOnline: payloadOnline(),
      } as unknown as FeatureManifest;
    },

    [CONTROLLER_TO_PAYLOAD.GET_CONFIG]: async (): Promise<AuraConfig | null> =>
      readConfigFile(deps.auraDir),

    [CONTROLLER_TO_PAYLOAD.SET_CONFIG]: async (
      config: AuraConfig
    ): Promise<{ ok: boolean }> => ({
      ok: writeConfigFile(deps.auraDir, config),
    }),

    [CONTROLLER_TO_PAYLOAD.SET_FEATURE]: async (arg: {
      id: string;
      value: boolean;
    }): Promise<boolean> => {
      if (!arg || typeof arg.id !== "string") return false;
      const feature = manifestEngine.FEATURE_INDEX.get(arg.id);
      if (!feature) return false;

      // aikari 类配置的存放位置由远程服务管理, 不能直接写本地文件
      if ((feature.source ?? "local") !== "local") {
        console.warn(
          `[AuraSuite] 功能 ${arg.id} 的配置由 Aikari 远程管理, 本地写入已跳过`
        );
        return false;
      }

      // 写本地配置 (立即生效于磁盘)
      const config = currentConfig();
      manifestEngine.setByPath(config, feature.path, arg.value);
      const written = writeConfigFile(deps.auraDir, config);

      // 通知载荷热更新 (在线时); 不在线时留待下次启动读取磁盘配置
      if (written && deps.channel?.hasPayload) {
        try {
          await deps.channel.request(PAYLOAD_METHODS.SET_FEATURE, {
            id: arg.id,
            value: arg.value,
          });
        } catch (err) {
          console.warn(
            `[AuraSuite] 已写入配置但通知载荷失败 (${arg.id}):`,
            (err as Error).message
          );
        }
      }

      return written;
    },

    /**
     * 按功能 id 写入任意类型的值 (radio / input / number)。
     * 开关走 SET_FEATURE, 这里处理非布尔值。
     */
    [CONTROLLER_TO_PAYLOAD.SET_FEATURE_VALUE]: async (arg: {
      id: string;
      value: unknown;
    }): Promise<boolean> => {
      if (!arg || typeof arg.id !== "string") return false;
      const feature = manifestEngine.FEATURE_INDEX.get(arg.id);
      if (!feature) return false;

      if ((feature.source ?? "local") !== "local") {
        console.warn(
          `[AuraSuite] 功能 ${arg.id} 的配置由 Aikari 远程管理, 本地写入已跳过`
        );
        return false;
      }

      // 值域校验: radio 必须在 templates 内
      if (feature.type === "radio" && Array.isArray(feature.templates)) {
        if (!feature.templates.includes(String(arg.value))) {
          console.warn(
            `[AuraSuite] 功能 ${arg.id} 的取值非法: ${String(arg.value)}`
          );
          return false;
        }
      }

      const config = currentConfig();
      manifestEngine.setByPath(config, feature.path, arg.value);
      const written = writeConfigFile(deps.auraDir, config);

      if (written && deps.channel?.hasPayload) {
        try {
          await deps.channel.request(PAYLOAD_METHODS.SET_FEATURE, {
            id: arg.id,
            value: arg.value,
          });
        } catch (err) {
          console.warn(
            `[AuraSuite] 已写入配置但通知载荷失败 (${arg.id}):`,
            (err as Error).message
          );
        }
      }

      return written;
    },

    [CONTROLLER_TO_PAYLOAD.RESTART_TARGET]: async (): Promise<{
      ok: boolean;
      mode?: "app" | "process" | "renderer";
    }> => {
      // 1) 载荷在线 → 载荷内部优雅重启 (app.relaunch, 配置必生效)
      if (deps.channel?.hasPayload) {
        try {
          await deps.channel.request(PAYLOAD_METHODS.RESTART_APP, {});
          return { ok: true, mode: "app" };
        } catch (err) {
          console.warn(
            "[AuraSuite] 载荷重启失败, 降级为进程级重启:",
            (err as Error).message
          );
        }
      }
      // 2) 载荷不在/重启失败 → 控制器本地清杀+恢复服务+拉起
      if (deps.restartTargetProcess) {
        try {
          const r = await deps.restartTargetProcess();
          if (r.ok) return { ok: true, mode: "process" };
          console.warn(
            "[AuraSuite] 进程级重启未完成, 残留:",
            r.remaining.join(", ") || "(拉起失败)"
          );
        } catch (err) {
          console.warn(
            "[AuraSuite] 进程级重启失败:",
            (err as Error).message
          );
        }
      }
      // 3) 最后兜底: 重载渲染进程 (可能不生效, 但聊胜于无)
      if (deps.channel?.hasPayload) {
        try {
          await deps.channel.request(PAYLOAD_METHODS.RELOAD_RENDERER, {});
          return { ok: true, mode: "renderer" };
        } catch (err) {
          console.warn("[AuraSuite] 重启渲染进程失败:", (err as Error).message);
        }
      }
      return { ok: false };
    },

    [CONTROLLER_TO_PAYLOAD.GET_AUDIT_LOG]: async (
      file?: string
    ): Promise<AuditRecord[]> => readAuditLog(deps.auraDir, file),

    [CONTROLLER_TO_PAYLOAD.CLEAR_AUDIT_LOG]: async (
      file?: string
    ): Promise<{ ok: boolean }> => ({
      ok: clearAuditLog(deps.auraDir, file),
    }),

    [CONTROLLER_TO_PAYLOAD.EXPORT_AUDIT_LOG]: async (
      file?: string
    ): Promise<{ ok: boolean; path?: string }> => {
      const records = readAuditLog(deps.auraDir, file);
      const outPath = path.join(
        deps.auraDir,
        `audit-export-${Date.now()}.jsonl`
      );
      try {
        fs.mkdirSync(deps.auraDir, { recursive: true });
        fs.writeFileSync(
          outPath,
          records.map((r) => JSON.stringify(r)).join("\n"),
          "utf8"
        );
        return { ok: true, path: outPath };
      } catch {
        return { ok: false };
      }
    },

    [CONTROLLER_TO_PAYLOAD.GET_TARGET_STATUS]: async (): Promise<TargetStatus> => {
      // 本机探测: 管家进程真实运行状态 + 载荷是否已落盘 (注入持久化标记)。
      // 真机踩坑: 只看通道在线会误报 —— 载荷反向连接有延迟, 管家明明
      // 在运行却显示"未运行/未注入"。
      let probe: { targetRunning: boolean; payloadPresent: boolean } | null =
        null;
      if (deps.targetProbe) {
        try {
          probe = await deps.targetProbe();
        } catch {
          probe = null;
        }
      }

      const base: TargetStatus = {
        running: probe?.targetRunning ?? false,
        injected: payloadOnline() || (probe?.payloadPresent ?? false),
        aikari: {
          installed: false,
          detached: false,
          connected: false,
          launched: false,
          status: "notInstalled",
          version: "unknown",
          authToken: "",
        },
      };

      if (!deps.channel?.hasPayload) return base;

      try {
        const remote = (await deps.channel.request(
          PAYLOAD_METHODS.GET_STATUS
        )) as Partial<TargetStatus>;
        return { ...base, ...remote, injected: true };
      } catch {
        return base;
      }
    },
  };
}
