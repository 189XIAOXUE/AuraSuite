// @ts-check

// 让管家自身日志保持明文 (官方预留开关, 写日志时实时检查, 注入后生效)
process.env.DISABLE_LOG_ENCRYPTION = "1";

if (!global.__HUGO_AURA__) {
  const __HUGO_AURA__ = {
    hookedWindows: new Map(),
    configInit: false,
    central: () => {},
    ipcInit: false,
    auraDir: "",
    plsStats: null,
    plsSettings: null,
    plsRules: null,
    uiHooks: new Map(),
    windowHooks: new Map(),
    version: require("./preload").__AURA_VERSION__,
  };
  global.__HUGO_AURA__ = __HUGO_AURA__;
}

if (!global.__HUGO_AURA_API__) {
  /**
   * Aikari 更新源。
   * 原有 API 域名自 2026-09 起已全部失效, 且暂无新的可用地址, 故暂时清空:
   * 版本查询会立即返回"更新服务不可用", 不再逐个域名等待连接超时。
   * 服务恢复后, 把可用域名填回 domains 即可复原更新能力。
   *
   * 原域名留档 (均已失效):
   *   https://api-aura-projekts.delta.ooo
   *   https://api-aura.asaka.site
   *   https://api.hugoaura.dpdns.org
   *   https://api-aura-projekts.minorice.moe
   *   https://api.aura.vim.moe
   */
  /** @type {import("../aura/types/shared/global").GlobalHugoAuraApiInfo} */
  const __HUGO_AURA_API__ = {
    domains: [],
    aikariUpdate: "/api/getAikariLatestVersion",
    auraUpdate: "/api/getAuraLatestVersion",
  };
  global.__HUGO_AURA_API__ = __HUGO_AURA_API__;
}

if (!global.__HUGO_AURA_CONFIG__) {
  global.__HUGO_AURA_CONFIG__ = {};
}

const path = require("path");
const os = require("os");

const MainProcessHooksManager = require("../aura/init/main/windowHooksManager");
const RendererHooksManager = require("../aura/init/rendererHook/uiHooksManager");
const EventBus = require("../aura/utils/eventBus");
const NetworkHook = require("../aura/init/rendererHook/networkHook");
const ConfigManager = require("../aura/init/shared/configManager");
const RegistryManager = require("../aura/init/shared/registryManager");
const { buildIpcMain } = require("../aura/init/main/ipcHandler");
const plsUtils = require("../aura/utils/pls");
const stringUtils = require("../aura/utils/string");

const { initLogger } = require("../aura/init/main/logger");
const { performance } = require("perf_hooks");

/**
 * 安全日志: 部分宿主环境 (测试 vm 沙箱) 的 console 桩只实现了部分方法,
 * 直接调用缺失的方法会抛二次异常, 把真正的错误掩盖掉。
 *
 * @param {"log" | "warn" | "error" | "debug" | "info"} level
 * @param {...any} args
 */
const safeLog = (level, ...args) => {
  try {
    const fn = console && typeof console[level] === "function" ? console[level] : null;
    if (fn) fn(...args);
  } catch {
    // 日志失败不应影响主流程
  }
};

const getUserDocumentsDirPath = () => {  const registryManager = new RegistryManager();
  const pathInfo = registryManager.readRegKeySync(
    '"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders"',
    "Personal",
    false,
    true,
    /REG_EXPAND_SZ\s+(.+)/
  );
  try {
    if (pathInfo.success && pathInfo.data) {
      const resolvedPath = pathInfo.data.replace(
        /%([^%]+)%/g,
        (match, varName) => {
          return process.env[varName] || match;
        }
      );

      if (stringUtils.checkIfNonAscii(resolvedPath)) {
        console.warn("[HugoAura / Init] Detected non-ASCII char in resolved user personal folder: ", resolvedPath);
        throw new Error("Non-ASCII char detected");
      }
      return resolvedPath;
    } else {
      throw new Error("Registry data failed to get");
    }
  } catch (err) {
    console.error(
      "[HugoAura / Init / Logger] Failed to get the path of documents dir, using default val. | Error: ", err
    );
    return path.join(os.homedir(), "Documents");
  }
};

