/**
 * 最小 SOCKS5 代理 —— 专供 git 推送 GitHub 用。
 *
 * 背景: 本网络对 github.com 直连不稳定 (TCP 偶发不通), 但对 GitHub 的
 * 部分 IP 段可达。Node 侧主动轮换候选 IP 拨号, git 走 socks5h 隧道,
 * TLS 的 SNI/Host 保持 github.com, 证书校验不受影响。
 *
 * 用法: node tools/socks-relay.js [端口=1080]
 * git:  git -c http.proxy=socks5h://127.0.0.1:1080 push -u origin main
 */
const net = require("node:net");
const dns = require("node:dns");

// 中继一旦崩掉, 正在进行的 git 推送/同步就要重来 —— 任何单连接异常
// 都只记日志, 不允许击穿进程。
process.on("uncaughtException", (err) => {
  console.warn(`[relay] 已拦截未捕获异常: ${err.message}`);
});

const PORT = Number(process.argv[2]) || 1080;

/** github.com 候选 IP (按当前实测可用度排序, 随时更新) */
const GH_IPS = [
  "20.205.243.166",
  "20.247.166.64",
  "20.27.177.113",
  "140.82.116.4",
  "140.82.116.3",
  "140.82.121.4",
];

/** 非白名单域名走系统 DNS */
function resolveHost(hostname) {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, { family: 4 }, (err, addr) =>
      err ? reject(err) : resolve(addr)
    );
  });
}

/** 对 github.com 返回候选 IP 列表, 其他域名走系统解析 */
async function targetsFor(hostname) {
  if (hostname === "github.com") return GH_IPS;
  return [await resolveHost(hostname)];
}

/** 依次尝试候选 IP 建立 TCP 连接, 全失败则 reject */
function dial(hostname, port) {
  return new Promise(async (resolve, reject) => {
    let targets;
    try {
      targets = await targetsFor(hostname);
    } catch (e) {
      return reject(e);
    }
    // 按顺序尝试 —— GH_IPS 顺序即当前可用度排序

    let lastErr = null;
    for (const ip of targets) {
      const ok = await new Promise((done) => {
        const t0 = Date.now();
        const sock = net.connect({ host: ip, port }, () => {
          done({ sock, ip, ms: Date.now() - t0 });
        });
        sock.setTimeout(8000);
        sock.on("timeout", () => {
          sock.destroy();
          done(null);
        });
        sock.on("error", () => done(null));
      });
      if (ok) {
        console.log(`[relay] ${hostname}:${port} → ${ok.ip} (${ok.ms}ms)`);
        return resolve(ok.sock);
      }
      lastErr = new Error(`all targets failed for ${hostname}`);
    }
    reject(lastErr);
  });
}

const server = net.createServer((client) => {
  let stage = "greeting";

  client.on("error", () => {});
  client.on("data", async (buf) => {
    if (stage === "greeting") {
      // SOCKS5 greeting: VER(5) NMETHODS METHODS...
      client.write(Buffer.from([0x05, 0x00])); // 无需认证
      stage = "request";
      return;
    }
    if (stage === "request") {
      // CONNECT 请求: VER CMD RSV ATYP ADDR PORT
      if (buf[0] !== 5 || buf[1] !== 1) {
        client.end();
        return;
      }
      const atyp = buf[3];
      let host, port;
      if (atyp === 1) {
        host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        port = buf.readUInt16BE(8);
      } else if (atyp === 3) {
        const len = buf[4];
        host = buf.slice(5, 5 + len).toString();
        port = buf.readUInt16BE(5 + len);
      } else {
        client.end();
        return;
      }

      let remote;
      try {
        remote = await dial(host, port);
      } catch {
        // 0x04 = host unreachable
        client.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.end();
        return;
      }

      // 回复成功, 绑定地址 0.0.0.0:0
      client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      stage = "tunnel";
      client.pipe(remote);
      remote.pipe(client);
      client.on("close", () => remote.destroy());
      remote.on("close", () => client.destroy());
      remote.on("error", () => client.destroy());
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[relay] SOCKS5 监听 127.0.0.1:${PORT}`);
});
