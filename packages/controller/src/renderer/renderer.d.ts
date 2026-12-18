/** 控制台渲染层可用的 API 声明 */
interface AuraTargetStatus {
  running: boolean;
  injected: boolean;
  aikari: { status: string; version: string };
}

interface AuraFeatureState {
  id: string;
  value: unknown;
  missing: boolean;
  enabled: boolean;
  missingRequires: string[];
}

interface AuraFeature {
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
  state: AuraFeatureState;
}

interface AuraCategory {
  id: string;
  name: string;
  order: number;
  features: AuraFeature[];
}

interface AuraManifest {
  version: string;
  categories: AuraCategory[];
  features: AuraFeature[];
}

interface AuraInstallStatus {
  installed: boolean;
  hasBackup: boolean;
  targetRunning: boolean;
  targetPath: string;
  targetFound: boolean;
}

interface AuraInstallResult {
  ok: boolean;
  firstInstall: boolean;
  killedProcesses: number;
  backupPath: string;
  elapsedMs: number;
  error?: string;
  exitCode?: number;
}

interface AuraInstallProgress {
  percent: number;
  step: string;
}

interface AuraElevateResult {
  ok: boolean;
  alreadyAdmin: boolean;
  error?: string;
}

interface AuraAikariStatus {
  installed: boolean;
  detached: boolean;
  connected: boolean;
  launched: boolean;
  status: string;
  version: string;
  authToken: string;
  endpoint?: string;
  payloadOnline?: boolean;
  running?: boolean;
}

interface AuraHostsStatus {
  path: string;
  injected: boolean;
  writable: boolean;
}

interface AuraUpdateStatus {
  currentVersion: string;
  feedUrl: string;
  dev: boolean;
  enabled: boolean;
  lastCheck?: {
    event: string;
    version?: string;
    percent?: number;
    error?: string;
    at: string;
  };
}

interface AuraSuiteRendererApi {
  version: string;
  getTargetStatus(): Promise<AuraTargetStatus>;
  getManifest(): Promise<AuraManifest>;
  setFeature(id: string, value: boolean): Promise<boolean>;
  setFeatureValue(id: string, value: unknown): Promise<boolean>;
  detectTarget(): Promise<{ found: boolean; path: string }>;
  getInstallStatus(): Promise<AuraInstallStatus>;
  install(): Promise<AuraInstallResult>;
  uninstall(): Promise<AuraInstallResult>;
  isAdmin(): Promise<boolean>;
  elevate(): Promise<AuraElevateResult>;
  getAikariStatus(): Promise<AuraAikariStatus>;
  aikariRequest(
    method: string,
    data?: Record<string, unknown>,
    module?: string
  ): Promise<{ success: boolean; code: number; data: unknown }>;
  aikariLifecycleControl(
    target: string
  ): Promise<{ success: boolean; result: boolean }>;
  aikariLifecycleQuery(
    target: string
  ): Promise<{ success: boolean; result: boolean }>;
  getHostsStatus(): Promise<AuraHostsStatus>;
  injectHosts(): Promise<{ ok: boolean; status: AuraHostsStatus }>;
  removeHosts(): Promise<{ ok: boolean; status: AuraHostsStatus }>;
  restartTarget(): Promise<{ ok: boolean; mode?: "app" | "process" | "renderer" }>;
  getUpdateStatus(): Promise<AuraUpdateStatus>;
  checkUpdate(): Promise<AuraUpdateStatus>;
  onUpdateStatus(handler: (s: AuraUpdateStatus) => void): () => void;
  onInstallProgress(handler: (p: AuraInstallProgress) => void): () => void;
}

declare global {
  interface Window {
    aurasuite: AuraSuiteRendererApi;
  }
}

export {};
