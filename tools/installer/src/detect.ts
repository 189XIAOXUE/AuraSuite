import { fs } from "./fsx";
import * as os from "os";
import * as path from "path";
import { SEEWO_RESOURCES_PATTERN, SEEWO_SERVICE_ROOT } from "./constants";

/**
 * 希沃管家安装目录探测。
 *
 * 上游用固定正则匹配 resources 目录。这里额外做两层:
 *   1. 模式匹配的是 "相对 root 的子路径" 而非全路径 —— 否则换一个 root
 *      (例如测试用临时目录、便携版) 就永远匹配不上。
 *   2. 命中后确认 app.asar 确实存在, 避免匹配到空壳目录后安装中途才失败。
 */

export interface TargetLayout {
  /** SeewoServiceAssistant 目录 (exe 所在) */
  assistantDir: string;
  /** resources 目录 */
  resourcesDir: string;
  /** app.asar 完整路径 */
  asarPath: string;
  /** app.asar.unpacked 目录 */
  unpackedDir: string;
}

/** 把 Windows 通配路径模式转成正则 (仅支持 * 与 ?) */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const withGlob = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${withGlob}$`, "i");
}

/**
 * 在给定根目录下按 glob 模式查找首个匹配目录。
 *
 * pattern 匹配的是相对 root 的子路径 (统一用 / 分隔), 例如
 * "SeewoService_版本号/SeewoServiceAssistant/resources"。
 */
export function findResourcesDir(
  root: string,
  pattern: string = SEEWO_RESOURCES_PATTERN
): string | null {
  const re = globToRegExp(pattern);
  const candidates: string[] = [];

  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 6) return;
    let entries: import("fs").Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;

      if (re.test(relPath)) {
        candidates.push(full);
        continue;
      }
      walk(full, relPath, depth + 1);
    }
  };

  walk(root, "", 0);
  if (candidates.length === 0) return null;

  // 多个版本并存时取相对路径最长的 (版本号目录名更长), 通常即最新
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0] ?? null;
}

/** 校验 resources 目录并组装出完整布局 */
export function resolveTargetLayout(resourcesDir: string): TargetLayout | null {
  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath)) return null;

  return {
    assistantDir: path.dirname(resourcesDir),
    resourcesDir,
    asarPath,
    unpackedDir: path.join(resourcesDir, "app.asar.unpacked"),
  };
}

/** 一站式探测: 根目录 → 布局 */
export function detectTarget(
  root: string = SEEWO_SERVICE_ROOT
): TargetLayout | null {
  const resourcesDir = findResourcesDir(root);
  if (!resourcesDir) return null;
  return resolveTargetLayout(resourcesDir);
}

/** 用户数据目录 (%USERPROFILE%\Documents\HugoAura) */
export function userDataDir(
  dirName: string = "HugoAura",
  home: string = os.homedir()
): string {
  return path.join(home, "Documents", dirName);
}
