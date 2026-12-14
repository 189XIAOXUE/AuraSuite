import * as fs from "fs";
import * as path from "path";
import {
  CONTROLLER_TO_PAYLOAD,
  type FeatureManifest,
  type AuditRecord,
  type TargetStatus,
  type AuraConfig,
} from "@aurasuite/shared";

/**
 * 载荷侧的功能清单引擎。
 *
 * 载荷是纯 JS (要随注入跑在希沃管家的 Electron 里), 控制器是 TS,
 * 跨包 require 源码会破坏 rootDir 约束 —— 构建期由 tools/copy-assets.js
 * 把 manifest 复制到 controller/dist/manifest/, 此处直接取用。
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const manifestEngine = require("../manifest/index.js") as {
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
  FEATURE_INDEX: Map<string, ManifestFeature>;
};

interface ManifestCategory {
  id: string;
  name: string;
  order: number;
  features: ManifestFeature[];
}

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

/**
 * 控制器侧的载荷桥接。
 *
 * P2 阶段起, 控制器进程与注入进希沃管家的载荷进程之间需要通信通道。
 * 设计上刻意把这里做成 "一个可替换的 Transport":
 *   - 开发态: 载荷与控制器同进程 (单元测试直接调用)
 *   - 生产态: 走本地 socket / 命名管道
 * 这样上层 IPC handler 无需关心底层通道形态。
 */

/** 载荷通道抽象 */
export interface PayloadTransport {
  request<T>(channel: string, payload?: unknown): Promise<T>;
  notify(channel: string, payload?: unknown): void;
  on(channel: string, handler: (payload: unknown) => void): () => void;
}

/**
 * 直连传输: 载荷与控制器同进程时使用。
 * P2 的真实实现会被 SocketTransport 取代。
 */
export class InProcessTransport implements PayloadTransport {
  private readonly handlers = new Map<string, Array<(p: unknown) => void>>();

  async request<T>(channel: string, payload?: unknown): Promise<T> {
    throw new Error(
      `未接线的传输通道无法处理请求: ${channel} (P2 将接入本地 socket)`
    );
  }

  notify(channel: string, payload?: unknown): void {
    const list = this.handlers.get(channel) ?? [];
    for (const handler of list) handler(payload);
  }

  on(channel: string, handler: (payload: unknown) => void): () => void {
    const list = this.handlers.get(channel) ?? [];
    list.push(handler);
    this.handlers.set(channel, list);
    return () => {
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    };
  }
}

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

/** 写回配置文件 */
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

// ---------------------------------------------------------------------------
// 审计日志读取
// ---------------------------------------------------------------------------

/** 审计日志文件名白名单 (防目录穿越) */
const AUDIT_FILES = ["cloudCommandAudit.log", "screenPeekAudit.log"];

/** 读取审计日志, 返回解析后的记录数组 */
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
// IPC 处理
// ---------------------------------------------------------------------------

export interface BridgeDeps {
  transport: PayloadTransport;
  auraDir: string;
  /** 版本号 */
  version: string;
  /** 默认配置 (payload 的 default.json) */
  defaultConfig: AuraConfig;
  /** 目标状态探测 (P3 由安装引擎提供) */
  getTargetStatus: () => TargetStatus;
}

export function createBridgeHandlers(deps: BridgeDeps) {
  return {
    [CONTROLLER_TO_PAYLOAD.GET_MANIFEST]: async (): Promise<FeatureManifest> => {
      const config = readConfigFile(deps.auraDir) ?? deps.defaultConfig;
      const built = manifestEngine.buildManifest(config);
      return {
        version: deps.version,
        categories: built.categories,
        features: built.features,
        /** manifest 与默认配置的一致性诊断 (供控制器"关于"页展示) */
        validation: manifestEngine.validateAgainstDefaults(deps.defaultConfig),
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

      const config = readConfigFile(deps.auraDir) ?? deps.defaultConfig;
      manifestEngine.setByPath(config, feature.path, arg.value);
      return writeConfigFile(deps.auraDir, config);
    },

    [CONTROLLER_TO_PAYLOAD.RESTART_TARGET]: async (): Promise<{ ok: boolean }> =>
      ({ ok: true }),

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

    [CONTROLLER_TO_PAYLOAD.GET_TARGET_STATUS]: async (): Promise<TargetStatus> =>
      deps.getTargetStatus(),
  };
}
