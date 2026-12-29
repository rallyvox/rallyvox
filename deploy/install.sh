#!/bin/sh
# RallyVox 一行开服脚本:检查 Docker → 选接入方式(Caddy 自动 HTTPS / 仅本机端口给自有反代)→ 询问域名、是否开启音频转发与本机 TURN 中继
# → 端口占用预检与本机防火墙检测 → 生成恢复码、compose.yaml、.env(及 Caddyfile / turnserver.conf)→ 拉取镜像并启动
# → 安装宿主机管理命令 rallyvox → 打印一次性网页初始化链接(社区名、主题色、发信等在网页向导里填)。
# 用法(Linux 服务器,root):curl -fsSL https://rallyvox.app/install.sh | sudo sh(经管道执行时从终端读输入)。
# 提示语言:默认英文,语言环境含 zh 时中文;RALLYVOX_LANG=zh|en 可强制指定。
# 可用环境变量预先回答,给齐即可无人值守:
#   RV_PROXY 接入方式(caddy / none)  RV_PORT 本机端口(默认 7419)  RV_DOMAIN 域名(none 模式可带端口,如 voice.example.com:8443)
#   RV_NAME 社区名(可选,不填由网页向导设置)  RV_SFU 是否启用音频转发(y/n)  RV_PUBLIC_IP 公网 IPv4
#   RV_TURN 是否部署本机 TURN 中继(y/n,默认 n)  RV_FIREWALL 是否自动放行本机防火墙(y/n)  RV_YES=1 跳过最后确认
#   RV_IMAGE 镜像(只接受正式版本::stable 或 v* 发布的版本号)  RV_DIR 安装目录(默认 /opt/rallyvox)  RV_CLI_URL 管理命令下载地址
# Caddy 自动 HTTPS 需要域名已解析到本机、80/443 端口可用(国内服务器需备案,未备案请选「仅本机端口」再用自己的 nginx 反代 8443 等端口)。
set -eu

# 默认镜像:只用正式版本的 :stable(随 v* 标签发布);RV_IMAGE 也只接受正式版本号
DEFAULT_IMAGE='ghcr.io/rallyvox/rallyvox:stable'
IMAGE="${RV_IMAGE:-$DEFAULT_IMAGE}"
DIR="${RV_DIR:-/opt/rallyvox}"
SERVICE=rallyvox
SYSCTL_FILE="${RV_SYSCTL_FILE:-/etc/sysctl.d/90-rallyvox.conf}"
# 记录安装目录的文件与管理命令的位置(测试时可改)
DIR_FILE="${RV_DIR_FILE:-/etc/rallyvox.dir}"
CLI_PATH="${RV_CLI_PATH:-/usr/local/bin/rallyvox}"
CLI_URL="${RV_CLI_URL:-https://rallyvox.app/rallyvox.sh}"
# 在本地仓库里直接运行(如 sh deploy/install.sh)时记下脚本所在目录:后面 cd 进安装目录后仍能找到同目录的 rallyvox.sh;经管道执行时为空
SCRIPT_DIR=''
if [ -f "$0" ]; then SCRIPT_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd); fi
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
is_ipv4() { printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; }

