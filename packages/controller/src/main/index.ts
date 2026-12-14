import { app, BrowserWindow, ipcMain, shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import {
  AURASUITE_VERSION,
  CONTROLLER_TO_PAYLOAD,
  PAYLOAD_TO_CONTROLLER,
  type FeatureManifest,
  type TargetStatus,
  type AuraConfig,
} from "@aurasuite/shared";
import {
  InProcessTransport,
  createBridgeHandlers,
  resolveAuraDir,
  type PayloadTransport,
} from "./bridge";

/**
 * AuraSuite 独立控制器主进程。
 *
 * 职责边界 (与注入载荷严格分离):
 *   - 控制器: 自己的 UI、配置读写入口、安装更新、目标进程守护
 *   - 载荷: 注入进希沃管家进程, 执行真正需要进程内上下文的钩子
 * 两者通过 CONTROLLER_TO_PAYLOAD 通道通信, P2 起实现实际桥接。
 */

const isDev = !app.isPackaged;

/** @type {BrowserWindow | null} */
let mainWindow: BrowserWindow | null = null;

/** 载荷通道 (P2 起替换为本地 socket) */
const transport: PayloadTransport = new InProcessTransport();

/** 目标状态探测 (P3 由安装引擎填充真实实现) */
function probeTargetStatus(): TargetStatus {
  return {
    running: false,
    injected: false,
    aikari: {
      installed: false,
      detached: false,
      connected: false,
      launched: false,
      status: "notInstalled",
      version: "unknown",
      authToken: "",
    },
  };
}

/**
 * 载入载荷的默认配置 (payload/src/aura/init/shared/default.json)。
 *
 * 构建期由 tools/copy-assets.js 把 payload 的 manifest 复制到
 * controller/dist/manifest/, 默认配置同理由 copy-assets 一并搬运。
 */
function loadDefaultConfig(): AuraConfig {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const raw = require("../payload-default.json");
    return raw as AuraConfig;
  } catch (err) {
    console.error("[AuraSuite] 载入默认配置失败:", err);
    return { rewrite: {}, networkRewrite: {}, ssa: { ux: {} }, auraSettings: {} } as AuraConfig;
  }
}

function registerIpc(): void {
  const handlers = createBridgeHandlers({
    transport,
    auraDir: resolveAuraDir(),
    version: AURASUITE_VERSION,
    defaultConfig: loadDefaultConfig(),
    getTargetStatus: probeTargetStatus,
  });

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (_event, payload: unknown) =>
      (handler as (arg?: unknown) => unknown)(payload)
    );
  }
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: "#00000000",
    autoHideMenuBar: true,
    title: `AuraSuite ${AURASUITE_VERSION}`,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.once("ready-to-show", () => win.show());

  // 外链一律交给系统浏览器, 不在应用内开窗
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  void win.loadFile(path.join(__dirname, "../renderer/index.html"));

  return win;
}

function bootstrap(): void {
  registerIpc();
  mainWindow = createMainWindow();

  // 冒烟模式: 渲染完成后截图并退出, 供 CI / 本地验证使用。
  if (process.env.AURASUITE_SMOKE_SHOT) {
    const target = process.env.AURASUITE_SMOKE_SHOT;
    mainWindow.webContents.once("did-finish-load", () => {
      setTimeout(() => {
        void mainWindow?.webContents
          .capturePage()
          .then((image) => {
            fs.writeFileSync(target, image.toPNG());
            console.log(`[smoke] screenshot saved: ${target}`);
            app.quit();
          })
          .catch((err: unknown) => {
            console.error("[smoke] screenshot failed:", err);
            app.quit();
          });
      }, 800);
    });
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
    }
  });
}

app.whenReady().then(bootstrap);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

export { CONTROLLER_TO_PAYLOAD, PAYLOAD_TO_CONTROLLER, isDev };
