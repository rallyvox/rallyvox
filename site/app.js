import { navigation, clipboard, lightbox, sizes } from './shared.js';
// 官网脚本:中英 / 明暗切换、按配置显隐入口、竞品对比表、一键复制、同主域「已加入的社区」快捷条、
// 模拟指挥压音演示台与滚屏渐入。零依赖、零外部请求。
import config from './config.js';
import dict from './i18n.js';

const root = document.documentElement;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* 隐私模式下存不了,本次照样生效 */ } };
let lang = root.dataset.lang === 'en' ? 'en' : 'zh';
let theme = root.dataset.theme === 'light' ? 'light' : 'dark';
const t = key => dict[lang][key] ?? dict.zh[key] ?? key;
const fill = text => sizes(text).replace('{license}', config.licenseName).replace('{name}', config.licenseName).replace('{version}', config.desktopVersion).replace('{image}', config.image);

// ---------- 同主域书签:与 public/model.js 的 hubHost / readHubGuilds / hubCookie 规则一致(官网单独部署,不能直接导入) ----------
export function hubHost(host, hubDomain) {
  const match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([1-9]\d{0,4}))?$/.exec(host);
  return Boolean(match && hubDomain && (match[1] === hubDomain || match[1].endsWith(`.${hubDomain}`)) && (!match[2] || Number(match[2]) <= 65535));
}
export function readHubGuilds(cookie, hubDomain) {
  let list;
  try {
    list = JSON.parse(decodeURIComponent(cookie.split('; ').find(item => item.startsWith('rv_guilds=')).slice(10)));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter(item => item && typeof item.h === 'string' && hubHost(item.h, hubDomain) && !seen.has(item.h) && seen.add(item.h)).slice(0, 10)
    .map(item => ({ h: item.h, n: [...String(item.n ?? '')].slice(0, 24).join(''), c: /^#[0-9a-f]{6}$/i.test(item.c) ? item.c : '' }));
}
export function hubCookie(list, hubDomain, secure) {
  return `rv_guilds=${encodeURIComponent(JSON.stringify(list.slice(0, 10)))}; Domain=.${hubDomain}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`;
}

// 竞品对比:每格的状态点(good 绿 / part 黄 / no 灰),行顺序与 rows 一致
const rows = ['client', 'cost', 'paid', 'web', 'command', 'data'];
const status = {
  us: ['good', 'good', 'good', 'good', 'good', 'good'],
  discord: ['part', 'part', 'part', 'good', 'part', 'no'],
  kook: ['part', 'part', 'part', 'good', 'part', 'no'],
  mumble: ['good', 'good', 'good', 'no', 'good', 'good'],
  ts: ['part', 'no', 'part', 'no', 'good', 'part'],
};
const icon = id => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
const escape = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function render() {
  navigation(lang);
  root.lang = lang === 'zh' ? 'zh-CN' : 'en';
  root.dataset.lang = lang;
  root.dataset.theme = theme;
  document.title = t('meta.title');
  $('meta[name=description]').content = t('meta.desc');
  $('meta[name=theme-color]').content = theme === 'dark' ? '#0b0d11' : '#fafafa';
  for (const el of $$('[data-i18n]')) el.textContent = fill(t(el.dataset.i18n));
  for (const el of $$('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of $$('[data-i18n-alt]')) el.alt = t(el.dataset.i18nAlt);
  $('#footer-tagline').textContent = fill(t('footer.tagline'));
  $('#footer-license').textContent = fill(t('footer.license'));
  $('#dl-badge').textContent = fill(t('dl.badge'));
  $('#deploy-foot').textContent = fill(t('deploy.foot'));
  // 教程链接带上当前语言;部署文档按语言指向中文或英文版
  for (const el of $$('[data-guide]')) el.href = `guide.html?lang=${lang}${el.dataset.guide ? '#' + el.dataset.guide : ''}`;
  for (const el of $$('[data-plugins]')) el.href = `plugins.html?lang=${lang}`;
  for (const el of $$('[data-privacy]')) el.href = `privacy.html?lang=${lang}`;
  for (const el of $$('[data-href="docs"]')) if (!el.hidden) el.href = config[lang === 'en' ? 'docsEn' : 'docsZh'];
  for (const el of $$('[data-href="botApi"]')) if (!el.hidden) el.href = config[lang === 'en' ? 'botApiEn' : 'botApiZh'];
  const toggle = $('#theme-toggle');
  toggle.innerHTML = icon(theme === 'dark' ? 'i-sun' : 'i-moon');
  toggle.title = toggle.ariaLabel = t(theme === 'dark' ? 'nav.themeLight' : 'nav.themeDark');
  $('#lang-toggle').ariaLabel = t('nav.langTitle');
  for (const image of $$('[data-scene]')) image.src = `assets/scene-${image.dataset.scene}-${lang}.webp`;
  $('#shot-desktop').src = `assets/app-desktop-${lang}-${theme}.webp`;
  $('#shot-mobile').src = $('#shot-tree').src = `assets/app-mobile-${lang}-${theme}.webp`;
  // 手机上表格改成卡片,产品名经 data-label 显示在每格前面
  const names = { us: t('compare.us'), discord: 'Discord', kook: 'KOOK', mumble: 'Mumble', ts: 'TeamSpeak 6' };
  $('#compare-body').innerHTML = rows.map((row, index) => `<tr><th scope="row">${escape(t('row.' + row))}</th>${Object.keys(status).map(id =>
    `<td class="st-${status[id][index]}${id === 'us' ? ' us' : ''}" data-label="${escape(names[id])}"><span><i class="dot"></i>${escape(fill(t(`c.${id}.${row}`)))}</span></td>`).join('')}</tr>`).join('');
  renderHub();
}

// 配置驱动的链接:没填的可选入口整个隐藏(部署 / Bot API 文档先看中文版,地址由 render 按语言填);
// 没有安装脚本时首屏命令条、安装终端与「复制开服命令」隐藏;安装 / 中继脚本都没有时连同开服步骤与所有指向 #start 的入口隐藏;
// 各平台下载直链都没有时下载子区与所有指向它的入口隐藏;三样都没有时整个「开始使用」区隐藏
function links() {
  for (const el of $$('[data-href]')) {
    const value = String(config[{ docs: 'docsZh', botApi: 'botApiZh' }[el.dataset.href] ?? el.dataset.href] ?? '').trim();
    if (!value) { el.hidden = true; continue; }
    el.href = 'mail' in el.dataset ? `mailto:${value}` : value;
  }
  if (config.licenseUrl) $('#footer-license').href = config.licenseUrl;
  $('#dl-store').hidden = !String(config.msStoreUrl || '').trim();
  const install = Boolean(config.installUrl), turn = Boolean(config.turnInstallUrl), download = Boolean(config.msStoreUrl || config.winInstallerUrl || config.winPortableUrl || config.macArmUrl || config.macX64Url || config.androidApkUrl);
  for (const el of [$('#code-install').closest('.term'), $('.hero-cmd'), $('.path-actions [data-copy]')]) el.hidden = !install;
  $('.turn-fold').hidden = !turn;
  for (const el of [$('#deploy'), ...$$('a[href="#start"]')]) el.hidden = !install && !turn;
  for (const el of [$('#start-download'), ...$$('a[href="#start-download"]')]) el.hidden = !download;
  $('#start').hidden = !install && !turn && !download;
  platformTabs();
  $('#code-hero').textContent = $('#code-install').textContent = `curl -fsSL ${config.installUrl} | sudo sh`;
  $('#code-turn').textContent = `curl -fsSL ${config.turnInstallUrl} | sudo sh`;
}

// 下载区平台切换:没配直链的平台连同切换按钮一起隐藏(iOS 只有说明,始终保留);默认选中访客所在的平台,该平台没有时选第一个
const platformLinks = { windows: ['msStoreUrl', 'winInstallerUrl', 'winPortableUrl'], mac: ['macArmUrl', 'macX64Url'], android: ['androidApkUrl'], ios: [] };
function showPlatform(id) {
  for (const tab of $$('#dl-tabs [data-platform]')) {
    tab.ariaSelected = String(tab.dataset.platform === id);
    tab.tabIndex = tab.dataset.platform === id ? 0 : -1;
  }
  for (const panel of $$('.dl-panel')) panel.hidden = panel.dataset.platform !== id;
}
$('#dl-tabs').addEventListener('keydown', event => {
  const tabs = $$('#dl-tabs [role=tab]:not([hidden])');
  const index = tabs.indexOf(event.target);
  const position = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (position === undefined || index < 0) return;
  event.preventDefault();
  const next = tabs[(position + tabs.length) % tabs.length];
  showPlatform(next.dataset.platform);
  next.focus();
});
function platformTabs() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const guess = ios ? 'ios' : /Android/.test(ua) ? 'android' : /Macintosh|Mac OS X/.test(ua) ? 'mac' : 'windows';
  const shown = Object.keys(platformLinks).filter(id => id === 'ios' || platformLinks[id].some(key => config[key]));
  for (const tab of $$('#dl-tabs [data-platform]')) tab.hidden = !shown.includes(tab.dataset.platform);
  showPlatform(shown.includes(guess) ? guess : shown[0]);
}
$('#dl-tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-platform]');
  if (tab) showPlatform(tab.dataset.platform);
});

// 「欢迎回来 · 已加入的社区」:只在配了 hubDomain 且浏览器里有合法书签时出现
function bookmarks() {
  try { return readHubGuilds(document.cookie, config.hubDomain); } catch { return []; }
}
function renderHub() {
  const list = config.hubDomain ? bookmarks() : [];
  $('#hub').hidden = !list.length;
  $('#hub-list').innerHTML = list.map(item => `<li><a href="https://${escape(item.h)}" rel="noopener"><i class="dot"${item.c ? ` style="background:${item.c}"` : ''}></i><span>${escape(item.n || item.h)}</span></a><button type="button" class="hub-remove" data-host="${escape(item.h)}" title="${escape(t('hub.remove'))}" aria-label="${escape(t('hub.remove'))}">${icon('i-win-close')}</button></li>`).join('');
}
$('#hub-list').addEventListener('click', event => {
  const button = event.target.closest('.hub-remove');
  if (!button) return;
  const rest = bookmarks().filter(item => item.h !== button.dataset.host);
  document.cookie = hubCookie(rest, config.hubDomain, location.protocol === 'https:');
  renderHub();
});

$('#lang-toggle').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  store('rv-site-lang', lang);
  // 地址栏带着 ?lang= 时一起改,刷新后仍是刚选的语言
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) { url.searchParams.set('lang', lang); history.replaceState(null, '', url); }
  render();
});
$('#theme-toggle').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  store('rv-site-theme', theme);
  render();
});

