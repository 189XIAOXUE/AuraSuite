/**
 * 一键发布到 GitHub —— 登录 → 建仓 → 推代码 → 打 tag 触发 CI。
 *
 * 用法: node tools/publish-github.js [--no-tag]
 *
 * 全程只需要用户在浏览器输入一次设备码验证码, 其余全自动。
 */
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
// 经典 OAuth App (GitHub CLI web 登录同款) —— 设备码流程可发带 repo scope 的经典令牌。
// 注意: Iv1.e7b89e013f801f03 是 GitHub App 型客户端, 设备码发的细粒度 token
// x-oauth-scopes 为空, 无建仓权限 (403 Resource not accessible by integration)。
const CLIENT_ID = "178c6fc778ccc68e1d6a";
const SCOPE = "repo,workflow,read:org,gist";

const CANDIDATE_IPS = [
  "140.82.114.4",
  "140.82.113.4",
  "140.82.112.4",
  "140.82.121.4",
  "20.200.245.247",
  "20.27.177.113",
  "20.205.243.166",
  "20.247.166.64",
];

const REPO_NAME = process.env.AURASUITE_GH_REPO || "AuraSuite";

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function request(options, body, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: options.host,
        servername: options.host,
        port: 443,
        method: options.method,
        path: options.path,
        headers: options.headers,
        timeout: timeoutMs,
        rejectUnauthorized: false,
        // 仅当 options.ip 是真正的 IPv4 地址时才强制走该 IP；
        // 传 hostname 会触发 Node "Invalid IP address" 直接挂掉。
        ...(options.ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(options.ip)
          ? {
              lookup: (hostname, opts, cb) => {
                cb(null, [{ address: options.ip, family: 4 }], 4);
              },
            }
          : {}),
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: data,
            headers: res.headers,
            ip: options.ip,
          })
        );
      }
    );
    req.on("error", (e) => resolve({ error: e.message, ip: options.ip }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ error: "timeout", ip: options.ip });
    });
    if (body) req.write(body);
    req.end();
  });
}

function parse(body) {
  try {
    let j = JSON.parse(body);
    if (Array.isArray(j)) j = j[0] || {};
    return j;
  } catch {
    return null;
  }
}

/** api.github.com 走正常 DNS (该域名未被干扰, 且不能把 hostname 当 IP 传 lookup) */
function api(path, token, method = "GET", payload = null) {
  const body = payload ? JSON.stringify(payload) : null;
  return request(
    {
      host: "api.github.com",
      ip: null, // null → 不覆盖 lookup, 走系统 DNS
      method,
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "AuraSuite",
        ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
      },
    },
    body
  );
}

// ---------------------------------------------------------------------------
// OAuth 设备码流程
// ---------------------------------------------------------------------------

async function requestDeviceCode() {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    scope: SCOPE,
  }).toString();

  for (const ip of CANDIDATE_IPS) {
    const res = await request(
      {
        host: "github.com",
        ip,
        method: "POST",
        path: "/login/device/code",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "AuraSuite",
        },
      },
      body
    );
    const j = parse(res.body);
    if (j && j.device_code) return { ...j, ip };
  }
  throw new Error("所有候选 IP 均无法申请设备码");
}

async function pollForToken(deviceCode, interval) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  }).toString();

  const deadline = Date.now() + 12 * 60 * 1000;
  let dots = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval * 1000));

    for (const ip of CANDIDATE_IPS) {
      const res = await request(
        {
          host: "github.com",
          ip,
          method: "POST",
          path: "/login/oauth/access_token",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body),
            "User-Agent": "AuraSuite",
          },
        },
        body
      );
      const j = parse(res.body);
      if (!j) continue;
      if (j.access_token) return j.access_token;
      if (j.error === "authorization_pending") {
        process.stdout.write(".");
        dots++;
        if (dots % 60 === 0) process.stdout.write("\n");
        break;
      }
      if (j.error === "slow_down") {
        interval += 5;
        break;
      }
      if (j.error) {
        throw new Error(`授权失败: ${j.error} — ${j.error_description || ""}`);
      }
    }
  }
  throw new Error("授权超时");
}

// ---------------------------------------------------------------------------
// 仓库操作
// ---------------------------------------------------------------------------

async function ensureRepo(token, login) {
  // 先查是否已存在
  const check = await api(`/repos/${login}/${REPO_NAME}`, token);
  if (check.status === 200) {
    console.log(`[publish] 仓库已存在: ${login}/${REPO_NAME}`);
    return { created: false, repo: JSON.parse(check.body) };
  }

  const res = await api("/user/repos", token, "POST", {
    name: REPO_NAME,
    description: "AuraSuite — 希沃管家增强控制台",
    private: false,
    auto_init: false,
    has_issues: true,
    has_wiki: true,
  });

  if (res.status !== 201 && res.status !== 200) {
    const j = parse(res.body);
    throw new Error(
      `创建仓库失败 (${res.status}): ${j?.message || res.body?.slice(0, 200)}`
    );
  }
  console.log(`[publish] 仓库已创建: ${login}/${REPO_NAME}`);
  return { created: true, repo: JSON.parse(res.body) };
}

