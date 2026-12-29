**[English](DEPLOY.en.md)**

# 部署指南

两种部署方式任选其一:Docker(第一节)或 Linux 裸机(第二节)。第三节的端口与内核设置两种方式都要做;超过 12 人同时语音必须启用音频转发服务。

## 一、Docker 部署

**一行开服(推荐)**

在已装好 Docker 与 Docker Compose v2 的 Linux 服务器上,用 root 执行:

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

脚本(即仓库里的 `deploy/install.sh`,官网上的 `site/install.sh` 与它逐字节一致)会:

1. 检查 Docker 与 Compose;没装 Docker 时给出官方安装命令,问你要不要现在装;
2. 选择接入方式:**1) 自动 HTTPS**(Caddy 占用 80/443 并自动申请证书,默认)或 **2) 仅监听本机 `127.0.0.1:7419`**(已有 Nginx / 宝塔、国内未备案改用 8443、Cloudflare 反代;访问地址可带端口,如 `voice.example.com:8443`);
3. 询问域名、是否开启音频转发 SFU(人数超过 10 人推荐开启)、是否同时部署本机 TURN 中继(默认不装),需要时自动探测公网 IPv4(可改)。社区名、主题色、发信等不在终端里问,挪到网页初始化向导;
4. 预检端口占用(两种方式都查本机端口,Caddy 方式另查 TCP 80/443,开 TURN 时查 3478),被占用时打印占用的进程并停下;检测到正在运行的 `ufw` / `firewalld` 且没放行所需端口时,询问是否一键放行(无人值守时只提醒,不改防火墙);
5. 生成 48 位随机的物理恢复码 `OWNER_CODE`,在 `/opt/rallyvox` 写好 `compose.yaml`、`.env`(权限 600)、`Caddyfile`(Caddy 方式)与 `turnserver.conf`(开 TURN 时,带禁止访问内网的防跳板规则),并把安装目录记到 `/etc/rallyvox.dir`;
6. 启用音频转发时写 `/etc/sysctl.d/90-rallyvox.conf` 调大 UDP 缓冲(见第三节);
7. 拉取镜像并启动,装好宿主机管理命令 `/usr/local/bin/rallyvox`,最后打印**一次性网页初始化链接** `https://<域名>/?setup=<密钥>`。

- 安装目录(或旧版默认目录)里已有 `.env` 时脚本拒绝覆盖,日常运维改用 `sudo rallyvox`。
- 可用环境变量预先回答、无人值守:`RV_PROXY`(`caddy` / `none`)、`RV_PORT`、`RV_DOMAIN`、`RV_NAME`(可选)、`RV_SFU`(`y` / `n`)、`RV_PUBLIC_IP`、`RV_TURN`(`y` / `n`)、`RV_FIREWALL`(`y` / `n`)、`RV_YES=1`;`RV_DIR` 换安装目录;`RV_IMAGE` 换镜像(只接受正式版本:`:stable` 或版本号);`RV_CLI_URL` 换管理命令的下载地址。
- 选「仅本机端口」时,脚本结尾会打印反代要点:转发到 `http://127.0.0.1:<端口>`、传 `X-Real-IP`、关闭缓冲 `proxy_buffering off`(实时推送必需),完整模板见 `deploy/nginx.conf`。
- 云服务器的安全组(阿里云 / 腾讯云 / 甲骨文等)要另行放行:TCP 80/443(Caddy 方式)、UDP 与 TCP 3479–3486(音频转发及被动 ICE-TCP 兜底)、UDP/TCP 3478 与 UDP 49160–50160(本机 TURN)。

**首次开服网页向导**

在浏览器打开安装结束时打印的链接(密钥由 `OWNER_CODE` 派生,链接里不出现恢复码本身;页面打开后立即从地址栏抹掉),4 步完成开服:

1. **环境体检**:HTTPS、音频转发(或网状直连)、SQLite 与自动备份的状态;「测试语音 UDP 连通性」按钮在浏览器里实测云安全组是否放行了转发端口,不需要麦克风权限;
2. **站长账号**:用户名、昵称、密码,邮箱可选;
3. **站点与社区**:可选的站点名称;选「同时创建我的首个社区」(社区名、组织称呼、主题色、是否允许站内公开搜索加入),或「暂不建社区,仅当服务器站长」(可顺手允许普通用户自行创建社区);
4. **发信与完成**:可选配置 SMTP 发信(QQ / 163 / Resend 等一键填入),也可直接跳过。

完成后自动登录,初始化接口永久作废;建了社区会给出 7 天有效的成员邀请链接与 8 位频道号,没建社区则可直接打开站长管理。没点链接、直接打开域名时,第 1 步可粘贴终端打印的密钥或 `.env` 里的 `OWNER_CODE`。只有全新空库(还没有任何设了密码的账号)才会进入向导,老服务器升级不受影响;原来用 `OWNER_CODE` 在「注册」页注册频道所有者的方式照旧可用。

**宿主机管理菜单 `sudo rallyvox`**

安装脚本会装好 `/usr/local/bin/rallyvox`。**更新容器镜像不会更新宿主机管理脚本**。老服务器手动覆盖一次即可获得停服恢复等修复:

```sh
tmp=$(mktemp) && curl -fsSL https://rallyvox.app/rallyvox.sh -o "$tmp" &&
  sudo install -m 755 "$tmp" /usr/local/bin/rallyvox && rm -f "$tmp"
```

`sudo rallyvox` 按 `RV_DIR` → `/etc/rallyvox.dir` → `/opt/rallyvox` → 旧版默认目录的顺序找到同时有 `compose.yaml` 与 `.env` 的目录(老服务器零迁移),不带参数进入数字菜单:

