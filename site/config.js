// 官网的可配项都在这里:换仓库 / 镜像地址、更新版本直链时只改这一个文件。
// 可选项留空字符串即不显示对应按钮 / 卡片,页面上不会出现「敬请期待」之类的占位。
const repo = 'https://github.com/rallyvox/rallyvox';

const desktopVersion = '0.9.4';

export default {
  repo,
  // 部署文档按页面语言切换;开源协议(协议名与仓库根目录的 LICENSE 保持一致)
  docsZh: `${repo}/blob/main/docs/DEPLOY.md`,
  docsEn: `${repo}/blob/main/docs/DEPLOY.en.md`,
  licenseName: 'AGPL-3.0',
  licenseUrl: `${repo}/blob/main/LICENSE`,
  // 全平台客户端:换版本时只改 version 与下面各平台直链
  serverVersion: '0.9.4',
  desktopVersion,
  installerSize: '2.3 MB',
  portableSize: '2.9 MB',
  armSize: '2.8 MB',
  intelSize: '3.0 MB',
  apkSize: '652 KB',
  checksumUrl: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-windows-x64.sha256`,
  releasesUrl: `${repo}/releases/latest`,
  // Microsoft Store 官方签名分发入口(留空自动隐藏)
  msStoreUrl: 'https://apps.microsoft.com/detail/9ncqqzm07366',
  winInstallerUrl: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-windows-x64-setup.exe`,
  winPortableUrl: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-windows-x64-portable.zip`,
  // macOS 与 Android:对应版本的 Release 附件实测上传成功后再填,留空则该平台不出现(iOS 只有 Safari 添加到主屏幕说明,始终显示)
  macArmUrl: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-macos-aarch64.dmg`,
  macX64Url: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-macos-x64.dmg`,
  androidApkUrl: `${repo}/releases/download/v${desktopVersion}/RallyVox-${desktopVersion}-android.apk`,
  // 一行开服脚本与独立中继脚本(site/*.sh 与 deploy/*.sh 逐字节一致)、默认镜像(只用正式版本的 :stable)
  installUrl: 'https://rallyvox.app/install.sh',
  turnInstallUrl: 'https://rallyvox.app/install-turn.sh',
  image: 'ghcr.io/rallyvox/rallyvox:stable',
  // 内测反馈:Issues 必填;Discussions 需要先在仓库设置里开启,没开就留空
  issuesUrl: `${repo}/issues`,
  // 插件与集成页(plugins.html):官方插件仓库与 Bot API 中英文档;仓库留空则不显示对应的 GitHub 按钮
  seatPluginRepo: 'https://github.com/rallyvox/seat-connector-rallyvox',
  aaPluginRepo: 'https://github.com/rallyvox/aa-rallyvox',
  botApiZh: `${repo}/blob/main/docs/BOT-API.md`,
  botApiEn: `${repo}/blob/main/docs/BOT-API.en.md`,
  discussionsUrl: `${repo}/discussions`,
  // 可选入口:交流群链接、反馈邮箱
  communityUrl: '',
  contactEmail: '',
  // 同主域多频道切换(产品的 HUB_DOMAIN):填了才读浏览器里的 rv_guilds 书签,显示「已加入的社区」
  hubDomain: 'rallyvox.app',
};
