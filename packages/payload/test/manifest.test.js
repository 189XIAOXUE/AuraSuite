const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const manifest = require("../src/aura/manifest/index.js");
const defaultConfig = require("../src/aura/init/shared/default.json");

// ---------------------------------------------------------------------------
// 路径寻址
// ---------------------------------------------------------------------------

test("parsePath 按点号切分, 斜杠留在键名内", () => {
  assert.deepEqual(
    manifest.parsePath("rewrite.vendor/screenLock.enabled"),
    ["rewrite", "vendor/screenLock", "enabled"]
  );
  assert.deepEqual(manifest.parsePath("devTools"), ["devTools"]);
});

test("parsePath 拒绝空路径", () => {
  assert.throws(() => manifest.parsePath(""), /非法配置路径/);
  assert.throws(() => manifest.parsePath("..."), /非法配置路径/);
});

test("getByPath 能读到 default.json 的嵌套值", () => {
  assert.equal(
    manifest.getByPath(defaultConfig, "rewrite.vendor/screenLock.enabled"),
    true
  );
  assert.equal(
    manifest.getByPath(
      defaultConfig,
      "rewrite.vendor/screenLock.customActivationCode.activationCodeWithSalt"
    ),
    "cbbd87c419b1c2dbc412ae238f1f4be3"
  );
  assert.equal(
    manifest.getByPath(defaultConfig, "networkRewrite.appearance/hideCountdown.enabled"),
    false
  );
  assert.equal(manifest.getByPath(defaultConfig, "auraSettings.nope.missing"), undefined);
});

test("setByPath 能创建缺失的中间层", () => {
  const cfg = {};
  manifest.setByPath(cfg, "a.b.c", 42);
  assert.deepEqual(cfg, { a: { b: { c: 42 } } });
});

test("setByPath 能写入带斜杠的键名", () => {
  const cfg = { rewrite: {} };
  manifest.setByPath(cfg, "rewrite.vendor/screenLock.enabled", false);
  assert.equal(cfg.rewrite["vendor/screenLock"].enabled, false);
});

test("deleteByPath 移除叶子键", () => {
  const cfg = { a: { b: { c: 1 } } };
  assert.equal(manifest.deleteByPath(cfg, "a.b.c"), true);
  assert.equal("c" in cfg.a.b, false);
});

// ---------------------------------------------------------------------------
// 依赖求解
// ---------------------------------------------------------------------------

test("依赖未满足时该功能被标记为不可用", () => {
  const cfg = JSON.parse(JSON.stringify(defaultConfig));
  // 关闭身份验证覆写 → 其下的密码覆写模式应不可用
  manifest.setByPath(cfg, "rewrite.vendor/passwordValidation.enabled", false);

  const states = new Map(
    manifest.FEATURES.map((f) => [
      f.id,
      manifest.featureState(f, cfg, manifest.FEATURE_INDEX),
    ])
  );

  assert.equal(states.get("authOverrideType").enabled, false);
  assert.ok(states.get("authOverrideType").missingRequires.includes("enableAuthOverride"));

  // 打开后应恢复
  manifest.setByPath(cfg, "rewrite.vendor/passwordValidation.enabled", true);
  const restored = manifest.featureState(
    manifest.FEATURE_INDEX.get("authOverrideType"),
    cfg,
    manifest.FEATURE_INDEX
  );
  assert.equal(restored.enabled, true);
});

test("多层依赖链能正确传递 (密码覆写密码 → 密码锁覆写 → 屏幕锁覆写)", () => {
  const cfg = JSON.parse(JSON.stringify(defaultConfig));
  manifest.setByPath(cfg, "rewrite.vendor/screenLock.enabled", false);

  const state = manifest.featureState(
    manifest.FEATURE_INDEX.get("passwordOverridePassword"),
    cfg,
    manifest.FEATURE_INDEX
  );
  assert.equal(state.enabled, false);
  assert.ok(state.missingRequires.includes("enableScreenLockOverride"));
});

