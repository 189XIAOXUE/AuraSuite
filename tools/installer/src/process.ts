import { execFile, exec, execSync } from "node:child_process";
import { promisify } from "node:util";
import { fs } from "./fsx";
import * as path from "node:path";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * 希沃管家相关进程的查询与结束。
 *
 * 设计要点 (源于真机踩坑):
 *
 * 1. 进程名不可硬编码。
 *    真机上管家跑的是 SeewoFreezeUpdateAssist.exe, 上游写的是
 *    SeewoServiceAssistant.exe —— 硬编码必然漏, 导致"进程未能退出"。
 *
 * 2. 管家是 Windows 服务, 会被 SCM 自动拉起。
 *    先杀进程, SCM 立刻重启它。所以顺序必须是:
 *      停止服务 → 杀残留进程 → 复查
 *
 * 3. 停止服务需要管理员权限。
 *    权限不足时给出明确提示, 而不是干等 30 秒后报"未能退出"。
 */

/** 进程查询结果 */
export interface ProcessInfo {
  pid: number;
  name: string;
  session: string;
}

/**
 * 希沃相关进程名的匹配模式。
 *
 * 覆盖各版本管家实际用到的可执行名 (真机实测: SeewoFreezeUpdateAssist.exe)。
 */
export const SEEWO_PROCESS_PATTERNS = [/^Seewo/i, /^HugoAura/i, /^Aikari/i];

/** 已知的服务名匹配 (停止服务优先于杀进程) */
export const SEEWO_SERVICE_PATTERNS = [/^Seewo/i, /^HugoAuraAikari$/i];

/** 判断进程名是否属于希沃管家 */
export function isSeewoProcess(name: string): boolean {
  return SEEWO_PROCESS_PATTERNS.some((re) => re.test(name));
}

/**
 * 列出所有运行中的进程 (不过滤)。
 *
 * tasklist 的 /FI 过滤在中文系统上返回本地化提示文本, 且不支持正则 ——
 * 故一次性拉全量再在 JS 侧筛选。
 */
export async function listAllProcesses(): Promise<ProcessInfo[]> {
  try {
    const { stdout } = await execFileAsync(
      "tasklist",
      ["/FO", "CSV", "/NH"],
      {
        encoding: "buffer",
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );

    const text = decodeLoose(stdout as unknown as Buffer);
    const result: ProcessInfo[] = [];

    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // 进程行必须是 CSV: "name","pid","session","session#","mem"
      // 本地化提示行 (如"信息: 没有运行的任务...") 不以 " 开头, 天然被排除
      if (!trimmed.startsWith('"')) continue;

      const cols = trimmed.split('","').map((c) => c.replace(/^"|"$/g, ""));
      if (cols.length < 4) continue;

      const pid = Number(cols[1]);
      if (!Number.isInteger(pid) || pid <= 0) continue;

      result.push({ pid, name: cols[0], session: cols[2] });
    }

    return result;
  } catch {
    return [];
  }
}

/**
 * 宽松解码 —— tasklist 在中文 Windows 上用 GBK。
 *
 * 只关心 ASCII 字段 (进程名/pid/会话), 非法字节按 latin1 保留即可,
 * 避免引入 iconv 依赖。
 */
function decodeLoose(buf: Buffer): string {
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  return buf.toString("latin1");
}

/** 列出希沃管家相关的运行中进程 */
export async function listSeewoProcesses(): Promise<ProcessInfo[]> {
  const all = await listAllProcesses();
  return all.filter((p) => isSeewoProcess(p.name));
}

/** Windows 服务信息 */
export interface ServiceInfo {
  name: string;
  state: string;
}

/**
 * 查询匹配的 Windows 服务。
 */
