/**
 * AuraSuite 共享契约 —— payload (注入进希沃管家) 与 controller (独立进程)
 * 之间的唯一事实来源。
 *
 * 任何一方改动协议, 必须先改这里, 避免再次出现 "package.json / preload.js /
 * git tag 三处版本号对齐" 那类漂移。
 */

// ---------------------------------------------------------------------------
// 版本
// ---------------------------------------------------------------------------

/** 单一版本号来源: 构建时由 tools/installer 注入, 禁止在别处硬编码 */
export const AURASUITE_VERSION = "1.0.12";

/** 已验证可注入的希沃管家版本 */
export const VERIFIED_SEEWO_HUGO_VERSION = "v1.6.7.4018";

// ---------------------------------------------------------------------------
// 窗口标识
// ---------------------------------------------------------------------------

/** 注入载荷所知的希沃管家窗口名 (取自 windowName.split("_")[0]) */
export type SeewoWindowName =
  | "assistant"
  | "desktopAssistant"
  | "screenLock"
  | "auraWsKeepAlive";

/** AuraSuite 自有窗口 */
export type AuraWindowName = "controller" | "console";

// ---------------------------------------------------------------------------
// IPC 通道
// ---------------------------------------------------------------------------

export const IPC = {
  BASE: "$aura.base",
  CONFIG: "$aura.config",
  AUDIT: "$aura.audit",
  AIKARI: "$aura.aikari",
  DEBUG: "$aura.debug",
  FS: "$aura.fs",
  UPDATE: "$aura.update",
} as const;

export type IpcNamespace = (typeof IPC)[keyof typeof IPC];

/** controller → payload 的请求通道 */
export const CONTROLLER_TO_PAYLOAD = {
  GET_MANIFEST: "$as.controller.getManifest",
  GET_CONFIG: "$as.controller.getConfig",
  SET_CONFIG: "$as.controller.setConfig",
  SET_FEATURE: "$as.controller.setFeature",
  SET_FEATURE_VALUE: "$as.controller.setFeatureValue",
  RESTART_TARGET: "$as.controller.restartTarget",
  GET_AUDIT_LOG: "$as.controller.getAuditLog",
  CLEAR_AUDIT_LOG: "$as.controller.clearAuditLog",
  EXPORT_AUDIT_LOG: "$as.controller.exportAuditLog",
  GET_TARGET_STATUS: "$as.controller.getTargetStatus",
} as const;

/** 控制器内部的安装管理通道 (与载荷无关, 纯本地操作) */
export const CONTROLLER_INSTALL = {
  DETECT: "$as.install.detect",
  STATUS: "$as.install.status",
  INSTALL: "$as.install.install",
  UNINSTALL: "$as.install.uninstall",
  PROGRESS: "$as.install.progress",
  IS_ADMIN: "$as.install.isAdmin",
  ELEVATE: "$as.install.elevate",
} as const;

/** 提权结果 */
export interface ElevateResult {
  ok: boolean;
  /** 是否已处于管理员身份 */
  alreadyAdmin: boolean;
  error?: string;
}

/** 控制器内部的 Aikari 管理通道 */
export const CONTROLLER_AIKARI = {
  STATUS: "$as.aikari.status",
  REQUEST: "$as.aikari.request",
  LIFECYCLE_CONTROL: "$as.aikari.lifecycleControl",
  LIFECYCLE_QUERY: "$as.aikari.lifecycleQuery",
  HOSTS_STATUS: "$as.aikari.hostsStatus",
  HOSTS_INJECT: "$as.aikari.hostsInject",
  HOSTS_REMOVE: "$as.aikari.hostsRemove",
} as const;

/** Aikari 状态 */
export interface AikariStatusInfo {
  /** 是否已安装 (本地 exe 存在) */
  installed: boolean;
  /** 是否已分离 (独立于管家运行) */
  detached: boolean;
  /** WS 是否已连接 */
  connected: boolean;
  /** 是否由本程序启动 */
  launched: boolean;
  /** 状态描述: dead/running/notReady/downloading/installing/notInstalled */
  status: string;
  /** 版本号 */
  version: string;
  /** 认证令牌 */
  authToken: string;
  /** WS 端点 (载荷侧探测) */
  endpoint?: string;
  /** 载荷是否在线 (决定能否访问 Aikari) */
  payloadOnline?: boolean;
}

/** hosts 注入状态 */
export interface HostsStatus {
  /** hosts 文件路径 */
  path: string;
  /** 是否已注入 Aikari 行 */
  injected: boolean;
  /** 是否可写 */
  writable: boolean;
}

/** 控制器内部的更新管理通道 */
export const CONTROLLER_UPDATE = {
  STATUS: "$as.update.status",
  CHECK: "$as.update.check",
  PUSH: "$as.update.push",
} as const;

