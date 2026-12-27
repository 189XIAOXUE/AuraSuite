import * as fs from "fs";
import * as path from "path";
import {
  CONTROLLER_INSTALL,
  type InstallStatus,
  type InstallResult,
  type InstallProgress,
  type ElevateResult,
} from "@aurasuite/shared";
import { app } from "electron";

/**
 * 安装引擎 (tools/installer, TS)。
 *
 * 与 manifest 同样的理由: 跨包 require 源码会破坏 controller 的 rootDir
 * 约束, esbuild 打包又会静态内联。这里用运行时 require 从已编译的
 * dist 取用 —— tools/installer 会被单独 tsc 编译, 产物路径固定。
 */
interface InstallerModule {
  detectTarget(root?: string): TargetLayout | null;
  install(opts: {
    payloadDir: string;
    target: TargetLayout;
    restartAfter?: boolean;
    killProcessesFirst?: boolean;
    onProgress?: (percent: number, step: string) => void;
  }): Promise<{
    ok: boolean;
    firstInstall: boolean;
    killedProcesses: number;
    stoppedServices: string[];
    backupPath: string;
    elapsedMs: number;
  }>;
  uninstall(
    target: TargetLayout,
    onProgress?: (percent: number, step: string) => void
  ): Promise<{
    ok: boolean;
    firstInstall: boolean;
    killedProcesses: number;
    stoppedServices: string[];
    backupPath: string;
    elapsedMs: number;
  }>;
  checkStatus(target: TargetLayout): Promise<{
    installed: boolean;
    hasBackup: boolean;
    targetRunning: boolean;
    payloadPresent: boolean;
  }>;
  InstallError: new (message: string, exitCode?: number) => Error & {
    exitCode?: number;
  };
  shutdownSeewo(options?: {
    rounds?: number;
    waitMs?: number;
  }): Promise<{
    stoppedServices: string[];
    killedProcesses: number;
    remaining: string[];
  }>;
  startServices(names: string[]): Promise<number>;
  launchSeewo(
    assistantDir: string,
    waitMs?: number
  ): Promise<{ path: string; desc: string } | null>;
}

interface TargetLayout {
  assistantDir: string;
  resourcesDir: string;
  asarPath: string;
  unpackedDir: string;
}

const installerModule = ((): InstallerModule => {
  const candidates = [
    path.join(__dirname, "..", "..", "..", "..", "tools", "installer", "dist"),
    path.join(process.resourcesPath ?? "", "installer"),
  ];
  // eslint-disable-next-line no-eval
  const dynamicRequire = eval("require") as NodeRequire;
  let lastError: unknown = null;
  for (const dir of candidates) {
    try {
      const detect = dynamicRequire(path.join(dir, "detect.js"));
      const install = dynamicRequire(path.join(dir, "install.js"));
      const process = dynamicRequire(path.join(dir, "process.js"));
      return {
        detectTarget: detect.detectTarget,
        install: install.install,
        uninstall: install.uninstall,
        checkStatus: install.checkStatus,
        InstallError: install.InstallError,
        shutdownSeewo: process.shutdownSeewo,
        startServices: process.startServices,
        launchSeewo: process.launchSeewo,
      };
    } catch (err) {
      lastError = err;
    }
  }
  console.error("[AuraSuite] 载入安装引擎失败:", lastError);
  throw new Error("安装引擎不可用");
})();

/**
 * 安装管理 —— 控制器的本地安装能力。
 *
 * 载荷来源: 打包后位于 resources/payload (electron-builder 的 extraResources),
 * 开发态位于 packages/payload/src。
 */

export interface InstallManagerDeps {
  /** 载荷目录 */
  payloadDir: string;
  /** 探测根目录 (默认为希沃管家服务目录) */
  detectRoot?: string;
  /** 进度回调 */
  onProgress?: (p: InstallProgress) => void;
}

/** 定位载荷目录: 优先打包态 resources/payload, 回退开发态 */
export function resolvePayloadDir(): string {
  const candidates = [
    path.join(process.resourcesPath ?? "", "payload"),
    path.join(__dirname, "..", "..", "..", "..", "payload", "src"),
    path.join(__dirname, "..", "..", "..", "..", "..", "packages", "payload", "src"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, "core"))) return candidate;
    } catch {
      // 继续
    }
  }
  return candidates[0];
}

