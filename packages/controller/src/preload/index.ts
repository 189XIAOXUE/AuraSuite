import { contextBridge, ipcRenderer } from "electron";
import {
  AURASUITE_VERSION,
  CONTROLLER_TO_PAYLOAD,
  CONTROLLER_INSTALL,
  CONTROLLER_AIKARI,
  CONTROLLER_UPDATE,
  PAYLOAD_TO_CONTROLLER,
  type FeatureManifest,
  type AuditRecord,
  type TargetStatus,
  type AuraConfig,
  type InstallStatus,
  type InstallResult,
  type InstallProgress,
  type ElevateResult,
  type AikariStatusInfo,
  type HostsStatus,
  type UpdateStatusInfo,
} from "@aurasuite/shared";

/**
 * 渲染进程可见的 API 面。
 *
 * 渲染层不直接持有 ipcRenderer, 全部经由 preload 暴露的窄接口,
 * 便于 P2 之后把「控制台 → 载荷」的通道替换为本地 socket 而不改渲染层。
 */
const api = {
  version: AURASUITE_VERSION,

  /** 取功能清单 (P1 声明式 manifest) */
  getManifest: (): Promise<FeatureManifest> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.GET_MANIFEST),

  /** 按功能 id 切换开关 (主进程负责定位配置路径与依赖校验) */
  setFeature: (id: string, value: boolean): Promise<boolean> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.SET_FEATURE, { id, value }),

  /** 按功能 id 写入任意类型的值 (radio / input / number) */
  setFeatureValue: (id: string, value: unknown): Promise<boolean> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.SET_FEATURE_VALUE, {
      id,
      value,
    }),

  /** 取当前配置 */
  getConfig: (): Promise<AuraConfig> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.GET_CONFIG),

  /** 写配置 (整份提交, 由主进程做合并与校验) */
  setConfig: (config: AuraConfig): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.SET_CONFIG, config),

  /** 重启希沃管家使配置生效 */
  restartTarget: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.RESTART_TARGET),

  /** 读审计日志 */
  getAuditLog: (file?: string): Promise<AuditRecord[]> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.GET_AUDIT_LOG, file),

  /** 清空审计日志 */
  clearAuditLog: (file?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.CLEAR_AUDIT_LOG, file),

  /** 导出审计日志 */
  exportAuditLog: (file?: string): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.EXPORT_AUDIT_LOG, file),

  /** 取目标 (希沃管家 + Aikari) 状态 */
  getTargetStatus: (): Promise<TargetStatus> =>
    ipcRenderer.invoke(CONTROLLER_TO_PAYLOAD.GET_TARGET_STATUS),

  // -------------------------------------------------------------- 安装管理

  /** 探测希沃管家安装目录 */
  detectTarget: (): Promise<{ found: boolean; path: string }> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.DETECT),

  /** 查询安装状态 */
  getInstallStatus: (): Promise<InstallStatus> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.STATUS),

  /** 安装 (注入载荷到希沃管家) */
  install: (): Promise<InstallResult> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.INSTALL),

  /** 卸载 (还原原版 asar) */
  uninstall: (): Promise<InstallResult> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.UNINSTALL),

  /** 当前是否以管理员身份运行 */
  isAdmin: (): Promise<boolean> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.IS_ADMIN),

  /** 以管理员身份重新启动自身 (UAC 提权) */
  elevate: (): Promise<ElevateResult> =>
    ipcRenderer.invoke(CONTROLLER_INSTALL.ELEVATE),

  // -------------------------------------------------------------- Aikari

  /** Aikari 状态 */
  getAikariStatus: (): Promise<AikariStatusInfo> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.STATUS),

  /** 向 Aikari 发起请求 (经载荷转发) */
  aikariRequest: (
    method: string,
    data?: Record<string, unknown>,
    module?: string
  ): Promise<{ success: boolean; code: number; data: unknown }> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.REQUEST, { method, data, module }),

  /** Aikari 生命周期控制 */
  aikariLifecycleControl: (
    target: string
  ): Promise<{ success: boolean; result: boolean }> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.LIFECYCLE_CONTROL, { target }),

  /** Aikari 生命周期查询 */
  aikariLifecycleQuery: (
    target: string
  ): Promise<{ success: boolean; result: boolean }> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.LIFECYCLE_QUERY, { target }),

  /** hosts 注入状态 */
  getHostsStatus: (): Promise<HostsStatus> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.HOSTS_STATUS),

  /** 注入 hosts 行 */
  injectHosts: (): Promise<{ ok: boolean; status: HostsStatus }> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.HOSTS_INJECT),

  /** 移除 hosts 行 */
  removeHosts: (): Promise<{ ok: boolean; status: HostsStatus }> =>
    ipcRenderer.invoke(CONTROLLER_AIKARI.HOSTS_REMOVE),

  // -------------------------------------------------------------- 自动更新

  /** 更新状态 */
  getUpdateStatus: (): Promise<UpdateStatusInfo> =>
    ipcRenderer.invoke(CONTROLLER_UPDATE.STATUS),

  /** 检查更新 */
  checkUpdate: (): Promise<UpdateStatusInfo> =>
    ipcRenderer.invoke(CONTROLLER_UPDATE.CHECK),

  /** 订阅更新状态变化 */
  onUpdateStatus: (
    handler: (s: UpdateStatusInfo) => void
  ): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: UpdateStatusInfo) =>
      handler(data);
    ipcRenderer.on(CONTROLLER_UPDATE.PUSH, listener);
    return () =>
      ipcRenderer.removeListener(CONTROLLER_UPDATE.PUSH, listener);
  },

  /** 订阅安装进度 */
  onInstallProgress: (
    handler: (p: InstallProgress) => void
  ): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: InstallProgress) =>
      handler(data);
    ipcRenderer.on(CONTROLLER_INSTALL.PROGRESS, listener);
    return () =>
      ipcRenderer.removeListener(CONTROLLER_INSTALL.PROGRESS, listener);
  },

  /** 订阅载荷侧事件 */
  on: (
    channel: string,
    handler: (payload: unknown) => void
  ): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: unknown) =>
      handler(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
};

contextBridge.exposeInMainWorld("aurasuite", api);

export type AuraSuiteApi = typeof api;
export { PAYLOAD_TO_CONTROLLER };