# ---------- 以下几个函数与 rallyvox.sh 中的同名函数保持一致(管理菜单切换接入方式、开关 TURN 时重写配置) ----------
# 探测公网 IPv4(依次试几个公开的回显服务,只取一行 IP);探测不到输出空
detect_public_ip() {
  for url in https://api.ipify.org https://ifconfig.me/ip https://ipv4.icanhazip.com; do
    ip=$(curl -4 -fsS --max-time 5 "$url" 2>/dev/null | tr -d ' \r\n') || ip=''
    if is_ipv4 "$ip"; then printf '%s' "$ip"; return 0; fi
  done
}
# 主网卡的内网 IPv4(云厂商 NAT 场景下与公网 IP 不同);探测不到输出空
detect_local_ip() {
  command -v ip >/dev/null 2>&1 || return 0
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }'
}
# 生成 compose.yaml:PROXY=caddy|none、PORT=本机端口、SFU=1 映射转发 UDP 端口、TURN=1 加本机 coturn 中继(主机网络,密钥经环境变量合成临时配置)
write_compose() {
  {
    echo '# 由 RallyVox 安装脚本生成(sudo rallyvox 可切换接入方式、开关 TURN 中继)。配置在同目录的 .env'
    echo 'services:'
    echo "  $SERVICE:"
    echo '    image: ${RALLYVOX_IMAGE:-${ECHO_IMAGE:-ghcr.io/rallyvox/rallyvox:stable}}'
    echo '    restart: unless-stopped'
    echo '    logging:'
    echo '      driver: json-file'
    echo '      options: { max-size: "10m", max-file: "3" }'
    echo '    env_file: .env'
    echo '    read_only: true'
    echo '    ports:'
    echo "      - \"127.0.0.1:$PORT:7419\""
    if [ "$SFU" = 1 ]; then echo "      - \"$SFU_PORTS:$SFU_PORTS/udp\""; fi
    if [ "$SFU" = 1 ]; then echo "      - \"$SFU_PORTS:$SFU_PORTS/tcp\""; fi
    echo '    volumes:'
    echo '      - guild-data:/app/data'
    if [ "$PROXY" = caddy ]; then
      echo '  caddy:'
      echo '    image: caddy:2-alpine'
      echo '    restart: unless-stopped'
      echo '    logging:'
      echo '      driver: json-file'
      echo '      options: { max-size: "10m", max-file: "3" }'
      echo "    depends_on: [$SERVICE]"
      echo '    ports:'
      echo '      - "80:80"'
      echo '      - "443:443"'
      echo '    environment:'
      echo '      DOMAIN: ${DOMAIN}'
      echo '    volumes:'
      echo '      - ./Caddyfile:/etc/caddy/Caddyfile:ro'
      echo '      - caddy-data:/data'
      echo '      - caddy-config:/config'
    fi
    if [ "$TURN" = 1 ]; then
      echo '  coturn:'
      echo '    image: coturn/coturn:4.6'
      echo '    restart: unless-stopped'
      echo '    logging:'
      echo '      driver: json-file'
      echo '      options: { max-size: "10m", max-file: "3" }'
      echo '    network_mode: host'
      echo '    environment:'
      echo '      TURN_SECRET: ${TURN_SECRET}'
      echo '    tmpfs:'
      echo '      - /tmp:mode=1777'
      echo '    volumes:'
      echo '      - ./turnserver.conf:/etc/coturn/turnserver.conf:ro'
      echo '    entrypoint:'
      echo '      - sh'
      echo '      - -ec'
      echo '      - |'
      echo '        config=$$(mktemp /tmp/turnserver.XXXXXX)'
      printf '%s\n' "        { cat /etc/coturn/turnserver.conf; printf '\\nstatic-auth-secret=%s\\n' \"\$\${TURN_SECRET:?}\"; } > \"\$\$config\""
      echo '        unset TURN_SECRET'
      echo '        exec turnserver -c "$$config"'
    fi
    echo 'volumes:'
    echo '  guild-data:'
    if [ "$PROXY" = caddy ]; then
      echo '  caddy-data:'
      echo '  caddy-config:'
    fi
  } > "$DIR/compose.yaml"
}
# Caddy 反代:实时推送(SSE)不缓冲
write_caddyfile() {
  cat > "$DIR/Caddyfile" <<CADDY
{\$DOMAIN} {
	encode gzip
	reverse_proxy $SERVICE:7419 {
		header_up X-Real-IP {remote_host}
		flush_interval -1
	}
}
CADDY
}
# 本机 TURN 中继配置(与 deploy/turnserver.conf 同一安全基线):$1 公网 IP $2 内网 IP(可空) $3 realm $4 输出文件;共享密钥不写进文件
write_turn_conf() {
  {
    echo '# 由 RallyVox 安装脚本生成:coturn 中继(共享密钥 TURN_SECRET 在 .env,启动时合成临时配置)'
    echo 'listening-port=3478'
    echo 'listening-ip=0.0.0.0'
    if [ -n "$2" ] && [ "$2" != "$1" ]; then
      echo "external-ip=$1/$2"
      # 云服务器 NAT:放行本机内网 IP,保证同一中继上的两端互通
      echo "allowed-peer-ip=$2"
    else
      echo "external-ip=$1"
    fi
    echo "realm=$3"
    echo 'use-auth-secret'
    echo 'fingerprint'
    echo 'no-cli'
    echo 'no-tls'
    echo 'no-dtls'
    echo 'no-multicast-peers'
    echo 'min-port=49160'
    echo 'max-port=50160'
    echo '# 安全:禁止通过中继访问内网,防止被当作跳板'
    for range in 0.0.0.0-0.255.255.255 10.0.0.0-10.255.255.255 100.64.0.0-100.127.255.255 127.0.0.0-127.255.255.255 169.254.0.0-169.254.255.255 \
      172.16.0.0-172.31.255.255 192.168.0.0-192.168.255.255 ::1 fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff; do
      echo "denied-peer-ip=$range"
    done
    echo 'user-quota=12'
    echo 'total-quota=600'
  } > "$4"
}
# 正在监听某端口的进程:$1 t(TCP)/ u(UDP) $2 端口;没人占用时无输出
port_user() {
  if command -v ss >/dev/null 2>&1; then ss -lnp"$1" 2>/dev/null | awk -v p=":$2\$" '$4 ~ p'
  elif command -v netstat >/dev/null 2>&1; then netstat -lnp"$1" 2>/dev/null | awk -v p=":$2\$" '$4 ~ p'
  fi
}
# 本机防火墙:正在运行的 ufw / firewalld(都没有时为空)
firewall_kind() {
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then echo ufw
  elif command -v firewall-cmd >/dev/null 2>&1 && [ "$(firewall-cmd --state 2>/dev/null)" = running ]; then echo firewalld
  fi
}
# 还没放行的规则(参数如 80/tcp 3479:3486/udp,区间用冒号)
firewall_missing() {
  kind=$(firewall_kind)
  for rule in "$@"; do
    case "$kind" in
      ufw) ufw status 2>/dev/null | grep -Eq "^$rule[[:space:]]+ALLOW" || printf '%s ' "$rule" ;;
      firewalld) firewall-cmd --query-port="$(printf '%s' "$rule" | tr : -)" >/dev/null 2>&1 || printf '%s ' "$rule" ;;
    esac
  done
}
firewall_open() {
  kind=$(firewall_kind)
  for rule in "$@"; do
    case "$kind" in
      ufw) ufw allow "$rule" >/dev/null ;;
      firewalld) firewall-cmd --permanent --add-port="$(printf '%s' "$rule" | tr : -)" >/dev/null ;;
    esac
  done
  if [ "$kind" = firewalld ]; then firewall-cmd --reload >/dev/null; fi
}
# 一次性网页初始化密钥:与服务端 sha256("rallyvox-setup-v1:" + OWNER_CODE) 前 32 位一致
setup_token() {
  if command -v sha256sum >/dev/null 2>&1; then printf 'rallyvox-setup-v1:%s' "$1" | sha256sum | cut -c1-32
  else printf 'rallyvox-setup-v1:%s' "$1" | openssl dgst -sha256 | sed 's/^.* //' | cut -c1-32
  fi
}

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
# 已装过(新目录,或旧版默认目录 /opt/echo-guild)就不重装,改用管理菜单
for existing in "$DIR" /opt/echo-guild; do
  if [ -e "$existing/.env" ]; then die "$existing/.env 已存在,看起来已经装过。日常运维请用 sudo rallyvox;要重装请先备份并移走该目录" \
    "$existing/.env already exists, so this looks like an existing install. Use sudo rallyvox to manage it; to reinstall, back up and move that directory away first"; fi
