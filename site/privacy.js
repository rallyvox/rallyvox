const pendingZh = {
  's2.p1': 'Your community operator manages accounts, chat, uploads and activity logs. Voice travels through its SFU or directly between participants in mesh mode. A configured TURN relay may carry traffic when required or forced. Direct peers may see each other’s network address.',
  's3.p1': 'Local data can include the following items.',
  's3.li3': 'Session cookies and WebView cache. On shared domains the rv_guilds cookie remembers community hosts, names and colors for the switcher across subdomains.',
  's3.p2': 'The desktop client keeps sanitized troubleshooting events in desktop.log. Clear site data to remove cookies and cached preferences. Remove local app files separately to clear logs.',
  's5.li1': 'Standalone desktop builds may request latest.json from GitHub Releases and download an installer when you accept an update. These requests expose network metadata such as your IP address to the download host.',
};

import { navigation } from './shared.js';
// 隐私政策页脚本:中英 / 明暗切换(与首页共用 rv-site-lang / rv-site-theme)与配置链接同步。零依赖、零外部请求。
import config from './config.js';
import home from './i18n.js';

const dict = {
  zh: {
    'meta.title': 'RallyVox 隐私政策',
    'meta.desc': 'RallyVox 是开源自托管语音客户端：零遥测、零广告追踪，账号与语音数据仅保存在用户自行连接的服务器。',
    'brand.privacy': '隐私政策',
    'nav.home': '返回首页',
    'footer.home': '首页',
    'hero.kicker': 'PRIVACY POLICY',
    'hero.title': 'RallyVox 隐私政策',
    'hero.sub': '本政策适用于 RallyVox 桌面客户端（Windows、macOS、Microsoft Store 版）、Android 客户端、自托管服务端及其网页端，以及公开项目官网 rallyvox.app。最近更新：2026 年 12 月。',
    'hero.summary': 'RallyVox 客户端与自托管服务端的源码不含任何遥测、分析或广告追踪代码。仅官网 rallyvox.app 使用无 Cookie 的 Cloudflare Web Analytics 汇总页面加载性能与访问概况。这些统计不会影响你的自建语音实例。',
    's1.title': '客户端与自托管服务端的零遥测承诺',
    's1.p1': 'RallyVox 客户端与自托管服务端的源码在 GitHub 上开源，源码和发行包均不含遥测、行为分析、广告追踪、崩溃上报或第三方数据采集组件。项目方不运营中心化账号服务器，也不会出售或分享你的个人信息。',
    'site.title': '公开项目官网（rallyvox.app）',
    'site.p1': '官网的静态介绍页托管在 Cloudflare Pages 上。Cloudflare Web Analytics 通过 static.cloudflareinsights.com/beacon.min.js 加载统计脚本，将页面性能和访问信息上报至 /cdn-cgi/rum。我们仅用汇总数据了解官网访问概况和页面加载速度，不使用追踪 Cookie，也不做跨站画像。',
    'site.p2': '该脚本仅在公开项目官网运行。RallyVox 自托管服务端镜像、网页语音界面、桌面客户端和 Android 客户端均不包含该脚本，包括各自的源码和发行包。',
    's2.title': '你连接的自托管服务器',
    's2.p1': '使用 RallyVox 时，你需要主动输入并连接由自己或所属社区部署的服务器地址。你的账号凭据、昵称、头像、语音流、频道消息、上传图片与频道进出记录仅发送至该目标服务器，并由该服务器管理员负责存储、保留时长与清理策略，RallyVox 项目方无法访问这些数据。',
    's3.title': '本地设备存储',
    's3.p1': '为维持基本使用体验，客户端仅在你的本机应用配置目录与浏览器存储中保存以下必要数据：',
    's3.li1': '你手动填写的服务器地址与界面语言偏好；',
    's3.li2': '音频输入/输出设备选择、音量、自由麦/按键说话快捷键与游戏内悬浮窗位置；',
    's3.li3': '由所连服务器签发的登录会话 Cookie 与常规 WebView 缓存。',
    's3.p2': '你可以随时在客户端退出登录、切换服务器，或在卸载软件时一并清除本地配置目录。',
    's4.title': '麦克风权限与本地频道录音',
    's4.li1': '只有在你主动进入语音频道或开启「个人设置 → 本地试麦」时，RallyVox 才会启用麦克风。',
    's4.mute': '在频道内点击「闭麦」会立即停止发送你的声音。为让你按键说话或重新开麦时无需等待，浏览器或客户端可能保留麦克风采集轨道（软闭麦），系统仍可能显示麦克风占用图标。离开语音频道会立即释放麦克风。若麦克风仅用于本地试麦，结束试麦时也会立即释放。',
    's4.li2': '桌面端全局快捷键轮询仅用于检测你绑定的按键说话热键（如 F7 或鼠标侧键），绝不记录或上传键盘输入内容；',
    's4.li3': '频道录音功能在本地混音并保存为本机文件，开始与结束录音均会向频道内所有成员公开提示，不会上传至 RallyVox 项目方。',
    's5.title': '应用更新与外部网络请求',
    's5.li1': '除你主动连接的 RallyVox 服务器外，独立发行版桌面端（GitHub Releases 安装版/便携版）仅会向 GitHub Releases 请求只读的版本清单（latest.json）以检查更新，不附带任何个人识别信息；',
    's5.li2': '通过 Microsoft Store 安装的商店版已禁用应用内自更新，所有更新均由 Microsoft Store 统一托管。',
    's6.title': '源码核验与联系我们',
    's6.p1': '如对本隐私政策或客户端权限有任何疑问，欢迎查阅公开源码或通过项目仓库提交反馈：',
    's6.repo': '查看 GitHub 源码',
    's6.issues': '提交问题反馈',
    // Step 4B: retain original translations above until the revised copy is localized.
    ...pendingZh,
  },
  en: {
    'meta.title': 'RallyVox Privacy Policy',
    'meta.desc': 'RallyVox is an open-source, self-hosted voice client with zero telemetry or ad tracking. Accounts and voice traffic stay strictly on the server you choose.',
    'brand.privacy': 'Privacy',
    'nav.home': 'Back to home',
    'footer.home': 'Home',
    'hero.kicker': 'PRIVACY POLICY',
    'hero.title': 'RallyVox Privacy Policy',
    'hero.sub': 'This policy covers the RallyVox desktop apps (Windows, macOS and Microsoft Store), Android app, self-hosted server and its web client, and the public project website rallyvox.app. Last updated in December 2026.',
    'hero.summary': 'The RallyVox clients and self-hosted server contain no telemetry, analytics or ad tracking code. Only rallyvox.app uses cookieless Cloudflare Web Analytics to summarize page load performance and visits. These statistics have no effect on your self-hosted voice server.',
    's1.title': 'Zero Telemetry in Clients and Self-Hosted Servers',
    's1.p1': 'The RallyVox clients and self-hosted server are open source on GitHub. Neither the source code nor the release packages include telemetry, usage analytics, ad tracking, crash reporting or third-party data collection components. The project runs no central account server and never sells or shares your personal information.',
    'site.title': 'Public Project Website (rallyvox.app)',
    'site.p1': 'Cloudflare Pages hosts the static pages on rallyvox.app. Cloudflare Web Analytics loads its script from static.cloudflareinsights.com/beacon.min.js and sends page performance and visit data to /cdn-cgi/rum. We use aggregate statistics only to understand site traffic and page load times. We use no tracking cookies and do not build cross-site profiles.',
    'site.p2': 'This script runs only on the public project website. It is absent from the RallyVox self-hosted server image and from the source code and releases of the server, web voice interface, desktop apps and Android app.',
    's2.title': 'Your Self-Hosted Server',
    's2.p1': 'Your community operator manages accounts, chat, uploads and activity logs. Voice travels through its SFU or directly between participants in mesh mode. A configured TURN relay may carry traffic when required or forced. Direct peers may see each other’s network address.',
    's3.title': 'Local Device Storage',
    's3.p1': 'Local data can include the following items.',
    's3.li1': 'The server address you entered and your preferred interface language;',
    's3.li2': 'Audio device selections, volume levels, push-to-talk key bindings, and in-game overlay position;',
    's3.li3': 'Session cookies and WebView cache. On shared domains the rv_guilds cookie remembers community hosts, names and colors for the switcher across subdomains.',
    's3.p2': 'The desktop client keeps sanitized troubleshooting events in desktop.log. Clear site data to remove cookies and cached preferences. Remove local app files separately to clear logs.',
    's4.title': 'Microphone Access & Local Recording',
    's4.li1': 'RallyVox accesses your microphone only when you join a voice channel or start the local mic test in personal settings.',
    's4.mute': 'Muting in a channel immediately stops sending your voice. With this soft mute, the browser or app may keep the microphone track open so you can use push-to-talk or unmute without waiting. Your system may still show the microphone indicator. Leaving the voice channel releases the microphone immediately. If only the local mic test is using it, ending the test releases it immediately.',
    's4.li2': 'Global hotkey polling on desktop checks only the state of your configured push-to-talk key (such as F7 or a mouse side button). Keystrokes are never logged or transmitted.',
    's4.li3': 'Channel recording mixes audio locally and saves the file directly to your device. Starting or stopping a recording displays a visible notice to everyone in the channel and never uploads recordings to the RallyVox project.',
    's5.title': 'App Updates & External Requests',
    's5.li1': 'Standalone desktop builds may request latest.json from GitHub Releases and download an installer when you accept an update. These requests expose network metadata such as your IP address to the download host.',
    's5.li2': 'Microsoft Store builds disable the in-app updater completely; updates are handled exclusively by Microsoft Store.',
    's6.title': 'Source Verification & Contact',
    's6.p1': 'If you have questions about this privacy policy or app permissions, you can inspect the public source code or reach the maintainers via GitHub:',
    's6.repo': 'View Source on GitHub',
    's6.issues': 'Report an Issue',
  },
};

