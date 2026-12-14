import { execFile, exec } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * 希沃管家相关进程的查询与结束。
 *
 * 结束进程是安装流程的硬前提: app.asar 被占用时无法替换。
 * 上游 Python 版用 taskkill /f /im, 这里保持一致 (含 /t 结束子进程)。
 */

/** 进程查询结果 */
export interface ProcessInfo {
  pid: number;
  name: string;
  executablePath?: string;
}

/**
 * 列出指定名称的运行中进程。
 *
 * 用 tasklist 而不是 WMI: tasklist 无需管理员权限, 响应快,
 * 且在杀进程前先确认"确实在跑"更稳妥。
 */
export async function listProcesses(names: string[]): Promise<ProcessInfo[]> {
  const result: ProcessInfo[] = [];
  for (const name of names) {
    try {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true, timeout: 15000 }
      );

      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("INFO:")) continue;
        // CSV 格式: "name","pid","session","session#","mem"
        const cols = trimmed.split('","').map((c) => c.replace(/^"|"$/g, ""));
        if (cols.length < 2) continue;
        const pid = Number(cols[1]);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        result.push({ pid, name: cols[0] });
      }
    } catch {
      // tasklist 失败 (如进程不存在) 视为无此进程
    }
  }
  return result;
}

/**
 * 强制结束指定进程名的所有实例。
 *
 * @returns 被结束的进程数
 */
export async function killProcesses(names: string[]): Promise<number> {
  let killed = 0;
  for (const name of names) {
    const before = await listProcesses([name]);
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
 * 等待指定进程名的所有实例退出。
 *
 * @param timeoutMs 最长等待
 * @returns 是否已全部退出
 */
export async function waitForExit(
  names: string[],
  timeoutMs = 30000,
  intervalMs = 500
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = await listProcesses(names);
    if (remaining.length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return (await listProcesses(names)).length === 0;
}

/**
 * 启动希沃管家 exe。
 *
 * @param exePath SeewoServiceAssistant.exe 完整路径
 */
export async function launchTarget(exePath: string): Promise<boolean> {
  try {
    // detached: 让管家脱离本进程的生命周期, 否则控制器退出管家也跟着死
    await execAsync(`start "" "${exePath}"`, { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