| 编号 | 功能 |
| --- | --- |
| 1 | 运行状态与语音体检:镜像、构建号、构建时间、镜像摘要（本地镜像可显示短 ID）、容器、本机探活、音频转发与 TURN 端口监听、本机防火墙、最近备份 |
| 2 | 实时日志(Ctrl+C 回到菜单) |
| 3 | 一键升级到最新正式版:先热备 `pre-upgrade-<时间>.db`,再拉取镜像、重建并等待就绪 |
| 4 | 立即在线备份(不停服):容器内导出到 `/app/data/backups`,再拷到宿主机 `<安装目录>/backups/` |
| 5 | 从历史备份恢复(`sudo rallyvox restore`):同时列出宿主机与数据卷里的快照。服务已停止或无法启动时,也可通过临时容器直接列出并恢复卷内备份。停服后先把当前库另存为 `before-restore-<时间>.db` 再覆盖 |
| 6 | 更换域名 / 在 Caddy 自动 HTTPS 与仅本机端口之间切换 / 更新音频转发公网 IP |
| 7 | TURN 中继:开关本机 coturn、查看地址与密钥、打印独立中继节点安装命令 |
| 8 | 查看(默认脱敏)或重置物理恢复码 `OWNER_CODE` |
| 9 | 重启服务 |
| 10 | 只清理本产品镜像仓库里没在用的旧版本(不做全局 `docker system prune`) |
| 11 | 卸载:仅卸载容器、配置与命令(保留数据卷与备份),或手动输入 `YES` 后彻底清除 |

也可以直达子命令:`rallyvox status`、`logs`、`update`、`backup`、`restore`、`domain`、`turn`、`code`、`restart`、`clean`、`uninstall`。改写 `compose.yaml` 前会留一份 `compose.yaml.bak-<时间>`。

**升级与失败回退**

升级前运行 `sudo rallyvox status`（菜单 1），记下安装目录、当前构建号和镜像摘要。再运行 `sudo rallyvox upgrade`（菜单 3），脚本先热备 `pre-upgrade-<时间>.db`，再拉取镜像、重建容器并等待就绪。备份失败时先排查。升级后再查一次状态，确认构建号并检查登录和语音。

需要回退时，在安装目录中用 `sudoedit .env` 把镜像改为旧版本标签或 `ghcr.io/rallyvox/rallyvox:sha-<旧7位构建号>`。同一版本可能有多次热修，优先用记录的构建号。标准安装使用 `RALLYVOX_IMAGE=`，例如 `RALLYVOX_IMAGE=ghcr.io/rallyvox/rallyvox:sha-a1b2c3d`。仅当自定义 Compose 引用 `${IMAGE}` 时才改 `IMAGE=`。以下以默认安装目录为例，按需替换。

**仅回退镜像**（旧版本能读取当前数据库）。保留升级后的全部数据。

```sh
cd /opt/rallyvox && sudo docker compose pull && sudo docker compose up -d
sudo rallyvox status
```

**回退镜像并恢复数据库快照**（升级异常或需要撤销数据库变更）。同样先改回旧镜像，拉取后直接恢复。恢复会覆盖快照之后的变更。

```sh
cd /opt/rallyvox && sudo docker compose pull && sudo rallyvox restore
sudo rallyvox status
```

菜单 5 可在停服时直接选择宿主机或数据卷内的升级前快照 `pre-upgrade-*.db`（自动更新选 `pre-deploy-*.db`）。确认后脚本停服，将现有数据库另存为卷内的 `before-restore-*.db`，写入快照，清理 `-wal` 和 `-shm`，再启动服务并等待就绪。

确认稳定后，下次恢复正常升级前，把 `.env` 中同一个镜像变量改回 `ghcr.io/rallyvox/rallyvox:stable`。

**手动部署**

1. 下载 `compose.yaml`、`.env.example` 和 `deploy/` 目录。把 `.env.example` 复制为 `.env`,填写 `PUBLIC_ORIGIN`、社区名称和会长恢复码 `OWNER_CODE`(用于注册频道所有者和找回其密码,需难以猜测)。`INVITE_CODE` 为可选的长期邀请码,一般留空,改用界面里的邀请链接。随机串可以用 `node -p "require('node:crypto').randomBytes(24).toString('hex')"` 生成。
2. 选择启动方式:

   | 场景 | 命令 |
   | --- | --- |
   | 只启动服务端(已有 nginx 等反向代理) | `docker compose up -d` |
   | 加自动 HTTPS(Caddy,需要 80/443 端口,国内服务器需备案) | `docker compose --profile https up -d` |
   | 再加 TURN 中继 | `docker compose --profile https --profile turn up -d` |

   使用 Caddy 时,在 `.env` 设置 `DOMAIN`,令 `PUBLIC_ORIGIN=https://<DOMAIN>`、`TRUST_PROXY=1`。自建 nginx 时需转发到 `127.0.0.1:7419`,并对 `/events` 关闭缓冲(`proxy_buffering off`),同时传递 `X-Real-IP`,模板见 `deploy/nginx.conf`。
3. 更新:`docker compose pull && docker compose up -d`。
4. **国内未备案服务器**:80/443 会被拦截,不要用 Caddy。改用自己的 nginx 在非标准端口(如 8443)提供 HTTPS,`PUBLIC_ORIGIN` 带上端口;证书用 certbot 的 DNS 验证申请。国内服务器拉不到 Docker Hub 时,可以只拉 `ghcr.io` 上的服务端镜像,coturn 改用系统软件源安装(`apt install coturn`)。

**TURN 中继**

异地和跨国语音取决于双方网络的 WebRTC 连通性。默认只尝试直连,跨国直连经常失败或丢包,建议部署 TURN 中继:

- 中继放在线路质量好的地区(如香港、日本、新加坡)。把证书放到 `deploy/certs/`(`fullchain.pem`、`privkey.pem`),按需修改 `deploy/turnserver.conf`,然后启用 `turn` 配置。防火墙需放行 3478(UDP/TCP)、5349(TCP)和 49160–50160(UDP)。
- 在 `.env` 里填写 `TURN_URLS`、`TURN_SECRET`(用上面的命令生成)、`TURN_REALM`,云服务器还要填 `TURN_EXTERNAL_IP=公网IP/内网IP`。服务器会给每位成员签发 24 小时有效的临时凭据。
- 跨国直连不稳定时,设 `ICE_RELAY_ONLY=1`,所有语音强制走中继;中继放在国内带宽较小的服务器上时只作兜底,不要开。
- 玩家开着代理 TUN 或全局模式时,语音会先绕到代理节点再回中继,延迟大增,UDP 也可能不通。请让玩家把中继服务器 IP 设为直连。
- **面板热配置优先**:中继地址、共享密钥与强制中继开关都可以在「站长管理 → 网络与发信 → TURN 中继」里填写并立即生效,不用改 `.env`、不用重启;面板里保存的优先于 `TURN_URLS` / `TURN_SECRET` / `ICE_RELAY_ONLY`,点「恢复环境变量」即回落到 `.env`。
- 主服同机的中继:一行开服时回答「是」即可,或之后用 `sudo rallyvox` 菜单 7 开关本机 coturn。

