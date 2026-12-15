#!/usr/bin/env bash
#
# GitHub OAuth 设备码登录 (curl 版)
#
# 为什么不用 gh:
#   本网络对 github.com 有部分 IP 干扰, gh 的 Go TLS 栈握手超时;
#   curl 加 --resolve 强制走可达 IP 则正常。
#
# 用法: bash tools/gh-login-curl.sh [ip]
set -uo pipefail

IP="${1:-auto}"
CLIENT_ID="Iv1.e7b89e013f801f03"
GH_DIR="${HOME}/.config/gh"

# 候选 IP —— 本网络对 github.com 有部分 IP 干扰, 需轮换探测
IPS=(140.82.114.4 20.200.245.247 140.82.113.4 20.27.177.113 140.82.116.4 140.82.112.4)

echo "==> 1/4 申请设备码"
RESP=""
if [ "$IP" != "auto" ]; then
  IPS=("$IP")
fi

for CAND in "${IPS[@]}"; do
  RESP=$(timeout 25 curl -s --resolve "github.com:443:$CAND" \
    -X POST "https://github.com/login/device/code" \
    -H "Accept: application/json" \
    -d "client_id=$CLIENT_ID" \
    -d "scope=repo,read:org,gist" 2>/dev/null)

  # 用 grep 判断是否拿到 device_code (避免 node -e 的退出码陷阱)
  if printf '%s' "$RESP" | grep -q '"device_code"'; then
    IP="$CAND"
    echo "    使用 IP: $CAND"
    break
  fi
  RESP=""
done

if [ -z "$RESP" ]; then
  echo "所有候选 IP 均不可用, 请检查网络" >&2
  exit 1
fi

eval "$(node -e '
let j = JSON.parse(process.argv[1]);
if (Array.isArray(j)) j = j[0] || {};
if (!j.device_code) { console.error("申请失败: " + JSON.stringify(j)); process.exit(1); }
console.log("DEVICE_CODE=" + j.device_code);
console.log("USER_CODE=" + j.user_code);
console.log("INTERVAL=" + (j.interval || 5));
' "$RESP")"

echo ""
echo "================================================"
echo "  在浏览器打开: https://github.com/login/device"
echo "  输入验证码:   $USER_CODE"
echo "================================================"
echo ""

echo "==> 2/4 等待授权 (最多 10 分钟)"
DEADLINE=$(( $(date +%s) + 600 ))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  sleep "$INTERVAL"
  TOKEN_RESP=$(timeout 40 curl -s --resolve "github.com:443:$IP" \
    -X POST "https://github.com/login/oauth/access_token" \
    -H "Accept: application/json" \
    -d "client_id=$CLIENT_ID" \
    -d "device_code=$DEVICE_CODE" \
    -d "grant_type=urn:ietf:params:oauth:grant-type:device_code" 2>/dev/null)

  # 轮询请求偶发被重置 (空响应) —— 换一个候选 IP 重试
  if [ -z "$TOKEN_RESP" ]; then
    for CAND in "${IPS[@]}"; do
      TOKEN_RESP=$(timeout 25 curl -s --resolve "github.com:443:$CAND" \
        -X POST "https://github.com/login/oauth/access_token" \
        -H "Accept: application/json" \
        -d "client_id=$CLIENT_ID" \
        -d "device_code=$DEVICE_CODE" \
        -d "grant_type=urn:ietf:params:oauth:grant-type:device_code" 2>/dev/null)
      [ -n "$TOKEN_RESP" ] && { IP="$CAND"; break; }
    done
  fi

  # GitHub 的 access_token 端点返回**数组包装**: [{"error":...}] 或
  # [{"access_token":...}] —— 不能直接当对象解析。
  ERROR=$(node -e '
try {
  let j = JSON.parse(process.argv[1]);
  if (Array.isArray(j)) j = j[0] || {};
  process.stdout.write(j.error || "");
} catch { process.stdout.write("PARSE_FAIL"); }
' "$TOKEN_RESP")

  if [ "$ERROR" = "authorization_pending" ]; then
    printf "."
    continue
  fi
  if [ "$ERROR" = "slow_down" ]; then
    INTERVAL=$(( INTERVAL + 5 ))
    continue
  fi
  if [ "$ERROR" = "PARSE_FAIL" ]; then
    echo ""
    echo "轮询响应不是 JSON, 原文:"
    echo "$TOKEN_RESP" | head -5
    echo "---"
    exit 1
  fi
  if [ -n "$ERROR" ]; then
    echo ""
    echo "授权失败: $ERROR"
    echo "$TOKEN_RESP" | head -3
    exit 1
  fi

  ACCESS_TOKEN=$(node -e '
let j = JSON.parse(process.argv[1]);
if (Array.isArray(j)) j = j[0] || {};
process.stdout.write(j.access_token || "");
' "$TOKEN_RESP")

  if [ -z "$ACCESS_TOKEN" ]; then
    echo ""
    echo "未取到 access_token"
    echo "$TOKEN_RESP" | head -3
    exit 1
  fi

  echo ""
  echo "==> 3/4 授权成功"

  LOGIN=$(timeout 40 curl -s -H "Authorization: Bearer $ACCESS_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    "https://api.github.com/user" | node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(j.login || "");
')

  mkdir -p "$GH_DIR"
  cat > "$GH_DIR/hosts.yml" <<EOF
github.com:
    users:
        $LOGIN:
    git_protocol: https
    token: $ACCESS_TOKEN
EOF

  echo "==> 4/4 验证完成"
  echo "登录用户: $LOGIN"
  echo "凭据文件: $GH_DIR/hosts.yml"
  echo "$LOGIN" > /tmp/aurasuite_gh_login
  exit 0
done

echo ""
echo "超时: 10 分钟内未完成授权"
exit 1