done

# ---------- 几个问题(社区名、主题色、发信等挪到网页初始化向导里) ----------
RV_PROXY="${RV_PROXY:-}"
say '接入方式:' 'How will people reach the server?'
say '  1) 自动 HTTPS:Caddy 占用 80/443 并自动申请证书(默认)' '  1) Automatic HTTPS: Caddy takes ports 80/443 and gets a certificate (default)'
say '  2) 仅监听本机 127.0.0.1 端口:已有 Nginx / 宝塔 / 国内未备案 8443 / Cloudflare 反代' '  2) Local port on 127.0.0.1 only: you already run Nginx, a panel, a :8443 setup or a Cloudflare proxy'
ask RV_PROXY '选择 1 或 2' 'Choose 1 or 2' '1'
case "$RV_PROXY" in
  1|caddy) PROXY=caddy ;;
  2|none) PROXY=none ;;
  *) die "接入方式只能是 1(caddy)或 2(none):$RV_PROXY" "the access mode must be 1 (caddy) or 2 (none): $RV_PROXY" ;;
esac
PORT="${RV_PORT:-7419}"
printf '%s' "$PORT" | grep -Eq '^[0-9]{2,5}$' && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "端口不对:$PORT" "invalid port: $PORT"

RV_DOMAIN="${RV_DOMAIN:-}"
if [ "$PROXY" = caddy ]; then
  ask RV_DOMAIN '域名(已解析到本机,如 voice.example.com)' 'Domain (already pointing at this server, e.g. voice.example.com)' ''