/** 更新状态 */
export interface UpdateStatusInfo {
  /** 当前版本 */
  currentVersion: string;
  /** 更新源描述 (owner/repo) */
  feedUrl: string;
  /** 是否开发态 */
  dev: boolean;
  /** 是否启用 (非开发态即启用) */
  enabled: boolean;
  /** 最近一次检查结果 */
  lastCheck?: {
    event: string;
    version?: string;
    percent?: number;
    error?: string;
    at: string;
  };
}

/** 安装状态 */
export interface InstallStatus {
  /** 是否已安装 (载荷目录存在) */
  installed: boolean;
  /** 是否存在原版备份 */
  hasBackup: boolean;
  /** 希沃管家是否在运行 */
  targetRunning: boolean;
  /** 载荷目录是否存在于目标 resources 下 (注入持久化标记) */
  payloadPresent?: boolean;
  /** 目标目录路径 (未探测到时为空) */
  targetPath: string;
  /** 是否已探测到目标 */
  targetFound: boolean;
}

/** 安装结果 */
export interface InstallResult {
  ok: boolean;
  /** 是否首次安装 */
  firstInstall: boolean;
  /** 被结束的进程数 */
  killedProcesses: number;
  /** 被停止的 Windows 服务名 */
  stoppedServices: string[];
  /** 备份路径 */
  backupPath: string;
  /** 耗时 (毫秒) */
  elapsedMs: number;
  /** 错误信息 (失败时) */
  error?: string;
  /** 退出码 (失败时, 与上游 CLI 语义一致) */
  exitCode?: number;
}

/** 安装进度 */
export interface InstallProgress {
  /** 百分比 0-100 */
  percent: number;
  /** 步骤说明 */
  step: string;
}

/** payload → controller 的事件通道 */
export const PAYLOAD_TO_CONTROLLER = {
  CONFIG_CHANGED: "$as.payload.configChanged",
  AUDIT_APPENDED: "$as.payload.auditAppended",
  STATUS_CHANGED: "$as.payload.statusChanged",
} as const;

// ---------------------------------------------------------------------------
// 功能清单 (P1 声明式 manifest 的类型契约)
// ---------------------------------------------------------------------------

/** 功能所属分类, 与控制台侧边栏一一对应 */
export type FeatureCategory =
  | "auth"
  | "screenLock"
  | "network"
  | "telemetry"
  | "appearance"
  | "audit"
  | "aikari"
  | "system";

export type FeatureValueType = "boolean" | "number" | "string" | "enum";

/** 单个功能的声明 */
export interface FeatureDefinition {
  /** 全局唯一 id, 同时作为配置文件里的键路径末段 */
  id: string;
  /** 分类 */
  category: FeatureCategory;
  /** 展示名 */
  name: string;
  /** 说明文案 */
  description: string;
  /** 值类型 */
  type: FeatureValueType;
  /** 默认值 */
  defaultValue: boolean | number | string;
  /** 枚举可选值 (type === "enum" 时必填) */
  options?: string[];
  /** 依赖的功能 id: 全部满足才启用该功能 */
  requires?: string[];
  /** 是否需要重启希沃管家才能生效 */
  restart?: boolean;
  /** 是否需要重载渲染进程 */
  reload?: boolean;
  /** 底层实现位置, 供诊断用: "main-process-hook" | "js-rewrite" | "ui-only" */
  impl: "main-process-hook" | "js-rewrite" | "ui-only";
  /** 关联的载荷模块路径 */
  module?: string;
}

/** 功能清单整体 */
export interface FeatureManifest {
  version: string;
  features: FeatureDefinition[];
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface AuraConfig {
  rewrite: Record<string, Record<string, unknown> & { enabled?: boolean }>;
  networkRewrite: Record<string, Record<string, unknown> & { enabled?: boolean }>;
  ssa: { ux: Record<string, Record<string, boolean>> };
  auraSettings: {
    settingsPasswordEnabled: boolean;
    settingsPasswordWithSalt: string;
    encryptConfig: boolean;
    devTools?: boolean;
    [key: string]: unknown;
  };
  devTools: boolean;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

export type AuditLogType = "command" | "peek" | "powerOff" | "lockScreen" | "unlock" | "outbound";

export interface AuditRecord {
  ts: number;
  channel: string;
  action: string;
  method?: string;
  actionOperator?: number | null;
  operationLogId?: string;
  hadLock?: boolean;
  _logType: AuditLogType;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 目标状态
// ---------------------------------------------------------------------------

export interface TargetStatus {
  /** 希沃管家是否在运行 */
  running: boolean;
  /** 注入是否已生效 */
  injected: boolean;
  /** 管家版本 (若可探测) */
  version?: string;
  /** Aikari 状态 */
  aikari: AikariStatus;
}

export interface AikariStatus {
  installed: boolean;
  detached: boolean;
  connected: boolean;
  launched: boolean;
  status: "dead" | "running" | "notReady" | "downloading" | "installing" | "notInstalled";
  version: string;
  authToken: string;
}