/** 让 git 用 token 认证 (走 credential helper, 不把 token 写进 remote URL) */
function setupGitAuth(login, token) {
  const helper = path.join(os.tmpdir(), "aurasuite-git-credential.sh");
  fs.writeFileSync(
    helper,
    `#!/bin/sh\ncase "$1" in\n  get) echo "username=${login}"; echo "password=${token}";;\nesac\n`,
    { mode: 0o755 }
  );

  // 直连不稳时, 通过本地 SOCKS5 中继推送 (tools/socks-relay.js):
  //   AURASUITE_GIT_PROXY=socks5h://127.0.0.1:1080
  const proxy = process.env.AURASUITE_GIT_PROXY;
  const proxyEnv = proxy
    ? {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.proxy",
        GIT_CONFIG_VALUE_0: proxy,
      }
    : {};

  const run = (args) =>
    execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_ASKPASS: helper,
        GIT_TERMINAL_PROMPT: "0",
        ...proxyEnv,
      },
    });

  run(["config", "credential.helper", ""]);
  run(["config", "credential.helper", `store --file=${path.join(os.tmpdir(), "aurasuite-git-creds")}`]);
  // 直接写入凭据文件
  fs.writeFileSync(
    path.join(os.tmpdir(), "aurasuite-git-creds"),
    `https://${login}:${token}@github.com\n`,
    "utf8"
  );

  return run;
}

function git(run, args) {
  return run(args);
}

(async () => {
  console.log("=== AuraSuite → GitHub 发布 ===\n");

  // ---- 1. 登录 ----
  const existing = fs.existsSync(path.join(os.tmpdir(), "aurasuite_gh_token"))
    ? fs.readFileSync(path.join(os.tmpdir(), "aurasuite_gh_token"), "utf8").trim()
    : null;

  let token = existing;
  let login = null;

  if (token) {
    const res = await api("/user", token);
    const u = parse(res.body);
    const scopes = (res.headers && res.headers["x-oauth-scopes"]) || "";
    if (u && u.login && scopes.includes("repo") && scopes.includes("workflow")) {
      login = u.login;
      console.log(`[publish] 复用已有令牌: ${login} (scopes: ${scopes})`);
    } else if (u && u.login) {
      console.log(
        `[publish] 已有令牌缺 repo scope (scopes: ${scopes || "空"}), 重新走设备码流程…`
      );
      token = null;
    } else {
      token = null;
    }
  }

  if (!token) {
    const device = await requestDeviceCode();
    console.log("\n" + "=".repeat(52));
    console.log("  浏览器打开: https://github.com/login/device");
    console.log("  输入验证码: " + device.user_code);
    console.log("=".repeat(52) + "\n");
    console.log("[publish] 等待授权…");

    token = await pollForToken(device.device_code, device.interval || 5);
    // 先落盘, 防止后续 API 失败导致 token 丢失
    fs.writeFileSync(path.join(os.tmpdir(), "aurasuite_gh_token"), token, "utf8");
    const u = parse((await api("/user", token)).body);
    if (!u || !u.login) {
      const raw = (await api("/user", token)).body;
      throw new Error(`无法获取登录用户: ${raw?.slice(0, 200)}`);
    }
    login = u.login;

    fs.writeFileSync(path.join(os.tmpdir(), "aurasuite_gh_login"), login, "utf8");
    console.log(`\n[publish] 授权成功: ${login}`);
  }

  // ---- 2. 建仓 ----
  await ensureRepo(token, login);

  // ---- 3. 配 remote + 推送 ----
  const run = setupGitAuth(login, token);
  const remoteUrl = `https://github.com/${login}/${REPO_NAME}.git`;

  try {
    git(run, ["remote", "get-url", "origin"]);
    git(run, ["remote", "set-url", "origin", remoteUrl]);
    console.log(`[publish] remote 已更新: ${remoteUrl}`);
  } catch {
    git(run, ["remote", "add", "origin", remoteUrl]);
    console.log(`[publish] remote 已添加: ${remoteUrl}`);
  }

  // 确保在 main 分支
  try {
    git(run, ["checkout", "main"]);
  } catch {
    git(run, ["checkout", "-b", "main"]);
  }

  console.log("[publish] 推送 main…");
  console.log(
    git(run, ["push", "-u", "origin", "main"])
      .split("\n")
      .filter(Boolean)
      .slice(-3)
      .join("\n")
  );

  // ---- 4. 打 tag 触发 CI ----
  const wantTag = !process.argv.includes("--no-tag");
  if (wantTag) {
    const version = JSON.parse(
      fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
    ).version;
    const tag = `v${version}`;
    console.log(`[publish] 打标签 ${tag} (触发 CI 构建 Release)…`);
    try {
      git(run, ["tag", "-f", tag]);
    } catch {
      /* 标签已存在 */
    }
    git(run, ["push", "origin", tag]);
    console.log(`[publish] 已推送标签 ${tag}`);
  }

  console.log("\n[publish] 完成");
  console.log(`[publish] 仓库:   https://github.com/${login}/${REPO_NAME}`);
  console.log(`[publish] Actions: https://github.com/${login}/${REPO_NAME}/actions`);
  console.log(
    `[publish] Release: https://github.com/${login}/${REPO_NAME}/releases`
  );
})().catch((err) => {
  console.error("[publish] 失败:", err.message);
  process.exit(1);
});