else
  ask RV_DOMAIN '访问地址(反代后的域名,可带端口,如 voice.example.com:8443)' 'Public address behind your proxy (may include a port, e.g. voice.example.com:8443)' ''
fi
DOMAIN=$(printf '%s' "$RV_DOMAIN" | tr 'A-Z' 'a-z')
if [ "$PROXY" = caddy ]; then domain_pattern='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'; else domain_pattern='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(:[0-9]{1,5})?$'; fi
printf '%s' "$DOMAIN" | grep -Eq "$domain_pattern" || die "域名格式不对:$RV_DOMAIN" "invalid domain: $RV_DOMAIN"
HOSTNAME_ONLY=${DOMAIN%%:*}

# 社区名不再在终端里问:没给 RV_NAME 就写默认名,由网页向导第 3 步改。去掉引号、反斜杠、$ 与控制字符,写进 .env 时用单引号包住
if [ "$ZH" = 1 ]; then default_name='我的社区'; else default_name='My Community'; fi
NAME=$(printf '%s' "${RV_NAME:-}" | tr -d "\"'\\\$\`" | tr -d '\000-\037')
[ -n "$NAME" ] || NAME=$default_name

RV_SFU="${RV_SFU:-}"
ask RV_SFU '是否启用音频转发 SFU（超过 12 人同时语音推荐开启）?(Y/n)' 'Enable audio relay SFU? (Recommended for more than 12 users) (Y/n)' 'y'
SFU=0
if yes "$RV_SFU"; then SFU=1; fi
RV_TURN="${RV_TURN:-}"
ask RV_TURN '是否同时部署本机 TURN 中继(跨国 / 校园网 / 严格防火墙兜底)?(y/N)' 'Also run a TURN relay on this server (fallback for cross-border, campus or strict firewalls)? (y/N)' 'n'
TURN=0
if yes "$RV_TURN"; then TURN=1; fi
PUBLIC_IP=''
LOCAL_IP=''
if [ "$SFU" = 1 ] || [ "$TURN" = 1 ]; then
  RV_PUBLIC_IP="${RV_PUBLIC_IP:-}"
  ask RV_PUBLIC_IP '服务器公网 IPv4' 'Public IPv4 of this server' "$(detect_public_ip)"
  PUBLIC_IP=$RV_PUBLIC_IP
  is_ipv4 "$PUBLIC_IP" || die "公网 IP 格式不对:$PUBLIC_IP" "invalid public IP: $PUBLIC_IP"
  LOCAL_IP=$(detect_local_ip)
fi

# 域名没解析到本机时 Caddy 申请不到证书:只提醒,不拦
if [ "$PROXY" = caddy ] && [ -n "$PUBLIC_IP" ] && command -v getent >/dev/null 2>&1; then
  resolved=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR == 1 { print $1 }')
  [ "$resolved" = "$PUBLIC_IP" ] || warn "$DOMAIN 解析到「${resolved:-无}」,不是 $PUBLIC_IP;HTTPS 证书可能申请失败" \
    "$DOMAIN resolves to \"${resolved:-nothing}\", not $PUBLIC_IP; getting the HTTPS certificate may fail"
fi

# ---------- 端口占用预检:有别的进程占着就提前停下(不动别人的服务) ----------
busy=''
check_port() {
  user=$(port_user "$1" "$2")
  if [ -n "$user" ]; then
    say "端口 $2/$3 已被占用:" "Port $2/$3 is already in use:" >&2
    printf '  %s\n' "$user" >&2
    busy=1
  fi
}
check_port t "$PORT" tcp
if [ "$PROXY" = caddy ]; then
  check_port t 80 tcp
  check_port t 443 tcp
fi
if [ "$TURN" = 1 ]; then
  check_port u 3478 udp
  check_port t 3478 tcp