**独立中继节点(`install-turn.sh`)**

主服在海外或高配机、另拿一台香港 / 日本 / 新加坡 / 国内中转机专跑中继时,在中继机上用 root 执行:

```sh
curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh
```

脚本(`deploy/install-turn.sh`,与 `site/install-turn.sh` 逐字节一致)会自动探测公网与内网 IPv4(云厂商 NAT 下写好 `external-ip=公网/内网` 与 `allowed-peer-ip`)、生成 48 位随机共享密钥、写出与 `deploy/turnserver.conf` 同一安全基线的配置(`use-auth-secret`、3478、中继端口 49160–50160、禁止访问内网防跳板、单用户 12 / 总计 600 配额);优先用 Docker 启动 `coturn/coturn:4.6`(目录 `/opt/rallyvox-turn`),没有 Docker 或拉不动 Docker Hub 时改用系统包(`apt` / `dnf` 安装 `coturn` + systemd);检测 `ufw` / `firewalld` 并询问是否放行。跑完打印两行——`TURN 地址:turn:<公网IP>:3478` 与 `共享密钥`——直接贴进主服「站长管理 → 网络与发信 → TURN 中继」保存即可,无需重启。云安全组须放行 UDP/TCP 3478 与 UDP 49160–50160。可用 `RV_TURN_IP`、`RV_TURN_LOCAL_IP`、`RV_TURN_REALM`、`RV_TURN_SECRET`、`RV_TURN_METHOD=docker|native`、`RV_YES=1` 无人值守。

**镜像标签**

对外部署一律使用 `ghcr.io/rallyvox/rallyvox:stable`:它只在打 `v*` 标签发布正式版本,或维护者手动发布纯服务端修复版(`docker` 工作流勾选 `publish_stable`,按 `package.json` 版本号)时更新,支持 amd64 与 arm64。`compose.yaml` 的默认值与一行开服脚本都是它。`:latest` 跟随主分支的每次提交,仅供开发者内部测试。

**同主域多社区切换(`HUB_DOMAIN`)**

几个实例部署在同一主域的不同子域名下时(如 `cn.example.com`、`us.example.com:8443`),在每个实例的 `.env` 里填同一个主域名:

```ini
HUB_DOMAIN=example.com
```

- 成员访问过的实例会记进浏览器里跨子域名的 Cookie `rv_guilds`(只含主机与端口、社区名、主色,最多 10 条,不含账号信息);记了 2 个以上时,顶栏社区名旁出现切换入口,登录窗口底部也会列出其余实例。跳转一律走 `https://`。
- 登录状态各实例互不相通,切过去要在那边各自登录。
- 只有请求的 Host 是这个主域名本身或它的子域名时才生效;写错(不是合法域名)服务端会拒绝启动。
- 部署在 `rallyvox.app` 子域名下的实例(`HUB_DOMAIN=rallyvox.app`)还会出现在官网首屏的「已加入的社区」快捷条里。

**社区专属网址(`/g/<前缀>` 与泛子域名 `BASE_DOMAIN`)**

站长可在「站长管理 → 全部社区 → 域名前缀」给任意社区设一个前缀(3–24 位小写字母、数字或连字符,如 `alpha`);在「全服策略」勾选「允许社区频道所有者自定义域名前缀」后,各社区的频道所有者也能在「社区设置 → 概览与资料」里自己改。

- **零配置短路径**:设好前缀后立即可用 `https://ab.com/g/alpha`(国内 `:8443` 同样可用),打开即是该社区的登录 / 注册页,邀请链接也自动改成这个地址。
- **泛子域名(可选)**:在「全服策略 → 泛子域名根域名」填 `ab.com`(或在 `.env` 设 `BASE_DOMAIN=ab.com`,面板优先),配好下面两步后,每个前缀自动拥有 `https://alpha.ab.com`。登录 Cookie 挂在 `.ab.com` 上,各子域之间免重登;EVE SSO 回调仍走 `PUBLIC_ORIGIN`,不必为每个子域重复登记。**因此该根域名应专用于 RallyVox**:同一根域名下若还跑着其他敏感业务(后台、邮箱、别的站点),它们也会收到这枚会话 Cookie,请换一个专用根域名(独立门户模式只发单域 Cookie,不受影响)。
- **独立门户模式**:社区勾选后,经子域名访问时隐藏左侧其他社区栏(站长在顶栏仍有盾牌入口进站长管理)。独立门户的子域只签发本子域的登录 Cookie(不挂 `.ab.com`),同主域下另有独立服务器(如 `us.ab.com`)时互不顶掉登录;登出时顺手清掉历史的 `.ab.com` 会话。

> **国内未备案走 `:8443`、或用自有 Nginx 不想折腾泛证书的服主,优先直接用 `/g/前缀`**:0 证书、设好前缀即生效,「全服策略」的根域名留空即可。下面的泛子域名是可选项。

泛子域名两步:

1. DNS 添加泛解析 `*.ab.com` → 服务器 IP(主域名 `ab.com` 本身照常解析)。
2. 用 Caddy 时运行 `sudo rallyvox` → 6(修改域名 / 切换接入方式 / 更新公网 IP)→ 4 一键启用,或手动改 `Caddyfile`(第一段全局选项须放在文件最前面,`*.ab.com` 站点块接在末尾),改完重启 Caddy:

```caddyfile
{
	on_demand_tls {
		ask http://rallyvox:7419/internal/tls-ask
	}
}

*.ab.com {
	tls {
		on_demand
	}
	encode gzip
	reverse_proxy rallyvox:7419 {
		header_up X-Real-IP {remote_host}
		flush_interval -1
	}
}
```