// ---------------------------------------------------------------------------
// 一致性校验 —— 这是防漂移的关键
// ---------------------------------------------------------------------------

test("manifest 与 default.json 的默认值完全一致", () => {
  const { ok, problems } = manifest.validateAgainstDefaults(defaultConfig);
  assert.equal(
    ok,
    true,
    `manifest 与 default.json 不一致:\n${problems.join("\n")}`
  );
});

test("manifest 内部 id 唯一且依赖存在", () => {
  const { problems } = manifest.validateAgainstDefaults(defaultConfig);
  assert.ok(
    !problems.some((p) => p.includes("重复的功能 id")),
    "不应有重复 id"
  );
  assert.ok(
    !problems.some((p) => p.includes("依赖了不存在的功能")),
    "不应有悬空依赖"
  );
});

test("每个功能都声明了 impl, 便于控制器提示重启/重载", () => {
  for (const f of manifest.FEATURES) {
    assert.ok(
      ["main-process-hook", "js-rewrite", "ui-only"].includes(f.impl),
      `${f.id} 的 impl 非法: ${f.impl}`
    );
    assert.ok(typeof f.name === "string" && f.name.length > 0, `${f.id} 缺少 name`);
    assert.ok(
      typeof f.description === "string" && f.description.length > 0,
      `${f.id} 缺少 description`
    );
  }
});

test("manifest 覆盖了 default.json 中所有以 enabled 为键的开关", () => {
  // default.json 里所有 networkRewrite / rewrite 条目都应能在 manifest 找到对应
  const paths = new Set(manifest.FEATURES.map((f) => f.path));
  const missing = [];

  const walk = (obj, prefix) => {
    for (const [key, value] of Object.entries(obj)) {
      if (!value || typeof value !== "object") continue;
      const p = prefix ? `${prefix}.${key}` : key;
      if ("enabled" in value) {
        const full = `${p}.enabled`;
        if (!paths.has(full)) missing.push(full);
      }
      walk(value, p);
    }
  };

  walk(defaultConfig.networkRewrite, "networkRewrite");
  walk(defaultConfig.rewrite, "rewrite");

  assert.deepEqual(
    missing,
    [],
    `以下开关未在 manifest 中声明:\n${missing.join("\n")}`
  );
});

// ---------------------------------------------------------------------------
// 清单生成
// ---------------------------------------------------------------------------

test("buildManifest 输出分类 + 功能 + 状态", () => {
  const cfg = JSON.parse(JSON.stringify(defaultConfig));
  const m = manifest.buildManifest(cfg);

  assert.ok(m.categories.length > 0);
  assert.ok(m.features.length === manifest.FEATURES.length);

  const authCat = m.categories.find((c) => c.id === "auth");
  assert.ok(authCat, "应有身份验证分类");
  assert.ok(authCat.features.length > 0);

  const feature = m.features.find((f) => f.id === "enableAuthOverride");
  assert.equal(feature.state.value, true);
  assert.equal(feature.state.enabled, true);
  assert.equal(feature.state.missing, false);
});

test("配置缺失该键时用 manifest 默认值兜底并标记 missing", () => {
  const cfg = {};
  const feature = manifest.FEATURE_INDEX.get("enableAuthOverride");
  const state = manifest.featureState(feature, cfg, manifest.FEATURE_INDEX);
  assert.equal(state.value, true, "应回落到 manifest 默认值");
  assert.equal(state.missing, true, "应标记配置中缺失");
});

test("applyDefaults 只补缺失键, 不覆盖已有值", () => {
  const base = { devTools: true, auraSettings: {} };
  const result = manifest.applyDefaults(base);
  assert.equal(result.devTools, true, "已有值不应被覆盖");
  assert.equal(result.rewrite["vendor/screenLock"].enabled, true);
  assert.equal(base.rewrite, undefined, "不应改动入参");
});
