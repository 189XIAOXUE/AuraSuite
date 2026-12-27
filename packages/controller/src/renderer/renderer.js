/**
 * 控制台渲染层。
 *
 * 目前实现:
 *   - 显示版本
 *   - 探测目标状态
 *   - 渲染功能清单 (按分类分组, 开关可点, 依赖不满足时禁用)
 *   - 切换开关时写回配置
 *
 * 注意: 本文件是纯 JS (以 <script> 标签直接注入渲染上下文, 不经 bundler),
 * 类型声明放在 renderer.d.ts。
 */

const api = window.aurasuite;

const $ = (id) => document.getElementById(id);

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// 目标状态
// ---------------------------------------------------------------------------

/** 探测防重入守卫 —— tasklist/通道慢时 5s 定时器会叠层, 反而拖慢响应 */
let probingTarget = false;

async function probeTarget() {
  if (probingTarget) return;
  probingTarget = true;
  try {
    const status = await api.getTargetStatus();
    const online = Boolean(status.injected);
    const parts = [
      status.running ? "希沃管家运行中" : "希沃管家未运行",
      online ? "注入已生效" : "未注入",
      "Aikari: " + status.aikari.status,
    ];
    setText("target-status", parts.join(" · "));
    const targetEl = document.getElementById("target-status");
    if (targetEl) {
      targetEl.classList.toggle("online", online);
      targetEl.classList.toggle("offline", !online);
    }

    // 载荷在线状态变化时重渲染 —— 开关只在线上才允许操作
    if (online !== targetOnline) {
      targetOnline = online;
      if (activeCategory && activeCategory !== INSTALL_CATEGORY) {
        renderContent();
      }
    }
  } catch (err) {
    setText("target-status", "状态探测失败: " + (err && err.message));
    const targetEl = document.getElementById("target-status");
    if (targetEl) targetEl.classList.remove("online", "offline");
  } finally {
    probingTarget = false;
  }
}

// ---------------------------------------------------------------------------
// 功能清单
// ---------------------------------------------------------------------------

/** 特殊分类 id —— 安装管理不属于 manifest 的功能分类 */
const INSTALL_CATEGORY = "__install__";
/** 特殊分类 id —— 关于页 (作者信息), 不属于 manifest */
const ABOUT_CATEGORY = "__about__";
/**
 * manifest 里已有的 Aikari 分类 id。
 *
 * 注意: 不要另造 "__aikari__" —— manifest 已经有一个叫"Aikari 中转"的分类,
 * 造同名会造成侧边栏出现两个"Aikari 中转", 且点开渲染的是 manifest 内容
 * 而不是我们的服务控制面板。
 */
const AIKARI_CATEGORY = "aikari";

/** @type {{categories: any[], features: any[]}} */
let manifest = { categories: [], features: [] };
let activeCategory = "";
let installState = null;
/** 载荷是否在线 (反向通道已连入) —— false 时所有开关禁用 */
let targetOnline = false;
/** 是否以管理员身份运行 (null = 尚未探测) */
let isAdmin = null;
/** Aikari 状态 */
let aikariState = null;
/** hosts 注入状态 */
let hostsState = null;
/** 更新状态 */
let updateState = null;

/**
 * 保存成功后, 若 manifest 标记该功能需要重启 (restart: true, 如密码覆写),
 * 自动整管家重启 —— jsRewrite 规则在启动阶段打进 webpack 模块,
 * 运行中改配置对已运行进程无效, 重启后才生效。
 */
