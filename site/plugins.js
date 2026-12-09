// 插件与集成页脚本:中英 / 明暗切换(与首页共用 rv-site-lang / rv-site-theme)、按 plugins-i18n.js 渲染卡片、
// 分类筛选、安装命令一键复制。零依赖、零外部请求;config.js 里留空的地址不显示对应按钮。
import config from './config.js';
import home from './i18n.js';
import dict from './plugins-i18n.js';

const root = document.documentElement;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* 隐私模式下存不了,本次照样生效 */ } };
let lang = root.dataset.lang === 'en' ? 'en' : 'zh';
let theme = root.dataset.theme === 'light' ? 'light' : 'dark';
let filter = 'all';
const t = key => dict[lang].ui[key] ?? home[lang][key] ?? key;
const icon = id => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
const escape = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const external = (href, label, cls) => `<a class="${cls}" href="${escape(href)}" target="_blank" rel="noopener">${escape(label)}</a>`;

let codes = 0;
const command = item => {
  const id = `cmd-${++codes}`;
  return `<div class="p-cmd"><span class="p-cmd-label">${escape(item.label)}</span><code id="${id}">${escape(item.code)}</code>`
    + `<button type="button" class="copy" data-copy="${id}">${icon('i-copy')}<span>${escape(t('copy'))}</span></button></div>`;
};
const chips = list => `<ul class="platforms">${list.map(text => `<li>${escape(text)}</li>`).join('')}</ul>`;

// 官方插件卡:兼容版本、能力标签、安装命令、GitHub 按钮;内置集成卡:图标、说明、平台标签、教程直达
function card(item) {
  if (item.install) {
    return `<article class="p-card glass"><div class="p-card-head"><h3>${escape(item.name)}</h3>${item.badge ? `<span class="beta-badge">${escape(item.badge)}</span>` : ''}</div>`
      + `<p class="p-compat">${escape(item.compat)}</p><p class="p-body">${escape(item.body)}</p>${chips(item.tags)}`
      + `<p class="p-label">${escape(t('card.install'))}</p>${item.install.map(command).join('')}`
      + (config[item.repo] ? `<div class="p-actions">${external(config[item.repo], t('card.repo'), 'button ghost small')}${external(`${config[item.repo]}/issues`, t('card.issues'), 'button ghost small')}</div>` : '') + '</article>';
  }
  return `<article class="p-card glass"><span class="tile-icon">${icon(item.icon)}</span><h3>${escape(item.name)}</h3><p class="p-body">${escape(item.body)}</p>`
    + (item.platforms ? chips(item.platforms) : '')
    + `<a class="text-link p-more" href="guide.html?lang=${lang}#${item.guide}">${escape(t('card.guide'))}</a></article>`;
}

// Bot API 速览:接口列表 + 中英文档按钮(当前语言的文档在前、作主按钮)
function api(section) {
  const docs = [['botApiZh', 'api.docsZh'], ['botApiEn', 'api.docsEn']].filter(([key]) => config[key]);
  if (lang === 'en') docs.reverse();
  return `<div class="p-api glass"><ul class="p-endpoints">${section.endpoints.map(item => `<li><code class="p-method">${item.method}</code>`
    + `<code class="p-path">${escape(item.path)}</code><span>${escape(item.desc)}</span></li>`).join('')}</ul>`
    + (docs.length ? `<div class="p-actions">${docs.map(([key, label], index) => external(config[key], t(label), `button ${index ? 'ghost' : 'primary'} small`)).join('')}</div>` : '') + '</div>';
}

