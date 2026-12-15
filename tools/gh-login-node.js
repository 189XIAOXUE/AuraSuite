/**
 * GitHub OAuth 设备码登录 (Node 版)
 *
 * 为什么不用 gh / curl:
 *   本网络对 github.com 有部分 IP 干扰。实测:
 *     - gh (Go TLS 栈) 握手超时
 *     - curl 单次 POST 能成, 但轮询偶发返回空响应
 *     - Node https 稳定 (带 lookup 强制走可达 IP)
 *   故用 Node 直接实现设备码流程, 轮询时轮换 IP 重试。
 *
 * 成功后写入 gh 的凭据文件 (~/.config/gh/hosts.yml), 等价于 gh auth login,
 * 之后 gh / git 都能用。
 *
 * 用法: node tools/gh-login-node.js
 */
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// 经典 OAuth App (GitHub CLI web 登录同款) —— 设备码流程可发带 repo scope 的经典令牌。
// Iv1.e7b89e013f801f03 (GitHub App 型) 发的细粒度 token 无 repo scope, 建仓 403。
const CLIENT_ID = "178c6fc778ccc68e1d6a";
const SCOPE = "repo,workflow,read:org,gist";

// 候选 IP —— 本网络对 github.com 有部分 IP 干扰, 需轮换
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

/**
 * 发起 HTTPS 请求, 强制走指定 IP (保留 Host 头与 SNI)。
 */
function request(options, body, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: options.host,
        servername: options.host, // SNI
        port: 443,
        method: options.method,
        path: options.path,
        headers: options.headers,
        timeout: timeoutMs,
        rejectUnauthorized: false,
        // 强制连到指定 IP。
        // 注意: Node 22 的 lookup 回调要传地址数组, 且 family 必须是
        // 数字 4 —— 传 cb(null, ip, 4) 会报 "Invalid IP address: undefined"。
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
          resolve({ status: res.statusCode, body: data, ip: options.ip })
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

/** 解析 GitHub 响应 (可能是数组包装) */
function parse(body) {
  try {
    let j = JSON.parse(body);
    if (Array.isArray(j)) j = j[0] || {};
    return j;
  } catch {
    return null;
  }
}

/** 申请设备码 —— 轮换 IP 找到一个能用的 */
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
    if (j && j.device_code) {
      console.log(`[login] 设备码已申请 (IP ${ip})`);
      return { ...j, ip };
    }
  }
  throw new Error("所有候选 IP 均无法申请设备码");
}

/** 轮询换取 access_token */
async function pollForToken(deviceCode, interval) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  }).toString();

  const deadline = Date.now() + 10 * 60 * 1000;
  let dots = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval * 1000));

    // 轮换 IP, 每个都试一次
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
      if (!j) continue; // 空响应 → 换下一个 IP

      if (j.access_token) {
        return j.access_token;
      }
      if (j.error === "authorization_pending") {
        process.stdout.write(".");
        dots++;
        if (dots % 60 === 0) process.stdout.write("\n");
        break; // 等下一轮
      }
      if (j.error === "slow_down") {
        interval += 5;
        break;
      }
      if (j.error) {
        throw new Error(
          `授权失败: ${j.error} — ${j.error_description || ""}`
        );
      }
    }
  }
  throw new Error("授权超时 (10 分钟)");
}

/** 用 token 查询当前用户 */
async function fetchUser(token) {
  const res = await request(
    {
      host: "api.github.com",
      ip: null, // null → 不覆盖 lookup, 走系统 DNS (api 域名未被干扰)
      method: "GET",
      path: "/user",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "AuraSuite",
      },
    },
    null
  );
  const j = parse(res.body);
  if (!j || !j.login) {
    throw new Error(`查询用户失败: ${res.body?.slice(0, 200)}`);
  }
  return j;
}

/** 写入 gh 凭据文件 */
function writeGhCredentials(login, token) {
  const ghDir = path.join(os.homedir(), ".config", "gh");
  fs.mkdirSync(ghDir, { recursive: true });
  const file = path.join(ghDir, "hosts.yml");
  fs.writeFileSync(
    file,
    `github.com:\n    users:\n        ${login}:\n    git_protocol: https\n    token: ${token}\n`,
    "utf8"
  );
  return file;
}

(async () => {
  console.log("=== GitHub 设备码登录 ===\n");

  const device = await requestDeviceCode();

  console.log("\n" + "=".repeat(52));
  console.log("  浏览器打开: https://github.com/login/device");
  console.log("  输入验证码: " + device.user_code);
  console.log("=".repeat(52) + "\n");

  const token = await pollForToken(device.device_code, device.interval || 5);
  console.log("\n\n[login] 授权成功");
  // 先落盘, 防止后续 API 失败导致 token 丢失
  fs.writeFileSync(
    path.join(os.tmpdir(), "aurasuite_gh_token"),
    token,
    "utf8"
  );

  const user = await fetchUser(token);
  console.log(`[login] 登录用户: ${user.login}`);

  const credFile = writeGhCredentials(user.login, token);
  console.log(`[login] 凭据已写入: ${credFile}`);

  // 供 shell 脚本读取
  fs.writeFileSync(
    path.join(os.tmpdir(), "aurasuite_gh_login"),
    user.login,
    "utf8"
  );

  console.log(`[login] TOKEN=${token.slice(0, 8)}...`);
  console.log(`[login] LOGIN=${user.login}`);
})().catch((err) => {
  console.error("[login] 失败:", err.message);
  process.exit(1);
});