export async function listSeewoServices(): Promise<ServiceInfo[]> {
  try {
    // 参数形态在 Node execFile 与 shell 下不同:
    //   shell:  sc query type= service state= all  → sc 收到 ["type= service","state= all"]
    //   execFile: 必须传 ["type=","service"] 否则 sc 报 "无效 type=" (错误码 87)
    // 无参数 `sc query` 已经列出全部服务, 最稳妥。
    const { stdout } = await execFileAsync("sc", ["query"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 8 * 1024 * 1024,
    });

    const services: ServiceInfo[] = [];
    const lines = stdout.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/SERVICE_NAME:\s*(\S+)/i);
      if (!m) continue;
      const name = m[1];

      let state = "UNKNOWN";
      const stateLine = lines
        .slice(i, i + 8)
        .find((l) => /STATE\s*:/i.test(l));
      if (stateLine) {
        const sm = stateLine.match(/STATE\s*:\s*\d+\s+(\S+)/i);
        if (sm) state = sm[1];
      }

      if (SEEWO_SERVICE_PATTERNS.some((re) => re.test(name))) {
        services.push({ name, state });
      }
    }

    return services;
  } catch {
    return [];
  }
}

/**
 * 停止 Windows 服务 (需要管理员权限)。
 */
export async function stopService(name: string): Promise<boolean> {
  try {
    await execAsync(`sc stop "${name}"`, {
      windowsHide: true,
      timeout: 30000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动 Windows 服务 (安装收尾恢复用)。
 *
 * 安装时 shutdownSeewo 把希沃服务全部停掉; 只拉起管家 exe 而不恢复
 * 服务, 启动器会等依赖服务就绪 —— 表现为"自动拉起很慢/不自动运行"。
 */
export async function startService(name: string): Promise<boolean> {
  try {
    await execAsync(`sc start "${name}"`, {
      windowsHide: true,
      timeout: 30000,
    });
    return true;
  } catch {
    // 服务可能是 MANUAL 触发型 / 已被拉起 / 需要延迟启动 —— 失败不阻断
    return false;
  }
}

/** 并发恢复一批服务, 返回成功启动数 */
export async function startServices(names: string[]): Promise<number> {
  const results = await Promise.all(names.map((n) => startService(n)));
  return results.filter(Boolean).length;
}

/**
 * 强制结束进程 (按 PID)。
 */
export async function killProcess(pid: number): Promise<boolean> {
  try {
    await execAsync(`taskkill /F /T /PID ${pid}`, {
      windowsHide: true,
      timeout: 30000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 结束指定名称的进程 (按名, 兼容旧调用方)。
 */
export async function killProcesses(names: string[]): Promise<number> {
  let killed = 0;
  for (const name of names) {
    const all = await listAllProcesses();
    const before = all.filter(
      (p) => p.name.toLowerCase() === name.toLowerCase()
    );
    if (before.length === 0) continue;
    try {
      await execAsync(`taskkill /F /T /IM "${name}"`, {
        windowsHide: true,
        timeout: 30000,
      });
      killed += before.length;
    } catch {
      // 进程可能已自行退出
    }
  }
  return killed;
}

/**
 * 彻底关闭希沃管家 —— 停服务 + 杀进程, 循环多轮。
 *
 * 顺序至关重要:
 *   停服务 (阻止 SCM 拉起) → 杀残留进程 → 复查
 *
 * @param options.rounds 最多循环轮数
 * @param options.waitMs 每轮之间的等待
 */
export async function shutdownSeewo(
  options: { rounds?: number; waitMs?: number } = {}
): Promise<{
  stoppedServices: string[];
  killedProcesses: number;
  remaining: string[];
}> {
  const rounds = options.rounds ?? 3;
  const waitMs = options.waitMs ?? 1200;

  const stoppedServices: string[] = [];
  let killedProcesses = 0;

  for (let round = 0; round < rounds; round++) {
    // 1. 停服务
    const services = await listSeewoServices();
    const running = services.filter(
      (s) => s.state !== "STOPPED" && s.state !== "STOP_PENDING"
    );
    for (const svc of running) {
      if (await stopService(svc.name)) {
        stoppedServices.push(svc.name);
      }
    }

    // 2. 杀进程
    for (const proc of await listSeewoProcesses()) {
      if (await killProcess(proc.pid)) {
        killedProcesses += 1;
      }
    }

    // 3. 复查
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const procsLeft = await listSeewoProcesses();
    const svcLeft = (await listSeewoServices()).filter(
      (s) => s.state !== "STOPPED" && s.state !== "STOP_PENDING"
    );
    if (procsLeft.length === 0 && svcLeft.length === 0) {
      return {
        stoppedServices: [...new Set(stoppedServices)],
        killedProcesses,
        remaining: [],
      };
    }
  }

  const remaining = await listSeewoProcesses();
  const svcLeft = (await listSeewoServices()).filter(
    (s) => s.state !== "STOPPED" && s.state !== "STOP_PENDING"
  );

  return {
    stoppedServices: [...new Set(stoppedServices)],
    killedProcesses,
    remaining: [
      ...remaining.map((p) => `${p.name}(${p.pid})`),
      ...svcLeft.map((s) => `服务:${s.name}[${s.state}]`),
    ],
  };
}

/**
 * 等待指定名称的进程退出 (兼容旧调用方)。
 */
export async function waitForExit(
  names: string[],
  timeoutMs = 30000,
  intervalMs = 500
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const all = await listAllProcesses();
    const remaining = all.filter((p) =>
      names.some((n) => p.name.toLowerCase() === n.toLowerCase())
    );
    if (remaining.length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return true;
}

/**
 * 列出当前已加载的文件系统过滤驱动 (fltmc filters)。
 *
 * 输出形如:
 *   Filter Name    Num Instances  Altitude  Frame
 *   -------------- -------------- --------  -----
 *   SeewoKeLiteLady         4      321000     0
 *
 * @returns 过滤驱动名数组 (解析失败返回空数组)
 */
export async function listFilterDrivers(): Promise<string[]> {
  for (const args of [["filters"], ["filters", ""]]) {
    try {
      const { stdout } = await execFileAsync("fltmc", args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 20000,
      });
      const names: string[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        // 数据行: 名字 后跟数字列 (实例数/高度/Frame)
        const m = line.match(/^\s*(\S+)\s+\d+\s+\d+(?:\s+\d+)?\s*$/);
        if (m && !/^filter$/i.test(m[1])) names.push(m[1]);
      }
      if (names.length > 0 || stdout.includes("-")) return names;
    } catch {
      // execFile 形态失败再试 shell 形态
    }
  }
  return [];
}

/** 判断过滤驱动名是否属于希沃防护系 */
export function isSeewoFilterDriver(name: string): boolean {
  return /seewo|hugo|kelite|aikari/i.test(name);
}

/**
 * 卸载希沃内核文件系统过滤驱动 (上游 install_manager 同款)。
 *
 * 真机踩坑: 希沃管家带内核级自我保护 (过滤驱动 SeewoKeLiteLady)。
 * 该驱动挂载后, 即使是管理员进程, 对管家目录的写入/替换也会被内核
 * 直接拒绝 (EPERM) —— 改 ACL / takeown 都无效。
 *
 * 上游做法: 安装动文件前 `fltmc unload SeewoKeLiteLady` 把它卸下来。
 * 这里比上游更进一步: 先枚举 fltmc filters, 凡希沃系驱动一律卸载,
 * 避免新版本管家换了驱动名而漏掉。
 *
 * @returns 成功卸载的驱动名列表
 */
export async function unloadSeewoFilterDrivers(): Promise<string[]> {
  const unloaded: string[] = [];
  if (!isAdmin()) return unloaded;

  // 目标 = 已知驱动名 + 当前实际挂载的希沃系驱动
  const targets = new Set<string>(["SeewoKeLiteLady"]);
  for (const name of await listFilterDrivers()) {
    if (isSeewoFilterDriver(name)) targets.add(name);
  }

  for (const name of targets) {
    try {
      await execAsync(`fltmc unload ${name}`, {
        windowsHide: true,
        timeout: 30000,
      });
      unloaded.push(name);
    } catch {
      // 驱动不存在 / 已卸载 —— 不阻断, 让后续写探针兜底
    }
  }
  return unloaded;
}

/**
 * 后台连续清杀线程 (上游 killer 语义)。
 *
 * 管家是 Windows 服务, SCM 会在几秒内重新拉起被杀的进程, 重新锁住
 * app.asar。备份/替换窗口内必须持续清杀, 文件才始终处于未占用状态。
 */
let reaperTimer: ReturnType<typeof setInterval> | null = null;

export function startSeewoReaper(intervalMs = 1000): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(() => {
    void (async () => {
      for (const p of await listSeewoProcesses()) {
        await killProcess(p.pid);
      }
    })();
  }, intervalMs);
}

export function stopSeewoReaper(): void {
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

/**
 * 判断当前进程是否有管理员权限。
 *
 * 非管理员进程执行 `net session` 会失败。
 */
export function isAdmin(): boolean {
  try {
    execSync("net session", { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动希沃管家 exe。
 */
export async function launchTarget(exePath: string): Promise<boolean> {
  try {
    await execAsync(`start "" "${exePath}"`, { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动希沃管家的候选路径。
 *
 * 管家不是直接运行 SeewoServiceAssistant.exe —— 它由 SeewoHugoLauncher.exe
 * 按 BootConfig.json 拉起 (launcher + cmdline)。直接跑 assistant exe 在
 * 部分环境会秒退 (单实例锁 / 缺少交互桌面)。
 */
export interface LaunchCandidate {
  path: string;
  /** 启动参数 */
  args: string[];
  /** 说明 */
  desc: string;
}

/**
 * 枚举管家启动候选 (按可靠性排序)。
 */
export function findLaunchCandidates(assistantDir: string): LaunchCandidate[] {
  const candidates: LaunchCandidate[] = [];

  // 1. 启动器 (最正规 —— 按 BootConfig 拉起)
  const launcherRoot = path.dirname(assistantDir);
  const launcher = path.join(launcherRoot, "SeewoHugoLauncher", "SeewoHugoLauncher.exe");
  if (fs.existsSync(launcher)) {
    candidates.push({ path: launcher, args: [], desc: "启动器" });
  }

  // 2. 管家主体 + BootConfig 里的 cmdline
  const bootConfigPath = path.join(assistantDir, "BootConfig.json");
  let cmdline = "--desktop";
  try {
    if (fs.existsSync(bootConfigPath)) {
      const cfg = JSON.parse(fs.readFileSync(bootConfigPath, "utf8"));
      if (cfg?.boot?.cmdline) cmdline = String(cfg.boot.cmdline);
    }
  } catch {
    // 读不到就用默认值
  }

  const assistantExe = findTargetExe(assistantDir);
  if (assistantExe) {
    candidates.push({
      path: assistantExe,
      args: cmdline.split(" ").filter(Boolean),
      desc: `管家主体 (${cmdline})`,
    });
    candidates.push({
      path: assistantExe,
      args: [],
      desc: "管家主体 (无参数)",
    });
  }

  return candidates;
}

/**
 * 尝试启动希沃管家 —— 依次尝试各候选策略, 返回成功启动的那个。
 *
 * @returns 成功启动的候选描述; 全部失败返回 null
 */
export async function launchSeewo(
  assistantDir: string,
  waitMs = 3000
): Promise<LaunchCandidate | null> {
  const candidates = findLaunchCandidates(assistantDir);

  for (const candidate of candidates) {
    try {
      const args = candidate.args.map((a) => `"${a}"`).join(" ");
      await execAsync(`start "" "${candidate.path}" ${args}`.trim(), {
        windowsHide: true,
      });
    } catch {
      continue;
    }

    // 等一会儿看进程是否真的起来了
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const running = await listSeewoProcesses();
    // 主体进程名与 update assist 不同 —— 两者出现任一都算启动成功
    if (running.some((p) => !/FreezeUpdateAssist|ProxyLayer/i.test(p.name))) {
      return candidate;
    }
  }

  return null;
}

/**
 * 定位管家可执行文件 —— 按目录扫描, 不依赖固定文件名。
 */
export function findTargetExe(assistantDir: string): string | null {
  try {
    const entries = fs.readdirSync(assistantDir, { withFileTypes: true });
    const exes = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".exe"))
      .map((e) => path.join(assistantDir, e.name));

    // 优先选名字像管家主体的
    const preferred = exes.find((p) =>
      /SeewoServiceAssistant|SeewoService|SeewoCore/i.test(path.basename(p))
    );
    if (preferred) return preferred;
    return exes[0] ?? null;
  } catch {
    return null;
  }
}
