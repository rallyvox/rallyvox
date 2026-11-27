#!/bin/sh
# 回声公会自动更新:安装到服务器 /usr/local/bin/echo-guild-pull,由 systemd 定时器每 2 分钟运行。
# 用仓库的只读部署密钥拉取标签,发现新的 v* 版本就交给 echo-guild-deploy 部署。
# 只需服务器主动连 GitHub(出站),不需要开放任何入站端口。
set -eu

REPO="${REPO:-https://github.com/rallyvox/rallyvox.git}"
CACHE=/var/cache/echo-guild-repo
STATE=/var/lib/echo-guild-deploy/version
export GIT_SSH_COMMAND="ssh -i /root/.ssh/echo-guild-pull -o IdentitiesOnly=yes -o BatchMode=yes"

[ -d "$CACHE" ] || git clone --quiet --bare "$REPO" "$CACHE"
git -C "$CACHE" fetch --quiet --prune origin '+refs/tags/*:refs/tags/*'

LATEST=$(git -C "$CACHE" tag -l 'v*' --sort=-v:refname | head -n 1)
[ -n "$LATEST" ] || exit 0
[ "$LATEST" = "$(cat "$STATE" 2>/dev/null || true)" ] && exit 0

echo "发现新版本 $LATEST,开始部署"
install -d /var/lib/echo-guild-deploy
# 无论成败都记下版本,避免每 2 分钟重复部署同一个有问题的版本;修复后打新标签即可
echo "$LATEST" > "$STATE"
git -C "$CACHE" archive --format=tar.gz "$LATEST" server.mjs store.mjs package.json LICENSE server public plugins | /usr/local/bin/echo-guild-deploy