async function autoRestartIfNeeded(feature) {
  if (!feature || !feature.restart || !targetOnline) return;
  setText(
    "status-text",
    "已保存: " + feature.name + " —— 正在重启希沃管家使配置生效…"
  );
  try {
    const res = await api.restartTarget();
    if (res && res.ok) {
      const label =
        res.mode === "app"
          ? "整进程"
          : res.mode === "process"
            ? "进程级 (清杀+拉起)"
            : "仅界面";
      setText(
        "status-text",
        "希沃管家重启中 (" + label + ") —— 稍候自动恢复连接"
      );
    } else {
      setText(
        "status-text",
        "已保存: " + feature.name + " (管家重启失败 —— 请手动重启管家后生效)"
      );
    }
  } catch (err) {
    setText(
      "status-text",
      "已保存: " + feature.name + " (管家重启失败: " + (err && err.message) + ")"
    );
  }
}

function renderSidebar() {  const sidebar = $("sidebar");
  if (!sidebar) return;
  sidebar.textContent = "";

  const label = el("div", "sidebar-label", "控制");
  sidebar.appendChild(label);

  for (const cat of manifest.categories) {
    const btn = el("button", "", cat.name);
    btn.setAttribute("aria-current", String(cat.id === activeCategory));
    btn.addEventListener("click", () => {
      activeCategory = cat.id;
      renderSidebar();
      renderContent();
    });
    sidebar.appendChild(btn);
  }

  // 安装管理固定在末尾
  const sep = el("div", "sidebar-sep");
  sidebar.appendChild(sep);
  const installBtn = el("button", "", "安装管理");
  installBtn.setAttribute("aria-current", String(activeCategory === INSTALL_CATEGORY));
  installBtn.addEventListener("click", () => {
    activeCategory = INSTALL_CATEGORY;
    renderSidebar();
    renderContent();
  });
  sidebar.appendChild(installBtn);

  // 关于 (作者信息) 固定在最后
  const aboutBtn = el("button", "", "关于");
  aboutBtn.setAttribute("aria-current", String(activeCategory === ABOUT_CATEGORY));
  aboutBtn.addEventListener("click", () => {
    activeCategory = ABOUT_CATEGORY;
    renderSidebar();
    renderContent();
  });
  sidebar.appendChild(aboutBtn);
}

function renderFeatureRow(feature) {
  const row = el("div", "feature");
  if (!feature.state.enabled) row.classList.add("disabled");

  const info = el("div", "feature-info");
  info.appendChild(el("div", "feature-name", feature.name));
  info.appendChild(el("div", "feature-desc", feature.description));
  if (feature.state.missingRequires.length > 0) {
    info.appendChild(
      el(
        "div",
        "feature-desc",
        "需要先开启: " + feature.state.missingRequires.join(", ")
      )
    );
  }
  if (feature.state.missing) {
    info.appendChild(el("div", "feature-desc", "配置中缺失该项, 正在使用默认值"));
  }
  if (!targetOnline) {
    info.appendChild(
      el(
        "div",
        "feature-desc warn",
        "载荷未连入 —— 请先安装并启动希沃管家, 载荷上线后才能开关功能"
      )
    );
  }
  row.appendChild(info);

  // 只有载荷完全在线时开关才可用 —— 离线时写入配置也不会生效
  const disabled = !feature.state.enabled || !targetOnline;

  if (feature.type === "switch") {
    const wrap = el("label", "switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(feature.state.value);
    input.disabled = disabled;
    input.addEventListener("change", async () => {
      const ok = await api.setFeature(feature.id, input.checked);
      if (!ok) {
        input.checked = !input.checked;
        setText("status-text", "保存失败: " + feature.name);
        return;
      }
      setText("status-text", "已保存: " + feature.name);
      await reloadManifest();
      await autoRestartIfNeeded(feature);
    });
    wrap.appendChild(input);
    wrap.appendChild(el("span"));
    row.appendChild(wrap);
  } else if (feature.type === "radio") {
    // 单选组 —— 渲染 manifest 声明的 templates / templateLabels,
    // 而不是把原始值 (customPassword) 直接甩给用户看。
    const group = el("div", "radio-group");
    const templates = feature.templates || [];
    const labels = feature.templateLabels || templates;
    const current = String(feature.state.value);

    templates.forEach((option, idx) => {
      const label = el("label", "radio-item");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `radio-${feature.id}`;
      input.value = option;
      input.checked = current === option;
      input.disabled = disabled;
      input.addEventListener("change", async () => {
        if (!input.checked) return;
        const ok = await api.setFeatureValue(feature.id, option);
        if (!ok) {
          input.checked = false;
          setText("status-text", "保存失败: " + feature.name);
          return;
        }
        setText("status-text", "已保存: " + feature.name);
        await reloadManifest();
        await autoRestartIfNeeded(feature);
      });
      label.appendChild(input);
      label.appendChild(el("span", "", labels[idx] ?? option));
      group.appendChild(label);
    });

    row.appendChild(group);
  } else if (feature.type === "input") {
    // 文本输入 —— 可编辑, 失焦或回车时保存
    const wrap = el("div", "input-wrap");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "text-input";
    input.value = String(feature.state.value ?? "");
    input.disabled = disabled;
    input.placeholder = feature.placeholder || "";

    const save = async () => {
      const ok = await api.setFeatureValue(feature.id, input.value);
      if (!ok) {
        setText("status-text", "保存失败: " + feature.name);
        return;
      }
      setText("status-text", "已保存: " + feature.name);
      await autoRestartIfNeeded(feature);
    };
    input.addEventListener("change", save);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      }
    });

    wrap.appendChild(input);
    row.appendChild(wrap);
  } else {
    row.appendChild(el("div", "feature-value", String(feature.state.value)));
  }

  return row;
}

