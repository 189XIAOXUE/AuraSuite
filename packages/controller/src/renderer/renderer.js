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

async function probeTarget() {
  try {
    const status = await api.getTargetStatus();
    const parts = [
      status.running ? "希沃管家运行中" : "希沃管家未运行",
      status.injected ? "注入已生效" : "未注入",
      "Aikari: " + status.aikari.status,
    ];
    setText("target-status", parts.join(" · "));
  } catch (err) {
    setText("target-status", "状态探测失败: " + (err && err.message));
  }
}

// ---------------------------------------------------------------------------
// 功能清单
// ---------------------------------------------------------------------------

/** @type {{categories: any[], features: any[]}} */
let manifest = { categories: [], features: [] };
let activeCategory = "";

function renderSidebar() {
  const sidebar = $("sidebar");
  if (!sidebar) return;
  sidebar.textContent = "";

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
}

function renderContent() {
  const content = $("content");
  if (!content) return;
  content.textContent = "";

  const cat = manifest.categories.find((c) => c.id === activeCategory);
  if (!cat) {
    content.appendChild(el("p", "placeholder", "选择一个分类查看功能开关"));
    return;
  }

  content.appendChild(el("h2", "", cat.name));

  for (const feature of cat.features) {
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
    row.appendChild(info);

    if (feature.type === "switch") {
      const wrap = el("label", "switch");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(feature.state.value);
      input.disabled = !feature.state.enabled;
      input.addEventListener("change", async () => {
        const ok = await api.setFeature(feature.id, input.checked);
        if (!ok) {
          input.checked = !input.checked;
          setText("status-text", "保存失败: " + feature.name);
          return;
        }
        setText("status-text", "已保存: " + feature.name);
        await reloadManifest();
      });
      wrap.appendChild(input);
      wrap.appendChild(el("span"));
      row.appendChild(wrap);
    } else {
      const value = el("div", "feature-value", String(feature.state.value));
      row.appendChild(value);
    }

    content.appendChild(row);
  }
}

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
  setText("aura-version", "AuraSuite v" + api.version);
  probeTarget();
  reloadManifest();
}

document.addEventListener("DOMContentLoaded", bootstrap);
