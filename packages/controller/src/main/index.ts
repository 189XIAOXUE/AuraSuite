import { app, BrowserWindow, ipcMain, shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import {
  AURASUITE_VERSION,
  CONTROLLER_TO_PAYLOAD,
  CONTROLLER_INSTALL,
  CONTROLLER_AIKARI,
  CONTROLLER_UPDATE,
  PAYLOAD_TO_CONTROLLER,
  type TargetStatus,
  type AuraConfig,
} from "@aurasuite/shared";
import {
  createBridgeHandlers,
  resolveAuraDir,
  PAYLOAD_EVENTS,
  PAYLOAD_METHODS,
} from "./bridge";
import { ControllerChannel } from "./channel";
import {
  InstallManager,
  createInstallHandlers,
  resolvePayloadDir,
} from "./installer";
import { AikariManager, createAikariHandlers } from "./aikari";
import { UpdateManager } from "./updater";

/**
 * AuraSuite 独立控制器主进程。
 *
 * 职责边界 (与注入载荷严格分离):
 *   - 控制器: 自己的 UI、配置读写入口、安装更新、目标进程守护
 *   - 载荷: 注入进希沃管家进程, 执行真正需要进程内上下文的钩子
 *
 * 两者通过本地 socket 反向连接通信: 控制器监听 127.0.0.1 端口,
 * 载荷启动时主动连入并注册。
 */

const isDev = !app.isPackaged;

/** @type {BrowserWindow | null} */
let mainWindow: BrowserWindow | null = null;

/** 通道服务端 */
let channel: ControllerChannel | null = null;

/**
 * 载入载荷的默认配置 (payload/src/aura/init/shared/default.json)。
 *
 * 构建期由 tools/copy-assets.js 把 payload 的 manifest 与默认配置复制到
 * controller/dist/ 下。打包后 main 与 preload 都在 app.asar 内, 相对路径
 * 统一以 controller/dist 为基准, 故用 process.resourcesPath 兜底 (打包后
 * payload-default.json 位于 resources/ 下, 由 electron-builder 的
 * extraResources 携带)。
 */
function loadDefaultConfig(): AuraConfig {
  const candidates = [
    path.join(__dirname, "..", "payload-default.json"),
    path.join(process.resourcesPath ?? "", "payload-default.json"),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      return JSON.parse(fs.readFileSync(file, "utf8")) as AuraConfig;
    } catch {
      // 继续尝试下一个候选
    }
  }
  console.error("[AuraSuite] 载入默认配置失败, 使用空配置");
  return {
    rewrite: {},
    networkRewrite: {},
    ssa: { ux: {} },
    auraSettings: {},
    devTools: false,
  } as AuraConfig;
}

