/**
 * GitHub 主站连通性探测 —— 找出本网络可达的 github.com IP。
 *
 * 背景: 本网络对 github.com 的部分 IP 有干扰 (Go 的 TLS 栈握手超时),
 * 需要逐个探测并选出 POST /login/device/code 可用的 IP。
 *
 * 用法: node tools/probe-github-ip.js
 */
const https = require("node:https");
const { execFileSync } = require("node:child_process");

const IPS = [
  "140.82.113.4",
  "140.82.114.4",
  "140.82.112.4",
  "140.82.121.4",
  "140.82.121.3",
  "140.82.116.3",
  "140.82.116.4",
  "20.27.177.113",
  "20.200.245.247",
  "20.205.243.166",
  "20.247.166.64",
  "20.233.83.145",
];

const HOST = "github.com";
const PATHS = [
  "/login/device",                                  // GET 探测
  "/login/device/code",                             // POST 探测 (真正要的)
];

function probe(ip, method, path, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: ip,
        servername: HOST,          // SNI
        port: 443,
        method,
        path,
        headers: {
          Host: HOST,
          Accept: "application/json",
          "User-Agent": "AuraSuite-probe",
        },
        timeout: timeoutMs,
        rejectUnauthorized: false,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on("error", (e) => resolve({ error: e.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ error: "timeout" });
    });
    req.end();
  });
}

(async () => {
  console.log("探测 github.com 各 IP 可达性…\n");

  const results = [];
  for (const ip of IPS) {
    const get = await probe(ip, "GET", PATHS[0]);
    const post = await probe(ip, "POST", PATHS[1]);
    const getOk = get.status && get.status < 500;
    const postOk = post.status && post.status < 500;
    results.push({ ip, get, post });
    console.log(
      `${ip.padEnd(16)} GET=${String(get.status ?? get.error).padEnd(10)} POST=${String(post.status ?? post.error).padEnd(10)} ${getOk && postOk ? "✅" : ""}`
    );
  }

  const best = results.find((r) => r.post.status && r.post.status < 500);
  if (best) {
    console.log(`\n✅ 可用 IP: ${best.ip}`);
    console.log(
      `   响应: ${JSON.stringify(best.post.body).slice(0, 200)}`
    );
  } else {
    console.log("\n❌ 无可用 IP");
  }
})();