function renderContent() {
  const content = $("content");
  if (!content) return;
  content.textContent = "";

  if (activeCategory === INSTALL_CATEGORY) {
    renderInstallPanel(content);
    return;
  }

  if (activeCategory === ABOUT_CATEGORY) {
    renderAboutPanel(content);
    return;
  }

  const cat = manifest.categories.find((c) => c.id === activeCategory);
  if (!cat) {
    content.appendChild(el("p", "placeholder", "选择一个分类查看功能开关"));
    return;
  }

  content.appendChild(el("h2", "", cat.name));

  for (const feature of cat.features) {
    content.appendChild(renderFeatureRow(feature));
  }

  // Aikari 分类下追加服务控制与 hosts 管理面板
  if (activeCategory === AIKARI_CATEGORY) {
    renderAikariPanel(content);
  }
}

// ---------------------------------------------------------------------------
// 安装管理
// ---------------------------------------------------------------------------

function renderInstallPanel(content) {
  content.appendChild(el("h2", "", "安装管理"));

  const st = installState;
  if (!st) {
    content.appendChild(el("p", "placeholder", "正在探测希沃管家…"));
    return;
  }

  const card = el("div", "feature");
  const info = el("div", "feature-info");
  info.appendChild(
    el(
      "div",
      "feature-name",
      st.targetFound ? "已找到希沃管家" : "未找到希沃管家"
    )
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      st.targetFound
        ? "安装目录: " + st.targetPath
        : "请确认已安装希沃管家, 或检查安装路径是否正确"
    )
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      "注入状态: " +
        (st.installed ? "已注入" : "未注入") +
        " · 原版备份: " +
        (st.hasBackup ? "存在" : "无") +
        " · 管家进程: " +
        (st.targetRunning ? "运行中" : "未运行")
    )
  );
  card.appendChild(info);
  content.appendChild(card);

  // 进度条
  const progressBox = el("div", "progress-box");
  progressBox.id = "install-progress";
  progressBox.style.display = "none";
  const bar = el("div", "progress-bar");
  const fill = el("div", "progress-fill");
  fill.id = "progress-fill";
  bar.appendChild(fill);
  progressBox.appendChild(bar);
  const stepText = el("div", "feature-desc", "");
  stepText.id = "progress-step";
  progressBox.appendChild(stepText);
  content.appendChild(progressBox);

  // 操作按钮
  const actions = el("div", "actions");

  const installBtn = el(
    "button",
    "primary",
    st.installed ? "重新安装" : "安装到希沃管家"
  );
  installBtn.disabled = !st.targetFound;
  installBtn.addEventListener("click", () => runInstall(installBtn));
  actions.appendChild(installBtn);

  const uninstallBtn = el("button", "", "卸载 (还原原版)");
  uninstallBtn.disabled = !st.targetFound || !st.hasBackup;
  uninstallBtn.addEventListener("click", () => runUninstall(uninstallBtn));
  actions.appendChild(uninstallBtn);

  const refreshBtn = el("button", "", "刷新状态");
  refreshBtn.addEventListener("click", () => refreshInstallState());
  actions.appendChild(refreshBtn);

  content.appendChild(actions);

  // 权限提示 —— 停止希沃管家服务需要管理员权限
  if (isAdmin === false) {
    const warn = el("div", "warn-box");
    warn.appendChild(
      el(
        "div",
        "warn-title",
        "当前不是管理员身份 —— 安装必然失败"
      )
    );
    warn.appendChild(
      el(
        "div",
        "feature-desc",
        "希沃管家以 Windows 服务运行, 停止它需要管理员权限。请点右侧按钮以管理员身份重启 AuraSuite。"
      )
    );
    const elevateBtn = el("button", "primary", "以管理员身份重启");
    elevateBtn.addEventListener("click", () => runElevate(elevateBtn));
    warn.appendChild(elevateBtn);
    content.appendChild(warn);
  }

  renderUpdatePanel(content);
}

