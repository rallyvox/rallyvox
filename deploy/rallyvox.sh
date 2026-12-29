#!/bin/sh
# RallyVox 宿主机管理菜单,由 install.sh 安装为 /usr/local/bin/rallyvox。须 root 运行:sudo rallyvox
# 不带参数进入数字菜单;也可直达子命令:rallyvox status | logs | update | backup | restore | domain | turn | code | restart | clean | uninstall
# 自动定位安装目录:RV_DIR → /etc/rallyvox.dir → /opt/rallyvox → /opt/echo-guild → /opt/echo-guild-docker(哪个目录下同时有 compose.yaml 与 .env 就用哪个)。
# 服务名默认 rallyvox,老服务器的 compose 用了别的名字时自动识别(也可用 RV_SERVICE 指定)。
# 提示语言:默认英文,语言环境含 zh 时中文;RALLYVOX_LANG=zh|en 可强制指定。
set -eu

SFU_PORTS='3479-3486'
SYSCTL_FILE="${RV_SYSCTL_FILE:-/etc/sysctl.d/90-rallyvox.conf}"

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

# ---------- 管理菜单自用的工具 ----------
# 读一行输入到 ANSWER(菜单里每次都要重新问,不用 ask 的「已有值就不问」)
input() {
  if [ "$ZH" = 1 ]; then printf '%s: ' "$1"; else printf '%s: ' "$2"; fi
  ANSWER=''
  if [ -n "$TTY" ]; then IFS= read -r ANSWER < "$TTY" || ANSWER=''; fi
}
confirm() {
  input "$1(y/N)" "$2 (y/N)"
  yes "$ANSWER"
}
stamp() { date +%Y%m%d-%H%M%S; }
# .env 读写:取最后一次出现的值(去掉成对引号);改写时保持 600 权限
env_get() { sed -n "s/^$1=//p" "$DIR/.env" | tail -n 1 | sed "s/^'\(.*\)'\$/\1/; s/^\"\(.*\)\"\$/\1/"; }
env_set() {
  awk -v k="$1" -v v="$2" 'index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next } { print } END { if (!done) print k "=" v }' "$DIR/.env" > "$DIR/.env.tmp"
  chmod 600 "$DIR/.env.tmp"
  mv "$DIR/.env.tmp" "$DIR/.env"
}
env_del() {
  awk -v k="$1" 'index($0, k "=") != 1' "$DIR/.env" > "$DIR/.env.tmp"
  chmod 600 "$DIR/.env.tmp"
  mv "$DIR/.env.tmp" "$DIR/.env"
}
env_image() { image=$(env_get RALLYVOX_IMAGE); [ -n "$image" ] || image=$(env_get ECHO_IMAGE); printf '%s' "${image:-ghcr.io/rallyvox/rallyvox:stable}"; }
find_dir() {
  for dir in "${RV_DIR:-}" "$(cat /etc/rallyvox.dir 2>/dev/null || true)" /opt/rallyvox /opt/echo-guild /opt/echo-guild-docker; do
    if [ -n "$dir" ] && [ -f "$dir/compose.yaml" ] && [ -f "$dir/.env" ]; then DIR=$dir; return 0; fi
  done
  die "没找到安装目录(需同时有 compose.yaml 与 .env);可用 RV_DIR=<目录> sudo -E rallyvox 指定" \
    "no install directory found (it needs both compose.yaml and .env); set one with RV_DIR=<dir> sudo -E rallyvox"
}
dc() { (cd "$DIR" && docker compose "$@"); }
# 从现有配置推断:服务名、本机端口、接入方式、是否开着转发与本机中继(老服务器零迁移)
load_config() {
  SERVICE="${RV_SERVICE:-rallyvox}"
  services=$(dc config --services 2>/dev/null || true)
  if ! printf '%s\n' "$services" | grep -qx "$SERVICE"; then
    SERVICE=$(printf '%s\n' "$services" | grep -vx -e caddy -e coturn | head -n 1)
  fi
  [ -n "$SERVICE" ] || die "compose.yaml 里没有找到服务端" "no server service found in compose.yaml"
  PORT=$(sed -n 's/.*"\{0,1\}127\.0\.0\.1:\([0-9]*\):7419.*/\1/p' "$DIR/compose.yaml" | head -n 1)
  [ -n "$PORT" ] || PORT=7419
  # 按真实服务列表判断:接入外部共享 Caddy 时 compose.yaml 里的「networks: caddy:」不算内置 Caddy
  if printf '%s\n' "$services" | grep -qx caddy; then PROXY=caddy; else PROXY=none; fi
  # coturn 同样按服务列表判断(networks: / volumes: 下同名的键不算)
  if printf '%s\n' "$services" | grep -qx coturn; then TURN=1; else TURN=0; fi
  if [ -n "$(env_get SFU_BIN)" ]; then SFU=1; else SFU=0; fi
}
healthy() { curl -fs -o /dev/null --max-time 3 "http://127.0.0.1:$PORT/api/state"; }
wait_ready() {
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    if healthy; then say '✔ 服务已就绪' '✔ The server is ready'; return 0; fi
    sleep 2
  done
  say "✘ 服务 60 秒内没有就绪,查看日志:sudo rallyvox logs" "✘ The server was not ready within 60 seconds; check the logs: sudo rallyvox logs"
  return 1
}
# 改写 compose.yaml 前留一份原文件(老服务器可能有手改过的配置)
rewrite_compose() {
  bak="$DIR/compose.yaml.bak-$(stamp)"
  # 同一秒内连改两次时保留更早的那份
  [ -e "$bak" ] || cp "$DIR/compose.yaml" "$bak"
  write_compose
}