/**
 *
 * @param {import("../aura/types/main/core").LauncherArgs} param0
 * @returns
 */
const launcher = ({ central, windowName, config }) => {
  // >>> Init STD <<< //
  process.stdout.isTTY = true;
  process.stderr.isTTY = true;

  // >>> Basic Config <<< //
  /** @type {Electron} */
  const electron = central(1);
  const app = electron.app;
  const { flushAll, installAuditShutdownHook } = require("../aura/mainProcess/hooks/auditWriter");
  installAuditShutdownHook(app);
  if (!global.__HUGO_AURA__.central) global.__HUGO_AURA__.central = central;

  global.reloadApp = async () => {
    await flushAll();
    app.relaunch();
    app.exit(0);
  };

  if (!global.__HUGO_AURA__.auraDir) {
    global.__HUGO_AURA__.auraDir = path.join(getUserDocumentsDirPath(), "HugoAura");
  }
  initLogger(windowName);

  console.debug(`[HugoAura / Debug] curWindowName: ${windowName}`);

  // >>> Init EventBus <<< //
  if (!global.__HUGO_AURA_EVENT_BUS__)
    global.__HUGO_AURA_EVENT_BUS__ = new EventBus();

  // >>> Init Config <<< //
  if (!global.__HUGO_AURA__.configInit) {
    const configManager = new ConfigManager();
    configManager.side = "main";
    configManager.migrateOldConfigFile();
    configManager.ensureConfigExists();
    global.__HUGO_AURA_CONFIG__ = configManager.loadConfig();
    global.__HUGO_AURA_CONFIG_MGR__ = configManager;
    global.__HUGO_AURA__.configInit = true;

    global.__HUGO_AURA_EVENT_BUS__.on("$aura.config.refreshConfig", () => {
      const config = configManager.loadConfig();
      if (!configManager.isConfigReadFailed) global.__HUGO_AURA_CONFIG__ = config;
    });

    const tickMs = 1000;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - tickMs;
      lastTick = now;
      if (lag >= tickMs) {
        console.warn(`[HugoAura / Diag] 主进程事件循环阻塞约 ${Math.round(lag)}ms`);
      }
    }, tickMs);
    timer.unref();
    console.log("[HugoAura / Loaded] Aura is loaded!");
  }
  const loadedConfig = global.__HUGO_AURA_CONFIG__;

  // >>> Init IPC Main <<< //
  if (!global.__HUGO_AURA__.ipcInit) {
    buildIpcMain(electron);
    global.__HUGO_AURA__.ipcInit = true;
  }

  // >>> Init Aura Hooks (guarded: 仅安装一次, 防止多窗口重入) <<< //
  if (!global.__HUGO_AURA__.auraHooksInstalled) {
    // 逐个隔离安装: 任一钩子(含模块加载)抛错都只跳过它自己,
    // 不能连带中断后面的钩子 (否则会出现"某个功能静默失效"且无迹可循)。
    const installHook = (name, modulePath) => {
      try {
        require(modulePath).hookFunc(central);
      } catch (err) {
        console.error(`[HugoAura / Hooks] Failed to install ${name} hook:`, err);
      }
    };

    installHook("DisableScreensaver", "../aura/mainProcess/hooks/disableScreensaver");
    installHook("DisableUpdate", "../aura/mainProcess/hooks/disableUpdate");
    installHook("CloudUpdateInterceptor", "../aura/mainProcess/hooks/cloudUpdateInterceptor");
    installHook("WsAuditTap", "../aura/mainProcess/hooks/wsAuditTap");
    installHook("HttpAuditTap", "../aura/mainProcess/hooks/httpAuditTap");
    installHook("ScreenPeekDetector", "../aura/mainProcess/hooks/screenPeekDetector");
    installHook("PowerOffInterceptor", "../aura/mainProcess/hooks/powerOffInterceptor");
    installHook("LockScreenInterceptor", "../aura/mainProcess/hooks/lockScreenInterceptor");
    installHook("DisableBuglyReport", "../aura/mainProcess/hooks/disableBuglyReport");
    installHook("BlockTelemetryUpload", "../aura/mainProcess/hooks/blockTelemetryUpload");
    installHook("HideCountdown", "../aura/mainProcess/hooks/hideCountdown");
    installHook("DeviceLinkNotify", "../aura/mainProcess/hooks/deviceLinkNotify");
    installHook("AutoOpenUsb", "../aura/mainProcess/hooks/autoOpenUsb");
    installHook("KeepPasswordUnlock", "../aura/mainProcess/hooks/keepPasswordUnlock");
    installHook("KeepLoginOnLock", "../aura/mainProcess/hooks/keepLoginOnLock");
    installHook("UnlockAudit", "../aura/mainProcess/hooks/unlockAudit");

    global.__HUGO_AURA__.auraHooksInstalled = true;
  }

  // >>> Init Controller Channel <<< //
  // 载荷反向连接独立控制器 (127.0.0.1), 让控制器能实时下发配置、
  // 读取状态。控制器未运行时静默失败并按退避重试, 不影响管家功能。
  //
  // 整个过程包在 try 里: 通道是附加能力, 任何失败都不能阻断管家启动。
  // 日志统一走 safeLog, 因为部分宿主环境 (测试 vm 沙箱) 的 console 桩
  // 未必提供全部方法, 直接 console.error 会抛二次异常。
  if (!global.__HUGO_AURA__.channelStarted) {
    global.__HUGO_AURA__.channelStarted = true;
    try {
      const channelModule = require("../aura/channel/handler");
      const manifestEngine = require("../aura/manifest");
      const { AikariForwarder } = require("../aura/aikari/forwarder");
      const { METHODS: AIKARI_METHODS } = require("../aura/aikari/methods");

      // Aikari 转发器 —— 控制器通过本地通道间接访问 Aikari
      const aikariForwarder = new AikariForwarder();
      global.__HUGO_AURA__.aikariForwarder = aikariForwarder;

      // 从注册表刷新 Aikari 连接参数 (端口 / 令牌 / 协议)
      try {
        const RegistryManagerClass = require("../aura/init/shared/registryManager");
        const registryManager = new RegistryManagerClass();
        aikariForwarder.refreshConnectionParams(registryManager);
      } catch (err) {
        safeLog("warn", "[HugoAura / Aikari] 读取注册表参数失败:", err);
      }

      // Aikari 响应归位 —— 渲染层收到 Aikari 的回复后经
      // "$aura.aikari.ws.broadcastMessageRecv" 送到主进程, 这里按 eventId
      // 匹配到对应的待决请求。
      try {
        const { ipcMain } = central(1);
        if (ipcMain && typeof ipcMain.on === "function") {
          ipcMain.on(
            "$aura.aikari.ws.broadcastMessageRecv",
            (_event, payload) => {
              try {
                aikariForwarder.handleResponse(payload);
              } catch (err) {
                safeLog("warn", "[HugoAura / Aikari] 响应归位失败:", err);
              }
            }
          );
        }
      } catch (err) {
        safeLog("warn", "[HugoAura / Aikari] 挂接响应监听失败:", err);
      }

      channelModule.startChannel({
        onEvent: (event, payload) => {
          safeLog("log", `[HugoAura / Channel] 控制器事件: ${event}`, payload);
        },
        methods: {
          [channelModule.METHODS.GET_CONFIG]: () => {
            const mgr = global.__HUGO_AURA_CONFIG_MGR__;
            return mgr ? mgr.loadConfig() : global.__HUGO_AURA_CONFIG__;
          },
          [channelModule.METHODS.SET_FEATURE]: (arg) => {
            if (!arg || typeof arg.id !== "string") {
              throw new Error("非法的功能参数");
            }
            const feature = manifestEngine.FEATURE_INDEX.get(arg.id);
            if (!feature) throw new Error(`未知功能: ${arg.id}`);
            if ((feature.source ?? "local") !== "local") {
              throw new Error("该功能由 Aikari 远程管理, 不能直接设置");
            }

            const mgr = global.__HUGO_AURA_CONFIG_MGR__;
            const config = mgr ? mgr.loadConfig() : global.__HUGO_AURA_CONFIG__;

            let value = arg.value;
            // 密码覆写: 管家校验逻辑是 md5(输入 + salt) === passwordWithSalt,
            // 入库前必须把控制台来的明文做同样散列 (与上游 UI 行为一致)。
            if (
              feature.path ===
              "rewrite.vendor/passwordValidation.customPassword.passwordWithSalt"
            ) {
              const crypto = require("node:crypto");
              const salt =
                config?.rewrite?.["vendor/passwordValidation"]?.customPassword
                  ?.salt ?? "aura";
              value = crypto
                .createHash("md5")
                .update(String(value) + salt)
                .digest("hex");
              safeLog(
                "log",
                "[HugoAura / Channel] 自定义密码已散列入库 (md5+salt)"
              );
            }
            manifestEngine.setByPath(config, feature.path, value);

            if (mgr) {
              mgr.writeConfig(config);
            } else {
              global.__HUGO_AURA_CONFIG__ = config;
            }
            safeLog("log", `[HugoAura / Channel] 控制器设置功能 ${arg.id} = ${arg.value}`);
            return true;
          },
          [channelModule.METHODS.GET_STATUS]: () => {
            const aikariStats = global.__HUGO_AURA__.aikariStats ?? {};
            return {
              running: true,
              injected: true,
              aikari: {
                installed: aikariStats.installed ?? false,
                detached: aikariStats.detached ?? false,
                connected: aikariStats.connected ?? false,
                launched: aikariStats.launched ?? false,
                status: aikariStats.status ?? "dead",
                version: aikariStats.version ?? "unknown",
                authToken: aikariStats.authToken ?? "",
              },
            };
          },
          [channelModule.METHODS.RELOAD_RENDERER]: () => {
            const electron = central(1);
            let count = 0;
            for (const win of electron.BrowserWindow.getAllWindows()) {
              try {
                win.webContents.reload();
                count += 1;
              } catch (err) {
                safeLog("warn", "[HugoAura / Channel] 重载窗口失败:", err);
              }
            }
            safeLog("log", `[HugoAura / Channel] 已重载 ${count} 个渲染进程`);
            return count;
          },
          [channelModule.METHODS.RESTART_APP]: () => {
            // 整管家应用重启 —— jsRewrite 规则 (密码覆写等) 是在启动阶段
            // 打进 webpack 模块的, 运行中改配置不生效, 必须重启进程。
            // 延迟退出: 先把本方法的响应写回控制器, 再 relaunch。
            safeLog("log", "[HugoAura / Channel] 收到管家重启请求 (配置生效)");
            setTimeout(() => {
              try {
                const electron = central(1);
                electron.app.relaunch();
                electron.app.exit(0);
              } catch (err) {
                safeLog("warn", "[HugoAura / Channel] 管家重启失败:", err);
              }
            }, 500);
            return true;
          },

          // ---------------------------------------------------- Aikari 转发
          [AIKARI_METHODS.FORWARD]: async (arg) => {
            if (!arg || typeof arg.method !== "string") {
              throw new Error("非法的 Aikari 请求");
            }
            return aikariForwarder.forward(
              arg.method,
              arg.data ?? {},
              arg.module ?? "aikari",
              10000,
              (request) => {
                // 经渲染层 WS 钩子发出 —— 控制器不直接连 Aikari
                const electron = central(1);
                const keepAlive = electron.BrowserWindow.getAllWindows().find(
                  (w) => w.webContents.getURL().includes("auraWsKeepAlive")
                );
                if (!keepAlive) {
                  throw new Error("Aikari 通道窗口未就绪");
                }
                keepAlive.webContents.send(
                  "$aura.aikari.ws.post.onReqSendMsg",
                  request
                );
              }
            );
          },

          [AIKARI_METHODS.STATUS]: () => {
            const stats = global.__HUGO_AURA__.aikariStats ?? {};
            return {
              installed: stats.installed ?? false,
              detached: stats.detached ?? false,
              connected: stats.connected ?? false,
              launched: stats.launched ?? false,
              status: stats.status ?? "dead",
              version: stats.version ?? "unknown",
              authToken: stats.authToken ?? "",
              endpoint: aikariForwarder.endpoint,
            };
          },

          [AIKARI_METHODS.LIFECYCLE]: async (arg) => {
            const action = arg && arg.target;
            if (!action) throw new Error("缺少生命周期操作");
            safeLog("log", `[HugoAura / Aikari] 生命周期操作: ${action}`);
            // 具体的服务启停由 Aikari 自身的 IPC 处理器完成
            const electron = central(1);
            const assistant = electron.BrowserWindow.getAllWindows().find(
              (w) => w.webContents.getURL().includes("assistant")
            );
            if (!assistant) throw new Error("管家助手窗口未就绪");
            assistant.webContents.send(
              "$aura.aikari.aikariLifecycleControl",
              { target: action }
            );
            return { success: true, result: true };
          },

          [AIKARI_METHODS.LIFECYCLE_QUERY]: async (arg) => {
            const target = arg && arg.target;
            if (!target) throw new Error("缺少查询目标");
            const electron = central(1);
            const assistant = electron.BrowserWindow.getAllWindows().find(
              (w) => w.webContents.getURL().includes("assistant")
            );
            if (!assistant) throw new Error("管家助手窗口未就绪");
            return new Promise((resolve, reject) => {
              // 不 unref: 在途查询必须让进程保持存活
              const timer = setTimeout(() => {
                reject(new Error(`Aikari 生命周期查询超时: ${target}`));
              }, 5000);
              assistant.webContents.once(
                "$aura.aikari.aikariLifecycleQueryResult",
                (_e, result) => {
                  clearTimeout(timer);
                  resolve(result);
                }
              );
              assistant.webContents.send(
                "$aura.aikari.aikariLifecycleQuery",
                { target }
              );
            });
          },
        },
      });
    } catch (err) {
      safeLog("error", "[HugoAura / Channel] 通道启动失败:", err);
    }
  }

  // >>> Init Main Process Hooks <<< //
  const mainProcessHooksManager = new MainProcessHooksManager();

  mainProcessHooksManager.loadHooks();

  // >>> Init Renderer Process Hooks <<< //
  const uiHooksManager = new RendererHooksManager();

  const uiHooks = uiHooksManager.loadHooks();

  // >>> Activate DevTools <<< //
  if (loadedConfig.devTools && !config.canOpenDevTool) {
    config.canOpenDevTool = true;
  }

  // 管家 4010+ 的快捷键模块在加载时就固化了 canOpenDevTool=false,
  // 导致其自身的 DevTools 快捷键永远不会注册; 由 Aura 自行注册快捷键兜底。
  // 注意: globalShortcut.register 在注册失败 (被其它程序占用) 时只返回 false
  // 而不抛异常, 因此必须用 isRegistered 逐个复核, 否则会误判为注册成功。
  if (loadedConfig.devTools && !global.__HUGO_AURA__.devToolsShortcutRegistered) {
    // 只注册 Ctrl+Shift+I: F12 与大量软件 (IDE / 截图 / 录屏 / 浏览器等) 冲突,
    // 常被占用导致注册失败, 反而让用户误以为功能不可用。
    const devToolsShortcuts = ["CommandOrControl+Shift+I"];
    try {
      const { globalShortcut } = electron;
      const openAllDevTools = () => {
        for (const win of electron.BrowserWindow.getAllWindows()) {
          try {
            win.webContents.openDevTools({ mode: "detach" });
          } catch (err) {
            console.warn("[HugoAura / Hook] Failed to open devtools for window:", err);
          }
        }
      };

      const okShortcuts = [];
      const failedShortcuts = [];
      for (const accelerator of devToolsShortcuts) {
        try {
          globalShortcut.register(accelerator, openAllDevTools);
        } catch (err) {
          console.warn(`[HugoAura / Hook] DevTools shortcut ${accelerator} threw:`, err);
        }
        if (globalShortcut.isRegistered(accelerator)) {
          okShortcuts.push(accelerator);
        } else {
          failedShortcuts.push(accelerator);
        }
      }

      // 只要有一个键注上就算安装完成, 避免每次配置刷新都重复尝试
      global.__HUGO_AURA__.devToolsShortcutRegistered = okShortcuts.length > 0;
      if (okShortcuts.length > 0) {
        console.log(`[HugoAura / Hook] DevTools shortcuts registered: ${okShortcuts.join(" / ")}`);
      }
      if (failedShortcuts.length > 0) {
        console.warn(
          `[HugoAura / Hook] DevTools shortcuts NOT registered (占用或冲突): ${failedShortcuts.join(" / ")}`
        );
      }
      if (okShortcuts.length === 0) {
        console.error("[HugoAura / Hook] No DevTools shortcut available, please use Chrome remote debugging.");
      }
    } catch (err) {
      console.error("[HugoAura / Hook] Failed to register devtools shortcuts:", err);
    }
  }

  // >>> Create WebSocket KeepAlive Window <<< //
  if (!global.__HUGO_AURA__.hookedWindows?.has("auraWsKeepAlive")) {
    const wsKaWin = plsUtils.createWsWindow(electron);
    if (wsKaWin) {
      // @ts-expect-error
      global.__HUGO_AURA__.hookedWindows.set("auraWsKeepAlive", wsKaWin);
    }
  }

  // >>> Listeners <<< //

  /**
   *
   * @param {any} _event
   * @param {import("electron").BrowserWindow} browserWindow
   */
  const browserWindowCreatedListener = (_event, browserWindow) => {
    browserWindow.on("unresponsive", () => {
      console.warn(`[HugoAura / Diag] 窗口无响应: ${windowName} (#${browserWindow.id})`);
    });
    browserWindow.on("responsive", () => {
      console.info(`[HugoAura / Diag] 窗口恢复响应: ${windowName} (#${browserWindow.id})`);
    });
    mainProcessHooksManager.initHookForWindow(
      windowName,
      central,
      app,
      browserWindow
    );
  };

  /**
   *
   * @param {any} _event
   * @param {import("electron").WebContents} webContents
   */
  const webContentsCreatedListener = (_event, webContents) => {
    const hookConfig = uiHooks.get(windowName.split("_")[0]);

    const initNetworkHook = () => {
      const networkHook = new NetworkHook();
      networkHook.installHook(webContents.session, loadedConfig);

      console.debug(
        `[HugoAura / Init / Done / NetworkHook] Network Hook for ${windowName} installed.`
      );
    };

    initNetworkHook();

    if (hookConfig) {
      uiHooksManager.handleWindowHook(webContents, hookConfig, windowName);
    } else {
      console.log(
        `[HugoAura / Init / RDH] Window ${windowName} has no corresponding ui hooks, ignoring...`
      );
    }
  };

  app.once("browser-window-created", browserWindowCreatedListener);
  app.once("web-contents-created", webContentsCreatedListener);

  return () => {
    app.removeListener("browser-window-created", browserWindowCreatedListener);
    app.removeListener("web-contents-created", webContentsCreatedListener);
  };
};

module.exports = launcher;
