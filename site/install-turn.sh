#!/bin/sh
# RallyVox 独立 TURN 中继节点一键脚本:主服在海外 / 高配机,另拿一台香港 / 日本 / 新加坡 / 国内中转机专跑 coturn 中继。
# 探测公网与内网 IPv4 → 生成共享密钥与 turnserver.conf(与 deploy/turnserver.conf 同一安全基线)→ 优先用 Docker 启动 coturn/coturn:4.6,
# 没有 Docker 或拉不动 Docker Hub 时改用系统包(apt / dnf)+ systemd → 检测本机防火墙 → 打印两行配置,贴进主服网页「站长管理 → 网络与发信 → TURN 中继」即可。
# 用法(Linux 服务器,root):curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh
# 可用环境变量预先回答:RV_TURN_IP 公网 IPv4  RV_TURN_LOCAL_IP 内网 IPv4  RV_TURN_REALM 域(默认 rallyvox)
#   RV_TURN_SECRET 共享密钥(默认随机 48 位)  RV_TURN_METHOD 安装方式(docker / native,默认自动)  RV_FIREWALL 自动放行防火墙(y/n)  RV_YES=1 跳过确认
set -eu

TURN_DIR="${RV_TURN_DIR:-/opt/rallyvox-turn}"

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

# ---------- 以下几个函数与 install.sh 中的同名函数保持一致(逐字相同,改一处须两边同步) ----------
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
    echo '    env_file: .env'
    echo '    read_only: true'
    echo '    ports:'
    echo "      - \"127.0.0.1:$PORT:7419\""
    if [ "$SFU" = 1 ]; then echo "      - \"$SFU_PORTS:$SFU_PORTS/udp\""; fi
    echo '    volumes:'
    echo '      - guild-data:/app/data'
    if [ "$PROXY" = caddy ]; then
      echo '  caddy:'
      echo '    image: caddy:2-alpine'
      echo '    restart: unless-stopped'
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

# ---------- 中继节点自用 ----------
has_compose() { command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; }
# Docker 方式:同目录 compose.yaml + .env(密钥)+ turnserver.conf;启动时把密钥合成进临时配置,配置文件本身不含密钥
install_docker() {
  mkdir -p "$TURN_DIR"
  write_turn_conf "$PUBLIC_IP" "$LOCAL_IP" "$REALM" "$TURN_DIR/turnserver.conf"
  umask 077
  printf 'TURN_SECRET=%s\n' "$SECRET" > "$TURN_DIR/.env"
  umask 022
  cat > "$TURN_DIR/compose.yaml" <<'YAML'
# 由 install-turn.sh 生成:独立 coturn 中继(主机网络,共享密钥在同目录 .env)
services:
  coturn:
    image: coturn/coturn:4.6
    restart: unless-stopped
    network_mode: host
    environment:
      TURN_SECRET: ${TURN_SECRET}
    tmpfs:
      - /tmp:mode=1777
    volumes:
      - ./turnserver.conf:/etc/coturn/turnserver.conf:ro
    entrypoint:
      - sh
      - -ec
      - |
        config=$$(mktemp /tmp/turnserver.XXXXXX)
        { cat /etc/coturn/turnserver.conf; printf '\nstatic-auth-secret=%s\n' "$${TURN_SECRET:?}"; } > "$$config"
        unset TURN_SECRET
        exec turnserver -c "$$config"
YAML
  (cd "$TURN_DIR" && docker compose pull) || return 1
  (cd "$TURN_DIR" && docker compose up -d)
}
# 系统包方式:apt / dnf 安装 coturn,写系统配置(原配置先备份)并用 systemd 常驻
install_native() {
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update >/dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y coturn >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y coturn >/dev/null || die "dnf 装不上 coturn(RHEL 系可能需要先启用 EPEL:dnf install -y epel-release)" \
      "dnf could not install coturn (RHEL-like systems may need EPEL first: dnf install -y epel-release)"
  else
    die "没有 Docker,也没有 apt / dnf,无法安装 coturn" "neither Docker nor apt / dnf is available to install coturn"
  fi
  if [ -d /etc/coturn ]; then conf=/etc/coturn/turnserver.conf; else conf=/etc/turnserver.conf; fi
  if [ -f "$conf" ]; then cp "$conf" "$conf.bak-$(date +%Y%m%d-%H%M%S)"; fi
  write_turn_conf "$PUBLIC_IP" "$LOCAL_IP" "$REALM" "$conf"
  printf 'static-auth-secret=%s\n' "$SECRET" >> "$conf"
  # 配置含密钥:只给 root 与 coturn 的运行用户组读
  chmod 640 "$conf"
  for group in turnserver coturn; do if getent group "$group" >/dev/null 2>&1; then chgrp "$group" "$conf"; break; fi; done
  if [ -f /etc/default/coturn ]; then sed -i 's/^#*[[:space:]]*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn; fi
  systemctl enable coturn >/dev/null 2>&1 || true
  systemctl restart coturn
}

