import { fs } from "./fsx";
import * as path from "path";
import {
  INJECTION_ANCHORS,
  ANCHOR_IDEMPOTENT_MARKERS,
  type InjectionAnchor,
} from "./constants";

/**
 * main.js 注入。
 *
 * 与上游 Python 版 (asarPatcher.mainjs_patch) 等价, 但把 "找不到锚点就抛错"
 * 细化成逐锚点诊断, 便于管家升版后快速定位是哪个锚点失效。
 */

export interface AnchorResult {
  id: string;
  applied: boolean;
  desc: string;
  error?: string;
}

export interface PatchReport {
  ok: boolean;
  anchors: AnchorResult[];
  /** 实际发生变更的内容 (便于写回时判断是否需要更新) */
  changed: boolean;
}

/**
 * 对 main.js 源码应用全部注入锚点。
 * 纯函数: 不碰磁盘, 便于单测。
 */
export function patchMainJsSource(source: string): {
  content: string;
  report: PatchReport;
} {
  let content = source;
  const results: AnchorResult[] = [];
  let changed = false;

  for (const anchor of INJECTION_ANCHORS) {
    const res = applyAnchor(content, anchor);
    results.push(res);
    if (res.applied) {
      content = res.content;
      changed = true;
    }
  }

  return {
    content,
    report: {
      ok: results.every((r) => r.applied),
      anchors: results,
      changed,
    },
  };
}

interface AnchorOutcome extends AnchorResult {
  content: string;
}

function applyAnchor(content: string, anchor: InjectionAnchor): AnchorOutcome {
  try {
    // 幂等: 已注入过的锚点直接判定为已应用, 不再重复改写。
    // 否则重复安装会把 zeron require 叠加成两份。
    const marker = ANCHOR_IDEMPOTENT_MARKERS[anchor.id];
    if (marker && content.includes(marker)) {
      return {
        id: anchor.id,
        applied: true,
        desc: anchor.desc,
        content,
      };
    }

    if (anchor.findRegex) {
      const re = new RegExp(anchor.findRegex);
      if (!re.test(content)) {
        return {
          id: anchor.id,
          applied: false,
          desc: anchor.desc,
          error: `正则未匹配: ${anchor.findRegex}`,
          content,
        };
      }
      return {
        id: anchor.id,
        applied: true,
        desc: anchor.desc,
        content: content.replace(re, anchor.replace),
      };
    }

    const find = anchor.find ?? "";
    if (!content.includes(find)) {
      return {
        id: anchor.id,
        applied: false,
        desc: anchor.desc,
        error: `未找到目标片段: ${find.slice(0, 60)}`,
        content,
      };
    }

    return {
      id: anchor.id,
      applied: true,
      desc: anchor.desc,
      content: content.replace(find, anchor.replace),
    };
  } catch (err) {
    return {
      id: anchor.id,
      applied: false,
      desc: anchor.desc,
      error: (err as Error).message,
      content,
    };
  }
}

/** 对磁盘上的 main.js 应用注入并写回 */
export function patchMainJsFile(mainJsPath: string): PatchReport {
  const source = fs.readFileSync(mainJsPath, "utf8");
  const { content, report } = patchMainJsSource(source);
  if (report.ok && report.changed) {
    fs.writeFileSync(mainJsPath, content, "utf8");
  }
  return report;
}
