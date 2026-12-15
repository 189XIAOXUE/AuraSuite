/**
 * asar 字节布局精确测量 —— 从真实 asar (Electron 官方产出) 反推格式。
 *
 * 用法: node tools/asar-layout-measure.js
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

function measure(label, file) {
  const b = fs.readFileSync(file);
  const u32 = (off) => b.readUInt32LE(off);

  const v0 = u32(0);
  const v4 = u32(4);
  const v8 = u32(8);
  const v12 = u32(12);

  console.log(`\n=== ${label} ===`);
  console.log("文件大小:", b.length);
  console.log("[0] =", v0);
  console.log("[4] =", v4);
  console.log("[8] =", v8);
  console.log("[12] =", v12);

  // header JSON
  let header;
  try {
    header = JSON.parse(b.subarray(16, 16 + v12).toString("utf8"));
  } catch (e) {
    console.log("header 解析失败:", e.message);
    return;
  }

  // 找到第一个有 offset 的文件
  let first = null;
  const walk = (files) => {
    for (const [name, e] of Object.entries(files)) {
      if (e.files) walk(e.files);
      else if (!first && e.offset !== undefined) first = { name, ...e };
    }
  };
  walk(header.files);
  if (!first) {
    console.log("没有带 offset 的条目");
    return;
  }

  console.log(
    `首个文件: ${first.name} size=${first.size} offset=${first.offset}`
  );

  // 关键: payload 区起点。候选值:
  //   A) 16 + jsonLen
  //   B) 8 + [4]
  const candA = 16 + v12;
  const candB = 8 + v4;
  console.log("候选 A = 16+jsonLen =", candA);
  console.log("候选 B = 8+[4]     =", candB);

  const dataStart = candA + Number(first.offset);
  console.log("首个文件数据起点:", dataStart);
  console.log("该处前 40 字节:", JSON.stringify(b.subarray(dataStart, dataStart + 40).toString("utf8")));

  // 判定: 读到的内容是否像源码 (含换行/关键字)
  const snippet = b.subarray(dataStart, dataStart + Math.min(first.size, 200)).toString("utf8");
  const looksLikeCode = /[;{}()=]|require|module|exports|\n/.test(snippet);
  console.log("看起来像代码:", looksLikeCode);
  console.log("长度自洽:", dataStart + first.size <= b.length ? "是" : "否");

  // A 与 B 是否一致
  console.log("A == B ?", candA === candB ? "是" : `否 (差 ${candB - candA})`);
  console.log("[4] - (8+jsonLen) =", v4 - (8 + v12));
  console.log("[8] - (8+jsonLen) =", v8 - (8 + v12));
  console.log("[8] - [4] =", v8 - v4);
}

const targets = [
  [
    "原始 asar (Electron 官方产出)",
    "C:/Program Files (x86)/Seewo/SeewoService/SeewoService_1.6.9.4019/SeewoServiceAssistant/resources/app.asar.bak",
  ],
  [
    "我打包的 asar",
    "C:/Program Files (x86)/Seewo/SeewoService/SeewoService_1.6.9.4019/SeewoServiceAssistant/resources/app.asar",
  ],
];

for (const [label, file] of targets) {
  if (!fs.existsSync(file)) {
    console.log(`\n(跳过 ${label}: 文件不存在)`);
    continue;
  }
  measure(label, file);
}