/** 目标状态探测: 载荷在线时向它索取真实状态 */
async function probeTargetStatus(): Promise<TargetStatus> {
  const base: TargetStatus = {
    running: false,
    injected: channel?.hasPayload ?? false,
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

  if (!channel?.hasPayload) return base;

  try {
    const remote = (await channel.request(PAYLOAD_METHODS.GET_STATUS)) as
      | Partial<TargetStatus>
      | undefined;
    return { ...base, ...(remote ?? {}), injected: true };
  } catch {
    return base;
  }
}

function registerIpc(): void {
  // 安装管理 (bridge 的 targetProbe 需要引用它, 故先创建)
  const installManager = new InstallManager({
    payloadDir: resolvePayloadDir(),
    onProgress: (p) => {
      mainWindow?.webContents.send(CONTROLLER_INSTALL.PROGRESS, p);
    },
  });

  const handlers = createBridgeHandlers({
    channel,
    auraDir: resolveAuraDir(),
    version: AURASUITE_VERSION,
    defaultConfig: loadDefaultConfig(),
    targetProbe: async () => {
      const st = await installManager.status();
      return {
        targetRunning: st.targetRunning,
        payloadPresent: st.payloadPresent,
      };
    },
    restartTargetProcess: async () => installManager.restartTarget(),
  });

  for (const [channelName, handler] of Object.entries(handlers)) {
    ipcMain.handle(channelName, async (_event, payload: unknown) =>
      (handler as (arg?: unknown) => unknown)(payload)
    );
  }

  const installHandlers = createInstallHandlers(installManager);
  for (const [channelName, handler] of Object.entries(installHandlers)) {
    ipcMain.handle(channelName, async (_event, payload: unknown) =>
      (handler as (arg?: unknown) => unknown)(payload)
    );
  }

  // Aikari 管理 —— 通过通道间接访问载荷侧的 Aikari 转发器
  const aikariManager = new AikariManager(channel);
  const aikariHandlers = createAikariHandlers({ manager: aikariManager });
  for (const [channelName, handler] of Object.entries(aikariHandlers)) {
    ipcMain.handle(channelName, async (_event, payload: unknown) =>
      (handler as (arg?: unknown) => unknown)(payload)
    );
  }

  // 自动更新 —— 窗口在 registerIpc 之后才创建, 故用 getter 延迟取
  const updater = new UpdateManager(() => mainWindow);
  ipcMain.handle(CONTROLLER_UPDATE.STATUS, async () => updater.getStatus());
  ipcMain.handle(CONTROLLER_UPDATE.CHECK, async () => updater.check());
}

function createMainWindow(): BrowserWindow {
  // 打包后 main/preload/renderer 同在 app.asar 内, 相对路径一致:
  //   main/index.cjs → ../preload/index.cjs, ../renderer/index.html
  const preloadPath = path.join(__dirname, "..", "preload", "index.cjs");
  const rendererPath = path.join(__dirname, "..", "renderer", "index.html");

  const win = new BrowserWindow({
    width: 920,
    height: 620,
    minWidth: 780,
    minHeight: 540,
    show: false,
    backgroundColor: "#00000000",
    autoHideMenuBar: true,
    title: `AuraSuite ${AURASUITE_VERSION}`,
    webPreferences: {
      preload: preloadPath,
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

  void win.loadFile(rendererPath);

  return win;
}

/** 启动通道服务端 */
async function startChannel(): Promise<void> {
  const c = new ControllerChannel({
    port: Number(process.env.AURASUITE_PORT ?? 22987),
    onPayloadConnected: (info) => {
      console.log(
        `[AuraSuite / Channel] 载荷已连入 (pid=${info.pid}, v${info.version})`
      );
      mainWindow?.webContents.send(PAYLOAD_TO_CONTROLLER.STATUS_CHANGED, {
        connected: true,
        pid: info.pid,
        version: info.version,
      });
    },
    onPayloadDisconnected: (info) => {
      console.log(`[AuraSuite / Channel] 载荷已断开 (pid=${info.pid})`);
      mainWindow?.webContents.send(PAYLOAD_TO_CONTROLLER.STATUS_CHANGED, {
        connected: false,
        pid: info.pid,
      });
    },
  });

  // 载荷事件转发到渲染层
  c.subscribe(PAYLOAD_EVENTS.CONFIG_CHANGED, (payload) => {
    mainWindow?.webContents.send(PAYLOAD_TO_CONTROLLER.CONFIG_CHANGED, payload);
  });
  c.subscribe(PAYLOAD_EVENTS.AUDIT_APPENDED, (payload) => {
    mainWindow?.webContents.send(PAYLOAD_TO_CONTROLLER.AUDIT_APPENDED, payload);
  });
  c.subscribe(PAYLOAD_EVENTS.STATUS_CHANGED, (payload) => {
    mainWindow?.webContents.send(PAYLOAD_TO_CONTROLLER.STATUS_CHANGED, payload);
  });

  await c.listen();
  channel = c;
  console.log(`[AuraSuite / Channel] 监听 ${c.host}:${c.port}`);
}

function bootstrap(): void {
  void startChannel()
    .catch((err: unknown) => {
      console.error("[AuraSuite / Channel] 启动失败:", err);
    })
    .finally(() => {
      registerIpc();
      mainWindow = createMainWindow();

      // 冒烟模式: 渲染完成后截图并退出, 供 CI / 本地验证使用。
      if (process.env.AURASUITE_SMOKE_SHOT) {
        const target = process.env.AURASUITE_SMOKE_SHOT;
        // AURASUITE_SMOKE_NAV = 先点击侧边栏中含此文本的按钮, 再截图。
        // 用于验证特定页面的渲染 (如"安装管理")。
        const nav = process.env.AURASUITE_SMOKE_NAV;
        mainWindow.webContents.once("did-finish-load", () => {
          setTimeout(() => {
            const doCapture = (): void => {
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
            };

            if (!nav) {
              doCapture();
              return;
            }

            void mainWindow?.webContents
              .executeJavaScript(
                `(() => {
                   const btns = Array.from(document.querySelectorAll("#sidebar button"));
                   const t = btns.find((b) => b.textContent.includes(${JSON.stringify(
                     nav
                   )}));
                   if (t) { t.click(); return "clicked"; }
                   return "not-found:" + btns.map((b) => b.textContent).join("|");
                 })()`
              )
              .then((result) => {
                console.log(`[smoke] nav(${nav}): ${result}`);
                setTimeout(doCapture, 900);
              })
              .catch((err: unknown) => {
                console.error("[smoke] nav failed:", err);
                doCapture();
              });
          }, 800);
        });
      }

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          mainWindow = createMainWindow();
        }
      });
    });
}

app.whenReady().then(bootstrap);

app.on("window-all-closed", () => {
  void channel?.close();
  if (process.platform !== "darwin") app.quit();
});

export { CONTROLLER_TO_PAYLOAD, PAYLOAD_TO_CONTROLLER, isDev };