export class InstallManager {
  private readonly payloadDir: string;
  private readonly detectRoot: string | undefined;
  private readonly onProgress: ((p: InstallProgress) => void) | undefined;

  constructor(deps: InstallManagerDeps) {
    this.payloadDir = deps.payloadDir;
    this.detectRoot = deps.detectRoot;
    this.onProgress = deps.onProgress;
  }

  /** 当前是否有管理员权限 (停止管家服务需要) */
  isAdmin(): boolean {
    try {
      const { execSync } = require("node:child_process") as typeof import("node:child_process");
      execSync("net session", { stdio: "ignore", windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  /** 探测目标 */
  detect(): TargetLayout | null {
    return installerModule.detectTarget(this.detectRoot);
  }

  /**
   * 进程级重启希沃管家 (清杀 → 恢复服务 → 拉起)。
   *
   * 载荷通道重启 (payload.restartApp) 不可用时的兜底, 也是
   * "管家进程卡死、载荷响应不了" 场景的唯一出路。
   */
  async restartTarget(): Promise<{
    ok: boolean;
    stoppedServices: string[];
    remaining: string[];
  }> {
    const target = this.detect();
    if (!target) {
      return { ok: false, stoppedServices: [], remaining: ["未找到管家目录"] };
    }
    this.onProgress?.({ percent: 10, step: "结束希沃管家进程" });
    const shutdown = await installerModule.shutdownSeewo();
    if (shutdown.remaining.length > 0) {
      // 即使有残留进程也要先把已停的服务拉回来, 别让系统留下残局
      if (shutdown.stoppedServices.length > 0) {
        try {
          await installerModule.startServices(shutdown.stoppedServices);
        } catch (err) {
          console.warn("[AuraSuite] 恢复服务失败:", (err as Error).message);
        }
      }
      return {
        ok: false,
        stoppedServices: shutdown.stoppedServices,
        remaining: shutdown.remaining,
      };
    }
    this.onProgress?.({ percent: 50, step: "恢复希沃服务" });
    if (shutdown.stoppedServices.length > 0) {
      await installerModule.startServices(shutdown.stoppedServices);
    }
    this.onProgress?.({ percent: 80, step: "启动希沃管家" });
    const launched = await installerModule.launchSeewo(target.assistantDir);
    this.onProgress?.({ percent: 100, step: launched ? "重启完成" : "管家已结束 (自动拉起失败, 请手动启动)" });
    return {
      ok: Boolean(launched),
      stoppedServices: shutdown.stoppedServices,
      remaining: launched ? [] : ["管家进程未能自动拉起"],
    };
  }

  /** 查询安装状态 */
  async status(): Promise<InstallStatus> {
    const target = this.detect();
    if (!target) {
      return {
        installed: false,
        hasBackup: false,
        targetRunning: false,
        targetPath: "",
        targetFound: false,
      };
    }

    const st = await installerModule.checkStatus(target);
    return {
      installed: st.installed,
      hasBackup: st.hasBackup,
      targetRunning: st.targetRunning,
      payloadPresent: st.payloadPresent,
      targetPath: target.resourcesDir,
      targetFound: true,
    };
  }

  /** 执行安装 */
  async install(): Promise<InstallResult> {
    const target = this.detect();
    if (!target) {
      return {
        ok: false,
        firstInstall: false,
        killedProcesses: 0,
        stoppedServices: [],
        backupPath: "",
        elapsedMs: 0,
        error: "未找到希沃管家安装目录",
        exitCode: 3,
      };
    }

    try {
      const result = await installerModule.install({
        payloadDir: this.payloadDir,
        target,
        onProgress: (percent, step) =>
          this.onProgress?.({ percent, step }),
      });
      return {
        ...result,
        stoppedServices: result.stoppedServices ?? [],
      };
    } catch (err) {
      const exitCode =
        err instanceof installerModule.InstallError ? err.exitCode : 1;
      return {
        ok: false,
        firstInstall: false,
        killedProcesses: 0,
        stoppedServices: [],
        backupPath: "",
        elapsedMs: 0,
        error: (err as Error).message,
        exitCode,
      };
    }
  }

  /** 执行卸载 (还原原版 asar) */
  async uninstall(): Promise<InstallResult> {
    const target = this.detect();
    if (!target) {
      return {
        ok: false,
        firstInstall: false,
        killedProcesses: 0,
        stoppedServices: [],
        backupPath: "",
        elapsedMs: 0,
        error: "未找到希沃管家安装目录",
        exitCode: 3,
      };
    }

    try {
      const result = await installerModule.uninstall(target, (percent, step) =>
        this.onProgress?.({ percent, step })
      );
      return {
        ...result,
        stoppedServices: result.stoppedServices ?? [],
      };
    } catch (err) {
      const exitCode =
        err instanceof installerModule.InstallError ? err.exitCode : 1;
      return {
        ok: false,
        firstInstall: false,
        killedProcesses: 0,
        stoppedServices: [],
        backupPath: "",
        elapsedMs: 0,
        error: (err as Error).message,
        exitCode,
      };
    }
  }

  /**
   * 以管理员身份重新启动自身。
   *
   * 停止希沃管家服务需要管理员权限 —— 普通权限下安装必然失败。
   * 这个入口让用户一键提权重启, 而不是去目录里手动右键。
   *
   * 实测踩坑: node 的 spawn() 不带 UAC —— 拉起的还是普通权限实例,
   * 表现为"点了提权按钮但还是普通权限"。Windows 提权必须走 runas
   * 动词, 这里用 PowerShell Start-Process -Verb RunAs 触发 UAC 弹窗。
   * 用户取消 UAC 时 Start-Process 会抛错, 原样返回失败原因。
   */
  async elevate(): Promise<ElevateResult> {
    if (this.isAdmin()) {
      return { ok: true, alreadyAdmin: true };
    }

    const psQuote = (s: string): string =>
      `'${String(s).replace(/'/g, "''")}'`;

    try {
      const { exec } = require("node:child_process") as typeof import("node:child_process");
      const exePath = process.execPath;

      // Electron 打包后 process.execPath 是 AuraSuite.exe 本身;
      // 未打包时是 electron.exe, 需要带上应用目录参数。
      const argList = app.isPackaged
        ? ["--elevated"]
        : [app.getAppPath(), "--elevated"];
      const argsPs = argList.map(psQuote).join(", ");

      const script =
        `Start-Process -FilePath ${psQuote(exePath)} ` +
        `-ArgumentList @(${argsPs}) -Verb RunAs`;
      const cmd =
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script}"`;

      await new Promise<void>((resolve, reject) => {
        exec(cmd, { windowsHide: true, timeout: 60000 }, (err) =>
          err ? reject(err) : resolve()
        );
      });

      // 提权成功 —— 关闭当前普通权限实例, 避免双窗口混乱
      setTimeout(() => app.quit(), 1200);

      return { ok: true, alreadyAdmin: false };
    } catch (err) {
      const msg = (err as Error).message || "";
      const friendly = /canceled by the user|取消/i.test(msg)
        ? "UAC 弹窗被取消"
        : msg;
      return {
        ok: false,
        alreadyAdmin: false,
        error: friendly,
      };
    }
  }
}

/** IPC 处理工厂 */
export function createInstallHandlers(manager: InstallManager) {
  return {
    [CONTROLLER_INSTALL.DETECT]: async (): Promise<{
      found: boolean;
      path: string;
    }> => {
      const target = manager.detect();
      return {
        found: target !== null,
        path: target?.resourcesDir ?? "",
      };
    },

    [CONTROLLER_INSTALL.STATUS]: async (): Promise<InstallStatus> =>
      manager.status(),

    [CONTROLLER_INSTALL.INSTALL]: async (): Promise<InstallResult> =>
      manager.install(),

    [CONTROLLER_INSTALL.UNINSTALL]: async (): Promise<InstallResult> =>
      manager.uninstall(),

    [CONTROLLER_INSTALL.IS_ADMIN]: async (): Promise<boolean> =>
      manager.isAdmin(),

    [CONTROLLER_INSTALL.ELEVATE]: async (): Promise<ElevateResult> =>
      manager.elevate(),
  };
}