// ---------------------------------------------------------------------------
// 自动更新面板
// ---------------------------------------------------------------------------

function renderUpdatePanel(content) {
  const st = updateState;
  const card = el("div", "feature");
  const info = el("div", "feature-info");
  info.appendChild(el("div", "feature-name", "版本与更新"));

  if (!st) {
    info.appendChild(el("div", "feature-desc", "正在读取更新状态…"));
  } else {
    const lc = st.lastCheck;
    let line = "当前版本: " + st.currentVersion;
    if (lc) {
      if (lc.event === "available") {
        line += " → 可更新到 " + lc.version;
      } else if (lc.event === "progress") {
        line += " → 下载中 " + lc.percent + "%";
      } else if (lc.event === "downloaded") {
        line += " → 已下载 " + lc.version + ", 重启后生效";
      } else if (lc.event === "not-available") {
        line += " (已是最新)";
      } else if (lc.event === "error") {
        line += " (检查失败: " + (lc.error || "未知") + ")";
      }
    }
    info.appendChild(el("div", "feature-desc", line));
    info.appendChild(el("div", "feature-desc", "更新源: " + st.feedUrl));
    if (st.dev) {
      info.appendChild(
        el("div", "feature-desc", "开发态不检查更新 (打包后生效)")
      );
    }
  }
  card.appendChild(info);

  // 下载进度条 —— 仅在下载中/已就绪时显示
  const lc = st && st.lastCheck;
  if (
    lc &&
    (lc.event === "progress" || lc.event === "downloaded")
  ) {
    const box = el("div", "progress-box update-progress");
    box.style.display = "";
    const bar = el("div", "progress-bar");
    const fill = el("div", "progress-fill");
    fill.style.width =
      lc.event === "downloaded" ? "100%" : Math.min(100, Math.max(0, lc.percent || 0)) + "%";
    bar.appendChild(fill);
    box.appendChild(bar);
    const step = el("div", "progress-step");
    step.textContent =
      lc.event === "downloaded"
        ? "已下载 " + (lc.version || "") + " —— 重启应用后自动安装"
        : "正在下载更新 " + (lc.percent || 0) + "%";
    box.appendChild(step);
    card.appendChild(box);
  }

  const actions = el("div", "actions");
  const checkBtn = el("button", "", "检查更新");
  checkBtn.disabled = !st || st.dev || !st.enabled;
  checkBtn.addEventListener("click", () => runUpdateCheck(checkBtn));
  actions.appendChild(checkBtn);
  card.appendChild(actions);

  content.appendChild(card);

  // 作者简介 (安装页底部)
  content.appendChild(renderAuthorCard());
}

