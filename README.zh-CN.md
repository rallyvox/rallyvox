# RALLYVOX

[English](README.md) · 官网 [rallyvox.app](https://rallyvox.app) · [插件与集成](https://rallyvox.app/plugins.html?lang=zh) · **公开内测中**

**Rally your voice, fight as one.**

RallyVox 是面向游戏公会的开源自托管语音。临时队友免注册进房，各队分频道交流，指挥可定向喊话或全员广播，其他人音量自动降低。活动结束后，服主可以一键清退全部临时访客。

## 玩家如何加入

RallyVox 没有官方中心服。**请先向公会或车队的服主、指挥索取服务器链接。** 用浏览器直接打开即可。已下载客户端的玩家在首次启动时填写服主提供的服务器地址。

- **临时访客链接**免注册，填昵称约 3 秒进入指定语音频道。服主清退后不留账号。
- **正式邀请链接**用于注册社区账号，长期保留身份组、私密频道访问权限和聊天记录。

<p align="center">
  <img src="site/assets/app-desktop-zh-dark.webp" alt="RallyVox 桌面端：频道树、频道公屏与成员列表" width="74%">
  <img src="site/assets/app-mobile-zh-dark.webp" alt="RallyVox 手机端：频道树与常驻语音条" width="22%">
</p>

## 亮点

- **分级指挥**：指挥优先发言时其余人自动压低 13 dB；向下级频道分层喊话；频道可单向监听指挥频道、管理员可旁听，所有人都看得到标识；主席与麦序模式。
- **树状多级频道与手机界面**：频道树里直接显示成员、马甲身份与说话状态（说话绿、喊话橙）；手机浏览器里是专门的 App 化界面。
- **隐私与私密频道**：按身份精细控制频道人数与其他频道成员可见范围，支持对无权进入者完全隐藏的私密频道、最多 100 个横向权限组隔离，以及同设备多号审计提示。
- **单服多社区与网页热配置**：单台服务器可托管多个独立社区，支持 `/g/<前缀>` 与泛子域名独立门户、4 步首次开服向导、站长后台免重启热配发信 / TURN 中继与在线热备份。
- **自研 Rust 音频转发（SFU）** 在 4 核 8G 独立 Linux 云主机上实测，发压机位于同机房内网。转发延迟不含公网往返与端侧编解码。
  - 500 人同房，25 路抢话加双指挥，收包率 100%，转发 P95 6.59 ms，出口 229 Mbps，总内存约 350 MB。
  - 1,000 人多房，29 人同时发言，收包率 99.9%，转发 P95 5.56 ms，出口约 220 Mbps，总内存约 565 MB。
  - 1,000 人双指挥稳态，收包率 100%，出口仅 115 Mbps。
- **轻量部署与接入**。服务端只用 Node 内置模块、一个容器和一个 SQLite 文件。网页免安装，Windows 桌面端基于 Tauri 2，安装包约 2.2 MB。
- **六平台一键通知集结**：一键推送到 Discord / Telegram / Slack / 企业微信 / 钉钉 / 飞书，成员点链接直达频道，回应实时统计。
- **开放插件与 Bot API**：通过 [Bot API v1](docs/BOT-API.md) 对接任意游戏社区与自研认证站。首批官方 Beta 插件支持 [SeAT 5](https://github.com/rallyvox/seat-connector-rallyvox) 与 [Alliance Auth 4/5](https://github.com/rallyvox/aa-rallyvox)，详情见官网 [插件与集成](https://rallyvox.app/plugins.html?lang=zh) 页。

## 5 分钟开服

准备好 Linux 服务器，将域名解析到这台服务器，并确认网络能拉取镜像。预装 Docker 和 Compose v2，或允许脚本安装 Docker。然后在服务器上执行以下命令。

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

需要 Node.js 22.13 或更新版本，无需安装 npm 依赖：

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

- **Microsoft Store（官方签名·推荐）**：前往 [Microsoft Store](https://apps.microsoft.com/detail/9ncqqzm07366) 直接安装，免 SmartScreen 提示并由商店自动更新。
- **Windows 下载**。v0.9.0 安装版（`.exe`）约 2.3 MB，便携版（`.zip`）约 2.9 MB，具体大小以 [GitHub Releases](https://github.com/rallyvox/rallyvox/releases/latest) 附件为准。
- **从源码构建**（需 Rust MSVC 工具链与 Tauri CLI）：`cargo install tauri-cli --version "^2" --locked && cd desktop && cargo tauri build`。

## 文档

- [图文使用教程](https://rallyvox.app/guide.html?lang=zh) · [插件与集成](https://rallyvox.app/plugins.html?lang=zh)
- [部署指南](docs/DEPLOY.md)：Docker / 裸机部署、大团选型与音频转发调优、专属子域名、备份与恢复、自动更新
- [机器人接口](docs/BOT-API.md)：外部系统（SeAT、Alliance Auth 或自研平台）同步成员、权限组、黑名单与集结通知
- [技术架构](docs/ARCHITECTURE.md)

## 参与内测

欢迎游戏公会、开黑车队与自部署玩家试用。问题、建议与实战反馈请提交到 [Issues](https://github.com/rallyvox/rallyvox/issues) 或 [Discussions](https://github.com/rallyvox/rallyvox/discussions)。

## 许可证与商业授权

Copyright (c) 2025-2026 The RallyVox Authors

### 双重许可

你可以依据 [GNU Affero General Public License v3.0](LICENSE)（`AGPL-3.0-only`）免费使用并自托管 RallyVox；如需闭源集成、不公开修改代码的商业托管服务或白标定制，请联系 [licensing@rallyvox.app](mailto:licensing@rallyvox.app) 获取单独的商业授权。依据 AGPL 协议，若你修改了 RallyVox 并通过网络对外提供服务，必须以显眼方式免费向服务用户提供对应的完整源码。

### 商标与品牌声明

本项目的开源协议仅适用于源代码，不授予任何商标或品牌使用权。允许的客观提及方式及衍生分支更名去标要求见 [TRADEMARK.md](TRADEMARK.md)。

### 贡献者协议

提交 Pull Request 时，请按提示签署 [贡献者许可协议（CLA）](CLA.md)。你保留自己贡献代码的著作权，并授权项目在开源协议与商业许可下分发。

### 第三方组件

- [Lucide 与源自 Feather 的图标](public/vendor/lucide/LICENSE)分别采用 ISC 与 MIT 协议。
- [@sapphi-red/web-noise-suppressor](public/vendor/noise/LICENSE)采用 MIT 协议，并包含[本地补丁说明](public/vendor/noise/NOTICE.txt)。
- [RNNoise](public/vendor/noise/LICENSE-RNNOISE) 采用 BSD-3-Clause 协议。
- SFU 与桌面端外壳所含 Rust 依赖清单见 [NOTICE](NOTICE) 与 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。