`/internal/tls-ask` 只回答本机或内网(Docker 同网络)直接发来、且不带 `X-Forwarded-For` / `X-Real-IP` 的询问:主站域名与真实存在的 `<前缀>.ab.com` 回 200,其余一律 404,Caddy 因此不会给随机子域名申请证书,不会被刷爆 Let's Encrypt 限额。自建 nginx 的服务器需自备 `*.ab.com` 泛证书(certbot DNS 验证),并把 `server_name` 改成 `ab.com *.ab.com`。`sudo rallyvox` → 6 → 4 在非 Caddy 模式下不改任何文件,只打印带本机端口的 Nginx 片段与外部共享 Caddy 片段,照抄即可。

**自有 Nginx + Cloudflare DNS 签发泛证书(3 步)**:Certbot 的 DNS 验证不需要开放 80/443,国内未备案服务器同样可用(把 `ab.com` 换成你的根域名):

```bash
# 1. 安装 Certbot 与 Cloudflare DNS 插件,写入 API 令牌(令牌权限:区域 → DNS → 编辑)
sudo apt install -y certbot python3-certbot-dns-cloudflare
sudo mkdir -p /etc/letsencrypt && echo 'dns_cloudflare_api_token = 你的令牌' | sudo tee /etc/letsencrypt/cloudflare.ini >/dev/null && sudo chmod 600 /etc/letsencrypt/cloudflare.ini
# 2. 签发主域名与泛证书(DNS 验证)
sudo certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d ab.com -d '*.ab.com'
# 3. 续期钩子:Certbot 自带定时续期,续期成功后自动重载 Nginx
printf '%s\n' '#!/bin/sh' 'systemctl reload nginx' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null && sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

签好后证书在 `/etc/letsencrypt/live/ab.com/`,Nginx 里 `server_name ab.com *.ab.com;` 并保留 `proxy_set_header Host $host;`(服务端按 Host 识别社区子域),再到「站长管理 → 全服策略」填根域名 `ab.com`。

**站长管理与社区创建**

站长(`superAdmin`)是首次开服向导里创建的账号(或用会长恢复码 `OWNER_CODE` 注册的账号;从 `v0.2.x` 升级时原会长自动成为站长)。站长与社区的频道所有者是两回事:站长可以不加入任何社区,也可以只当普通成员。社区栏底部「+」上方的盾牌按钮打开「站长管理」,只有站长看得到;一个社区都没加入时,零社区页也有「打开站长管理」按钮:

- 概览与运维:社区数、注册账号、当前在线、语音中;音频转发运行状态与「测试语音 UDP 连通性」;立即备份 / 下载快照;最近运行异常;
- 网络与发信:SMTP 发信与 TURN 中继热配置(见下);
- 全服策略:站点名称(裸域名访问时登录页显示的名称)、是否允许普通用户创建社区、每人最多创建几个(1–20,默认 3)、注册是否须验证邮箱;
- 全部社区:列出本服所有社区(含站长没加入的),可前往或解散。

忘记站长密码时,在登录页「站长找回密码」用 `OWNER_CODE` 重设:优先重置站长账号,老库里没有站长时才回落默认社区的频道所有者。

默认只有站长能建社区,由站长在面板里开关;`.env` 里设 `ALLOW_USER_CREATE_GUILD=1` 则强制允许(面板里该项显示为已开启且不能关)。

**注册邮箱验证(SMTP,可选)**

最省事的做法是在首次开服向导第 4 步,或之后在「站长管理 → 网络与发信」里填写发信配置:保存立即生效,不用改 `.env`、不用重启;**面板里保存的配置优先于下面的环境变量**,点「恢复环境变量」即回落到 `.env`。两处都没配时发信与邮箱验证整体关闭,注册流程不变。也可以在 `.env` 配好发信(服务器能连出到邮件服务器的 SMTP 端口即可,无需额外组件):

```ini
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_USER=noreply@example.com
SMTP_PASS=<SMTP 密码或授权码>
SMTP_FROM=noreply@example.com
```

- `SMTP_SECURE`:`1` 直连 TLS、`starttls` 明文连上后升级 TLS、`0` 明文(仅限内网 relay);省略时按端口,465 → `1`、587 → `starttls`、其余 → `0`。证书按系统根证书严格校验。
- `SMTP_USER` 与 `SMTP_PASS` 都填才认证,都留空则不认证;`SMTP_FROM` 留空时用 `SMTP_USER`,两者都空视为未配置。
- 在「站长管理 → 网络与发信」查看发信状态并先发一封测试邮件确认,再到「全服策略」勾选「开启邮箱验证」并保存。也可以在 `.env` 设 `SMTP_REQUIRE_VERIFY=1` 强制开启(同样要先配好 SMTP,没配时不生效,免得锁死注册)。
- 开启后,凭邀请注册的新账号须填邮箱和发到该邮箱的 6 位验证码:10 分钟有效,错 5 次作废;必须先填有效邀请码才会发信,同一邮箱 60 秒内不重发,同一 IP 每小时最多 10 次。一个邮箱只能注册一个账号。会长恢复码注册不需要验证,EVE 登录建号不受影响。
- 邮箱只有本人能在「个人设置 → 账号与安全」里看到,不出现在成员列表中。验证码只存在内存里,重启服务后需重新获取。
- 云服务器常封禁 25 端口出站,建议用邮件服务商的 465 或 587 端口。


**启用音频转发(超过 12 人必开)**

镜像里已带转发服务 `/usr/local/bin/rallyvox-sfu`(构建镜像时编译,amd64 / arm64 都有),默认不启用。在 `.env` 里加两行后 `docker compose up -d`:

```ini
SFU_BIN=/usr/local/bin/rallyvox-sfu
SFU_PUBLIC_IP=<服务器公网 IP>
```

- `compose.yaml` 已把 UDP 与 TCP `3479-3486` 映射到宿主机,防火墙 / 安全组要同时放行这一段(正常玩家走 UDP,遇到禁 UDP 的游戏加速器或防火墙时自动回退至同端口被动 ICE-TCP;若需禁用 TCP 监听可在 `.env` 中设 `SFU_TCP=0`)。
- 转发服务把容器内的端口号告诉客户端,宿主机与容器的端口号必须相同。要换端口时改 `.env` 的 `SFU_PORT`,并把 `compose.yaml` 里映射的两边一起改。
- 工作线程数默认等于 CPU 核数(最多 8),每个线程占一个端口;核数少于 8 时多映射的端口闲置,不影响使用。
- **Linux 批量收发**:Linux 环境下默认开启 `recvmmsg`/`sendmmsg` 批量 UDP 收发(`SFU_BATCH_IO=1`)并自动提高单轮发送预算,无需额外配置;若在老旧内核或特殊容器里排障,可在 `.env` 中设 `SFU_BATCH_IO=0` 退回逐包模式。
- **自适应语音(默认开启)**:设 `SFU_ADAPTIVE=0` 可关闭房间分档与指挥压背景。下表普通发言上限按每位收听者计,并受 `SFU_LOUDEST`(默认 4)封顶;指挥/优先发言占独立槽位不计入该上限:

  | 频道人数 | 上行目标码率 | 协商封包时长 | 普通并发路数 |
  | --- | --- | --- | --- |
  | 50 人以下 | 40 kbps | 20 ms | 6 |
  | 50–149 人 | 32 kbps | 20 ms | 4 |
  | 150 人及以上 | 24 kbps | 40 ms | 3 |

  人数达到阈值立即升档,分别降至 135 人以下、45 人以下时才降档(防抖迟滞)。码率实时动态切换;指挥、频道管理者与持「优先发言」能力成员保底 32 kbps。优先发言期间及最后一条有效语音包(`>= -60 dBov` 或无音量扩展头)结束后 300 ms 内,`SFU_DUCK_LOUDEST=2`(范围 0–`SFU_LOUDEST`)会进一步压缩普通背景并发路数。
- **公网出口带宽软预算(`SFU_EGRESS_MBPS`,可选)**:跨全部工作线程共享,单位为十进制 Mbps(默认 `0` 关闭),无需开启高负载保护即可独立工作。出口速率达到预算 90% 时优先缩减高并发繁忙频道的普通路数,稳定降至 75% 以下后逐步恢复;指挥/优先发言始终豁免。
- **升级提示**:默认 `SFU_LOUDEST=4` 对小房间同样生效;高负载保护与出口带宽预算共用 `SFU_FLEET_MIN_LOUDEST`(默认 1,自动夹紧在 0–`SFU_LOUDEST`)。升级后请刷新已打开的浏览器标签页以启用最新动态码率与状态同步逻辑。
- **高负载保护模式(`SFU_FLEET_PROTECT`,可选)**:默认关闭(`0`)。面对数百人高并发抢话或服务器 CPU 吃紧时,可在 `.env` 中加入以下配置并重启生效:

  ```ini
  SFU_FLEET_PROTECT=1
  # 触发保护时单频道保留的最低普通并发路数(默认 1,范围 0–SFU_LOUDEST)
  SFU_FLEET_MIN_LOUDEST=1
  ```

  开启后,该机制与服务器核心数无关,各工作线程仅在检测到持续队列积压、单轮超时、入口饱和或写前背压时自动介入(负载充裕时保持静默):优先保护指挥语音的入口与转发队列,仅对产生高并发竞争的受影响频道逐步降低普通同时转发路数,其他低负载频道不受连坐;负载连续平稳约 1 秒后,降级频道自动逐步恢复至完整路数(`SFU_LOUDEST`)。

**4 核实测选型与 Linux 大团调优**

服务端为 4 核 8G 独立 Linux 云主机，发压机位于同机房内网。选型时同时看出口带宽和每秒包数（PPS）。

- 50–300 人日常通话用 2 核 2G 即可。4 核 8G 实测可承载 500 人同房 25 路抢话加双指挥（229 Mbps，20 万 PPS）或 1,000 人多房、29 人同时发言（约 220 Mbps，19 万 PPS）。800–1,000 人单房极限抢话需选至少 40 万 PPS 的规格。
- Linux Docker 大团推荐为 `rallyvox` 服务设置 `network_mode: host`，绕过桥接 NAT。千人高负载下 `softirq` 的 CPU 占比从 27.6% 降至约 2.4%，千人双指挥转发 P95 从 7.46 ms 降至 6.33 ms。切换时移除该服务的 `ports`，限制 7419 端口仅供反代访问，并调整反代上游指向宿主机。
- 4 核实测默认的 `SFU_WORKERS=4` 优于 3。过载时可开启 `SFU_FLEET_PROTECT=1`。千人同房 25 路抢话实测，指挥收包率保持 100%，指挥转发 P95 从 21.34 ms 降至 12.01 ms。

**多入口节点与源站隐藏(`EXTRA_ORIGINS`、`SFU_PUBLIC_IPS`,可选)**

用几台入口节点(如国内、海外各一台)把网页与语音转发到同一台源站,让成员就近接入、看不到源站 IP 时,在源站 `.env` 里加:

```ini
# 额外允许的入口来源(逗号分隔的完整来源),与 PUBLIC_ORIGIN 一样通过写接口的同源校验;没列入的照旧拒绝
EXTRA_ORIGINS=https://cn.voice.example.com,https://us.voice.example.com
# 成员经哪个入口打开页面,就把语音应答里转发服务的 UDP 地址换成那台入口节点的 IP
SFU_PUBLIC_IPS=cn.voice.example.com=1.2.3.4,us.voice.example.com=5.6.7.8
```

- 入口节点把 HTTPS 反代到源站并保留原始 `Host` 头(Nginx 写 `proxy_set_header Host $host;`,Caddy 默认保留),同时把 UDP 与 TCP `3479-3486`(与源站转发服务的端口一致)原样转发到源站。
- `SFU_PUBLIC_IPS` 按请求的 `Host`(去端口、不分大小写)匹配,命中时把语音应答里的 UDP 与 TCP host 候选地址改成该入口的 IP;没匹配上的主机名(含 `PUBLIC_ORIGIN` 本身)照旧用 `SFU_PUBLIC_IP`。两项格式写错时服务端拒绝启动。
- 不同域名的入口之间登录状态互不相通,换入口要重新登录;EVE SSO 回调、外部接口返回的激活链接与临时访客链接仍以 `PUBLIC_ORIGIN` 为准。

**软上限(`MEMBER_MAX`、`ROOM_MAX`、`LISTEN_MAX`、`MAX_ONLINE`,可选)**

不设时沿用默认值;填了超出范围的数会自动夹到范围内,改完重启生效。

| 变量 | 含义 | 默认 | 范围 |
| --- | --- | --- | --- |
| `MEMBER_MAX` | 单个社区的永久成员数(邀请注册、凭频道号加入、外部接口同步与 EVE 登录都按它拦;临时访客另计,不占名额) | 500 | 50–5000 |
| `ROOM_MAX` | 单个社区的频道数(含二级、三级频道) | 40 | 10–200 |
| `LISTEN_MAX` | 每人同时旁听的频道数(只在开了音频转发时可用) | 2 | 1–8 |
| `MAX_ONLINE` | 全服同时在线的账号数:所有社区合计,临时访客也占名额,超出时新的实时连接被拒 | 开了音频转发 500,网状直连 12 | 不夹取,按服务器配置自定 |

人数调大后请同时评估服务器配置与音频转发的槽位(`SFU_SLOTS`)。音频转发的工作线程数(`SFU_WORKERS`)等于连续 UDP 端口数:显式设成 16 时要把 `compose.yaml` 的映射与防火墙放行一起改成 `3479-3494/udp`。

**外部接口加固(`BOT_API_LOCAL_ONLY`、`BOT_DELETE_ORPHAN`,可选)**

- `BOT_API_LOCAL_ONLY=1`:外部接口(`/api/v1/*`)只答本机或内网直连的请求,经反向代理(带 `X-Forwarded-For` / `X-Real-IP`)或来自公网地址的请求在校验令牌之前就返回 403。外部成员管理系统须改走本机或内网地址调用(同机部署用 `http://127.0.0.1:7419`,同一 Docker 网络用 `http://rallyvox:7419`)。
- `BOT_DELETE_ORPHAN=1`:外部接口移出成员后,该账号已不属于任何社区、也不是站长时连同会话物理删除;默认关(保留全局账号,外部系统再同步时自动接回原账号与语音时长)。单次调用可用 `?deleteOrphan=1` / `0` 覆盖,详见 [BOT-API.md](BOT-API.md)。

**备份目录**

容器根文件系统只读,只有数据卷 `/app/data` 可写。定时备份默认写到 `/app/data/backups`,不用改;自定义 `BACKUP_DIR` 时必须放在 `/app/data` 里面。备份和数据库在同一个数据卷上,防不了整盘损坏,请定期拷到别处:

```sh
docker compose cp rallyvox:/app/data/backups ./backups
```

**自动更新(Docker)**

打 `v*` 标签发版时,工作流除了版本号标签还会更新 `:stable`(见上文「镜像标签」)。要自动更新的服务器把 `.env` 里的 `RALLYVOX_IMAGE` 指向 `:stable`,再装上部署脚本(宿主机需要有 `curl`):

```sh
install -o root -g root -m 755 deploy/rallyvox-docker-deploy.sh /usr/local/bin/rallyvox-docker-deploy
```

脚本每次运行:拉取镜像 → 镜像没变就直接退出(不备份、不重启,不打断语音)→ 在线备份数据库到数据卷的 `backups/pre-deploy-<时间>.db`(保留 5 份,不动定时备份的 `guild-*.db`)→ 只重建主服务(不动同一份 compose 里的 Caddy、coturn)→ 健康检查最多 15 秒;失败就把镜像标签指回旧镜像并重建,以退出码 1 结束。

- 回滚只换回旧镜像,**不恢复数据库**;确实需要时用上面那份 `pre-deploy-*.db` 按第四节手动恢复。
- 部署失败的镜像记在 `/var/lib/rallyvox-docker-deploy/failed`,同一个镜像不再重试(否则定时器每 2 分钟重启一次服务);修复后重新发版即可。
- 默认 compose 目录是 `/opt/rallyvox`、服务名 `rallyvox`、健康检查地址 `http://127.0.0.1:7419/api/state`。不一样时(比如换了目录,或没有把 7419 映射到宿主机)写进 `/etc/rallyvox-docker-deploy.env`:

  ```sh
  COMPOSE_DIR=/srv/my-voice
  SERVICE=rallyvox
  HEALTH=http://127.0.0.1:7419/api/state
  ```

- 脚本不会更新它自己,仓库里的脚本有改动时要手动同步到服务器。

触发方式二选一:

**方式 A:打标签后由 GitHub Actions 经 SSH 触发**(服务器的 SSH 端口对 GitHub 开放时用)

1. 生成一对部署专用的密钥(`ssh-keygen -t ed25519 -f deploy_key -N ""`),公钥加进服务器的 `authorized_keys`,并限定这把钥匙只能执行部署脚本:

   ```
   command="sudo /usr/local/bin/rallyvox-docker-deploy",no-port-forwarding,no-X11-forwarding,no-agent-forwarding ssh-ed25519 AAAA... deploy
   ```

   用 root 登录时去掉 `sudo`;用普通用户时在 sudoers 里只放行这一条命令:`<用户名> ALL=(root) NOPASSWD: /usr/local/bin/rallyvox-docker-deploy`。
2. 在仓库的 Settings → Secrets and variables → Actions 里添加:

   | Secret | 必填 | 说明 |
   | --- | --- | --- |
   | `DEPLOY_HOST` | 是 | 服务器域名或 IP |
   | `DEPLOY_KEY` | 是 | 上一步的私钥全文 |
   | `DEPLOY_USER` | 否 | 登录用户,默认 `root` |
   | `DEPLOY_PORT` | 否 | SSH 端口,默认 `22` |
   | `DEPLOY_HOST_KEY` | 是 | 服务器的主机公钥,即 `ssh-keyscan -p <端口> <主机>` 的输出(建议在服务器上用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 核对指纹);工作流始终严格校验主机公钥 |
   | `DEPLOY_CMD` | 否 | 远端执行的命令,默认 `/usr/local/bin/rallyvox-docker-deploy`(用了上面的 `command=` 限定时以服务器那边为准) |

没配 `DEPLOY_HOST` 或 `DEPLOY_KEY` 时这一步自动跳过,不影响镜像构建;配了这两项却没填 `DEPLOY_HOST_KEY` 时部署步骤报错退出(不会信任首次见到的主机密钥)。镜像是私有的也不用在服务器上存令牌:工作流把本次运行的临时令牌经标准输入交给脚本,脚本在临时目录里登录,结束即删。

**方式 B:服务器定时器每 2 分钟自己检查**(SSH 不对 GitHub 开放的服务器,例如国内节点)

```sh
install -m 644 deploy/rallyvox-docker-pull.service deploy/rallyvox-docker-pull.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now rallyvox-docker-pull.timer
```

只需要服务器能主动连出去拉镜像,不用开放任何入站端口。私有镜像要先在服务器上用 root 执行一次 `docker login ghcr.io`(用只有 `read:packages` 权限的令牌),公开镜像不用。更新记录:`journalctl -u rallyvox-docker-pull`。

## 二、Linux 裸机部署

需要 Node.js 22.13 或更新版本(模板按 `/usr/bin/node` 写),无需安装 npm 依赖。

1. 建用户和目录,放代码:

   ```sh
   useradd --system --home /var/lib/rallyvox --shell /usr/sbin/nologin rallyvox
   install -d -o rallyvox -g rallyvox -m 700 /var/lib/rallyvox
   install -d /opt/rallyvox
   # 把 server.mjs store.mjs package.json LICENSE server/ public/ plugins/ 放进 /opt/rallyvox
   ```

2. 配置:把 `.env.example` 复制为 `/etc/rallyvox.env`(权限 600),填 `PUBLIC_ORIGIN`、`OWNER_CODE` 等,并加上 `DATA_DIR=/var/lib/rallyvox`、`TRUST_PROXY=1`。
3. 服务:`deploy/rallyvox.service` 复制到 `/etc/systemd/system/`,然后 `systemctl daemon-reload && systemctl enable --now rallyvox`。模板把整个文件系统设为只读,只有 `/var/lib/rallyvox` 可写;自定义的 `BACKUP_DIR` 不在数据目录里时,要加进 `ReadWritePaths`。
4. 反向代理:`deploy/nginx.conf` 是 HTTPS 模板,换成自己的域名和证书路径。`/events` 与 `/overlay-events` 已关闭缓冲并把空闲超时放到 1 小时,否则实时推送会卡住或被掐断。
5. 自动更新(可选):`deploy/rallyvox-pull.sh`、`deploy/rallyvox-deploy.sh` 安装到 `/usr/local/bin/`(去掉 `.sh` 后缀),`rallyvox-pull.service` 与 `.timer` 安装到 systemd。定时器每 2 分钟拉一次版本标签,仅认纯正式版 `vX.Y.Z` 标签(忽略 `-rc` 等预发布标签),发现新版本就:校验语法 → 在线备份数据库 → 停服替换代码 → 健康检查,失败自动回滚代码和数据库。同一标签连续失败 3 次后暂停重试,出现新正式版标签时自动重置;删除 `/var/lib/rallyvox-deploy/version.failed` 可立即重新尝试同一标签。`rallyvox-pull.sh` 里的仓库地址与部署密钥路径按自己的改。**这两个脚本更新后要手动同步到服务器**,自动更新不会更新它们自己。

**转发服务的安装与更新**

转发服务是独立的可执行文件,不在代码包里,自动更新也不会动它。不要在小内存的线上机器上编译(链接阶段很吃内存),用下面任一种办法拿到文件:

- 从镜像里取(静态链接,同架构的 Linux 都能跑):

  ```sh
  docker create --name sfu-tmp <镜像地址>
  docker cp sfu-tmp:/usr/local/bin/rallyvox-sfu .
  docker rm sfu-tmp
  ```

- 在同架构、系统版本不高于服务器的 Linux 机器上编译:`cd sfu && cargo build --release`,产物是 `sfu/target/release/rallyvox-sfu`。

传到服务器后安装并重启(先放临时名字再改名,避免覆盖正在运行的文件):

```sh
install -m 755 rallyvox-sfu /usr/local/bin/rallyvox-sfu.new
mv /usr/local/bin/rallyvox-sfu.new /usr/local/bin/rallyvox-sfu
systemctl restart rallyvox
```

在 `/etc/rallyvox.env` 里设 `SFU_BIN=/usr/local/bin/rallyvox-sfu` 与 `SFU_PUBLIC_IP=<公网 IP>`。转发服务与服务端的指令格式要配套,升级服务端的版本说明里提到转发服务有改动时,两个一起更新。

## 三、300 人语音:网络与内核

**端口与防火墙**

| 用途 | 端口 | 说明 |
| --- | --- | --- |
| 网页与接口 | TCP 443(或自选的 HTTPS 端口) | 经 nginx / Caddy 反向代理到本机 7419;7419 不要对外开放 |
| 音频转发 | UDP + TCP 3479–3486 | 每个工作线程一个,`SFU_PORT` 起连续;UDP 优先,TCP 供禁 UDP 环境自动兜底(`SFU_TCP=0` 可关闭) |
| TURN 中继 | UDP + TCP 3478、TCP 5349(TLS) | 客户端连不上转发端口时兜底 |
| TURN 中继端口段 | UDP 49160–50160 | 与 `deploy/turnserver.conf` 的 `min-port` / `max-port` 一致 |

云服务器的安全组和系统防火墙两处都要放行。

**`SFU_PUBLIC_IP` 必须填公网 IP**

转发服务把这个地址告诉客户端。不填时是 `127.0.0.1`,只有服务器本机能连上语音,外网成员进频道后一直连不上。

- 云服务器网卡上通常只有内网 IP(公网 IP 由云厂商做 NAT):`SFU_BIND` 保持 `0.0.0.0`,`SFU_PUBLIC_IP` 填公网 IP。
- 只能填 IP,不能填域名。
- 不用就整行删掉或注释掉,**不要写成 `SFU_PUBLIC_IP=` 留空**:空值会让转发服务启动即退出并反复重启。
- 公网部署却没填时,服务端启动会打印一行提示,诊断接口也会报 `sfu_public_ip`。

**UDP 缓冲区**

Linux 默认的 UDP 收发缓冲只有约 200KB,几百人同时在线、多人说话时会在内核里丢包。在宿主机上(Docker 部署也是改宿主机)新建 `/etc/sysctl.d/90-rallyvox.conf`:

```ini
net.core.rmem_max=16777216
net.core.wmem_max=16777216
net.core.rmem_default=2097152
```

执行 `sysctl --system` 生效,然后重启服务端。

**中继配额**

`deploy/turnserver.conf` 的 `total-quota=600`、端口段 1001 个,按 300 人全部走中继留了余量。中继流量全部经过这台服务器,带宽小的机器只适合兜底,不要开 `ICE_RELAY_ONLY`。

## 四、备份与恢复

所有数据(账号、频道、聊天记录、图片)都在数据目录的 `guild.db` 一个文件里。

- **聊天图片容量上限**:`MAX_IMAGE_STORAGE_MB` 默认为 `256`(MiB),设为 `0` 关闭上限。已有服务器若历史聊天图片超过 256 MiB,升级前请先调大或设为 `0`;已有图片不受影响,但新聊天图片上传会返回 HTTP 507,直到清理后低于上限。
- **低磁盘告警**:`DISK_LOW_MB` 默认为 `256`(MiB),数据卷或定时备份卷可用空间低于该值时诊断接口会上报 `disk_low`。设为 `0` 仅关闭告警,备份前剩余空间检查仍保持生效。
- **定时备份**:默认每 24 小时一次,不停服、不阻塞读写,存到 `<数据目录>/backups/guild-<日期>-<时间>.db`,保留最近 7 份。用 `BACKUP_INTERVAL_HOURS`(`0` 关闭)、`BACKUP_KEEP`、`BACKUP_DIR` 调整。
- **手动备份**(服务运行中即可):

  ```sh
  node --disable-warning=ExperimentalWarning /opt/rallyvox/server/backup.mjs /var/lib/rallyvox /root/guild-manual.db
  # Docker:
  docker compose exec rallyvox node --disable-warning=ExperimentalWarning server/backup.mjs /app/data /app/data/guild-manual.db
  ```

- **Docker 一键备份与恢复**:`sudo rallyvox` 菜单 4 在线热备并拷到宿主机 `<安装目录>/backups/`,菜单 5 选快照一键恢复(自动停服、另存当前库、删掉旧的 `-wal` / `-shm` 后再启动),等同于下面的手动步骤。
- **发版备份**:自动更新脚本每次部署前先做一次在线备份,存到 `/var/backups/rallyvox/guild-<时间>.db`,保留 5 份。
- **异地存放**:备份默认和数据库在同一块盘上,请用 rsync / scp / 对象存储定期拷走。
- 不要在服务运行时直接复制 `guild.db`:最近的写入还在 `guild.db-wal` 里,单独复制主文件得到的可能是旧数据甚至损坏的库。

**恢复**(必须先停服,并删掉旧的 `guild.db-wal`、`guild.db-shm`,否则旧日志会被套用到恢复出来的库上):

```sh
systemctl stop rallyvox
rm -f /var/lib/rallyvox/guild.db-wal /var/lib/rallyvox/guild.db-shm
cp /var/lib/rallyvox/backups/guild-<日期>-<时间>.db /var/lib/rallyvox/guild.db
chown rallyvox:rallyvox /var/lib/rallyvox/guild.db
systemctl start rallyvox
```

Docker:

```sh
docker compose stop rallyvox
docker compose run --rm --no-deps --entrypoint sh rallyvox -c \
  'rm -f /app/data/guild.db-wal /app/data/guild.db-shm && cp /app/data/backups/guild-<日期>-<时间>.db /app/data/guild.db'
docker compose up -d
```

## 五、运行状态与排查

- 在「社区设置 → 外部对接与推送 → 外部接口令牌」建一个只勾「只读运维诊断」的令牌,请求 `GET /api/v1/diagnostics` 可看到在线人数、转发服务与备份状态、配置告警(`checks`)和最近的运行错误,字段见 [BOT-API.md](BOT-API.md) 3.7。响应里没有任何密钥、成员信息或聊天内容,可以接监控面板。
- 每个工作线程统计的 `txBytes` 为最近约 5 秒窗口内成功发送的 UDP 载荷总字节数(不含 IP/UDP 头);`egressBps` 为最近约 100 ms 估算的含头出口字节率(字节/秒,非比特/秒;乘以 8 / 1,000,000 换算为 Mbps,每包按 IPv4+UDP 加 28 字节估算,带宽预算按 500 ms 滑动平均汇总);`egressLimited` 表示开启出口预算后当前处于带宽压力或存在降档房间。
- `SFU_STATS=1` 让服务端每 5 秒把转发服务的收发包统计打到日志(包含 `rxCalls`/`txCalls` 批量收发调用次数、`txBytes`/`egressBps`/`egressLimited`,以及高负载保护的 `fleetProtect`、`protectLevel`、`protectRooms`、`protectDrops`、`cmdIngressSaved`)。
- 日志:`journalctl -u rallyvox`;自动更新记录:`journalctl -u rallyvox-pull`。

## 六、300 人上线前真机验收清单

以下各项在开发机(Windows)上验证不了或只验证了一部分,上线前要在真实环境逐项过一遍。

1. **优雅退出(Linux)**:`systemctl stop rallyvox` 应在 15 秒内结束,日志无报错;停止后数据目录里没有残留的 `guild.db-wal`(或大小为 0),再启动数据完整。再用 `systemctl kill -s SIGINT rallyvox` 试一次,结果相同(`SIGTERM` 与 `SIGINT` 走同一条退出路径)。
2. **转发服务崩溃恢复**:语音频道里有人时执行 `pkill -ABRT rallyvox-sfu` 模拟工作线程 panic。日志应出现「转发服务退出(SIGABRT),2 秒后重启」,客户端几秒内自动重连、语音恢复;诊断接口 `sfu.restarts` 加一。
3. **公网多人通话与中继兜底**:至少 3 个不同网络(含手机热点)的客户端同时通话,信号格正常;再让其中一个客户端处于屏蔽 UDP 的网络(或临时设 `ICE_RELAY_ONLY=1`),确认经 TURN 中继仍能通话。
4. **EVE 登录与同步**:在 CCP 开发者后台注册应用、填回调地址,用真实角色走一遍登录、绑定小号、切换主角色,手动同步一次规则,核对身份映射。
5. **Windows 桌面端**:安装包实机加载服务器;游戏在前台时全局按键说话、悬浮窗、系统通知与任务栏闪烁正常。
6. **Docker 多架构**:amd64 与 arm64 机器各拉一次镜像,按第一节启用转发服务,确认 `rallyvox-sfu` 能启动、多人通话正常、只读容器下定时备份能写出文件。
