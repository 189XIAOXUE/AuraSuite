import { autoUpdater, type UpdateInfo } from "electron-updater";
import { app, BrowserWindow } from "electron";

/**
 * 自动更新。
 *
 * 更新源走 GitHub Releases:
 *   https://github.com/<owner>/<repo>/releases/latest/download/latest.yml
 *
 * 公开仓库无需 token —— 客户端直接下载更新包。
 * owner/repo 可用环境变量覆盖:
 *   AURASUITE_GH_OWNER / AURASUITE_GH_REPO
 *
 * 安全边界: 开发态不检查更新; 私有仓库用 GH_TOKEN 环境变量注入凭据。
 */

/** GitHub 更新源默认值 */
export const DEFAULT_GH_OWNER = "HugoAura-CE";
export const DEFAULT_GH_REPO = "AuraSuite";

/** 更新事件 */
export type UpdateEvent =
  | "checking"
  | "available"
  | "not-available"
  | "progress"
  | "downloaded"
  | "error";

export interface UpdateStatus {
  /** 当前版本 */
  currentVersion: string;
  /** 更新源描述 (owner/repo) */
  feedUrl: string;
  /** 是否为开发态 (开发态不检查) */
  dev: boolean;
  /** 是否可用 */
  enabled: boolean;
  /** 最近一次检查结果 */
  lastCheck?: {
    event: UpdateEvent;
    version?: string;
    percent?: number;
    error?: string;
    at: string;
  };
}

export class UpdateManager {
  private readonly owner: string;
  private readonly repo: string;
  /** 窗口获取器 (惰性 —— 注册 IPC 时窗口还没创建) */
  private readonly winGetter: () => BrowserWindow | null;
  private status: UpdateStatus;

  constructor(winGetter: () => BrowserWindow | null = () => null) {
    this.winGetter = winGetter;
    this.owner = process.env.AURASUITE_GH_OWNER?.trim() || DEFAULT_GH_OWNER;
    this.repo = process.env.AURASUITE_GH_REPO?.trim() || DEFAULT_GH_REPO;

    const dev = !app.isPackaged;
    this.status = {
      currentVersion: app.getVersion(),
      feedUrl: `${this.owner}/${this.repo}`,
      dev,
      enabled: !dev,
    };

    if (this.status.enabled) {
      this.configure();
    }
  }

  /** 配置 autoUpdater */
  private configure(): void {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.setFeedURL({
      provider: "github",
      owner: this.owner,
      repo: this.repo,
      channel: "latest",
      // 私有仓库时用 GH_TOKEN 环境变量注入凭据
      ...(process.env.GH_TOKEN ? { private: process.env.GH_TOKEN } : {}),
    });

    autoUpdater.on("checking-for-update", () => {
      this.record({ event: "checking" });
    });

    autoUpdater.on("update-available", (info: UpdateInfo) => {
      this.record({ event: "available", version: info.version });
    });

    autoUpdater.on("update-not-available", () => {
      this.record({ event: "not-available" });
    });

    autoUpdater.on("download-progress", (p) => {
      this.record({
        event: "progress",
        percent: Math.round(p.percent),
      });
    });

    autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      this.record({ event: "downloaded", version: info.version });
      // 安装并重启
      setTimeout(() => {
        autoUpdater.quitAndInstall();
      }, 1500);
    });

    autoUpdater.on("error", (err: Error) => {
      this.record({ event: "error", error: err.message });
    });
  }

  /** 记录最近一次状态 */
  private record(part: {
    event: UpdateEvent;
    version?: string;
    percent?: number;
    error?: string;
  }): void {
    this.status.lastCheck = {
      ...part,
      at: new Date().toISOString(),
    };
    // 推给渲染层 (窗口可能还没创建)
    this.winGetter()?.webContents.send("$as.update.status", this.status);
  }

  /** 主动检查更新 */
  async check(): Promise<UpdateStatus> {
    if (!this.status.enabled) {
      this.record({
        event: "not-available",
        error: this.status.dev ? "开发态不检查更新" : "更新未启用",
      });
      return this.status;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.record({ event: "error", error: (err as Error).message });
    }
    return this.status;
  }

  /** 当前状态 */
  getStatus(): UpdateStatus {
    return this.status;
  }
}