# ---------- 环境检查与提问 ----------
[ "$(id -u)" = 0 ] || die "请用 root 运行:sudo sh install-turn.sh" "please run as root: sudo sh install-turn.sh"
command -v curl >/dev/null 2>&1 || die "需要 curl(Debian / Ubuntu:apt install curl)" "curl is required (Debian / Ubuntu: apt install curl)"
RV_TURN_IP="${RV_TURN_IP:-}"
ask RV_TURN_IP '本机公网 IPv4' 'Public IPv4 of this server' "$(detect_public_ip)"
PUBLIC_IP=$RV_TURN_IP
is_ipv4 "$PUBLIC_IP" || die "公网 IP 格式不对:$PUBLIC_IP" "invalid public IP: $PUBLIC_IP"
LOCAL_IP="${RV_TURN_LOCAL_IP:-$(detect_local_ip)}"
if [ -n "$LOCAL_IP" ]; then is_ipv4 "$LOCAL_IP" || die "内网 IP 格式不对:$LOCAL_IP" "invalid local IP: $LOCAL_IP"; fi
REALM="${RV_TURN_REALM:-rallyvox}"
printf '%s' "$REALM" | grep -Eq '^[A-Za-z0-9.-]{1,64}$' || die "RV_TURN_REALM 只能含字母、数字、点和横线:$REALM" "RV_TURN_REALM may only contain letters, digits, dots and dashes: $REALM"
SECRET="${RV_TURN_SECRET:-$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')}"
{ [ "${#SECRET}" -ge 16 ] && [ "${#SECRET}" -le 256 ] && printf '%s' "$SECRET" | grep -Eq '^[A-Za-z0-9_-]+$'; } || die "共享密钥须为 16–256 位字母、数字、下划线或横线" "the shared secret must be 16-256 letters, digits, underscores or dashes"
METHOD="${RV_TURN_METHOD:-}"
if [ -z "$METHOD" ]; then if has_compose; then METHOD=docker; else METHOD=native; fi; fi
case "$METHOD" in docker|native) ;; *) die "RV_TURN_METHOD 只能是 docker 或 native:$METHOD" "RV_TURN_METHOD must be docker or native: $METHOD" ;; esac
if [ "$METHOD" = docker ] && ! has_compose; then die "没有 Docker Compose v2,可改用 RV_TURN_METHOD=native" "Docker Compose v2 is missing; use RV_TURN_METHOD=native instead"; fi
if [ -n "$(port_user u 3478)$(port_user t 3478)" ]; then
  say '端口 3478 已被占用:' 'Port 3478 is already in use:' >&2
  port_user u 3478 >&2
  port_user t 3478 >&2
  die "请先停掉占用 3478 的程序(可能已装过 coturn)" "stop whatever uses port 3478 first (coturn may already be installed)"
fi

say '' ''
if [ -n "$LOCAL_IP" ] && [ "$LOCAL_IP" != "$PUBLIC_IP" ]; then say "公网 / 内网:$PUBLIC_IP / $LOCAL_IP" "Public / local: $PUBLIC_IP / $LOCAL_IP"; else say "公网 IP:  $PUBLIC_IP" "Public IP: $PUBLIC_IP"; fi
if [ "$METHOD" = docker ]; then say "安装方式:Docker(coturn/coturn:4.6,目录 $TURN_DIR)" "Method:    Docker (coturn/coturn:4.6, directory $TURN_DIR)"; else say '安装方式:系统包 coturn + systemd' 'Method:    system coturn package + systemd'; fi
RV_YES="${RV_YES:-}"
ask RV_YES '确认开始安装?(y/N)' 'Start the installation? (y/N)' 'n'
yes "$RV_YES" || [ "$RV_YES" = 1 ] || die "已取消" "cancelled"

# ---------- 安装:Docker 拉不动(国内常见)时自动回落系统包 ----------
if [ "$METHOD" = docker ] && ! install_docker; then
  warn "拉取 coturn 镜像失败(国内服务器访问 Docker Hub 常见),改用系统包安装" "pulling the coturn image failed (common when Docker Hub is unreachable); falling back to the system package"
  METHOD=native
fi
if [ "$METHOD" = native ]; then install_native; fi

# ---------- 本机防火墙 ----------
MISSING=''
if [ -n "$(firewall_kind)" ]; then MISSING=$(firewall_missing 3478/udp 3478/tcp 49160:50160/udp); fi
if [ -n "$MISSING" ]; then
  say "本机防火墙($(firewall_kind))还没放行:$MISSING" "The local firewall ($(firewall_kind)) does not allow yet: $MISSING"
  RV_FIREWALL="${RV_FIREWALL:-}"
  ask RV_FIREWALL '现在自动放行这些端口吗?(y/N)' 'Open these ports now? (y/N)' 'n'
  if yes "$RV_FIREWALL"; then
    # 规则之间以空格分隔,这里需要按词拆开
    firewall_open $MISSING
    MISSING=''
  fi
fi

say '' ''
say '✔ TURN 中继已启动。把下面两行填进主服网页「站长管理 → 网络与发信 → TURN 中继」并保存,无需重启:' \
    '✔ The TURN relay is running. Paste these two lines into the main server (Server admin → Network & email → TURN relay) and save; no restart needed:'
# Keep the localized label and print both transports as one configuration value.
{
say "  TURN 地址:turn:$PUBLIC_IP:3478" "  TURN URL:   turn:$PUBLIC_IP:3478"
} | sed "s|turn:[^ ]*:3478$|turn:$PUBLIC_IP:3478?transport=udp,turn:$PUBLIC_IP:3478?transport=tcp|"
say "  共享密钥:$SECRET" "  Secret:     $SECRET"
say '云服务器安全组须放行:UDP/TCP 3478 与 UDP 49160-50160。' 'Your cloud security group must allow UDP/TCP 3478 and UDP 49160-50160.'
if [ -n "$MISSING" ]; then warn "本机防火墙还没放行:$MISSING" "the local firewall still blocks: $MISSING"; fi
