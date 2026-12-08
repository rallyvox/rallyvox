# RALLYVOX

[English](README.md) · 官网 [rallyvox.app](https://rallyvox.app) · [插件与集成](https://rallyvox.app/plugins.html?lang=zh) · **公开内测中**

**Rally your voice, fight as one.**

单机承载 300 人团战的开源自部署游戏语音：树状多级频道一眼看清谁在哪、谁在说话；指挥一开口全场自动压音；服务端级隐藏私密频道与横向权限组隔离；自研 Rust 音频转发，服务端零 npm 依赖，零付费特权。

<p align="center">
  <img src="site/assets/app-desktop-zh-dark.webp" alt="RallyVox 桌面端：频道树、频道公屏与成员列表" width="74%">
  <img src="site/assets/app-mobile-zh-dark.webp" alt="RallyVox 手机端：频道树与常驻语音条" width="22%">
</p>

## 亮点

- **分级指挥**：指挥优先发言时其余人自动压低 13 dB；向下级频道分层喊话；频道可单向监听指挥频道、管理员可旁听，所有人都看得到标识；主席与麦序模式。
- **树状多级频道与手机界面**：频道树里直接显示成员、马甲身份与说话状态（说话绿、喊话橙）；手机浏览器里是专门的 App 化界面。
- **隐私与私密频道**：按身份精细控制频道人数与其他频道成员可见范围，支持对无权进入者完全隐藏的私密频道、最多 100 个横向权限组隔离，以及同设备多号审计提示。
- **单服多社区与网页热配置**：单台服务器可托管多个独立社区，支持 `/g/<前缀>` 与泛子域名独立门户、4 步首次开服向导、站长后台免重启热配发信 / TURN 中继与在线热备份。
- **自研 Rust 音频转发**：300 人合成压测转发服务约 147 MB 内存、时延 p99 ≤ 13 ms；同机 30 人对照，内存约为 LiveKit 的 1/18。
- **轻**：服务端只用 Node 内置模块，一个容器加一个 SQLite 文件；网页免安装，Windows 桌面端基于 Tauri 2，安装包约 4.5 MB。
- **六平台一键通知集结**：一键推送到 Discord / Telegram / Slack / 企业微信 / 钉钉 / 飞书，成员点链接直达频道，回应实时统计。
- **开放插件与 Bot API**：通过 [Bot API v1](docs/BOT-API.md) 对接任意游戏社区与自研认证站。首批官方 Beta 插件支持 [SeAT 5](https://github.com/rallyvox/seat-connector-rallyvox) 与 [Alliance Auth 4/5](https://github.com/rallyvox/aa-rallyvox)，详情见官网 [插件与集成](https://rallyvox.app/plugins.html?lang=zh) 页。

> 数字口径：转发内存与时延来自本机合成压测与同机对照（i5-13400F），真实网络下请以自己的实测为准。

## 5 分钟开服

在已装好 Docker 的 Linux 服务器上（域名已解析到本机），用 root 执行：

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

脚本会让你选择接入方式（Caddy 自动 HTTPS，或仅监听本机端口、交给自己的 Nginx / 宝塔反代），询问域名、是否启用音频转发与本机 TURN 中继，预检端口占用与本机防火墙，生成物理恢复码、`compose.yaml` 与 `.env`，拉取镜像并启动，最后打印一次性网页初始化链接。用浏览器打开链接，4 步完成开服：

1. **环境体检**：查看 HTTPS、音频转发、SQLite 与自动备份状态，一键实测云安全组是否放行了语音 UDP 端口（不需要麦克风权限）；
2. **站长账号**：用户名、昵称、密码，邮箱可选；
3. **站点与社区**：可选的站点名称；同时创建首个社区，或暂不建社区、仅当服务器站长；
4. **发信与完成**：可选配置 SMTP 发信（用于邮箱验证与找回密码），也可直接跳过。

完成后自动登录，再生成邀请链接发给成员即可。日常运维在服务器上执行 `sudo rallyvox`，数字菜单涵盖运行状态与语音体检、实时日志、一键升级（先自动备份）、在线备份与恢复、更换域名与接入方式、TURN 中继、查看或重置恢复码、重启、清理旧镜像与卸载，不用再手改配置文件。

想自己写配置：下载 [`compose.yaml`](compose.yaml) 与 [`.env.example`](.env.example)（复制为 `.env`，填好 `PUBLIC_ORIGIN`、`OWNER_CODE`），然后 `docker compose up -d`，打开网址后在初始化向导第 1 步粘贴 `OWNER_CODE`。

- 镜像 `ghcr.io/rallyvox/rallyvox:stable`：只跟随正式发布的版本，支持 amd64 与 arm64。
- 超过 12 人同时语音要启用音频转发，并放行 UDP 3479–3486。
- 国内未备案的服务器不能用 80 / 443：安装时选「仅本机端口」，再用自己的 nginx 在 8443 等端口反代，见部署指南。
- 端口、TURN 中继（含独立中继节点脚本 `install-turn.sh`）、专属子域名、备份、自动更新与同主域多社区切换（`HUB_DOMAIN`）见 [部署指南](docs/DEPLOY.md)。

## 本地体验

需要 Node.js 22.9 或更新版本，无需安装 npm 依赖：

```sh
npm start
```

打开 `http://localhost:7419`，启动终端会打印物理恢复码。

## 使用速览

| 操作 | 默认按键 | 权限 |
| --- | --- | --- |
| 当前频道讲话 | F7 | 受频道模式限制；游客仅限接待频道 |
| 定向喊话 / 分层喊话 | F8 | 全频道管理员（MA）及以上；子频道管理员可向下级频道分层喊话 |
| 全社区广播 | F9 | 全频道管理员（MA）及以上 |

权限体系采用 8 档马甲：频道所有者 OW、总管理 VP、全频道管理员 MA、子频道管理员 CA、二级子频道管理员 CA2、会员 / 嘉宾、游客，并可叠加横向频道权限组用于私密频道隔离。频道分自由、主席、麦序三种模式。浏览器里快捷键只在页面处于前台时生效，全局按键说话请用桌面客户端。

## Windows 桌面客户端

[`desktop/`](desktop/) 是基于 Tauri 2 的轻量外壳（复用系统自带的 WebView2，不打包浏览器内核），加载服务器上的网页界面，另外提供全局按键说话、点击穿透的游戏内悬浮窗与系统托盘。

- **直接下载**：前往 [GitHub Releases](https://github.com/rallyvox/rallyvox/releases/latest) 下载 Windows 安装版（`.exe`）或免安装便携版（`.zip`），约 4.5 MB。
- **从源码构建**（需 Rust MSVC 工具链与 Tauri CLI）：`cargo install tauri-cli --version "^2" --locked && cd desktop && cargo tauri build`。

## 文档

- [图文使用教程](https://rallyvox.app/guide.html?lang=zh) · [插件与集成](https://rallyvox.app/plugins.html?lang=zh)
- [部署指南](docs/DEPLOY.md)：Docker / 裸机部署、300 人语音的端口与内核设置、专属子域名、备份与恢复、自动更新
- [机器人接口](docs/BOT-API.md)：外部系统（SeAT、Alliance Auth 或自研平台）同步成员、权限组、黑名单与集结通知
- [技术架构](docs/ARCHITECTURE.md)

## 参与内测

欢迎游戏公会、开黑车队与自部署玩家试用。问题、建议与实战反馈请提交到 [Issues](https://github.com/rallyvox/rallyvox/issues) 或 [Discussions](https://github.com/rallyvox/rallyvox/discussions)。

## 代码签名策略（Code signing policy）

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)（由 SignPath.io 提供免费开源代码签名，证书由 SignPath Foundation 签发）。

- **构建与发布**：Windows 正式发行包均由本公开仓库经 GitHub Actions（`.github/workflows/desktop.yml`）自动构建，每次发布均需维护者人工审批后签名。
- **团队角色**：
  - **提交者与审查者（Committers & Reviewers）**：[RallyVox 组织](https://github.com/rallyvox)中对 `rallyvox/rallyvox` 具备写权限的维护者。
  - **签发审批者（Approvers）**：对每次正式发布签名请求进行复核与人工审批的项目维护者。
- **隐私声明**：This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.（本程序不会在未经用户或安装/运维人员明确要求的情况下，向任何其他网络系统传输信息。）

## 许可证

[GNU AGPL-3.0](LICENSE)（`AGPL-3.0-only`）。修改后对外提供服务，需要按协议公开修改后的源码。

第三方组件：界面图标来自 [Lucide](https://lucide.dev)（ISC，见 `public/vendor/lucide/LICENSE`）；降噪来自 [web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor)（MIT）与 [RNNoise](https://github.com/xiph/rnnoise)（BSD-3-Clause），见 `public/vendor/noise/NOTICE.txt`。
