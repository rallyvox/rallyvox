#!/bin/sh
# 回声公会 Docker 部署的自动更新脚本:安装到服务器 /usr/local/bin/echo-guild-docker-deploy
# 两种触发方式共用:GitHub Actions 打标签后经 SSH 执行(标准输入传两行:用户名、临时令牌),
# 或 echo-guild-docker-pull.timer 每 2 分钟执行一次(无标准输入,用宿主机已有的 Docker 凭据)。
# 流程:拉取镜像 → 没变化就退出 → 在线备份数据库 → 只重建主服务 → 健康检查,失败自动回滚到旧镜像。
set -eu

# 默认值可用环境变量或 /etc/echo-guild-docker-deploy.env 覆盖(两处都设时以文件为准)
[ -f /etc/echo-guild-docker-deploy.env ] && . /etc/echo-guild-docker-deploy.env
: "${COMPOSE_DIR:=/opt/echo-guild}"
: "${SERVICE:=echo-guild}"
: "${HEALTH:=http://127.0.0.1:7419/api/state}"
: "${REGISTRY:=ghcr.io}"
LOCK=/run/echo-guild-docker-deploy.lock
STATE=/var/lib/echo-guild-docker-deploy
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=/app/data/backups/pre-deploy-$STAMP.db
TMP_CONFIG=
LOCK_DIR=
trap 'rm -rf "$TMP_CONFIG" "$LOCK_DIR"' EXIT

# 0. 防重入:定时器与手动 / SSH 触发不会同时跑两份。有 flock 时排队等前一份结束(最多 5 分钟);
#    没有 flock 时退回到锁目录,前一份还在跑就直接退出
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK"
  flock -w 300 9 || { echo "等待另一份部署超时" >&2; exit 1; }
elif mkdir "$LOCK.d" 2>/dev/null; then
  LOCK_DIR=$LOCK.d
else
  echo "另一份部署正在运行,本次跳过"
  exit 0
fi

# 1. 标准输入不是终端且读到两行(用户名、令牌)时,用临时配置目录登录镜像仓库,退出时删除;
#    否则沿用宿主机已有的 Docker 凭据(手动执行、定时器、公开镜像)
actor=
token=
if [ ! -t 0 ]; then
  IFS= read -r actor || true
  IFS= read -r token || true
fi
if [ -n "$actor" ] && [ -n "$token" ]; then
  TMP_CONFIG=$(mktemp -d)
  chmod 700 "$TMP_CONFIG"
  # compose 插件装在用户目录时,换了配置目录会找不到,链接过来
  [ -d "${HOME:-/root}/.docker/cli-plugins" ] && ln -s "${HOME:-/root}/.docker/cli-plugins" "$TMP_CONFIG/cli-plugins"
  export DOCKER_CONFIG="$TMP_CONFIG"
  printf '%s' "$token" | docker login "$REGISTRY" -u "$actor" --password-stdin >/dev/null
  echo "已用临时凭据登录 $REGISTRY"
fi
token=

# 2. 目标镜像与正在运行的旧镜像
cd "$COMPOSE_DIR"
IMAGE=$(docker compose config --images "$SERVICE" | head -n 1)
CID=$(docker compose ps -q "$SERVICE" | head -n 1)
OLD_ID=
WAS_RUNNING=false
if [ -n "$CID" ]; then
  OLD_ID=$(docker inspect -f '{{.Image}}' "$CID")
  WAS_RUNNING=$(docker inspect -f '{{.State.Running}}' "$CID")
fi

# 3. 先拉取再比较:镜像没变且容器在运行就退出,不备份、不重启(定时器每 2 分钟走到这里)
docker compose pull --quiet "$SERVICE" </dev/null
NEW_ID=$(docker image inspect -f '{{.Id}}' "$IMAGE")
if [ "$OLD_ID" = "$NEW_ID" ] && [ "$WAS_RUNNING" = true ]; then
  echo "镜像无变化,跳过重启"
  exit 0
fi
# 上次部署失败并已回滚的镜像不再重试,否则定时器每 2 分钟重启一次服务;修复后重新发版即可
if [ "$NEW_ID" = "$(cat "$STATE/failed" 2>/dev/null || true)" ]; then
  [ -z "$OLD_ID" ] || docker tag "$OLD_ID" "$IMAGE"
  echo "镜像 $NEW_ID 上次部署失败,已跳过;修复后重新发版" >&2
  exit 0
fi
echo "发现新镜像 $IMAGE($NEW_ID),开始更新"

healthy() {
  for i in $(seq 1 15); do
    curl -fs -o /dev/null "$HEALTH" && return 0
    sleep 1
  done
  return 1
}

# 4. 旧容器还在运行时在线备份数据库(单文件一致快照,不停服),只保留最近 5 份 pre-deploy-*.db,不动定时备份的 guild-*.db
if [ "$WAS_RUNNING" = true ]; then
  docker compose exec -T "$SERVICE" mkdir -p /app/data/backups </dev/null
  docker compose exec -T "$SERVICE" node --disable-warning=ExperimentalWarning server/backup.mjs /app/data "$BACKUP" </dev/null
  docker compose exec -T "$SERVICE" sh -c 'ls -1t /app/data/backups/pre-deploy-*.db | tail -n +6 | xargs -r rm -f' </dev/null
  echo "数据已备份:$BACKUP(数据卷内)"
fi

# 5. 只重建主服务,不动同一份 compose 里的其他服务
docker compose up -d --no-deps "$SERVICE" </dev/null

# 6. 健康检查(最多等 15 秒)
if healthy; then
  echo "部署成功:$(date '+%F %T')"
  exit 0
fi

# 7. 失败:记下这个镜像,把镜像标签指回旧镜像并重建
echo "健康检查失败,开始回滚" >&2
docker compose logs --tail=30 "$SERVICE" >&2 || true
install -d "$STATE"
echo "$NEW_ID" > "$STATE/failed"
if [ -n "$OLD_ID" ]; then
  docker tag "$OLD_ID" "$IMAGE"
  docker compose up -d --no-deps --pull=never "$SERVICE" </dev/null
  if healthy; then
    echo "已回滚到旧镜像 $OLD_ID" >&2
  else
    echo "回滚后健康检查仍未通过,请人工处理" >&2
  fi
  [ "$WAS_RUNNING" != true ] || echo "更新前的数据备份:$BACKUP(数据卷内)" >&2
else
  echo "没有旧镜像可回滚" >&2
fi
exit 1
