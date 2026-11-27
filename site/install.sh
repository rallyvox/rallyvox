#!/bin/sh
# RallyVox(集声)一行开服脚本:检查 Docker → 询问域名、社区名、是否启用音频转发 → 生成会长恢复码、compose.yaml、.env、Caddyfile
# → (启用转发时)调大 UDP 缓冲 → 拉取镜像并启动 → 打印访问地址与会长恢复码。
# 用法(Linux 服务器,root):curl -fsSL https://rallyvox.app/install.sh | sudo sh(经管道执行时从终端读输入)。
# 提示语言:默认英文,语言环境含 zh 时中文;RALLYVOX_LANG=zh|en 可强制指定。
# 可用环境变量预先回答,给齐即可无人值守:
#   RV_DOMAIN 域名  RV_NAME 社区名  RV_SFU 是否启用音频转发(y/n)  RV_PUBLIC_IP 公网 IPv4  RV_YES=1 跳过最后确认
#   RV_IMAGE 镜像(只接受正式版本::stable 或 v* 发布的版本号)  RV_DIR 安装目录(默认 /opt/echo-guild)
# 自动 HTTPS 由 Caddy 申请证书,需要域名已解析到本机、80/443 端口可用(国内服务器需备案,未备案请按 docs/DEPLOY.md 自建 nginx)。
set -eu

# 默认镜像:只用正式版本的 :stable(随 v* 标签发布);RV_IMAGE 也只接受正式版本号
DEFAULT_IMAGE='ghcr.io/rallyvox/rallyvox:stable'
IMAGE="${RV_IMAGE:-$DEFAULT_IMAGE}"
DIR="${RV_DIR:-/opt/echo-guild}"
SYSCTL_FILE="${RV_SYSCTL_FILE:-/etc/sysctl.d/90-echo-guild.conf}"
SFU_PORTS='3479-3486'

# 中英提示:RALLYVOX_LANG=zh|en 优先;否则语言环境(LC_ALL,没设时看 LANG)含 zh 用中文,其余一律英文
case "${RALLYVOX_LANG:-}" in
  zh) ZH=1 ;;
  en) ZH=0 ;;
  *) case "${LC_ALL:-${LANG:-}}" in *zh*) ZH=1 ;; *) ZH=0 ;; esac ;;
esac
say() { if [ "$ZH" = 1 ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
warn() { say "提示:$1" "Note: $2" >&2; }
die() { say "错误:$1" "Error: $2" >&2; exit 1; }

# 经管道执行时标准输入不是终端,改从 /dev/tty 读;都没有时只能靠环境变量
if [ -t 0 ]; then TTY=/dev/stdin
elif (: < /dev/tty) 2>/dev/null; then TTY=/dev/tty
else TTY=''
fi
# ask 变量名 中文提示 英文提示 默认值:变量已有值(来自环境变量)就不问;没有终端时有默认值就用默认值
ask() {
  eval "current=\${$1:-}"
  [ -n "$current" ] && return 0
  if [ -z "$TTY" ]; then
    [ -n "$4" ] || die "缺少 $1,且没有可交互的终端" "$1 is not set and there is no interactive terminal"
    eval "$1=\$4"
    return 0
  fi
  if [ "$ZH" = 1 ]; then printf '%s' "$2"; else printf '%s' "$3"; fi
  [ -n "$4" ] && printf ' [%s]' "$4"
  printf ': '
  answer=''
  IFS= read -r answer < "$TTY" || answer=''
  [ -n "$answer" ] || answer=$4
  eval "$1=\$answer"
}
yes() { case "$1" in [yY]|[yY][eE][sS]|是|好) return 0 ;; *) return 1 ;; esac; }

# ---------- 环境检查 ----------
[ "$(id -u)" = 0 ] || die "请用 root 运行:sudo sh install.sh" "please run as root: sudo sh install.sh"
command -v curl >/dev/null 2>&1 || die "需要 curl(Debian / Ubuntu:apt install curl)" "curl is required (Debian / Ubuntu: apt install curl)"
if ! command -v docker >/dev/null 2>&1; then
  say '没有检测到 Docker。可以用 Docker 官方脚本安装:curl -fsSL https://get.docker.com | sh' \
      'Docker was not found. You can install it with the official script: curl -fsSL https://get.docker.com | sh'
  RV_INSTALL_DOCKER="${RV_INSTALL_DOCKER:-}"
  ask RV_INSTALL_DOCKER '现在就用官方脚本安装 Docker 吗?(y/N)' 'Install Docker with the official script now? (y/N)' 'n'
  yes "$RV_INSTALL_DOCKER" || die "请先安装 Docker 后重新运行本脚本" "install Docker first, then run this script again"
  curl -fsSL https://get.docker.com | sh
  command -v docker >/dev/null 2>&1 || die "Docker 安装失败" "Docker installation failed"
