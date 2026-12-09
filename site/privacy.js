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
    'hero.sub': '适用于 RallyVox 桌面端（Windows / macOS / Microsoft Store）、Android 客户端与网页端。最近更新：2026 年 12 月。',
    'hero.summary': '一句话总结：RallyVox 是开源自托管软件，项目方不运营中心化账号服务器，不收集遥测、分析或广告数据，也不向任何第三方出售或共享你的信息。',
    's1.title': '零遥测与开源透明',
    's1.p1': 'RallyVox 客户端与服务端源码全部以开源协议公开托管于 GitHub，不含广告 SDK、行为统计、崩溃上报追踪器或第三方数据采集组件。',
    's2.title': '你连接的自托管服务器',
    's2.p1': '使用 RallyVox 时，你需要主动输入并连接由自己或所属社区部署的服务器地址。你的账号凭据、昵称、头像、语音流、频道消息、上传图片与频道进出记录仅发送至该目标服务器，并由该服务器管理员负责存储、保留时长与清理策略，RallyVox 项目方无法访问这些数据。',
    's3.title': '本地设备存储',
    's3.p1': '为维持基本使用体验，客户端仅在你的本机应用配置目录与浏览器存储中保存以下必要数据：',
    's3.li1': '你手动填写的服务器地址与界面语言偏好；',
    's3.li2': '音频输入/输出设备选择、音量、自由麦/按键说话快捷键与游戏内悬浮窗位置；',
    's3.li3': '由所连服务器签发的登录会话 Cookie 与常规 WebView 缓存。',
    's3.p2': '你可以随时在客户端退出登录、切换服务器，或在卸载软件时一并清除本地配置目录。',
    's4.title': '麦克风权限与本地频道录音',
    's4.li1': '麦克风仅在你主动进入语音频道或打开「个人设置 → 本地试麦」时启用，不会在后台静默采集音频；',
    's4.li2': '桌面端全局快捷键轮询仅用于检测你绑定的按键说话热键（如 F7 或鼠标侧键），绝不记录或上传键盘输入内容；',
    's4.li3': '频道录音功能在本地混音并保存为本机文件，开始与结束录音均会向频道内所有成员公开提示，不会上传至 RallyVox 项目方。',
    's5.title': '应用更新与外部网络请求',
    's5.li1': '除你主动连接的 RallyVox 服务器外，独立发行版桌面端（GitHub Releases 安装版/便携版）仅会向 GitHub Releases 请求只读的版本清单（latest.json）以检查更新，不附带任何个人识别信息；',
    's5.li2': '通过 Microsoft Store 安装的商店版已禁用应用内自更新，所有更新均由 Microsoft Store 统一托管。',
    's6.title': '源码核验与联系我们',
    's6.p1': '如对本隐私政策或客户端权限有任何疑问，欢迎查阅公开源码或通过项目仓库提交反馈：',
    's6.repo': '查看 GitHub 源码',
    's6.issues': '提交问题反馈',
  },
  en: {
    'meta.title': 'RallyVox Privacy Policy',
    'meta.desc': 'RallyVox is an open-source, self-hosted voice client with zero telemetry or ad tracking. Accounts and voice traffic stay strictly on the server you choose.',
    'brand.privacy': 'Privacy',
    'nav.home': 'Back to home',
    'footer.home': 'Home',
    'hero.kicker': 'PRIVACY POLICY',
    'hero.title': 'RallyVox Privacy Policy',
    'hero.sub': 'Applies to RallyVox desktop apps (Windows, macOS, Microsoft Store), the Android app, and the web client. Last updated: December 2026.',
    'hero.summary': 'In short: RallyVox is open-source, self-hosted software. The RallyVox project does not run a central user directory, does not collect telemetry, analytics, or advertising data, and never sells or shares your information.',
    's1.title': 'Zero Telemetry & Open Source',
    's1.p1': 'All RallyVox client and server source code is publicly available on GitHub under an open-source license. The app contains no ad SDKs, usage analytics, crash-tracking beacons, or third-party data brokers.',
    's2.title': 'Your Self-Hosted Server',
    's2.p1': 'To use RallyVox, you connect to a server address hosted by yourself or your community. Your account credentials, display name, avatar, voice audio, chat messages, uploaded images, and channel activity logs are transmitted only to that chosen server and are governed solely by its operator. The RallyVox project has no access to that data.',
    's3.title': 'Local Device Storage',
    's3.p1': 'To provide basic functionality, the client stores only the following data locally on your device:',
    's3.li1': 'The server address you entered and your preferred interface language;',
    's3.li2': 'Audio device selections, volume levels, push-to-talk key bindings, and in-game overlay position;',
    's3.li3': 'Session cookies issued by your chosen server and standard WebView cache.',
    's3.p2': 'You can sign out, switch servers, or clear local configuration data at any time by uninstalling the app or deleting its local config folder.',
    's4.title': 'Microphone Access & Local Recording',
    's4.li1': 'Your microphone is accessed only when you actively join a voice channel or run the local mic test in personal settings. RallyVox never captures audio silently in the background.',
    's4.li2': 'Global hotkey polling on desktop checks only the state of your configured push-to-talk key (such as F7 or a mouse side button). Keystrokes are never logged or transmitted.',
    's4.li3': 'Channel recording mixes audio locally and saves the file directly to your device. Starting or stopping a recording displays a visible notice to everyone in the channel and never uploads recordings to the RallyVox project.',
    's5.title': 'App Updates & External Requests',
    's5.li1': 'Aside from your chosen RallyVox server, standalone desktop releases (from GitHub Releases) only fetch a read-only release manifest (latest.json) from GitHub Releases to check for updates, with no personal identifiers attached.',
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
