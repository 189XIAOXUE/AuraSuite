import { fs } from "./fsx";
import * as os from "os";
import * as path from "path";
import { extractAsar, createAsar, readAsarHeader } from "./asar";
import { patchMainJsSource } from "./patch";
import {
  TARGET_ASAR_NAME,
  ASAR_BACKUP_NAME,
  PAYLOAD_DIR_NAME,
  HOOK_ENTRY,
  PRELOAD_ENTRY,
  ZERON_ENTRY,
  TARGET_PROCESS_NAMES,
} from "./constants";
import {
  shutdownSeewo,
  isAdmin,
  findTargetExe,
  listSeewoProcesses,
  launchSeewo,
} from "./process";
import type { TargetLayout } from "./detect";

/**
 * 安装引擎 —— 把 AuraSuite 载荷注入希沃管家。
 *
 * 流程 (与上游 Python 版 install_manager 语义一致):
 *   1. 探测目标目录, 校验 app.asar 存在
 *   2. 结束希沃管家进程 (app.asar 被占用时无法替换)
 *   3. 备份原版 app.asar → app.asar.bak (仅首次)
 *   4. 解包 app.asar → 临时目录
 *   5. patch main.js (四处锚点) + 拷贝 core 三件套到 asar 根
 *   6. 拷贝 payload 到 resources/aura/
 *   7. 重新打包 → 替换 app.asar
 *   8. 置空 Verify.json (避免管家因校验数据异常而异常)
 *   9. 重启管家
 *
 * 每步失败都抛 InstallError, 带上游一致的退出码语义。
 */

export type ExitCode =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7;

export class InstallError extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode = 1
  ) {
    super(message);
    this.name = "InstallError";
  }
}

/** 安装进度回调 */
export type ProgressCallback = (
  progress: number,
  step: string
) => void;

export interface InstallOptions {
  /** 载荷目录 (含 core/ 与 aura/ 子目录), 通常是 resources/payload */
  payloadDir: string;
  /** 目标探测结果 */
  target: TargetLayout;
  /** 是否在安装后重启管家 */
  restartAfter?: boolean;
  /** 是否结束管家进程 */
  killProcessesFirst?: boolean;
  onProgress?: ProgressCallback;
}

export interface InstallResult {
  ok: boolean;
  /** 是否为首次安装 (创建了备份) */
  firstInstall: boolean;
  /** 被结束的进程数 */
  killedProcesses: number;
  /** 被停止的服务名 */
  stoppedServices: string[];
  /** 备份文件路径 */
  backupPath: string;
  /** 安装耗时 (毫秒) */
  elapsedMs: number;
  /** 启动管家用的策略 (null = 未启动或启动失败) */
  launchDesc?: string | null;
}

/** 载荷目录结构: payloadDir/core/{hook,preload,zeron}.js + payloadDir/aura/** */
function resolvePayloadSources(payloadDir: string): {
  coreDir: string;
  auraDir: string;
} {
  const coreDir = path.join(payloadDir, "core");
  const auraDir = path.join(payloadDir, "aura");

  if (!fs.existsSync(coreDir)) {
    throw new InstallError(`载荷缺少 core 目录: ${coreDir}`, 6);
  }
  if (!fs.existsSync(auraDir)) {
    throw new InstallError(`载荷缺少 aura 目录: ${auraDir}`, 6);
  }

  for (const entry of [HOOK_ENTRY, PRELOAD_ENTRY, ZERON_ENTRY]) {
    if (!fs.existsSync(path.join(coreDir, entry))) {
      throw new InstallError(`载荷缺少注入入口: ${entry}`, 6);
    }
  }

  return { coreDir, auraDir };
}

/** 递归复制目录 */
function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * 检查 asar 结构是否健全 —— 能解包且含关键目录。
 *
 * 关键不变量 (实测踩坑):
 *   管家 asar 必须含 node_modules / assets / addons / config 目录节点,
 *   缺任何一个都会让 Electron 加载失败 (管家启动即退, 无任何日志)。
 *
 * 判据: 能完整解包 + 顶层含必需目录。
 */
