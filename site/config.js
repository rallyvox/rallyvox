// 官网的可配项都在这里:换仓库 / 镜像地址、开放体验服时只改这一个文件。
// 可选项留空字符串即不显示对应按钮 / 卡片,页面上不会出现「敬请期待」之类的占位。
const repo = 'https://github.com/rallyvox/rallyvox';

export default {
  repo,
  // 部署文档、开源协议(协议名与仓库根目录的 LICENSE 保持一致)
  docs: `${repo}/blob/main/docs/DEPLOY.md`,
  licenseName: 'AGPL-3.0',
  licenseUrl: `${repo}/blob/main/LICENSE`,
  // 一行开服脚本(site/install.sh 与 deploy/install.sh 逐字节一致)与默认镜像(只用正式版本的 :stable)
  installUrl: 'https://rallyvox.app/install.sh',
  image: 'ghcr.io/rallyvox/rallyvox:stable',
  // 内测反馈:Issues 必填;Discussions 需要先在仓库设置里开启,没开就留空
  issuesUrl: `${repo}/issues`,
  discussionsUrl: `${repo}/discussions`,
  // 可选入口:体验服地址、交流群链接、反馈邮箱
  demoUrl: 'https://us.rallyvox.app/#invite=44i4WM2kU-I',
  communityUrl: '',
  contactEmail: '',
  // 同主域多频道切换(产品的 HUB_DOMAIN):填了才读浏览器里的 rv_guilds 书签,显示「已加入的社区」
  hubDomain: 'rallyvox.app',
};