fi
if [ -n "$busy" ]; then
  if [ "$PROXY" = caddy ]; then
    die "请先停掉占用端口的程序;80/443 已有 Nginx / 宝塔等在用时,重新运行并选择接入方式 2(RV_PROXY=none)" \
      "stop the programs using those ports first; if Nginx or a panel already uses 80/443, run again and choose access mode 2 (RV_PROXY=none)"
  fi
  die "请先停掉占用端口的程序,或用 RV_PORT 换一个本机端口" "stop the programs using those ports first, or pick another local port with RV_PORT"
fi

# ---------- 本机防火墙:ufw / firewalld 正在运行且没放行所需端口时,询问是否一键放行(无人值守只提醒) ----------
set --
if [ "$PROXY" = caddy ]; then set -- "$@" 80/tcp 443/tcp; fi
if [ "$SFU" = 1 ]; then set -- "$@" 3479:3486/udp 3479:3486/tcp; fi
if [ "$TURN" = 1 ]; then set -- "$@" 3478/udp 3478/tcp 49160:50160/udp; fi
FIREWALL=$(firewall_kind)
MISSING=''
if [ -n "$FIREWALL" ] && [ "$#" -gt 0 ]; then MISSING=$(firewall_missing "$@"); fi
if [ -n "$MISSING" ]; then
  say "本机防火墙($FIREWALL)还没放行:$MISSING" "The local firewall ($FIREWALL) does not allow yet: $MISSING"
  RV_FIREWALL="${RV_FIREWALL:-}"
  ask RV_FIREWALL '现在自动放行这些端口吗?(y/N)' 'Open these ports now? (y/N)' 'n'
  if yes "$RV_FIREWALL"; then
    # 规则之间以空格分隔,这里需要按词拆开
    firewall_open $MISSING
    MISSING=''
  else
    warn "未改动防火墙,请稍后手动放行:$MISSING" "the firewall was left unchanged; open these later yourself: $MISSING"
  fi
fi

say '' ''
say "安装目录:$DIR" "Directory: $DIR"
say "访问地址:https://$DOMAIN" "Address:   https://$DOMAIN"
if [ "$PROXY" = caddy ]; then say '接入方式:Caddy 自动 HTTPS(80/443)' 'Access:    Caddy automatic HTTPS (80/443)'
else say "接入方式:仅本机 127.0.0.1:$PORT(由你的反代提供 HTTPS)" "Access:    local 127.0.0.1:$PORT only (your proxy provides HTTPS)"; fi
say "镜像:    $IMAGE" "Image:     $IMAGE"
if [ "$SFU" = 1 ]; then
  say "音频转发:开启,公网 IP $PUBLIC_IP" "Relay:     on, public IP $PUBLIC_IP"
else
  say '音频转发:关闭(网状直连,适合 12 人以内)' 'Relay:     off (peer-to-peer, best for up to 12 people)'
fi
if [ "$TURN" = 1 ]; then say "TURN 中继:本机 coturn,turn:$PUBLIC_IP:3478" "TURN:      local coturn, turn:$PUBLIC_IP:3478"; fi
RV_YES="${RV_YES:-}"
ask RV_YES '确认开始安装?(y/N)' 'Start the installation? (y/N)' 'n'
yes "$RV_YES" || [ "$RV_YES" = 1 ] || die "已取消" "cancelled"

# ---------- 写配置 ----------
OWNER_CODE=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
[ "${#OWNER_CODE}" -eq 48 ] || die "生成会长恢复码失败" "failed to generate the owner recovery code"
TURN_SECRET=''
if [ "$TURN" = 1 ]; then TURN_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n'); fi
mkdir -p "$DIR"
umask 077
{
  echo '# 由 install.sh 生成。物理恢复码 OWNER_CODE 用于首次网页初始化与找回站长密码,请妥善保管'
  echo '# 发信(SMTP)与 TURN 中继也可在网页「站长管理 → 网络与发信」里热配置,面板里保存的优先于这里的环境变量'
  echo 'HOST=0.0.0.0'
  echo 'PORT=7419'
  echo "PUBLIC_ORIGIN=https://$DOMAIN"
  echo "GUILD_NAME='$NAME'"
  echo "OWNER_CODE=$OWNER_CODE"
  echo 'TRUST_PROXY=1'
  echo "DOMAIN=$DOMAIN"
  echo "RALLYVOX_IMAGE=$IMAGE"
  if [ "$SFU" = 1 ]; then
    echo 'SFU_BIN=/usr/local/bin/rallyvox-sfu'
    echo "SFU_PUBLIC_IP=$PUBLIC_IP"
  fi
  if [ "$TURN" = 1 ]; then
    echo "TURN_URLS=turn:$PUBLIC_IP:3478?transport=udp,turn:$PUBLIC_IP:3478?transport=tcp"
    echo "TURN_SECRET=$TURN_SECRET"
  fi
} > "$DIR/.env"
umask 022
write_compose
if [ "$PROXY" = caddy ]; then write_caddyfile; fi
if [ "$TURN" = 1 ]; then write_turn_conf "$PUBLIC_IP" "$LOCAL_IP" "$HOSTNAME_ONLY" "$DIR/turnserver.conf"; fi
# 记下安装目录,管理命令 rallyvox 据此定位
printf '%s\n' "$DIR" > "$DIR_FILE"