function render() {
  const { sections } = dict[lang];
  root.lang = lang === 'zh' ? 'zh-CN' : 'en';
  root.dataset.lang = lang;
  root.dataset.theme = theme;
  document.title = t('meta.title');
  $('meta[name=description]').content = t('meta.desc');
  $('meta[name=theme-color]').content = theme === 'dark' ? '#0b0d11' : '#fafafa';
  for (const el of $$('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of $$('[data-i18n-label]')) el.ariaLabel = t(el.dataset.i18nLabel);
  $('#footer-tagline').textContent = t('footer.tagline').replace('{license}', config.licenseName);
  for (const el of [$('#home-link'), $('#footer-home')]) el.href = `index.html?lang=${lang}`;
  $('#nav-download').href = `index.html?lang=${lang}#start-download`;
  $('#home-link').title = t('nav.home');
  for (const el of $$('[data-guide]')) el.href = `guide.html?lang=${lang}`;
  for (const el of $$('[data-plugins]')) el.href = `plugins.html?lang=${lang}`;
  for (const el of $$('[data-privacy]')) el.href = `privacy.html?lang=${lang}`;
  for (const el of $$('[data-href]')) {
    el.href = el.dataset.href === 'docs' ? config[lang === 'en' ? 'docsEn' : 'docsZh'] : config[el.dataset.href];
    el.hidden = !el.getAttribute('href');
  }
  $('#community').hidden = !config.issuesUrl;
  const toggle = $('#theme-toggle');
  toggle.innerHTML = icon(theme === 'dark' ? 'i-sun' : 'i-moon');
  toggle.title = toggle.ariaLabel = t(theme === 'dark' ? 'nav.themeLight' : 'nav.themeDark');
  $('#lang-toggle').title = $('#lang-toggle').ariaLabel = t('nav.langTitle');
  $('#filter').innerHTML = [['all', t('filter.all')], ...sections.map(section => [section.id, section.filter])]
    .map(([id, label]) => `<button type="button" class="p-chip" data-filter="${id}" aria-pressed="${id === filter}">${escape(label)}</button>`).join('');
  codes = 0;
  $('#plugins').innerHTML = sections.map(section => `<section class="p-section" id="${section.id}"${filter === 'all' || filter === section.id ? '' : ' hidden'}>`
    + `<p class="kicker">${escape(section.kicker)}</p><h2>${escape(section.title)}</h2><p class="lead">${escape(section.lead)}</p>`
    + (section.note ? `<p class="g-tip">${icon('i-info')}<span>${escape(section.note)}</span></p>` : '')
    + (section.cards ? `<div class="p-grid${section.cards.length > 2 ? ' three' : ''}">${section.cards.map(card).join('')}</div>` : api(section)) + '</section>').join('');
}

$('#lang-toggle').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  store('rv-site-lang', lang);
  // 地址栏带着 ?lang= 时一起改,刷新与分享都保持刚选的语言
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) { url.searchParams.set('lang', lang); history.replaceState(null, '', url); }
  render();
});
$('#theme-toggle').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  store('rv-site-theme', theme);
  render();
});
$('#filter').addEventListener('click', event => {
  const chip = event.target.closest('[data-filter]');
  if (!chip) return;
  filter = chip.dataset.filter;
  render();
});

// 一键复制(与首页、教程页同一套:优先剪贴板接口,不可用时退回选中文字 + execCommand)
$('#plugins').addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  const code = document.getElementById(button.dataset.copy);
  let ok = false;
  try { await navigator.clipboard.writeText(code.textContent); ok = true; } catch {
    const range = document.createRange();
    range.selectNodeContents(code);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    try { ok = document.execCommand('copy'); } catch { ok = false; }
  }
  button.classList.toggle('done', ok);
  button.innerHTML = icon(ok ? 'i-check' : 'i-copy') + `<span>${escape(t(ok ? 'copied' : 'copyFail'))}</span>`;
  clearTimeout(button.timer);
  button.timer = setTimeout(() => {
    button.classList.remove('done');
    button.innerHTML = icon('i-copy') + `<span>${escape(t('copy'))}</span>`;
  }, 1800);
});

render();
// 正文是脚本渲染的,带 #锚点 打开时浏览器找不到目标,渲染完再跳一次
if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
