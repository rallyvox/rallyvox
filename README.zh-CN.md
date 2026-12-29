<img src="site/assets/icon.svg" width="72" alt="">

# RallyVox

**面向游戏公会的开源自托管语音。** 多队分频道交流，指挥一键定向喊话或全员广播，临时队友点开链接免注册进房。

![服务端](https://img.shields.io/badge/server-v0.9.3-0369a1) ![桌面端](https://img.shields.io/badge/desktop-v0.9.0-146534) [![协议](https://img.shields.io/badge/license-AGPL--3.0-475569)](LICENSE)

[官网](https://rallyvox.app/?lang=zh) · [玩家指南](https://rallyvox.app/guide.html?lang=zh#player) · [下载客户端](https://rallyvox.app/?lang=zh#start-download) · [English README](README.md) · **公开内测中**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="site/assets/app-desktop-zh-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/app-desktop-zh-dark.webp">
  <img src="site/assets/app-desktop-zh-dark.webp" width="100%" alt="150 人舰队语音界面：顶部正在说话条展示指挥优先压音、聊天高亮 @ 提及与 F8 已选目标二队">
</picture>

## 为什么选择 RallyVox

- **保持分队交流不断线**：指挥优先发言时其余人自动压低 13 dB；聊天区顶部常驻「正在说话」条，滚动聊天也不漏看谁在指挥。
- **临时队友 3 秒进房**：为单场活动生成免注册临时访客链接，活动结束一键清退全部访客、不留冗余账号。
- **数据与社区完全自持**：单台服务器可托管多个独立社区，支持私密频道、权限组隔离与独立门户，零付费墙、零功能阉割。
- **开放插件与 Bot API**：通过 [Bot API v1](docs/BOT-API.md) 对接任意游戏社区与自研认证站。官方 Beta 插件支持 [SeAT 5](https://github.com/rallyvox/seat-connector-rallyvox) 与 [Alliance Auth 4/5](https://github.com/rallyvox/aa-rallyvox)，详情见 [插件与集成](https://rallyvox.app/plugins.html?lang=zh)。

## 舰队指挥与游戏内悬浮窗

<p><img src="site/assets/scene-overlay-zh.webp" width="100%" alt="游戏内透明置顶悬浮窗：橙色指挥优先发言、跨频道喊话、队内发言人与底部人数折叠"></p>

按住快捷键即可发言。浏览器标签页需位于前台；使用[桌面客户端](desktop/)可在游戏全屏/前台时全局按键说话，所有按键均可在 **个人设置 → 快捷键** 自定义（支持鼠标侧键）。

| 默认按键 | 发言目标 | 谁可以使用 |
| --- | --- | --- |
| F7 | 当前频道 | 符合频道发言规则的成员；游客马甲仅限接待频道，临时访客按链接授权频道发言。 |
| F8 | 选定频道、整支分支或权限组（本机按社区自动记住目标） | 全频道管理员（MA）及以上，或获授喊话权限的成员；子频道管理员（CA）可向自己管辖的顶级分支喊话。 |
| F9 | 全社区广播 | 全频道管理员（MA）及以上，或获授喊话权限的成员。 |

## 全平台随时加入

RallyVox 没有官方中心服，**请先向公会或车队的服主、指挥索取服务器链接或邀请链接**。点开临时访客链接填昵称约 3 秒进房，或用正式邀请注册长期账号。

| 平台 | 上手方式 |
| --- | --- |
| 浏览器 | 直接打开服务器链接，允许麦克风权限即可进入语音。 |
| Windows | 推荐通过 [Microsoft Store](https://apps.microsoft.com/detail/9ncqqzm07366) 获取官方签名版与自动更新；另提供[安装版（约 2.3 MB）与便携版（约 2.9 MB）](https://github.com/rallyvox/rallyvox/releases/tag/v0.9.0)。 |
| macOS · 实验版 | [Apple 芯片（约 2.8 MB）与 Intel（约 3.0 MB）](https://github.com/rallyvox/rallyvox/releases/tag/v0.9.0)。零折腾开黑建议优先使用浏览器。 |
| Android | [下载安装 APK（约 652 KB）](https://github.com/rallyvox/rallyvox/releases/download/v0.9.0/RallyVox-0.9.0-android.apk)，支持后台/锁屏通话与蓝牙耳机自动切换。 |
| iOS 网页应用 | 用 Safari 打开后点 **分享 → 添加到主屏幕**；语音时请保持应用在前台。 |
| OBS 浏览器源 | 在 **个人设置 → 游戏内叠加** 复制专属链接添加为浏览器源，请妥善保管勿外泄。 |

> **macOS 提示**：将 RallyVox 拖入「应用程序」。开源构建暂未做 Apple 公证，仅对你确认可信的下载包在「系统设置 → 隐私与安全性」点 **仍要打开**，或在终端执行 `xattr -cr /Applications/RallyVox.app`。如需在游戏前台触发全局热键，请同时授权 **输入监控** 与 **辅助功能**。

<p align="center">
  <img src="site/assets/app-mobile-zh-dark.webp" width="32%" alt="RallyVox 手机端：频道树、提及红标与常驻语音条">
  <img src="site/assets/scene-mobile-console-zh.webp" width="32%" alt="RallyVox 手机端展开语音控制台：活跃说话人、限高麦序与全功能控制栏">
</p>

## 5 分钟开服

准备一台 Linux 服务器（支持 amd64 / arm64），将域名解析到该机并预装 Docker Compose v2（或由脚本自动安装），然后执行：

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

安装时可选 Caddy 自动 HTTPS，或仅监听本机端口交给自有 Nginx / 宝塔 / 国内未备案 `:8443` 反代。**超过 12 人同时语音请启用自研 Rust WebRTC 音频转发（SFU）** 并放行 UDP `3479–3486`。完成后打开终端打印的一次性链接走完 4 步网页向导（含公网 UDP 连通性自测、建站长与首个社区、可选配发信），并妥善保存物理恢复码。日常运维直接运行 `sudo rallyvox`。

![站长管理概览：语音 UDP 连通性实测、SFU 状态与在线热备份](site/assets/guide/guide-admin-overview.webp)

手动部署可直接使用 [`compose.yaml`](compose.yaml) 与 [`.env.example`](.env.example)。`:stable` 镜像仅跟随正式版本，TURN 中继、泛子域名与升级说明见 [部署指南](docs/DEPLOY.md)。

## 性能与自适应带宽

| 单频道人数 | 普通成员目标上行码率 | 协商帧长（ptime） |
| --- | --- | --- |
| 50 人以下 | 40 kbps | 20 ms |
| 50–149 人 | 32 kbps | 20 ms |
| 150 人及以上 | 24 kbps | 40 ms |

码率随人数自动平滑调节，指挥、频道管理员与优先发言成员始终保留 **32 kbps 保底**。可通过 `SFU_EGRESS_MBPS` 配置全服软出口带宽上限（`0` 为不限），带宽吃紧时自动收敛普通发言名额并优先保障指挥链路。

以下实测来自 4 核 8G 独立 Linux 云主机（发压机位于同机房内网；转发 P95 不含公网 Ping 与端侧编解码，实际表现受发言人数、房间分布与宿主机网络影响，选型调优见 [部署指南](docs/DEPLOY.md)）：

| 压测场景 | 收包率 | 转发 P95 | 出口带宽 | 整服总内存 |
| --- | --- | --- | --- | --- |
| 500 人同房，25 路抢话 + 双指挥 | 100% | 6.59 ms | 229 Mbps | ~350 MB |
| 1,000 人多房，29 人同时发言 | 99.9% | 5.56 ms | ~220 Mbps | ~565 MB |
| 1,000 人稳态，双指挥发言 | 100% | — | 115 Mbps | — |

## 自建稳定性与内置诊断

点击底部语音栏连接状态即可打开统一排障面板：实时查看 SFU 连接、直连/中继链路、RTT、抖动、丢包率、收发码率与麦克风电平，支持一键重试、直达音频测试或复制脱敏诊断发给服主。

![统一语音与网络排障面板：连接指标、音频设备与实时麦克风电平](site/assets/scene-voice-diagnostics-zh.webp)

- **数据与存储安全**：支持不停服在线热备份与 WAL 感知安全恢复校验（`sudo rallyvox restore`），内置聊天图片存储配额与低磁盘空间告警。
- **语音链路自愈**：SFU 逐 worker 独立单调时钟看门狗自动检测与恢复异常转发进程。
- **Windows 桌面端稳健性**：内置 WebView2 渲染进程崩溃自愈与托盘「重新加载窗口」；若因显卡驱动不兼容导致反复白屏，可在托盘一键切换 **兼容模式（禁用 GPU 加速）** 并重启。

## 本地体验

需要 Node.js 22.13 或更新版本，无需安装 npm 依赖：

```sh
npm start
```

打开 `http://localhost:7419`，启动终端会打印物理恢复码。

## 文档

- [图文使用教程](https://rallyvox.app/guide.html?lang=zh) · [插件与集成](https://rallyvox.app/plugins.html?lang=zh)
- [部署指南](docs/DEPLOY.md)（[English](docs/DEPLOY.en.md)）：Docker / 裸机部署、大团选型与音频转发调优、专属子域名、备份与恢复、自动更新
- [机器人接口](docs/BOT-API.md)（[English](docs/BOT-API.en.md)）：外部系统（SeAT、Alliance Auth 或自研平台）同步成员、权限组、黑名单与集结通知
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