/**
 * 作者信息卡片 —— 关于页与安装页共用。
 */
function renderAuthorCard() {
  const card = el("div", "feature about-card");
  const info = el("div", "feature-info");
  info.appendChild(el("div", "feature-name", "作者简介"));
  info.appendChild(
    el("div", "feature-desc", "AuraSuite · Author by 小林")
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      "AuraSuite 控制台与载荷的全部功能均通过本控制台下发控制, 管家界面不保留任何第三方入口。"
    )
  );
  const link = document.createElement("a");
  link.href = "https://github.com/189XIAOXUE/AuraSuite";
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "GitHub: 189XIAOXUE/AuraSuite";
  const linkLine = el("div", "feature-desc");
  linkLine.appendChild(link);
  info.appendChild(linkLine);
  card.appendChild(info);
  return card;
}

// ---------------------------------------------------------------------------
// 关于 (作者)
// ---------------------------------------------------------------------------

function renderAboutPanel(content) {
  content.appendChild(el("h2", "", "关于"));

  content.appendChild(renderAuthorCard());

  const card = el("div", "feature");
  const info = el("div", "feature-info");
  info.appendChild(el("div", "feature-name", "关于 AuraSuite"));
  info.appendChild(
    el("div", "feature-desc", "当前版本: v" + api.version)
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      "组成: AuraSuite 控制台 (本程序) + 注入载荷 (随希沃管家运行) + 安装管理器。"
    )
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      "功能开关仅在本控制台操作; 载荷未连入时开关保持禁用。"
    )
  );
  card.appendChild(info);
  content.appendChild(card);
}

async function runUpdateCheck(btn) {
  btn.disabled = true;
  setText("status-text", "正在检查更新…");
  try {
    updateState = await api.checkUpdate();
    const lc = updateState && updateState.lastCheck;
    if (lc && lc.event === "available") {
      setText("status-text", "发现新版本 " + lc.version + ", 正在下载…");
    } else if (lc && lc.event === "not-available") {
      setText("status-text", "已是最新版本");
    } else if (lc && lc.event === "error") {
      setText("status-text", "检查更新失败: " + (lc.error || "未知错误"));
    } else {
      setText("status-text", "更新检查完成");
    }
  } catch (err) {
    setText("status-text", "检查更新异常: " + (err && err.message));
  } finally {
    if (activeCategory === INSTALL_CATEGORY) renderContent();
  }
}

