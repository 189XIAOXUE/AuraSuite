import { autoUpdater, type UpdateInfo } from "electron-updater";
import { app, BrowserWindow } from "electron";

/**
 * 自动更新。
 *
 * 更新源走 electron-builder 的通用 provider (latest.yml + 安装包)。
 * 部署方式: 把 release 目录整个发布到任意 HTTP 静态服务, 然后在
 * 环境变量 AURASUITE_UPDATE_URL 里给出该目录的地址即可。
 *
 * 之所以不用 electron-updater 的内置 provider (github/s3/bilibili...):
 *   本项目分发渠道未定, 用通用 provider 最灵活 —— 换源只改环境变量。
 *
 * 安全边界: 只接受 https 源; 开发态不检查更新。
 */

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
  /** 更新源地址 */
  feedUrl: string;
  /** 是否为开发态 (开发态不检查) */
  dev: boolean;
  /** 是否可用 (源地址已配置) */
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
  private readonly feedUrl: string;
  /** 窗口获取器 (惰性 —— 注册 IPC 时窗口还没创建) */
  private readonly winGetter: () => BrowserWindow | null;
  private status: UpdateStatus;

  constructor(winGetter: () => BrowserWindow | null = () => null) {
    this.winGetter = winGetter;
    this.feedUrl =
      process.env.AURASUITE_UPDATE_URL?.trim() ||
      "https://update.aurasuite.cn/releases";

    const dev = !app.isPackaged;
    this.status = {
      currentVersion: app.getVersion(),
      feedUrl: this.feedUrl,
      dev,
      enabled: !dev && this.feedUrl.length > 0,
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
      provider: "generic",
      url: this.feedUrl,
      channel: "latest",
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
        error: this.status.dev
          ? "开发态不检查更新"
          : "未配置更新源 (AURASUITE_UPDATE_URL)",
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