# ---------- [4] 在线热备:容器内 VACUUM INTO 到 /app/data/backups,再拷到宿主机 $DIR/backups(不挂宿主机目录,没有 UID 权限问题) ----------
backup_now() {
  name="${1:-manual}-$(stamp).db"
  say "正在备份 $name …" "Backing up $name ..."
  dc exec -T "$SERVICE" sh -c 'mkdir -p /app/data/backups && exec node --disable-warning=ExperimentalWarning server/backup.mjs /app/data "$1"' sh "/app/data/backups/$name" \
    || { say '✘ 备份失败(服务需在运行)' '✘ Backup failed (the server must be running)'; return 1; }
  mkdir -p "$DIR/backups"
  dc cp "$SERVICE:/app/data/backups/$name" "$DIR/backups/$name" >/dev/null
  say "✔ 已备份:$DIR/backups/$name($(du -h "$DIR/backups/$name" | cut -f1))" "✔ Backed up: $DIR/backups/$name ($(du -h "$DIR/backups/$name" | cut -f1))"
}

# ---------- [5] 从历史备份恢复:宿主机 $DIR/backups 与容器内 /app/data/backups 的快照一起列出 ----------
restore_backup() {
  # 两端用同一段 sh 枚举。先检查目录权限,否则通配符未展开会把读取失败当成空目录。
  scan='dir=$1
    [ -x "${dir%/*}" ] || exit 1
    [ -e "$dir" ] || exit 0
    [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ] || exit 1
    set --
    for file in "$dir"/*.db; do
      [ -f "$file" ] && [ ! -L "$file" ] || continue
      case "$file" in *[[:cntrl:]]*) exit 1 ;; esac
      set -- "$@" "$file"
    done
    if [ "$#" -gt 0 ]; then ls -1t "$@"; fi'
  host=$(sh -c "$scan" sh "$DIR/backups") || {
    warn "无法读取宿主机备份目录 $DIR/backups" "Could not read the host backup directory $DIR/backups"
    return 1
  }
  # 探测后容器也可能崩溃,exec 失败时同样改用临时容器。
  if ! { dc ps --status running --services | grep -Fxq "$SERVICE" &&
         volume=$(dc exec -T "$SERVICE" sh -c "$scan" sh /app/data/backups < /dev/null); } &&
     ! volume=$(dc run --rm --no-deps -T --entrypoint sh "$SERVICE" -c "$scan" sh /app/data/backups < /dev/null); then
    warn '无法读取容器数据卷中的备份目录 /app/data/backups,请检查卷挂载与权限' 'Could not read /app/data/backups in the container data volume. Check the volume mount and permissions.'
    [ -n "$host" ] || return 1
    volume=''
  fi
  if [ -z "$host" ] && [ -z "$volume" ]; then
    say '还没有任何备份快照' 'No snapshots yet'
    return 0
  fi
  list=$(
    printf '%s\n' "$host" | sed '/^$/d; s/^/host /'
    printf '%s\n' "$volume" | sed '/^$/d; s/^/volume /'
  )
  printf '%s\n' "$list" | awk '{ printf "  %2d) %s %s\n", NR, ($1 == "host" ? "[host]  " : "[volume]"), substr($0, length($1) + 2) }'
  input '选择要恢复的编号(回车取消)' 'Number to restore (Enter to cancel)'
  case "$ANSWER" in ''|0*|*[!0-9]*) return 0 ;; esac
  pick=$(printf '%s\n' "$list" | awk -v n="$ANSWER" 'NR == n')
  [ -n "$pick" ] || return 0
  where=${pick%% *}
  file=${pick#* }
  confirm "将用 $file 覆盖当前数据库(会先停服并把当前库另存为 before-restore-*.db),确认" "This replaces the current database with $file (the server stops and the current database is saved as before-restore-*.db). Continue" || return 0
  at=$(stamp)
  script='set -eu
    cd /app/data
    mkdir -p backups
    work=$(mktemp -d .restore.XXXXXX)
    cleanup() {
      if [ -f guild.db.restore ]; then
        for part in guild.db-wal guild.db-shm; do
          if [ -f "$work/old-$part" ]; then mv "$work/old-$part" "$part"; fi
        done
      fi
      rm -f guild.db.restore guild.db.restore-wal guild.db.restore-shm
      rm -rf "$work"
    }
    trap cleanup EXIT
    rm -f guild.db.restore guild.db.restore-wal guild.db.restore-shm
    if [ "$2" = host ]; then cat > guild.db.restore; else cp "$3" guild.db.restore; fi
    validate() {
      node --disable-warning=ExperimentalWarning -e "
        const db = new (require(\"node:sqlite\").DatabaseSync)(process.argv[1], { readOnly: true });
        try {
          db.prepare(\"SELECT kind, id, body FROM docs LIMIT 1\").get();
          if (db.prepare(\"PRAGMA integrity_check\").get().integrity_check !== \"ok\") process.exitCode = 1;
        } finally { db.close(); }
      " "$1"
    }
    validate guild.db.restore
    backup=
    if [ -f guild.db ]; then
      dest=backups/before-restore-$1
      mkdir "$work/live"
      for part in guild.db guild.db-wal guild.db-shm; do
        if [ -f "$part" ]; then cp "$part" "$work/live/"; fi
      done
      if [ "$4" = raw ]; then
        mv "$work/live" "$dest.raw"
        backup=$PWD/$dest.raw
      elif node --disable-warning=ExperimentalWarning /app/server/backup.mjs "$work/live" "$work/snapshot" && validate "$work/snapshot"; then
        mv "$work/snapshot" "$dest.db"
        backup=$PWD/$dest.db
      else
        exit 42
      fi
    fi
    for part in guild.db-wal guild.db-shm; do
      if [ -f "$part" ]; then mv "$part" "$work/old-$part"; fi
    done
    mv guild.db.restore guild.db
    echo "$backup"'
  apply_restore() {
    if [ "$where" = host ]; then
      dc run --rm --no-deps -T --entrypoint sh "$SERVICE" -c "$script" sh "$at" host "$file" "$1" < "$file"
    else
      dc run --rm --no-deps -T --entrypoint sh "$SERVICE" -c "$script" sh "$at" volume "$file" "$1" < /dev/null
    fi
  }
  (
    abort_restore() {
      warn "已中止恢复，线上数据库未被替换。" "Restore aborted before replacing the live database."
      dc up -d || warn "服务重启失败，请检查日志。" "Service restart failed. Check the logs."
    }
    trap abort_restore EXIT
    trap 'exit 1' HUP INT TERM
    dc stop "$SERVICE" || exit 1
    backup=$(apply_restore normal) || {
      [ "$?" = 42 ] || exit 1
      [ -n "$TTY" ] || {
        warn "原始库文件隔离恢复需要交互确认。" "Interactive confirmation required for raw recovery."
        exit 1
      }
      confirm "安全备份失败，是否先留存原始库文件并继续恢复" \
        "Safety backup failed. Save raw database files and continue restore" || exit 1
      backup=$(apply_restore raw) || exit 1
    }
    trap - EXIT
    if ! dc up -d || ! wait_ready; then
      warn "数据库已替换，但服务未就绪，请检查日志。" \
        "Database replaced, but the service is not ready. Check the logs."
      if [ -n "$backup" ]; then warn "数据卷内安全备份：$backup" "Safety backup in the volume: $backup"; fi
      exit 1
    fi
    say "已恢复 $file" "Restored $file"
    if [ -n "$backup" ]; then say "数据卷内安全备份：$backup" "Safety backup in the volume: $backup"; fi
  )
}

# 当前配置需要放行的端口(防火墙检查与提示共用)
needed_rules() {
  rules=''
  if [ "$PROXY" = caddy ]; then rules='80/tcp 443/tcp'; fi
  if [ "$SFU" = 1 ]; then rules="$rules 3479:3486/udp 3479:3486/tcp"; fi
  if [ "$TURN" = 1 ]; then rules="$rules 3478/udp 3478/tcp 49160:50160/udp"; fi
  printf '%s' "$rules"
}
# 本机防火墙还没放行时询问是否一键放行
offer_firewall() {
  kind=$(firewall_kind)
  [ -n "$kind" ] || return 0
  # 规则之间以空格分隔,这里需要按词拆开
  missing=$(firewall_missing $(needed_rules))
  [ -n "$missing" ] || return 0
  say "本机防火墙($kind)还没放行:$missing" "The local firewall ($kind) does not allow yet: $missing"
  if confirm '现在自动放行吗' 'Open them now'; then firewall_open $missing; say '✔ 已放行' '✔ Opened'; fi
}

# ---------- [1] 运行状态与语音体检 ----------
show_status() {
  say "安装目录:$DIR" "Directory: $DIR"
  image=$(env_image)
  say "镜像:    $image" "Image:     $image"
  # 标签可能已经指向新镜像。优先看现有容器(含停服),尚未创建才看本地标签。
  container=$(dc ps -q "$SERVICE" 2>/dev/null || true)
  [ -n "$container" ] || container=$(dc ps -aq "$SERVICE" 2>/dev/null || true)
  env_format='{{range .Config.Env}}{{println .}}{{end}}'
  if [ -n "$container" ]; then
    info=$(docker inspect --format "{{println .Image}}$env_format" "$container" 2>/dev/null || true)
  else
    info=$(docker image inspect --format "{{println .Id}}$env_format" "$image" 2>/dev/null || true)
  fi
  id=$(printf '%s\n' "$info" | head -n 1)
  build=$(printf '%s\n' "$info" | sed -n 's/^RALLYVOX_BUILD_SHA=//p')
  built_at=$(printf '%s\n' "$info" | sed -n 's/^RALLYVOX_BUILD_TIME=//p')
  if printf '%s\n' "$build" | grep -Eq '^[0-9a-fA-F]{7,40}$'; then
    build=$(printf '%.7s' "$build" | tr 'A-F' 'a-f')
  fi
  digest=''
  if [ -n "$id" ]; then
    digest=$(docker image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$id" 2>/dev/null || true)
    [ -n "$digest" ] || digest=$(printf '%.12s' "${id#sha256:}")
  fi
  say "构建号:  ${build:-未记录}" "Build:     ${build:-unknown}"
  say "构建时间:${built_at:-未记录}" "Built at:  ${built_at:-unknown}"
  say "摘要/ID: ${digest:-未记录}" "Digest/ID: ${digest:-unknown}"
  say "访问地址:https://$(env_get DOMAIN)" "Address:   https://$(env_get DOMAIN)"
  if [ "$PROXY" = caddy ]; then say '接入方式:Caddy 自动 HTTPS' 'Access:    Caddy automatic HTTPS'; else say "接入方式:仅本机 127.0.0.1:$PORT(自有反代)" "Access:    local 127.0.0.1:$PORT (your own proxy)"; fi
  dc ps
  if healthy; then say "✔ 服务探活正常(127.0.0.1:$PORT)" "✔ The server answers on 127.0.0.1:$PORT"; else say "✘ 服务没有响应(127.0.0.1:$PORT)" "✘ The server does not answer on 127.0.0.1:$PORT"; fi
  if [ "$SFU" = 1 ]; then
    say "音频转发:开启,公网 IP $(env_get SFU_PUBLIC_IP),UDP $SFU_PORTS" "Audio relay: on, public IP $(env_get SFU_PUBLIC_IP), UDP $SFU_PORTS"
    if [ -z "$(port_user u 3479)" ]; then say '  ✘ 本机没有在监听 UDP 3479' '  ✘ Nothing is listening on UDP 3479'; fi
    if [ "$(env_get SFU_TCP)" != 0 ]; then
      printf 'Passive ICE-TCP: TCP %s\n' "$SFU_PORTS"
      if [ -z "$(port_user t 3479)" ]; then printf '%s\n' '  Nothing is listening on TCP 3479'; fi
    fi
  else
    say '音频转发:关闭(点对点直连)' 'Audio relay: off (peer-to-peer)'
  fi
  if [ "$TURN" = 1 ]; then
    say "TURN 中继:本机 coturn,$(env_get TURN_URLS)" "TURN relay: local coturn, $(env_get TURN_URLS)"
    if [ -z "$(port_user u 3478)" ]; then say '  ✘ 本机没有在监听 UDP 3478' '  ✘ Nothing is listening on UDP 3478'; fi
  elif [ -n "$(env_get TURN_URLS)" ]; then
    say "TURN 中继:$(env_get TURN_URLS)" "TURN relay: $(env_get TURN_URLS)"
  else
    say 'TURN 中继:.env 未配置(也可能在网页站长面板里配置)' 'TURN relay: not set in .env (it may be set in the web admin panel)'
  fi
  kind=$(firewall_kind)
  if [ -n "$kind" ]; then
    missing=$(firewall_missing $(needed_rules))
    if [ -n "$missing" ]; then say "本机防火墙($kind)未放行:$missing" "Local firewall ($kind) blocks: $missing"; else say "本机防火墙($kind)已放行所需端口" "Local firewall ($kind) allows the needed ports"; fi
  fi
  say '云服务器安全组也要放行上述端口;可在网页「站长管理 → 概览与运维」点「测试语音 UDP 连通性」实测。' \
      'Your cloud security group must allow the same ports; test it in the web admin panel (Overview → Test voice UDP connectivity).'
  say '最近的备份:' 'Recent backups:'
  ls -lt "$DIR"/backups/*.db 2>/dev/null | head -n 3 | awk '{ print "  [host]   " $6 " " $7 " " $8 "  " $5 "  " $9 }' || true
  dc exec -T "$SERVICE" sh -c 'ls -lt /app/data/backups/*.db 2>/dev/null | head -n 3' 2>/dev/null | awk '{ print "  [volume] " $6 " " $7 " " $8 "  " $5 "  " $9 }' || true
}

# ---------- [2] 实时日志:Ctrl+C 回到菜单 ----------
show_logs() {
  trap 'true' INT
  dc logs -f --tail=100 || true
  trap - INT
}

# ---------- [3] 先热备再升级 ----------
upgrade() {
  backup_now pre-upgrade || confirm '升级前备份失败,仍然继续升级' 'The pre-upgrade backup failed. Upgrade anyway' || return 0
  dc pull
  dc up -d
  wait_ready
}

# ---------- [6] 域名 / 接入方式 / 公网 IP ----------
network_menu() {
  say '  1) 更换域名' '  1) Change the domain'
  if [ "$PROXY" = caddy ]; then say '  2) 改为仅本机端口(自有 Nginx / 宝塔 / 8443 反代)' '  2) Switch to a local port only (your own Nginx / panel / :8443 proxy)'
  else say '  2) 改为 Caddy 自动 HTTPS(80/443)' '  2) Switch to Caddy automatic HTTPS (80/443)'; fi
  say '  3) 更新音频转发公网 IP(SFU_PUBLIC_IP)' '  3) Update the audio relay public IP (SFU_PUBLIC_IP)'
  say '  4) 启用 / 关闭泛子域名自动 HTTPS(Caddy On-Demand TLS)' '  4) Turn wildcard-subdomain automatic HTTPS on / off (Caddy On-Demand TLS)'
  input '选择(回车返回)' 'Choose (Enter to go back)'
  case "$ANSWER" in
    1)
      input '新域名(仅本机端口模式可带端口,如 voice.example.com:8443)' 'New domain (a port is allowed in local-port mode, e.g. voice.example.com:8443)'
      domain=$(printf '%s' "$ANSWER" | tr 'A-Z' 'a-z')
      if [ "$PROXY" = caddy ]; then pattern='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'; else pattern='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(:[0-9]{1,5})?$'; fi
      printf '%s' "$domain" | grep -Eq "$pattern" || { say "域名格式不对:$ANSWER" "Invalid domain: $ANSWER"; return 0; }
      env_set DOMAIN "$domain"
      env_set PUBLIC_ORIGIN "https://$domain"
      dc up -d
      wait_ready || true
      say "✔ 已改为 https://$domain(请确认域名已解析到本机)" "✔ Now https://$domain (make sure the domain points at this server)" ;;
    2)
      if [ "$PROXY" = caddy ]; then
        PROXY=none
      else
        if [ -n "$(port_user t 80)$(port_user t 443)" ]; then say '✘ 80/443 已被占用,不能切换到 Caddy' '✘ Ports 80/443 are in use; cannot switch to Caddy'; return 0; fi
        domain=$(env_get DOMAIN)
        case "$domain" in *:*) say "✘ Caddy 模式的域名不能带端口:$domain,请先更换域名" "✘ The Caddy mode needs a domain without a port: $domain; change the domain first"; return 0 ;; esac
        PROXY=caddy
        [ -f "$DIR/Caddyfile" ] || write_caddyfile
      fi
      rewrite_compose
      dc up -d --remove-orphans
      wait_ready || true
      offer_firewall
      if [ "$PROXY" = none ]; then say "✔ 已改为仅本机 127.0.0.1:$PORT,请让你的反代转发到这里(关闭缓冲:proxy_buffering off)" "✔ Now local 127.0.0.1:$PORT only; point your proxy here (with proxy_buffering off)"
      else say '✔ 已改为 Caddy 自动 HTTPS' '✔ Now using Caddy automatic HTTPS'; fi ;;
    3)
      current=$(env_get SFU_PUBLIC_IP)
      detected=$(detect_public_ip)
      input "服务器公网 IPv4 [${current:-$detected}]" "Public IPv4 of this server [${current:-$detected}]"
      ip=${ANSWER:-${current:-$detected}}
      is_ipv4 "$ip" || { say "公网 IP 格式不对:$ip" "Invalid public IP: $ip"; return 0; }
      env_set SFU_PUBLIC_IP "$ip"
      # 原先没开转发:一并开启并映射 UDP 端口
      if [ "$SFU" = 0 ]; then
        env_set SFU_BIN /usr/local/bin/rallyvox-sfu
        SFU=1
        rewrite_compose
      fi
      dc up -d
      wait_ready || true
      offer_firewall
      say "✔ 音频转发公网 IP:$ip" "✔ Audio relay public IP: $ip" ;;
    4)
      # 社区专属子域名 <前缀>.<根域名>:Caddy 按需签发证书,签发前问服务端 /internal/tls-ask(只放行真实存在的社区前缀)
      # 没有内置 Caddy(自有 Nginx / 宝塔 / 接入外部共享 Caddy)或缺 Caddyfile:不改任何文件,打印两种可直接照抄的做法
      if [ "$PROXY" != caddy ] || [ ! -f "$DIR/Caddyfile" ]; then
        domain=$(env_get DOMAIN)
        base=${domain%:*}
        [ -n "$base" ] || base=ab.com
        case "$domain" in *:*) listen=${domain##*:} ;; *) listen=443 ;; esac
        say '本机没有内置 Caddy,不能一键启用泛子域名 HTTPS。两种做法任选其一:' 'There is no built-in Caddy here, so wildcard-subdomain HTTPS cannot be turned on automatically. Pick one of the two options:'
        echo
        say '① 推荐,0 配置:不想折腾泛证书(如国内未备案走 :8443)时,「站长管理 → 全服策略」的根域名留空即可,' '① Recommended, zero setup: if you do not want a wildcard certificate (e.g. a :8443 server without an ICP filing in mainland China),'
        say "   设了前缀的社区直接用 https://${domain:-$base}/g/前缀 访问,无需任何证书。" "   leave the root domain empty in Server admin → Server policy; communities with a prefix open at https://${domain:-$base}/g/prefix with no certificate."
        echo
        say "② 需要「前缀.域名」:先在 DNS 添加 *.$base → 本机 IP,配好下面任一反代,再到「站长管理 → 全服策略」填根域名 $base。" "② For prefix.domain: add DNS *.$base → this server, set up one of the proxies below, then enter $base as the root domain in Server admin → Server policy."
        say "  · 自有 Nginx(需 *.$base 泛证书,签发方法见部署文档「泛子域名」小节):" "  · Your own Nginx (needs a *.$base wildcard certificate; see the wildcard-subdomain section of the deployment guide):"
        echo
        printf '%s\n' 'server {' "    listen $listen ssl;" "    server_name $base *.$base;" "    ssl_certificate     /etc/letsencrypt/live/$base/fullchain.pem;" "    ssl_certificate_key /etc/letsencrypt/live/$base/privkey.pem;" '    client_max_body_size 2m;' '    location / {' "        proxy_pass http://127.0.0.1:$PORT;" '        proxy_http_version 1.1;' '        proxy_set_header Host $host;' '        proxy_set_header X-Real-IP $remote_addr;' '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;' '        proxy_set_header X-Forwarded-Proto $scheme;' '        proxy_set_header Connection "";' '        proxy_buffering off;' '        proxy_read_timeout 3600s;' '    }' '}'
        echo
        say '  · 外部共享 Caddy(与本服务在同一 Docker 网络;第一段全局选项须放在 Caddyfile 最前面):' '  · A shared external Caddy (on the same Docker network as this server; the global options block must come first in the Caddyfile):'
        say '    若主域名本身是根域名的子域(如 us.example.com + *.example.com),请删除原先单独的 us.example.com 站点块,统一交给 *.example.com 承接,否则 Caddy 会报 TLS 冲突。' '    If your main domain is itself a subdomain of the root (e.g. us.example.com + *.example.com), delete the separate us.example.com site block and let *.example.com serve it, or Caddy reports a TLS conflict.'
        echo
        printf '%s\n' '{' '	on_demand_tls {' "		ask http://$SERVICE:7419/internal/tls-ask" '	}' '}' '' "*.$base {" '	tls {' '		on_demand' '	}' '	encode gzip' "	reverse_proxy $SERVICE:7419 {" '		header_up X-Real-IP {remote_host}' '		flush_interval -1' '	}' '}'
        return 0
      fi
      if grep -q '^# rallyvox-wildcard begin' "$DIR/Caddyfile"; then
        confirm '关闭泛子域名自动 HTTPS?(/g/前缀 短路径不受影响)' 'Turn off wildcard-subdomain HTTPS? (/g/prefix short paths keep working)' || return 0
        sed -i '/^# rallyvox-wildcard begin/,/^# rallyvox-wildcard end/d' "$DIR/Caddyfile"
        # 启用时去掉了主站点块(主域名是根域名的子域):删完标记段已没有任何站点块,还原主站点块
        grep -q '{' "$DIR/Caddyfile" || write_caddyfile
        env_del BASE_DOMAIN
        dc up -d
        dc restart caddy
        wait_ready || true
        say '✔ 已关闭泛子域名自动 HTTPS(站长面板里填的根域名请一并清空)' '✔ Wildcard-subdomain HTTPS is off (also clear the root domain in the server admin panel if you set one)'
        return 0
      fi
      domain=$(env_get DOMAIN)
      input "根域名(先在 DNS 添加 *.根域名 → 本机 IP)[$domain]" "Root domain (add DNS *.root → this server first) [$domain]"
      base=$(printf '%s' "${ANSWER:-$domain}" | tr 'A-Z' 'a-z')
      printf '%s' "$base" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' || { say "域名格式不对:$base" "Invalid domain: $base"; return 0; }
      cp "$DIR/Caddyfile" "$DIR/Caddyfile.bak-$(stamp)"
      # 全局选项块须在 Caddyfile 最前面,子域站点块接在末尾;两段都带标记,关闭时整段删掉。
      # 主域名本身是根域名的一级子域(如 us.ab.com + ab.com)时不再保留它单独的站点块:与 *.ab.com 的按需签发块并存,TLS 握手会报 internal error;
      # 主域名改由 *.ab.com 统一签发与反代(tls-ask 对主域名回 200),原文件已备份,关闭时自动还原主站点块
      case "$domain" in *."$base") sub=${domain%."$base"} ;; *) sub='' ;; esac
      {
        printf '%s\n' '# rallyvox-wildcard begin' '{' '	on_demand_tls {' "		ask http://$SERVICE:7419/internal/tls-ask" '	}' '}' '# rallyvox-wildcard end'
        case "$sub" in ''|*.*) cat "$DIR/Caddyfile" ;; esac
        printf '%s\n' '# rallyvox-wildcard begin' "*.$base {" '	tls {' '		on_demand' '	}' '	encode gzip' "	reverse_proxy $SERVICE:7419 {" '		header_up X-Real-IP {remote_host}' '		flush_interval -1' '	}' '}' '# rallyvox-wildcard end'
      } > "$DIR/Caddyfile.tmp"
      mv "$DIR/Caddyfile.tmp" "$DIR/Caddyfile"
      env_set BASE_DOMAIN "$base"
      dc up -d
      dc restart caddy
      wait_ready || true
      say "✔ 已启用:设了前缀的社区可用 https://<前缀>.$base 访问(前缀在「站长管理 → 全部社区 → 域名前缀」设置)" "✔ Enabled: communities with a prefix are reachable at https://<prefix>.$base (set prefixes in Server admin → All communities → Domain prefix)" ;;
  esac
}

# ---------- [7] TURN 中继 ----------
turn_menu() {
  if [ "$TURN" = 1 ]; then say '  1) 关闭本机 coturn 中继' '  1) Turn off the local coturn relay'; else say '  1) 开启本机 coturn 中继' '  1) Turn on a local coturn relay'; fi
  say '  2) 查看当前 TURN 地址与密钥' '  2) Show the current TURN address and secret'
  say '  3) 打印独立中继节点一键安装命令' '  3) Print the one-line installer for a separate relay server'
  input '选择(回车返回)' 'Choose (Enter to go back)'
  case "$ANSWER" in
    1)
      if [ "$TURN" = 1 ]; then
        TURN=0
        rewrite_compose
        env_del TURN_URLS
        env_del TURN_SECRET
        dc up -d --remove-orphans
        say '✔ 已关闭本机中继' '✔ The local relay is off'
      else
        if [ -n "$(port_user u 3478)$(port_user t 3478)" ]; then say '✘ 3478 端口已被占用(可能已装了系统 coturn)' '✘ Port 3478 is in use (a system coturn may already run)'; return 0; fi
        ip=$(env_get SFU_PUBLIC_IP)
        [ -n "$ip" ] || ip=$(detect_public_ip)
        input "服务器公网 IPv4 [$ip]" "Public IPv4 of this server [$ip]"
        ip=${ANSWER:-$ip}
        is_ipv4 "$ip" || { say "公网 IP 格式不对:$ip" "Invalid public IP: $ip"; return 0; }
        domain=$(env_get DOMAIN)
        write_turn_conf "$ip" "$(detect_local_ip)" "${domain%%:*}" "$DIR/turnserver.conf"
        env_set TURN_URLS "turn:$ip:3478?transport=udp,turn:$ip:3478?transport=tcp"
        env_set TURN_SECRET "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
        TURN=1
        rewrite_compose
        dc up -d
        offer_firewall
        say "✔ 已开启本机中继 turn:$ip:3478;云安全组须放行 UDP/TCP 3478 与 UDP 49160-50160" \
            "✔ Local relay on at turn:$ip:3478; your cloud security group must allow UDP/TCP 3478 and UDP 49160-50160"
      fi
      wait_ready || true
      say '注意:网页「站长管理 → 网络与发信」里保存过 TURN 地址时,以面板为准。' 'Note: TURN settings saved in the web admin panel (Network & email) take precedence.' ;;
    2)
      say "TURN 地址:$(env_get TURN_URLS)" "TURN URLs:  $(env_get TURN_URLS)"
      say "共享密钥:$(env_get TURN_SECRET)" "Secret:     $(env_get TURN_SECRET)" ;;
    3)
      say '在中继机(root)上运行,跑完把打印的两行填进网页「站长管理 → 网络与发信 → TURN 中继」即可,无需重启:' \
          'Run this on the relay server as root, then paste the two printed lines into the web admin panel (Network & email → TURN relay); no restart needed:'
      echo '  curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh' ;;
  esac
}

# ---------- [8] 物理恢复码 OWNER_CODE ----------
code_menu() {
  code=$(env_get OWNER_CODE)
  masked="${code%"${code#??????}"}…${code#"${code%??????}"}"
  say "当前恢复码:$masked" "Current code: $masked"
  say '  1) 显示完整恢复码' '  1) Show the full code'
  say '  2) 重置为新的 48 位随机码(重启后生效)' '  2) Reset to a new 48-character random code (applies after restart)'
  input '选择(回车返回)' 'Choose (Enter to go back)'
  case "$ANSWER" in
    1) if confirm '确认在屏幕上显示完整恢复码' 'Print the full code on screen'; then printf '  %s\n' "$code"; fi ;;
    2)
      confirm '旧恢复码将立即作废,确认重置' 'The old code stops working. Reset now' || return 0
      env_set OWNER_CODE "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
      dc up -d
      wait_ready || true
      printf '  %s\n' "$(env_get OWNER_CODE)" ;;
  esac
}

# ---------- [10] 只清理本产品的旧镜像:同一镜像仓库里除正在使用之外的版本(绝不做全局 prune) ----------
clean_images() {
  image=$(env_image)
  repo=${image%:*}
  current=$(docker inspect --format '{{.Image}}' "$(dc ps -q "$SERVICE")" 2>/dev/null || true)
  [ -n "$current" ] || { say '✘ 服务没在运行,无法判断正在使用的镜像' '✘ The server is not running, so the image in use is unknown'; return 0; }
  # 同一镜像 ID 可能还挂着别的标签(按 ID 删会因「被多个仓库引用」失败):有标签的按 repo:tag 删,悬空的(<none>)按 ID 删
  images=$(docker image ls "$repo" --no-trunc --format '{{.ID}} {{.Repository}}:{{.Tag}}')
  removed=0
  while read -r id ref; do
    if [ -z "$id" ] || [ "$id" = "$current" ]; then continue; fi
    case "$ref" in *:'<none>') target=$id ;; *) target=$ref ;; esac
    if docker image rm "$target" >/dev/null 2>&1; then removed=$((removed + 1)); fi
  done <<IMAGES
$images
IMAGES
  say "✔ 已清理 $repo 的 $removed 个旧镜像" "✔ Removed $removed old images of $repo"
}

# ---------- [11] 卸载 ----------
uninstall() {
  say '  1) 仅卸载容器、配置与 rallyvox 命令,保留数据卷与备份' '  1) Remove containers, config and the rallyvox command; keep the data volume and backups'
  say '  2) 彻底清除全部数据卷与安装目录' '  2) Remove everything, including the data volume and the install directory'
  input '选择(回车取消)' 'Choose (Enter to cancel)'
  case "$ANSWER" in
    1)
      confirm '确认卸载(数据卷与备份保留)' 'Uninstall now (data volume and backups are kept)' || return 0
      dc down --remove-orphans
      keep="$DIR/backups/config-$(stamp)"
      mkdir -p "$keep"
      chmod 700 "$keep"
      for file in compose.yaml .env Caddyfile turnserver.conf; do if [ -f "$DIR/$file" ]; then mv "$DIR/$file" "$keep/"; fi; done
      rm -f /usr/local/bin/rallyvox /etc/rallyvox.dir
      say "✔ 已卸载;数据卷保留,原配置移到 $keep" "✔ Uninstalled; the data volume is kept and the old config moved to $keep"
      exit 0 ;;
    2)
      input '将删除全部数据且无法恢复,确认请输入 YES' 'This deletes all data permanently. Type YES to confirm'
      [ "$ANSWER" = YES ] || { say '已取消' 'Cancelled'; return 0; }
      dc down -v --remove-orphans
      rm -rf "$DIR"
      rm -f /usr/local/bin/rallyvox /etc/rallyvox.dir "$SYSCTL_FILE"
      say '✔ 已彻底清除' '✔ Everything has been removed'
      exit 0 ;;
  esac
}

restart_server() {
  dc restart
  wait_ready || true
}

menu() {
  while :; do
    say '' ''
    say "==== RallyVox 管理菜单($DIR)====" "==== RallyVox management ($DIR) ===="
    say '  1) 查看运行状态与语音体检' '  1) Status and voice health check'
    say '  2) 查看实时日志' '  2) Live logs'
    say '  3) 一键升级到最新正式版(先自动备份)' '  3) Upgrade to the latest release (backs up first)'
    say '  4) 立即在线备份数据库(不停服)' '  4) Back up the database now (no downtime)'
    say '  5) 从历史备份恢复' '  5) Restore from a backup'
    say '  6) 修改域名 / 切换接入方式 / 更新公网 IP' '  6) Domain / access mode / public IP'
    say '  7) 管理 TURN 中继' '  7) TURN relay'
    say '  8) 查看 / 重置物理恢复码' '  8) Show / reset the recovery code'
    say '  9) 重启服务' '  9) Restart'
    say ' 10) 清理旧版本镜像释放磁盘' ' 10) Remove old RallyVox images'
    say ' 11) 卸载' ' 11) Uninstall'
    say '  0) 退出' '  0) Exit'
    input '请选择' 'Choose'
    case "$ANSWER" in
      1) show_status || true ;;
      2) show_logs ;;
      3) upgrade || true ;;
      4) backup_now || true ;;
      5) restore_backup || true ;;
      6) network_menu || true ;;
      7) turn_menu || true ;;
      8) code_menu || true ;;
      9) restart_server ;;
      10) clean_images || true ;;
      11) uninstall || true ;;
      0|q|'') exit 0 ;;
    esac
  done
}

# ---------- 入口 ----------
[ "$(id -u)" = 0 ] || die "请用 root 运行:sudo rallyvox" "please run as root: sudo rallyvox"
command -v docker >/dev/null 2>&1 || die "没有检测到 Docker" "Docker was not found"
find_dir
load_config
case "${1:-}" in
  '') [ -n "$TTY" ] || die "没有可交互的终端,请用子命令(如 rallyvox status)" "no interactive terminal; use a subcommand (e.g. rallyvox status)"; menu ;;
  status) show_status ;;
  logs) show_logs ;;
  update|upgrade) upgrade ;;
  backup) backup_now ;;
  restore) restore_backup ;;
  domain|network) network_menu ;;
  turn) turn_menu ;;
  code) code_menu ;;
  restart) restart_server ;;
  clean) clean_images ;;
  uninstall) uninstall ;;
  *) die "未知子命令:$1(可用:status logs update backup restore domain turn code restart clean uninstall)" \
       "unknown subcommand: $1 (available: status logs update backup restore domain turn code restart clean uninstall)" ;;
esac
