#!/bin/sh
# 回声公会部署脚本:安装到服务器 /usr/local/bin/echo-guild-deploy
# 由 echo-guild-pull 调用,从标准输入接收代码包(tar.gz):
# 校验 → 在线备份数据库 → 停服替换代码 → 启动 → 健康检查,失败自动回滚。
# 转发服务 /usr/local/bin/rallyvox-sfu 不在代码包里,本脚本不动它,更新方法见 docs/DEPLOY.md。
set -eu

APP=/opt/echo-guild
DATA=/var/lib/echo-guild
BACKUPS=/var/backups/echo-guild
HEALTH=http://127.0.0.1:7419/api/state
STAMP=$(date +%Y%m%d-%H%M%S)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# 1. 接收代码包(最多 20MB)并解包到临时目录
head -c 20000000 > "$WORK/release.tgz"
mkdir "$WORK/new"
tar -xzf "$WORK/release.tgz" -C "$WORK/new" --no-same-owner
cd "$WORK/new"
for file in server.mjs server/*.mjs store.mjs plugins/*.mjs public/app.js public/app/*.js public/voice.js public/vad-core.js public/vad-worklet.js public/model.js public/overlay.js public/overlay-view.js public/i18n.js public/i18n/*.js; do
  node --check "$file"
done
cd /
echo "代码包校验通过"

# 2. 服务还在运行时在线备份数据库(单文件一致快照,不停服),保留最近 5 份;
#    极早期实例只有 guild.json 时直接复制
install -d -m 700 "$BACKUPS"
if [ -f "$DATA/guild.db" ]; then
  node --disable-warning=ExperimentalWarning "$WORK/new/server/backup.mjs" "$DATA" "$BACKUPS/guild-$STAMP.db"
  ls -1t "$BACKUPS"/guild-*.db | tail -n +6 | xargs -r rm -f
  echo "数据已备份:$BACKUPS/guild-$STAMP.db"
elif [ -f "$DATA/guild.json" ]; then
  cp -p "$DATA/guild.json" "$BACKUPS/guild-$STAMP.json"
  echo "数据已备份:$BACKUPS/guild-$STAMP.json"
fi

# 3. 停服务并替换代码,旧版本保留为 $APP.prev
systemctl stop echo-guild
rm -rf "$APP.prev"
mv "$APP" "$APP.prev"
mv "$WORK/new" "$APP"
chown -R root:root "$APP"
chmod -R a+rX "$APP"

# 4. 启动并健康检查(最多等 15 秒)
systemctl start echo-guild
for i in $(seq 1 15); do
  if curl -fs -o /dev/null "$HEALTH"; then
    echo "部署成功:$(date '+%F %T')"
    exit 0
  fi
  sleep 1
done

# 5. 失败:恢复旧代码和数据(备份之后到停服之间几秒内的写入会丢)
echo "健康检查失败,开始回滚" >&2
journalctl -u echo-guild --no-pager -n 20 >&2 || true
systemctl stop echo-guild
rm -rf "$APP"
mv "$APP.prev" "$APP"
if [ -f "$BACKUPS/guild-$STAMP.db" ]; then
  rm -f "$DATA/guild.db-wal" "$DATA/guild.db-shm"
  cp "$BACKUPS/guild-$STAMP.db" "$DATA/guild.db"
elif [ -f "$BACKUPS/guild-$STAMP.json" ]; then
  rm -f "$DATA/guild.db" "$DATA/guild.db-wal" "$DATA/guild.db-shm" "$DATA/guild.json.migrated"
  cp -p "$BACKUPS/guild-$STAMP.json" "$DATA/guild.json"
fi
chown -R echoguild:echoguild "$DATA"
systemctl start echo-guild
echo "已回滚到上一版本" >&2
exit 1