// 一键复制:优先用剪贴板接口,不可用时退回选中文字 + execCommand;提示 1.8 秒后恢复按钮原来的文案(「复制」或「复制开服命令」)
clipboard(t, 'deploy.');
lightbox(() => t('show.close'));

const demo = $('#duck-demo'), duckButton = $('#duck-btn'), duckLabel = $('#duck-label');
let releaseTimer = 0, downAt = 0;
function duck(on) {
  clearTimeout(releaseTimer);
  demo.classList.toggle('on', on);
  duckButton.setAttribute('aria-pressed', String(on));
  duckLabel.dataset.i18n = on ? 'demo.pressing' : 'demo.press';
  duckLabel.textContent = t(duckLabel.dataset.i18n);
}
let active = null;
function press(input) {
  if (active !== null) return;
  active = input;
  downAt = performance.now();
  duck(true);
}
function release(input) {
  if (active !== input) return;
  active = null;
  releaseTimer = setTimeout(() => duck(false), performance.now() - downAt < 300 ? 2400 : 300);
}
function reset() {
  active = null;
  duck(false);
}
duckButton.addEventListener('pointerdown', event => {
  if (event.button || !event.isPrimary) return;
  duckButton.setPointerCapture(event.pointerId);
  press(event.pointerId);
});
duckButton.addEventListener('pointerup', event => release(event.pointerId));
duckButton.addEventListener('lostpointercapture', event => {
  if (active === event.pointerId) reset();
});
duckButton.addEventListener('pointercancel', reset);
duckButton.addEventListener('keydown', event => {
  if (event.key === ' ' || event.key === 'Enter') {
    event.preventDefault();
    if (!event.repeat) press(event.key);
  }
});
duckButton.addEventListener('keyup', event => release(event.key));
duckButton.addEventListener('blur', reset);
window.addEventListener('blur', reset);
let visible = !('IntersectionObserver' in window);
const animate = () => demo.classList.toggle('paused', !visible || document.hidden);
document.addEventListener('visibilitychange', () => { reset(); animate(); });
animate();
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    animate();
  }).observe(demo);
}

const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
if (calm || !('IntersectionObserver' in window)) {
  root.classList.add('reveal-off');
} else {
  root.classList.add('reveal-on');
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) { entry.target.classList.add('in'); observer.unobserve(entry.target); }
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
  for (const el of $$('.reveal')) observer.observe(el);
}

links();
render();
// 旧锚点 #download 已并入「开始使用」区的下载子区(#deploy 仍是开服步骤的 id,浏览器自己会跳)
if (location.hash === '#download') { history.replaceState(null, '', '#start-download'); $('#start-download').scrollIntoView(); }