fi
docker compose version >/dev/null 2>&1 || die "需要 Docker Compose v2(docker compose 命令),请安装 docker-compose-plugin" \
  "Docker Compose v2 (the docker compose command) is required; install docker-compose-plugin"
[ -n "$IMAGE" ] || die "没有设置镜像:请用 RV_IMAGE=<镜像地址>:stable 指定" "no image set: specify one with RV_IMAGE=<image>:stable"
# 只认正式版本:随 v* 标签发布的 :stable 或版本号(如 :1.2.3);主分支开发版与提交哈希等标签一律拒绝
TAG=${IMAGE##*/}
case "$TAG" in *:*) TAG=${TAG##*:} ;; *) TAG='' ;; esac
printf '%s' "$TAG" | grep -Eq '^(stable|[0-9]+[.][0-9]+([.][0-9]+)?)$' \
  || die "只支持正式版本的镜像(:stable 或版本号),不支持 $IMAGE" "only release images are supported (:stable or a version tag), not $IMAGE"
[ -e "$DIR/.env" ] && die "$DIR/.env 已存在,看起来已经装过。要重装请先备份并移走该目录" \
  "$DIR/.env already exists, so this looks like an existing install. Back up and move that directory away to reinstall"

# ---------- 三个问题 ----------
RV_DOMAIN="${RV_DOMAIN:-}"
ask RV_DOMAIN '域名(已解析到本机,如 voice.example.com)' 'Domain (already pointing at this server, e.g. voice.example.com)' ''
DOMAIN=$(printf '%s' "$RV_DOMAIN" | tr 'A-Z' 'a-z')
printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' || die "域名格式不对:$RV_DOMAIN" "invalid domain: $RV_DOMAIN"

RV_NAME="${RV_NAME:-}"
if [ "$ZH" = 1 ]; then default_name='我的社区'; else default_name='My Community'; fi
ask RV_NAME '社区名' 'Community name' "$default_name"
# 去掉引号、反斜杠、$ 与控制字符,写进 .env 时用单引号包住(长度由服务端截到 28 个字符)
NAME=$(printf '%s' "$RV_NAME" | tr -d "\"'\\\\\$\`" | tr -d '\000-\037')
[ -n "$NAME" ] || NAME=$default_name

RV_SFU="${RV_SFU:-}"
ask RV_SFU '启用音频转发吗?超过 12 人同时语音必开(Y/n)' 'Enable the audio relay? Required beyond 12 people in voice (Y/n)' 'y'
PUBLIC_IP=''
if yes "$RV_SFU"; then
  # 探测公网 IPv4(依次试几个公开的回显服务,只取一行 IP),探测不到就请你手填
  detected=''
  for url in https://api.ipify.org https://ifconfig.me/ip https://ipv4.icanhazip.com; do
    detected=$(curl -4 -fsS --max-time 5 "$url" 2>/dev/null | tr -d ' \r\n') || detected=''
    printf '%s' "$detected" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' && break
    detected=''
  done
  RV_PUBLIC_IP="${RV_PUBLIC_IP:-}"
  ask RV_PUBLIC_IP '服务器公网 IPv4' 'Public IPv4 of this server' "$detected"
  PUBLIC_IP=$RV_PUBLIC_IP
  printf '%s' "$PUBLIC_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "公网 IP 格式不对:$PUBLIC_IP" "invalid public IP: $PUBLIC_IP"
fi

# 域名没解析到本机时 Caddy 申请不到证书:只提醒,不拦
if [ -n "$PUBLIC_IP" ] && command -v getent >/dev/null 2>&1; then
  resolved=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR == 1 { print $1 }')
  [ "$resolved" = "$PUBLIC_IP" ] || warn "$DOMAIN 解析到「${resolved:-无}」,不是 $PUBLIC_IP;HTTPS 证书可能申请失败" \
    "$DOMAIN resolves to \"${resolved:-nothing}\", not $PUBLIC_IP; getting the HTTPS certificate may fail"
fi

say '' ''
say "安装目录:$DIR" "Directory: $DIR"
say "访问地址:https://$DOMAIN" "Address:   https://$DOMAIN"
say "社区名:  $NAME" "Community: $NAME"
say "镜像:    $IMAGE" "Image:     $IMAGE"
if [ -n "$PUBLIC_IP" ]; then say "音频转发:开启,公网 IP $PUBLIC_IP" "Relay:     on, public IP $PUBLIC_IP"; else say '音频转发:关闭(点对点直连,约 12 人)' 'Relay:     off (peer-to-peer, about 12 people)'; fi
RV_YES="${RV_YES:-}"
ask RV_YES '确认开始安装?(y/N)' 'Start the installation? (y/N)' 'n'
yes "$RV_YES" || [ "$RV_YES" = 1 ] || die "已取消" "cancelled"

# ---------- 写配置 ----------
OWNER_CODE=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
[ "${#OWNER_CODE}" -eq 48 ] || die "生成会长恢复码失败" "failed to generate the owner recovery code"
mkdir -p "$DIR"
umask 077
{
  echo '# 由 install.sh 生成。会长恢复码 OWNER_CODE 用于注册频道所有者、找回其密码,请妥善保管'
  echo 'HOST=0.0.0.0'
  echo 'PORT=7419'
  echo "PUBLIC_ORIGIN=https://$DOMAIN"
  echo "GUILD_NAME='$NAME'"
  echo "OWNER_CODE=$OWNER_CODE"
  echo 'TRUST_PROXY=1'
  echo "DOMAIN=$DOMAIN"
  echo "ECHO_IMAGE=$IMAGE"
  if [ -n "$PUBLIC_IP" ]; then
    echo 'SFU_BIN=/usr/local/bin/rallyvox-sfu'
    echo "SFU_PUBLIC_IP=$PUBLIC_IP"
  fi
} > "$DIR/.env"
umask 022
{
  echo '# 由 install.sh 生成:服务端 + Caddy 自动 HTTPS。配置在同目录的 .env'
  echo 'services:'
  echo '  echo-guild:'
  echo '    image: ${ECHO_IMAGE}'
  echo '    restart: unless-stopped'
  echo '    env_file: .env'
  echo '    read_only: true'
  echo '    ports:'
  echo '      - "127.0.0.1:7419:7419"'
  [ -n "$PUBLIC_IP" ] && echo "      - \"$SFU_PORTS:$SFU_PORTS/udp\""
  echo '    volumes:'
  echo '      - guild-data:/app/data'
  echo '  caddy:'
  echo '    image: caddy:2-alpine'
  echo '    restart: unless-stopped'
  echo '    depends_on: [echo-guild]'
  echo '    ports:'
  echo '      - "80:80"'
  echo '      - "443:443"'
  echo '    environment:'
  echo '      DOMAIN: ${DOMAIN}'
  echo '    volumes:'
  echo '      - ./Caddyfile:/etc/caddy/Caddyfile:ro'
  echo '      - caddy-data:/data'
  echo '      - caddy-config:/config'
  echo 'volumes:'
  echo '  guild-data:'
  echo '  caddy-data:'
  echo '  caddy-config:'
} > "$DIR/compose.yaml"
cat > "$DIR/Caddyfile" <<'CADDY'
{$DOMAIN} {
	encode gzip
	reverse_proxy echo-guild:7419 {
		header_up X-Real-IP {remote_host}
		flush_interval -1
	}
}
CADDY

# 音频转发:调大 UDP 收发缓冲,几百人同时在线时内核不丢包(容器内改不了,改宿主机)
if [ -n "$PUBLIC_IP" ]; then
  mkdir -p "$(dirname "$SYSCTL_FILE")"
  printf '%s\n' 'net.core.rmem_max=16777216' 'net.core.wmem_max=16777216' 'net.core.rmem_default=2097152' > "$SYSCTL_FILE"
  sysctl -p "$SYSCTL_FILE" >/dev/null 2>&1 || warn "UDP 缓冲区没能立即生效(容器 / 受限虚拟机里常见),重启后再看" \
    "the UDP buffer settings did not apply right away (common in containers or restricted VMs); check again after a reboot"
fi

# ---------- 拉取并启动 ----------
cd "$DIR"
docker compose pull || die "拉取镜像失败:检查网络与镜像地址 $IMAGE" "failed to pull images: check the network and the image $IMAGE"
docker compose up -d
ok=''
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:7419/api/state; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "服务 60 秒内没有就绪,查看日志:cd $DIR && docker compose logs" "the server was not ready within 60 seconds; see the logs: cd $DIR && docker compose logs"

say '' ''
say '✔ 安装完成' '✔ Installed'
say "访问地址:    https://$DOMAIN" "Open:          https://$DOMAIN"
say "会长恢复码:  $OWNER_CODE" "Owner code:    $OWNER_CODE"
say '打开地址,在登录窗口的「注册」页用会长恢复码注册频道所有者;恢复码也保存在 .env 里。' \
    'Open the address and use the owner code on the Register tab to create the owner account; it is also saved in .env.'
if [ -n "$PUBLIC_IP" ]; then
  say "防火墙 / 安全组要放行:TCP 80、443,UDP $SFU_PORTS" "Open these ports in your firewall / security group: TCP 80, 443 and UDP $SFU_PORTS"
else
  say '防火墙 / 安全组要放行:TCP 80、443' 'Open these ports in your firewall / security group: TCP 80 and 443'
fi
say "配置目录:$DIR(更新:cd $DIR && docker compose pull && docker compose up -d)" \
    "Config: $DIR (update: cd $DIR && docker compose pull && docker compose up -d)"