async function runElevate(btn) {
  btn.disabled = true;
  setText("status-text", "正在请求管理员权限…");
  try {
    const result = await api.elevate();
    if (result.ok) {
      if (result.alreadyAdmin) {
        setText("status-text", "已经是管理员身份");
      } else {
        setText(
          "status-text",
          "已启动管理员实例, 请在新窗口中重新安装"
        );
      }
    } else {
      setText("status-text", "提权失败: " + (result.error || "未知错误"));
    }
  } catch (err) {
    setText("status-text", "提权异常: " + (err && err.message));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Aikari 中转面板
// ---------------------------------------------------------------------------

function renderAikariPanel(content) {
  // 不重复加标题 —— 分类标题已由 renderContent 输出

  const st = aikariState;
  if (!st) {
    content.appendChild(el("p", "placeholder", "正在探测 Aikari…"));
    return;
  }

  // 状态卡
  const card = el("div", "feature");
  const info = el("div", "feature-info");
  info.appendChild(el("div", "feature-name", "Aikari 运行状态"));
  info.appendChild(
    el(
      "div",
      "feature-desc",
      "安装: " +
        (st.installed ? "已安装" : "未安装") +
        " · 服务: " +
        (st.running ? "运行中" : "未运行") +
        " · 连接: " +
        (st.connected ? "已连接" : "未连接") +
        " · 版本: " +
        (st.version || "未知")
    )
  );
  info.appendChild(
    el(
      "div",
      "feature-desc",
      st.payloadOnline
        ? "载荷已连入, 可通过通道访问 Aikari"
        : "载荷未连入 —— Aikari 请求通道不可用 (请先安装载荷并启动希沃管家)"
    )
  );
  if (st.endpoint) {
    info.appendChild(el("div", "feature-desc", "WS 端点: " + st.endpoint));
  }
  card.appendChild(info);
  content.appendChild(card);

  // 操作按钮
  const actions = el("div", "actions");

  const refreshBtn = el("button", "", "刷新状态");
  refreshBtn.addEventListener("click", () => refreshAikariState());
  actions.appendChild(refreshBtn);

  const svcStart = el("button", "", "启动 Aikari 服务");
  svcStart.disabled = !st.installed;
  svcStart.addEventListener("click", () => runAikariService("start"));
  actions.appendChild(svcStart);

  const svcStop = el("button", "", "停止 Aikari 服务");
  svcStop.disabled = !st.installed;
  svcStop.addEventListener("click", () => runAikariService("stop"));
  actions.appendChild(svcStop);

  content.appendChild(actions);

  // hosts 管理
  const h = hostsState;
  const hostsCard = el("div", "feature");
  const hostsInfo = el("div", "feature-info");
  hostsInfo.appendChild(el("div", "feature-name", "hosts 注入 (MITM)"));
  hostsInfo.appendChild(
    el(
      "div",
      "feature-desc",
      h
        ? "状态: " +
          (h.injected ? "已注入" : "未注入") +
          " · 可写: " +
          (h.writable ? "是" : "否 (需管理员)") +
          " · 文件: " +
          h.path
        : "正在读取 hosts 状态…"
    )
  );
  hostsCard.appendChild(hostsInfo);

  const hostsActions = el("div", "actions");
  const injectBtn = el("button", "", h && h.injected ? "移除注入" : "注入 hosts 行");
  injectBtn.disabled = !h || !h.writable;
  injectBtn.addEventListener("click", () => runHostsToggle(injectBtn));
  hostsActions.appendChild(injectBtn);
  hostsCard.appendChild(hostsActions);

  content.appendChild(hostsCard);

  // 权限提示
  if (h && !h.writable) {
    const warn = el("div", "warn-box");
    warn.appendChild(el("div", "warn-title", "hosts 文件不可写"));
    warn.appendChild(
      el(
        "div",
        "feature-desc",
        "修改 hosts 需要管理员权限。请以管理员身份运行 AuraSuite。"
      )
    );
    const elevateBtn = el("button", "primary", "以管理员身份重启");
    elevateBtn.addEventListener("click", () => runElevate(elevateBtn));
    warn.appendChild(elevateBtn);
    content.appendChild(warn);
  }
}

async function refreshAikariState() {
  try {
    aikariState = await api.getAikariStatus();
  } catch (err) {
    aikariState = { installed: false, status: "error", error: String(err && err.message) };
  }
  try {
    hostsState = await api.getHostsStatus();
  } catch {
    hostsState = null;
  }
  if (activeCategory === AIKARI_CATEGORY) renderContent();
}

async function runAikariService(action) {
  setText("status-text", action === "start" ? "正在启动 Aikari 服务…" : "正在停止 Aikari 服务…");
  try {
    const result = await api.aikariLifecycleControl(action === "start" ? "startSvc" : "stopSvc");
    setText(
      "status-text",
      result && result.success
        ? "Aikari 服务操作成功"
        : "Aikari 服务操作失败 (可能需要管理员权限)"
    );
  } catch (err) {
    setText("status-text", "操作异常: " + (err && err.message));
  } finally {
    await refreshAikariState();
  }
}

async function runHostsToggle(btn) {
  btn.disabled = true;
  try {
    const injected = hostsState && hostsState.injected;
    const result = injected ? await api.removeHosts() : await api.injectHosts();
    hostsState = result.status;
    setText(
      "status-text",
      result.ok ? "hosts 已更新" : "hosts 修改失败 (可能需要管理员权限)"
    );
  } catch (err) {
    setText("status-text", "hosts 操作异常: " + (err && err.message));
  } finally {
    await refreshAikariState();
    btn.disabled = false;
  }
}

function setProgress(percent, step) {
  const box = $("install-progress");
  const fill = $("progress-fill");
  const stepEl = $("progress-step");
  if (!box || !fill) return;
  box.style.display = "block";
  fill.style.width = percent + "%";
  if (stepEl) stepEl.textContent = step + " (" + percent + "%)";
}

function clearProgress() {
  const box = $("install-progress");
  if (box) box.style.display = "none";
}

async function refreshInstallState() {
  try {
    installState = await api.getInstallStatus();
    try {
      isAdmin = await api.isAdmin();
    } catch {
      isAdmin = null;
    }
    try {
      updateState = await api.getUpdateStatus();
    } catch {
      updateState = null;
    }
    if (activeCategory === INSTALL_CATEGORY) renderContent();
  } catch (err) {
    setText("status-text", "读取安装状态失败: " + (err && err.message));
  }
}

async function runInstall(btn) {
  btn.disabled = true;
  setText("status-text", "正在安装…");
  try {
    const result = await api.install();
    if (result.ok) {
      setText(
        "status-text",
        "安装完成 (" +
          result.elapsedMs +
          "ms, 结束进程 " +
          result.killedProcesses +
          " 个)"
      );
    } else {
      setText(
        "status-text",
        "安装失败: " +
          (result.error || "未知错误") +
          (result.exitCode !== undefined
            ? " [退出码 " + result.exitCode + "]"
            : "")
      );
    }
  } catch (err) {
    setText("status-text", "安装异常: " + (err && err.message));
  } finally {
    clearProgress();
    await refreshInstallState();
    btn.disabled = false;
  }
}

async function runUninstall(btn) {
  btn.disabled = true;
  setText("status-text", "正在卸载…");
  try {
    const result = await api.uninstall();
    if (result.ok) {
      setText("status-text", "已还原原版希沃管家");
    } else {
      setText("status-text", "卸载失败: " + (result.error || "未知错误"));
    }
  } catch (err) {
    setText("status-text", "卸载异常: " + (err && err.message));
  } finally {
    clearProgress();
    await refreshInstallState();
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------

async function reloadManifest() {
  try {
    manifest = await api.getManifest();
    if (!activeCategory && manifest.categories.length > 0) {
      activeCategory = manifest.categories[0].id;
    }
    renderSidebar();
    renderContent();
  } catch (err) {
    setText("status-text", "载入功能清单失败: " + (err && err.message));
  }
}

// ---------------------------------------------------------------------------

function bootstrap() {
  setText("version", "v" + api.version);
  setText("aura-version", "AuraSuite v" + api.version + " · by 小林");
  probeTarget();
  reloadManifest();
  refreshInstallState();
  refreshAikariState();

  // 周期探测载荷在线状态 —— 上线/掉线实时联动开关可用性;
  // 顺带刷新安装状态, 避免"进程已退出还显示运行中"的过期快照
  setInterval(() => {
    probeTarget();
    refreshInstallState();
  }, 5000);

  api.onInstallProgress((p) => setProgress(p.percent, p.step));

  // 订阅更新状态 (下载进度 / 新版本提示)
  if (typeof api.onUpdateStatus === "function") {
    api.onUpdateStatus((s) => {
      updateState = s;
      if (activeCategory === INSTALL_CATEGORY) renderContent();
    });
  }
}

document.addEventListener("DOMContentLoaded", bootstrap);