# 音频转发:调大 UDP 收发缓冲,几百人同时在线时内核不丢包(容器内改不了,改宿主机)
if [ "$SFU" = 1 ]; then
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
  if curl -fs -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/api/state"; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "服务 60 秒内没有就绪,查看日志:cd $DIR && docker compose logs" "the server was not ready within 60 seconds; see the logs: cd $DIR && docker compose logs"

# ---------- 安装宿主机管理命令 rallyvox:在本地仓库里直接运行时用同目录的 rallyvox.sh,否则从官网下载 ----------
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/rallyvox.sh" ]; then
  cp "$SCRIPT_DIR/rallyvox.sh" "$CLI_PATH"
else
  curl -fsSL "$CLI_URL" -o "$CLI_PATH" || warn "下载管理命令失败,稍后可手动安装:curl -fsSL $CLI_URL -o $CLI_PATH" \
    "could not download the management command; install it later: curl -fsSL $CLI_URL -o $CLI_PATH"
fi
if [ -f "$CLI_PATH" ]; then chmod 755 "$CLI_PATH"; fi

SETUP_TOKEN=$(setup_token "$OWNER_CODE")
say '' ''
say '✔ 安装完成' '✔ Installed'
say '在浏览器打开下面的一次性初始化链接,4 步完成开服(创建站长账号、站点与首个社区、可选发信):' \
    'Open this one-time setup link in a browser and finish in 4 steps (admin account, site and first community, optional email):'
say '' ''
printf '    \033[1;32mhttps://%s/?setup=%s\033[0m\n' "$DOMAIN" "$SETUP_TOKEN"
say '' ''
say "初始化完成后链接即作废;物理恢复码 OWNER_CODE 已保存在 $DIR/.env(找回站长密码用)。" \
    "The link stops working once setup is done; the recovery code OWNER_CODE is saved in $DIR/.env (for resetting the admin password)."
if [ "$PROXY" = none ]; then
  say "请让你的反代把 https://$DOMAIN 转发到 http://127.0.0.1:$PORT,nginx 关键配置:" "Point your proxy for https://$DOMAIN at http://127.0.0.1:$PORT; key nginx settings:"
  printf '%s\n' '    location / {' "        proxy_pass http://127.0.0.1:$PORT;" '        proxy_http_version 1.1;' '        proxy_set_header Host $host;' \
    '        proxy_set_header X-Real-IP $remote_addr;' '        proxy_buffering off;' '        proxy_read_timeout 1h;' '    }'
fi
ports=''
if [ "$PROXY" = caddy ]; then ports='TCP 80/443'; fi
if [ "$SFU" = 1 ]; then ports="${ports:+$ports, }UDP/TCP $SFU_PORTS"; fi
if [ "$TURN" = 1 ]; then ports="${ports:+$ports, }UDP/TCP 3478, UDP 49160-50160"; fi
if [ -n "$ports" ]; then
  say "云服务器安全组还要放行:$ports(装好后可在网页向导第 1 步点「测试语音 UDP 连通性」实测)" \
      "Also open these in your cloud security group: $ports (then use Test voice UDP connectivity in step 1 of the web setup)"
fi
if [ -n "$MISSING" ]; then warn "本机防火墙还没放行:$MISSING" "the local firewall still blocks: $MISSING"; fi
say '日常运维(状态、日志、升级、备份恢复、换域名、TURN 中继等)随时输入:sudo rallyvox' \
    'For day-to-day operations (status, logs, upgrades, backups, domain, TURN relay and more) run: sudo rallyvox'
say '需要独立中继节点时,在中继机上运行:curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh' \
    'For a separate relay server, run this on it: curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh'
