import * as fs from "fs";
import * as path from "path";

/**
 * asar 包读写。
 *
 * 格式 (对照 Electron 官方 asar 实测字节布局):
 *   [0..4)    uint32 = 4                    (pickle payload size)
 *   [4..8)    uint32 = 8 + 4 + jsonLen      (header pickle 总长)
 *   [8..12)   uint32 = 4 + jsonLen          (header pickle payload)
 *   [12..16)  uint32 = jsonLen              (JSON 字符串长度)
 *   [16..)    JSON header (utf8)
 *   payload 区起点 = 16 + jsonLen = 8 + u32@4
 *
 * header 里每个文件记录 offset/size, offset 是相对 payload 区起点的字节偏移。
 *
 * 本实现只做 "整包解包 → 整包打包", 足够替换 main.js 与拷贝注入文件。
 * 官方 npm 包 `asar@3.2.0` 在 Node 22 下不可用 (其依赖 glob@7 的 promisify
 * 语义已失效, createPackage 会静默产出空包), 故自实现。
 */

interface AsarHeaderEntry {
  size?: number;
  offset?: string;
  unpacked?: boolean;
  files?: Record<string, AsarHeaderEntry>;
}

interface AsarHeader {
  files: Record<string, AsarHeaderEntry>;
}

/** 读取 asar 的 header JSON */
export function readAsarHeader(asarPath: string): AsarHeader {
  const fd = fs.openSync(asarPath, "r");
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    const jsonLen = sizeBuf.readUInt32LE(12);
    const headerBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, headerBuf, 0, jsonLen, 16);
    return JSON.parse(headerBuf.toString("utf8")) as AsarHeader;
  } finally {
    fs.closeSync(fd);
  }
}

/** payload 区起点 = 16 + jsonLen */
function payloadOffset(asarPath: string): number {
  const fd = fs.openSync(asarPath, "r");
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    return 16 + sizeBuf.readUInt32LE(12);
  } finally {
    fs.closeSync(fd);
  }
}

/** 定位某个文件在 asar 中的绝对偏移与大小 */
export function locateFile(
  asarPath: string,
  target: string
): { offset: number; size: number } {
  const header = readAsarHeader(asarPath);
  const segments = target.split("/").filter(Boolean);

  let cursor: AsarHeaderEntry = { files: header.files };
  for (const seg of segments) {
    if (!cursor.files || !cursor.files[seg]) {
      throw new Error(`asar 中不存在路径: ${target}`);
    }
    cursor = cursor.files[seg];
  }

  if (cursor.unpacked) {
    throw new Error(`路径位于 unpacked 区, 不能按偏移读取: ${target}`);
  }
  if (cursor.offset === undefined || cursor.size === undefined) {
    throw new Error(`路径无有效 offset/size: ${target}`);
  }

  return {
    offset: payloadOffset(asarPath) + Number(cursor.offset),
    size: cursor.size,
  };
}

/** 从 asar 中读出单个文件的字节内容 */
export function readAsarFile(asarPath: string, target: string): Buffer {
  const { offset, size } = locateFile(asarPath, target);
  const fd = fs.openSync(asarPath, "r");
  try {
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, offset);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/** 把整个 asar 解包到目标目录 */
export function extractAsar(asarPath: string, destDir: string): void {
  const header = readAsarHeader(asarPath);
  fs.mkdirSync(destDir, { recursive: true });

  const walk = (
    files: Record<string, AsarHeaderEntry>,
    base: string,
    prefix: string
  ): void => {
    for (const [name, entry] of Object.entries(files)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const outPath = path.join(base, name);

      if (entry.files) {
        fs.mkdirSync(outPath, { recursive: true });
        walk(entry.files, outPath, rel);
        continue;
      }

      if (entry.unpacked) {
        // unpacked 文件以目录形式存在于 asar 同级的 app.asar.unpacked
        const unpackedPath = path.join(
          `${asarPath}.unpacked`,
          ...rel.split("/")
        );
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.copyFileSync(unpackedPath, outPath);
        continue;
      }

      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, readAsarFile(asarPath, rel));
    }
  };

  walk(header.files, destDir, "");
}

/**
 * 把目录打包成 asar。
 *
 * 输出格式对齐 Electron 官方 asar: 4 字节对齐填充, 文件内容紧随 header 之后。
 */
export function createAsar(srcDir: string, outPath: string): void {
  interface Entry {
    rel: string;
    abs: string;
    size: number;
    unpacked: boolean;
    byteOffset: number;
  }

  const entries: Entry[] = [];

  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(abs);
      if (stat.isDirectory()) {
        walk(abs, rel);
      } else if (stat.isFile()) {
        entries.push({ rel, abs, size: stat.size, unpacked: false, byteOffset: 0 });
      }
    }
  };
  walk(srcDir, "");

  // 按 rel 排序, 保证同一输入总是产出同一字节序列 (可复现打包)
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  // 先算每个文件在 payload 区的字节偏移
  let cursor = 0;
  for (const entry of entries) {
    entry.byteOffset = cursor;
    cursor += entry.size;
  }

  // 构建 header 树
  type Node = { files: Record<string, Node | FileNode> };
  interface FileNode {
    size: number;
    offset: string;
    unpacked?: boolean;
  }

  const root: Node = { files: {} };
  for (const entry of entries) {
    const segments = entry.rel.split("/");
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!node.files[seg]) {
        node.files[seg] = { files: {} };
      }
      node = node.files[seg] as Node;
    }
    node.files[segments[segments.length - 1]] = {
      size: entry.size,
      offset: String(entry.byteOffset),
      unpacked: entry.unpacked,
    };
  }

  const headerJson = JSON.stringify(root);
  const headerBuf = Buffer.from(headerJson, "utf8");
  const jsonLen = headerBuf.length;

  // 头部字段 (对照官方实测):
  //   [0]=4  [4]=8+4+jsonLen  [8]=4+jsonLen  [12]=jsonLen
  const headerPickleSize = 8 + 4 + jsonLen;

  let offset = 0;
  const filesBuf = Buffer.alloc(cursor);
  for (const entry of entries) {
    const content = fs.readFileSync(entry.abs);
    content.copy(filesBuf, offset);
    offset += entry.size;
  }

  const payloadStart = 16 + jsonLen;
  const out = Buffer.alloc(payloadStart + filesBuf.length);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleSize, 4);
  out.writeUInt32LE(4 + jsonLen, 8);
  out.writeUInt32LE(jsonLen, 12);
  headerBuf.copy(out, 16);
  filesBuf.copy(out, payloadStart);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out);
}
