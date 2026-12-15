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

/** GitHub 更新源默认值 (2026-12-15 已迁移到用户自己的仓库) */
export const DEFAULT_GH_OWNER = "189XIAOXUE";
export const DEFAULT_GH_REPO = "AuraSuite";

/**
 * 直连 GitHub 被网络干扰重置 (net::ERR_CONNECTION_RESET) 时的镜像候选。
 *
 * 形态: <镜像前缀><github 原始 URL> —— 路径穿透代理。
 * latest.yml 内的相对文件名会按 URL 解析规则拼回镜像域名,
 * 因此安装包下载也自动走同一镜像, 无需额外处理。
 */
const MIRROR_PREFIXES = [
  "https://gh-proxy.com/",
  "https://ghfast.top/",
  "https://ghproxy.net/",
];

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
  /**
   * 当前使用的源: 0 = GitHub 直连, 1..n = MIRROR_PREFIXES 镜像。
   * 一旦镜像成功, 后续检查/下载都固定走该镜像 (不反复试错)。
   */
  private feedIndex = 0;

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

  /** 镜像源 latest.yml 地址 */
  private mirrorUrl(index: number): string {
    const base = `https://github.com/${this.owner}/${this.repo}/releases/latest/download/latest.yml`;
    return MIRROR_PREFIXES[index - 1] + base;
  }

  /** 按序号切换更新源 (0 = GitHub 直连, >0 = 镜像) */
  private applyFeed(index: number): void {
    this.feedIndex = index;
    if (index === 0) {
      autoUpdater.setFeedURL({
        provider: "github",
        owner: this.owner,
        repo: this.repo,
        channel: "latest",
        // 私有仓库时用 GH_TOKEN 环境变量注入凭据
        ...(process.env.GH_TOKEN ? { private: process.env.GH_TOKEN } : {}),
      });
      this.status.feedUrl = `${this.owner}/${this.repo}`;
    } else {
      const url = this.mirrorUrl(index);
      autoUpdater.setFeedURL({ provider: "generic", url });
      this.status.feedUrl = `镜像(${new URL(url).host})`;
    }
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

    const networkErr = /CONNECTION_RESET|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|net::|ERR_NETWORK|timeout|socket|getaddrinfo/i;

    let lastError = "";
    // 从当前源开始, 网络类失败时依次降级到镜像
    for (let attempt = this.feedIndex; attempt <= MIRROR_PREFIXES.length; attempt++) {
      this.applyFeed(attempt);
      try {
        await autoUpdater.checkForUpdates();
        // 成功 (含"已是最新版") —— 停留在当前源
        return this.status;
      } catch (err) {
        lastError = (err as Error).message || String(err);
        // 非 network 类错误 (如 404/限流) 说明源本身可达, 换镜像无意义
        if (!networkErr.test(lastError)) break;
        console.warn(
          `[AuraSuite] 更新源不可达, 切换备用源: ${lastError}`
        );
      }
    }

    this.record({ event: "error", error: lastError });
    return this.status;
  }

  /** 当前状态 */
  getStatus(): UpdateStatus {
    return this.status;
  }
}