export function isAsarStructurallySound(asarPath: string): boolean {
  if (!fs.existsSync(asarPath)) return false;

  try {
    const header = readAsarHeader(asarPath);
    const top = Object.keys(header.files ?? {});
    const required = ["node_modules", "assets", "addons", "config"];
    for (const name of required) {
      if (!top.includes(name)) return false;
    }
    // main.js 必须存在且有 size
    const main = header.files?.["main.js"];
    if (!main || typeof main.size !== "number" || main.size <= 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 递归删除目录 */
function removeDir(dir: string): void {
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // 忽略: 临时目录残留不影响功能
  }
}

/**
 * 目录写入权限预检。
 *
 * 真机踩坑 (SeewoService_1.6.7.4018): 非管理员实例直接对
 * Program Files 下的 resources 目录做 copyFileSync, 报
 * "EPERM: operation not permitted, copyfile ... -> app.asar.bak",
 * 错误出现在备份步骤, 用户看不出是权限问题。
 *
 * 安装前先写探针文件, 权限不足当场报错并给出明确指引。
 */
function assertDirWritable(dir: string, hint: string): void {
  const probe = path.join(dir, `.aura-write-probe-${Date.now()}`);
  try {
    fs.writeFileSync(probe, "probe", "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "EPERM";
    throw new InstallError(
      `目标目录无写入权限 (${code}) —— ${hint}`,
      6
    );
  }
  try {
    fs.rmSync(probe, { force: true });
  } catch {
    // 探针删不掉不影响后续 (同权限下正式文件也能写)
  }
}

/**
 * 健壮的单文件复制。
 *
 * copyFileSync 在 Windows 上的三类坑 (真机实测):
 *   1. 目标已存在且带只读属性 → EPERM
 *   2. 目标被残留进程占用 → EPERM/EBUSY
 *   3. 权限不足 → EPERM
 *
 * 策略: 清残留目标 → 原生复制 → 失败降级为读入内存整块写出
 * (流式语义, 绕开 copyfile 系统调用限制), 大小校验一致才算成功。
 */
export function copyFileRobust(src: string, dest: string, attempts = 3): void {
  let lastErr: unknown = null;

  for (let i = 0; i < attempts; i++) {
    // 清掉可能存在的只读/残留目标
    try {
      if (fs.existsSync(dest)) {
        try {
          fs.chmodSync(dest, 0o666);
        } catch {
          /* 属性清不掉也继续 */
        }
        fs.rmSync(dest, { force: true });
      }
    } catch {
      /* 继续尝试复制, 让真正的错误浮出来 */
    }

    try {
      fs.copyFileSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
    }

    // 降级: 整块读入写出 (绕开 copyfile 限制)
    try {
      const data = fs.readFileSync(src);
      fs.writeFileSync(dest, data);
      if (fs.statSync(dest).size === fs.statSync(src).size) {
        return;
      }
      lastErr = new Error("流式复制后文件大小不一致");
    } catch (err) {
      lastErr = lastErr ?? err;
    }
  }

  const raw = lastErr instanceof Error ? lastErr.message : String(lastErr);
  const code = (lastErr as NodeJS.ErrnoException)?.code ?? "";
  throw new Error(
    `复制文件失败 (${code || "未知错误"}): ${src} -> ${dest}. ${raw}`
  );
}

/**
 * 执行安装。
 */
export async function install(options: InstallOptions): Promise<InstallResult> {
  const started = Date.now();
  const { payloadDir, target } = options;
  const progress = options.onProgress ?? (() => {});

  const report = (pct: number, step: string): void => {
    currentStep = step;
    progress(pct, step);
  };
  let currentStep = "初始化";

  // ---- 1. 校验 ----
  report(5, "校验载荷与目标");
  const { coreDir, auraDir } = resolvePayloadSources(payloadDir);

  if (!fs.existsSync(target.asarPath)) {
    throw new InstallError(`目标 asar 不存在: ${target.asarPath}`, 3);
  }

  // ---- 1.5 写入权限预检 ----
  // Program Files 无管理员权限时, 后面所有写操作都会 EPERM。
  // 提前探针, 给出可操作的指引 (点「以管理员身份重启」), 而不是
  // 让用户在备份步骤看到一句裸的 EPERM。
  report(10, "检查目标目录写入权限");
  assertDirWritable(
    target.resourcesDir,
    isAdmin()
      ? "目录可能被安全软件锁定, 请检查后重试"
      : "当前不是管理员权限 —— 请先点「以管理员身份重启」完成提权后再安装"
  );

  // ---- 2. 结束进程 ----
  // 管家是 Windows 服务, 会被 SCM 自动拉起 —— 必须先停服务再杀进程,
  // 且按模式匹配 (Seewo*/HugoAura*/Aikari*) 而非硬编码固定进程名,
  // 因为不同版本的管家可执行名不同 (真机实测: SeewoFreezeUpdateAssist.exe)。
  let killed = 0;
  let stoppedServices: string[] = [];
  if (options.killProcessesFirst !== false) {
    report(15, "停止希沃管家服务");
    const shutdown = await shutdownSeewo();
    killed = shutdown.killedProcesses;
    stoppedServices = shutdown.stoppedServices;

    if (shutdown.remaining.length > 0) {
      const adminHint = isAdmin()
        ? "请在任务管理器中手动结束这些进程后重试"
        : "停止服务需要管理员权限, 请以管理员身份重新运行 AuraSuite 后重试";
      throw new InstallError(
        `希沃管家进程未能退出 (${shutdown.remaining.join(", ")}). ${adminHint}`,
        6
      );
    }
  }

  // ---- 3. 备份 ----
  report(25, "备份原版 asar");
  const backupPath = path.join(target.resourcesDir, ASAR_BACKUP_NAME);
  let firstInstall = false;
  if (!fs.existsSync(backupPath)) {
    // 首次安装: 当前 asar 即唯一的"原版参考"。若它已损坏 (比如上游
    // 安装器或旧版 AuraSuite 留下的坏包), 备份它只会把损坏固化, 后续
    // 每次安装都在坏包上重建 —— 必须当场拒绝。
    if (!isAsarStructurallySound(target.asarPath)) {
      throw new InstallError(
        "当前 app.asar 已损坏且无原版备份, 拒绝在坏包上安装。请先重新安装希沃管家 (恢复原版 app.asar) 后再试",
        6
      );
    }
    copyFileRobust(target.asarPath, backupPath);
    firstInstall = true;
  } else {
    // 备份已存在 —— 校验它是否可信 (能被解包且含关键目录)。
    // 坏备份会让后续每次安装都在损坏基础上叠加, 必须尽早发现。
    const backupHealthy = isAsarStructurallySound(backupPath);
    if (!backupHealthy) {
      // 当前 asar 若健康, 用它重建备份; 否则报错, 避免覆盖唯一的原版参考
      if (isAsarStructurallySound(target.asarPath)) {
        copyFileRobust(target.asarPath, backupPath);
        console.warn(
          "[AuraSuite] 原版备份已损坏, 已用当前 asar 重建备份"
        );
      } else {
        throw new InstallError(
          "原版备份与当前 app.asar 均不可用, 无法安全安装。请重新安装希沃管家后再试",
          6
        );
      }
    }
  }

  // ---- 4. 解包 ----
  report(35, "解包 app.asar");
  const tempRoot = path.join(
    os.tmpdir(),
    `AuraSuite-Install-${Date.now()}`
  );
  const extractDir = path.join(tempRoot, "asar");
  const patchedAsar = path.join(tempRoot, "app-patched.asar");

  try {
    // 解包源必须是**原版备份**而不是当前 asar。
    //
    // 实测踩坑: 早期实现从当前 app.asar 解包。若当前 asar 已是"缺目录"的
    // 坏产物 (node_modules / assets / addons / config 节点丢失),
    // 解包后这些目录消失, 重新打包只会更坏 —— 坏上加坏, 且每次安装
    // 都在丢内容。
    //
    // 原版备份 (app.asar.bak) 是首次安装时从原始 asar 复制的, 永不被
    // 覆盖, 因此始终是可信基准。
    const backupForExtract = path.join(target.resourcesDir, ASAR_BACKUP_NAME);
    const extractSource = fs.existsSync(backupForExtract)
      ? backupForExtract
      : target.asarPath;

    if (extractSource !== target.asarPath) {
      report(37, "从原版备份重建 (避免在损坏产物上叠加)");
    }

    extractAsar(extractSource, extractDir);

    // ---- 5. patch main.js ----
    report(50, "注入 main.js");
    const mainJsPath = path.join(extractDir, "main.js");
    if (!fs.existsSync(mainJsPath)) {
      throw new InstallError("app.asar 中未找到 main.js", 6);
    }

    const source = fs.readFileSync(mainJsPath, "utf8");
    const { content, report: patchReport } = patchMainJsSource(source);

    if (!patchReport.ok) {
      const failed = patchReport.anchors.filter((a) => !a.applied);
      const detail = failed
        .map((a) => `${a.id} (${a.desc}): ${a.error ?? "未知原因"}`)
        .join("; ");
      throw new InstallError(
        `main.js 注入失败 —— 希沃管家版本可能已更新, 需适配新锚点。详情: ${detail}`,
        1
      );
    }

    fs.writeFileSync(mainJsPath, content, "utf8");

    // ---- 6. 拷贝 core 三件套到 asar 根 ----
    report(60, "写入注入入口");
    for (const entry of [HOOK_ENTRY, PRELOAD_ENTRY, ZERON_ENTRY]) {
      fs.copyFileSync(
        path.join(coreDir, entry),
        path.join(extractDir, entry)
      );
    }

    // ---- 7. 重新打包 ----
    report(70, "重新打包 app.asar");
    createAsar(extractDir, patchedAsar);

    // ---- 8. 拷贝 aura 到 resources ----
    report(80, "释放功能载荷");
    const targetAuraDir = path.join(target.resourcesDir, PAYLOAD_DIR_NAME);
    removeDir(targetAuraDir);
    copyDir(auraDir, targetAuraDir);

    // ---- 9. 替换 asar ----
    report(88, "替换 app.asar");
    const originalAsar = path.join(target.resourcesDir, TARGET_ASAR_NAME);

    // 替换必须完全在 resources 目录内完成。
    // 真机踩坑: 从系统临时目录 rename 到 Program Files 会报
    // "EXDEV: cross-device link not permitted" —— 两者不在同一卷。
    // 故先把新包复制到目标目录内的临时名, 再同目录 rename 覆盖。
    const stagedAsar = path.join(
      target.resourcesDir,
      `${TARGET_ASAR_NAME}.new`
    );
    const rolledAsar = path.join(
      target.resourcesDir,
      `${TARGET_ASAR_NAME}.replaced`
    );

    try {
      copyFileRobust(patchedAsar, stagedAsar);
    } catch (err) {
      throw new InstallError(
        `写入新 app.asar 失败: ${(err as Error).message}`,
        6
      );
    }

    try {
      // 同目录 rename: 原子替换, 避免中途崩溃留下半个文件
      fs.renameSync(originalAsar, rolledAsar);
      fs.renameSync(stagedAsar, originalAsar);
      // 替换成功后删掉旧的 (备份文件 app.asar.bak 仍在, 可随时还原)
      try {
        fs.rmSync(rolledAsar);
      } catch {
        // 删不掉也无妨
      }
    } catch (err) {
      // 回滚: 把原版放回去
      try {
        if (fs.existsSync(rolledAsar) && !fs.existsSync(originalAsar)) {
          fs.renameSync(rolledAsar, originalAsar);
        }
      } catch {
        // 回滚也失败, 只能靠备份恢复
      }
      try {
        if (fs.existsSync(stagedAsar)) fs.rmSync(stagedAsar);
      } catch {
        // 忽略
      }
      throw new InstallError(
        `替换 app.asar 失败 (可能仍被管家进程占用): ${(err as Error).message}`,
        6
      );
    }

    // ---- 10. 置空 Verify.json ----
    report(93, "置空校验数据");
    const verifyPath = path.join(target.assistantDir, "Verify.json");
    try {
      if (fs.existsSync(verifyPath)) {
        fs.writeFileSync(verifyPath, "[]", "utf8");
      }
    } catch {
      // 置空失败不影响注入效果
    }

    // ---- 11. 重启 ----
    // 启动失败不影响安装结果 —— 载荷已就位, 用户手动启动管家同样生效。
    let launchDesc: string | null = null;
    if (options.restartAfter !== false) {
      report(97, "重启希沃管家");
      const launched = await launchSeewo(target.assistantDir);
      if (launched) {
        launchDesc = launched.desc;
      } else {
        console.warn(
          "[AuraSuite] 未能自动启动希沃管家, 请手动启动 (载荷已注入, 生效不受影响)"
        );
      }
    }

    report(100, "安装完成");
    return {
      ok: true,
      firstInstall,
      killedProcesses: killed,
      stoppedServices,
      backupPath,
      elapsedMs: Date.now() - started,
      launchDesc,
    };
  } catch (err) {
    // 未知异常 (非 InstallError) 打上步骤标签 —— 真机排障时 UI 只显示
    // 最终一行, 没有"哪一步炸的"就没法定位。典型如 Electron asar 补丁
    // 引发的 "ENOENT, not found in ..."。
    if (err instanceof InstallError) throw err;
    const raw = err instanceof Error ? err.message : String(err);
    throw new InstallError(`步骤「${currentStep}」异常: ${raw}`, 1);
  } finally {
    removeDir(tempRoot);
  }
}

/**
 * 卸载 —— 还原原版 app.asar 并清除载荷。
 */
export async function uninstall(
  target: TargetLayout,
  onProgress?: ProgressCallback
): Promise<InstallResult> {
  const started = Date.now();
  const progress = onProgress ?? (() => {});

  progress(10, "停止希沃管家服务");
  const shutdown = await shutdownSeewo();
  if (shutdown.remaining.length > 0) {
    const adminHint = isAdmin()
      ? "请在任务管理器中手动结束这些进程后重试"
      : "停止服务需要管理员权限, 请以管理员身份重新运行 AuraSuite 后重试";
    throw new InstallError(
      `希沃管家进程未能退出 (${shutdown.remaining.join(", ")}). ${adminHint}`,
      6
    );
  }

  progress(40, "还原原版 app.asar");
  const backupPath = path.join(target.resourcesDir, ASAR_BACKUP_NAME);
  const asarPath = path.join(target.resourcesDir, TARGET_ASAR_NAME);

  if (!fs.existsSync(backupPath)) {
    throw new InstallError("未找到原版备份, 无法还原", 6);
  }
  copyFileRobust(backupPath, asarPath);

  progress(70, "清除功能载荷");
  removeDir(path.join(target.resourcesDir, PAYLOAD_DIR_NAME));

  progress(90, "重启希沃管家");
  await launchSeewo(target.assistantDir);

  progress(100, "卸载完成");
  return {
    ok: true,
    firstInstall: false,
    killedProcesses: shutdown.killedProcesses,
    stoppedServices: shutdown.stoppedServices,
    backupPath,
    elapsedMs: Date.now() - started,
  };
}

/**
 * 检查安装状态。
 */
export interface InstallStatus {
  installed: boolean;
  /** 已存在备份 (说明曾安装过) */
  hasBackup: boolean;
  /** 管家是否在运行 */
  targetRunning: boolean;
  /** 载荷目录是否存在 */
  payloadPresent: boolean;
}

export async function checkStatus(
  target: TargetLayout
): Promise<InstallStatus> {
  // 按模式匹配而非固定进程名 —— 不同版本管家可执行名不同
  const running = await listSeewoProcesses();
  return {
    installed: fs.existsSync(
      path.join(target.resourcesDir, PAYLOAD_DIR_NAME)
    ),
    hasBackup: fs.existsSync(
      path.join(target.resourcesDir, ASAR_BACKUP_NAME)
    ),
    targetRunning: running.length > 0,
    payloadPresent: fs.existsSync(
      path.join(target.resourcesDir, PAYLOAD_DIR_NAME)
    ),
  };
}
