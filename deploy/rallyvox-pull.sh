#!/bin/sh
# RallyVox 自动更新:安装到服务器 /usr/local/bin/rallyvox-pull,由 systemd 定时器每 2 分钟运行。
# 用仓库的只读部署密钥拉取标签,发现新的 v* 版本就交给 rallyvox-deploy 部署。
# 只需服务器主动连 GitHub(出站),不需要开放任何入站端口。
set -eu

REPO="${REPO:-https://github.com/rallyvox/rallyvox.git}"
CACHE="${CACHE:-/var/cache/rallyvox-repo}"
STATE="${STATE:-/var/lib/rallyvox-deploy/version}"
DEPLOY_BIN="${DEPLOY_BIN:-/usr/local/bin/rallyvox-deploy}"
export GIT_SSH_COMMAND="ssh -i /root/.ssh/rallyvox-pull -o IdentitiesOnly=yes -o BatchMode=yes"

[ -d "$CACHE" ] || git clone --quiet --bare "$REPO" "$CACHE"
git -C "$CACHE" fetch --quiet --prune origin '+refs/tags/*:refs/tags/*'

TAGS=$(git -C "$CACHE" for-each-ref --sort=-v:refname --format='%(refname:strip=2)' refs/tags)
LATEST=$(printf '%s\n' "$TAGS" | awk '/^v[0-9]+\.[0-9]+\.[0-9]+$/ { print; exit }')
[ -n "$LATEST" ] || exit 0
FAILED="$STATE.failed"
FAILS=0
if [ -f "$FAILED" ]; then
  read -r TAG COUNT < "$FAILED" || :
  if [ "$TAG" = "$LATEST" ]; then
    case "$COUNT" in
      1|2) FAILS=$COUNT ;;
      3) echo "Skipping $LATEST after 3 failed attempts"; exit 0 ;;
    esac
  else
    rm -f "$FAILED"
  fi
fi
[ "$LATEST" = "$(cat "$STATE" 2>/dev/null || true)" ] && exit 0

echo "Deploying $LATEST"
mkdir -p "$(dirname "$STATE")"
ARCHIVE=$(mktemp)
NEXT=
trap 'rm -f "$ARCHIVE" "$NEXT"' EXIT
trap 'exit 1' HUP INT TERM
git -C "$CACHE" archive --format=tar.gz "refs/tags/$LATEST" server.mjs store.mjs package.json LICENSE server public plugins > "$ARCHIVE"
NEXT=$(mktemp "$STATE.XXXXXX")
if "$DEPLOY_BIN" < "$ARCHIVE"; then
  printf '%s\n' "$LATEST" > "$NEXT"
  mv -f "$NEXT" "$STATE"
  rm -f "$FAILED"
else
  STATUS=$?
  printf '%s %s\n' "$LATEST" "$((FAILS + 1))" > "$NEXT"
  mv -f "$NEXT" "$FAILED"
  exit "$STATUS"
fi