const root = document.documentElement;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* 隐私模式下存不了,本次照样生效 */ } };
let lang = root.dataset.lang === 'en' ? 'en' : 'zh';
let theme = root.dataset.theme === 'light' ? 'light' : 'dark';
const t = key => dict[lang][key] ?? home[lang][key] ?? key;
const icon = id => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;

function render() {
  navigation(lang);
  root.lang = lang === 'zh' ? 'zh-CN' : 'en';
  root.dataset.lang = lang;
  root.dataset.theme = theme;
  document.title = t('meta.title');
  $('meta[name=description]').content = t('meta.desc');
  $('meta[name=theme-color]').content = theme === 'dark' ? '#0b0d11' : '#fafafa';
  for (const el of $$('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  $('#footer-tagline').textContent = t('footer.tagline').replace('{license}', config.licenseName);
  for (const el of [$('#home-link'), $('#footer-home')]) el.href = `index.html?lang=${lang}`;
  $('#nav-download').href = `index.html?lang=${lang}#start-download`;
  $('#home-link').title = t('nav.home');
  for (const el of $$('[data-guide]')) el.href = `guide.html?lang=${lang}`;
  for (const el of $$('[data-plugins]')) el.href = `plugins.html?lang=${lang}`;
  for (const el of $$('[data-href]')) {
    el.href = config[el.dataset.href] || '';
    el.hidden = !el.getAttribute('href');
  }
  const toggle = $('#theme-toggle');
  toggle.innerHTML = icon(theme === 'dark' ? 'i-sun' : 'i-moon');
  toggle.title = toggle.ariaLabel = t(theme === 'dark' ? 'nav.themeLight' : 'nav.themeDark');
  $('#lang-toggle').title = $('#lang-toggle').ariaLabel = t('nav.langTitle');
}

$('#lang-toggle').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  store('rv-site-lang', lang);
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) { url.searchParams.set('lang', lang); history.replaceState(null, '', url); }
  render();
});
$('#theme-toggle').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  store('rv-site-theme', theme);
  render();
});

render();
