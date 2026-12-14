# AuraSuite

希沃管家增强控制台 —— 把 HugoAura Enhanced 的三块拼装体（注入载荷 / Python 安装器 /
Aikari 中转）整合为一个可独立分发的单体软件。

## 架构

```
AuraSuite/
├─ packages/
│  ├─ shared/     共享类型与 IPC 契约 (TS)
│  ├─ payload/    注入载荷 —— 跑在希沃管家 Electron 进程内 (JS)
│  ├─ controller/ 独立控制器 —— 自有主进程 + 控制台窗口 (TS + Electron)
│  └─ (manifest) 功能清单引擎, 单一事实来源
└─ tools/
   ├─ installer/  安装更新引擎 —— asar patch / 目标探测 (TS)
   ├─ copy-assets.js    构建期静态资源搬运
   └─ smoke-controller.js  控制器冒烟测试 (启动 + 截图)
```

### 控制器与载荷的分工

| | 控制器 (controller) | 载荷 (payload) |
|---|---|---|
| 进程 | 独立 Electron 应用 | 注入进希沃管家进程 |
| 职责 | UI、配置读写、安装更新、目标守护 | 需要进程内上下文的钩子与 JS 改写 |
| 技术栈 | TypeScript | JavaScript (保持上游运行时兼容) |

载荷侧功能全部收敛到 `packages/payload/src/aura/manifest/` 的声明式清单，
控制器与管家内 UI 共用同一份定义，杜绝"改了 A 忘了 B"。

## 开发

```bash
npm install                 # 安装依赖
npm run build               # 编译 TS + 搬运静态资源
npm test                    # 全量测试 (payload + installer)
npm run start               # 启动控制器
npm run typecheck:payload   # 载荷侧独立类型巡检 (上游 JS 有既有类型松散)
```

### 环境变量注意

本仓库开发时若从 Electron 应用（如 WorkBuddy）内部启动，环境里会带
`ELECTRON_RUN_AS_NODE=1`，该变量会让 `electron.exe` 以纯 Node 模式运行
（无 `app` / `BrowserWindow`，且内置 `electron` 模块被 npm 包顶掉）。
`tools/smoke-controller.js` 已显式清除该变量；手动启动时同样需要：

```bash
env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe packages/controller
```

## 许可证

GPL-3.0-or-later。见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。

本项目是 HugoAura (原作者 Minoricew) 的二次开发作品，衍生自
[HugoAura-CE/Main-Enhanced](https://github.com/HugoAura-CE/Main-Enhanced)，
上游版权声明完整保留。以二进制形式分发时须同时提供对应源代码。
