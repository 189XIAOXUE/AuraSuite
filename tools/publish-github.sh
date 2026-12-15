#!/usr/bin/env bash
#
# 一键推送 AuraSuite 到 GitHub
#
# 步骤:
#   1. 检查 gh 登录状态
#   2. 创建仓库 (不存在时)
#   3. 配置 remote 并推送 main 分支
#   4. 打 v* tag 触发 CI 构建发布
#
# 用法:
#   bash tools/publish-github.sh              # 只推代码
#   bash tools/publish-github.sh --tag        # 推代码 + 打 tag (触发 Release)
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GH="${GH_BIN:-$ROOT/../.tools/bin/gh.exe}"

# Windows 上的 gh.exe 需要 .exe 后缀
if [[ ! -x "$GH" ]]; then
  GH="$ROOT/../.tools/bin/gh"
fi

cd "$ROOT"

echo "==> 检查 gh"
if [[ ! -x "$GH" ]]; then
  echo "未找到 gh, 请先下载: https://github.com/cli/cli/releases" >&2
  exit 1
fi
"$GH" --version | head -1

echo "==> 检查登录状态"
if ! "$GH" auth status >/dev/null 2>&1; then
  echo "未登录, 请先执行: $GH auth login --hostname github.com --git-protocol https --web" >&2
  exit 1
fi
LOGIN_USER="$("$GH" api user --jq .login)"
REPO_NAME="${AURASUITE_GH_REPO:-AuraSuite}"
echo "==> 登录用户: $LOGIN_USER"
echo "==> 目标仓库: $LOGIN_USER/$REPO_NAME"

echo "==> 创建仓库 (若不存在)"
if "$GH" repo view "$LOGIN_USER/$REPO_NAME" >/dev/null 2>&1; then
  echo "仓库已存在, 跳过创建"
else
  "$GH" repo create "$LOGIN_USER/$REPO_NAME" \
    --public \
    --description "AuraSuite — 希沃管家增强控制台" \
    --source . \
    --remote origin \
    --push
  echo "仓库已创建并完成首次推送"
  exit 0
fi

echo "==> 配置 remote"
if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "https://github.com/$LOGIN_USER/$REPO_NAME.git"
else
  git remote add origin "https://github.com/$LOGIN_USER/$REPO_NAME.git"
fi

echo "==> 推送 main"
git push -u origin main

if [[ "${1:-}" == "--tag" ]]; then
  VERSION="$(node -p "require('./package.json').version")"
  TAG="v$VERSION"
  echo "==> 打标签 $TAG"
  git tag -f "$TAG"
  git push origin "$TAG"
  echo "==> 已触发 CI, 前往 https://github.com/$LOGIN_USER/$REPO_NAME/actions 查看"
  echo "==> Release: https://github.com/$LOGIN_USER/$REPO_NAME/releases"
fi

echo "==> 完成"
