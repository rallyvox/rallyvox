# RALLYVOX · 集声

[English](README.md) · 官网 [rallyvox.app](https://rallyvox.app) · **公开内测中**

**集结之声,协同而战** · *Rally your voice, fight as one.*

单机承载 300 人团战的开源自部署游戏语音:YY 式频道树一眼看清谁在哪、谁在说话;指挥一开口全场自动压低;自研 Rust 音频转发,服务端零 npm 依赖;没有任何付费特权。

<p align="center">
  <img src="site/assets/app-desktop-zh-dark.webp" alt="集声桌面端:频道树、频道公屏与成员列表" width="74%">
  <img src="site/assets/app-mobile-zh-dark.webp" alt="集声手机端:频道树与常驻语音条" width="22%">
</p>

## 亮点

- **舰队指挥**:指挥优先发言时其余人自动压低 13 dB;向整个联队分层喊话;频道可单向监听指挥室、管理员可旁听,所有人都看得到标识;主席与麦序模式。
- **YY 式频道树**:频道里直接显示成员、马甲身份与说话状态(说话绿、喊话橙);手机浏览器里是专门的 App 化界面。
- **自研 Rust 音频转发**:300 人合成压测转发服务约 147 MB 内存、时延 p99 ≤ 13 ms;同机 30 人对照,内存约为 LiveKit 的 1/18。
- **轻**:服务端只用 Node 内置模块,一个容器加一个 SQLite 文件;网页免安装,Windows 桌面端基于 Tauri 2,单文件约 4.5 MB。
- **作战集结通知**:一键推送到 Discord / Telegram / Slack / 企业微信 / 钉钉 / 飞书,成员点链接直达频道,回应实时统计。
- **游戏集成**:EVE Online 欧服 SSO 登录按军团自动发马甲,SeAT / Alliance Auth 可经 [机器人接口](docs/BOT-API.md) 同步成员。

> 数字口径:转发内存与时延来自本机合成压测与同机对照(i5-13400F),真实网络下请以自己的实测为准。

## 5 分钟开服

在已装好 Docker 的 Linux 服务器上(域名已解析到本机,80 / 443 端口可用):

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

脚本会询问域名、社区名、是否启用音频转发,自动生成会长恢复码、`compose.yaml`、`.env` 与 HTTPS 配置,拉取镜像并启动,最后打印访问地址与会长恢复码。用浏览器打开地址,在登录窗口的「注册」页用会长恢复码注册频道所有者,再生成邀请链接发给成员。

想自己写配置:下载 [`compose.yaml`](compose.yaml) 与 [`.env.example`](.env.example)(复制为 `.env`,填好 `PUBLIC_ORIGIN`、`GUILD_NAME`、`OWNER_CODE`),然后 `docker compose up -d`。

- 镜像 `ghcr.io/rallyvox/rallyvox:stable`:只跟随正式发布的版本,支持 amd64 与 arm64。
- 超过 12 人同时语音要启用音频转发,并放行 UDP 3479–3486。
- 国内未备案的服务器不能用 80 / 443,请按部署指南自建 nginx。
- 端口、TURN 中继、备份、自动更新与同主域多社区切换(`HUB_DOMAIN`)见 [部署指南](docs/DEPLOY.md)。

## 本地体验

需要 Node.js 22.9 或更新版本,无需安装 npm 依赖:

```sh
npm start
```

打开 `http://localhost:7419`,启动终端会打印会长恢复码。

## 使用速览

| 操作 | 默认按键 | 权限 |
| --- | --- | --- |
| 当前频道讲话 | F7 | 受频道模式限制;游客仅限接待频道 |
| 定向喊话 / 分层喊话 | F8 | 全频道管理员(MA)及以上;子频道管理员可向本联队分层喊话 |
| 全社区广播 | F9 | 全频道管理员(MA)及以上 |

身份参照 YY 马甲:频道所有者 OW、总管理 VP、全频道管理员 MA、子频道管理员 CA、二级子频道管理员 CA2、会员 / 嘉宾、游客。频道分自由、主席、麦序三种模式。浏览器里快捷键只在页面处于前台时生效,全局按键说话请用桌面客户端。

## Windows 桌面客户端

[`desktop/`](desktop/) 是基于 Tauri 2 的轻量外壳(复用系统自带的 WebView2,不打包浏览器内核),加载服务器上的网页界面,另外提供全局按键说话、点击穿透的游戏内悬浮窗与系统托盘。构建需要 Rust(MSVC 工具链)与 Tauri CLI:

```sh
cargo install tauri-cli --version "^2" --locked
cd desktop
cargo tauri build
```

## 文档

- [部署指南](docs/DEPLOY.md):Docker / 裸机部署、300 人语音的端口与内核设置、备份与恢复、自动更新、上线前验收清单
- [机器人接口](docs/BOT-API.md):外部系统(SeAT、Alliance Auth 等)同步成员与发作战通知
- [架构](docs/ARCHITECTURE.md) · [路线图](docs/ROADMAP.md)

## 参与内测

欢迎游戏公会、开黑车队与自部署玩家试用。问题、建议与实战反馈请提交到 [Issues](https://github.com/rallyvox/rallyvox/issues)。

## 许可证

[GNU AGPL-3.0](LICENSE)(`AGPL-3.0-only`)。修改后对外提供服务,需要按协议公开修改后的源码。

第三方组件:界面图标来自 [Lucide](https://lucide.dev)(ISC,见 `public/vendor/lucide/LICENSE`);降噪来自 [web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor)(MIT)与 [RNNoise](https://github.com/xiph/rnnoise)(BSD-3-Clause),见 `public/vendor/noise/NOTICE.txt`。
