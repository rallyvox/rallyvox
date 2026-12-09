// 教程页脚本:中英 / 明暗切换(与首页共用 rv-site-lang / rv-site-theme)、按 guide-i18n.js 渲染正文与目录、
// 命令一键复制、配图点击放大(原生 <dialog>)、滚动时高亮当前章节。零依赖、零外部请求。
import config from './config.js';
import home from './i18n.js';
import dict from './guide-i18n.js';

const root = document.documentElement;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* 隐私模式下存不了,本次照样生效 */ } };
let lang = root.dataset.lang === 'en' ? 'en' : 'zh';
let theme = root.dataset.theme === 'light' ? 'light' : 'dark';
const t = key => dict[lang].ui[key] ?? home[lang][key] ?? key;
const fill = text => text.replaceAll('{version}', config.version).replace('{license}', config.licenseName);
const icon = id => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
const escape = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

// 配图块带 w / h(像素),写进 width / height,懒加载前就按比例占好位置
// 行内写法:`代码`、**加粗**、[文字](链接);链接写 config:键名 时取配置里的地址,站外链接新窗口打开
function inline(text) {
  return escape(fill(text))
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
      const url = href.startsWith('config:') ? config[href.slice(7)] : href;
      return `<a class="text-link" href="${escape(url)}"${/^https?:/.test(url) ? ' target="_blank" rel="noopener"' : ''}>${label}</a>`;
    });
}

let codes = 0;
function block(item) {
  if (typeof item === 'string') return `<p>${inline(item)}</p>`;
  if (item.h3) return `<h3 id="${item.id}">${inline(item.h3)}</h3>`;
  if (item.ul || item.ol) {
    const tag = item.ul ? 'ul' : 'ol';
    return `<${tag} class="g-list">${(item.ul || item.ol).map(text => `<li>${inline(text)}</li>`).join('')}</${tag}>`;
  }
  if (item.code) {
    const id = `code-${++codes}`;
    return `<div class="g-code"><button type="button" class="copy" data-copy="${id}">${icon('i-copy')}<span>${escape(t('copy'))}</span></button>`
      + `<pre${item.prompt ? ' class="prompt"' : ''}><code id="${id}">${escape(item.code)}</code></pre></div>`;
  }
  if (item.table) {
    const [head, ...rows] = item.table;
    return `<div class="g-table"><table><thead><tr>${head.map(cell => `<th scope="col">${inline(cell)}</th>`).join('')}</tr></thead>`
      + `<tbody>${rows.map(row => `<tr>${row.map((cell, index) => index ? `<td data-label="${escape(fill(head[index]))}">${inline(cell)}</td>` : `<th scope="row">${inline(cell)}</th>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  if (item.img) {
    const src = `assets/guide/${item.img}${lang === 'en' ? '-en' : ''}.webp`;
    return `<figure class="g-figure${item.narrow ? ' narrow' : ''}"><button type="button" class="g-zoom" data-zoom="${src}" title="${escape(t('zoom'))}" aria-label="${escape(t('zoom'))}">`
      + `<img src="${src}" width="${item.w}" height="${item.h}" alt="${escape(item.alt)}" loading="lazy" decoding="async"></button><figcaption>${escape(item.alt)}</figcaption></figure>`;
  }
  if (item.tip) return `<p class="g-tip">${icon('i-info')}<span>${inline(item.tip)}</span></p>`;
  // 下载按钮:只列 config.js 里填了直链的平台(没上传的版本不出现,不留坏链)
  if (item.downloads) {
    const buttons = [['winInstallerUrl', 'dl.setupButton'], ['winPortableUrl', 'dl.portableButton'], ['macArmUrl', 'dl.macArmButton'], ['macX64Url', 'dl.macX64Button'], ['androidApkUrl', 'dl.androidButton']]
      .filter(([key]) => config[key]);
    return `<div class="g-downloads">${buttons.map(([key, label], index) => `<a class="button ${index ? 'ghost' : 'primary'}" href="${escape(config[key])}">${icon('i-download')}<span>${escape(home[lang][label])}</span></a>`).join('')}</div>`;
  }
  throw new Error('未知的教程块:' + JSON.stringify(item));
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
  $('#hero-sub').textContent = fill(t('hero.sub'));
  $('#footer-tagline').textContent = fill(t('footer.tagline'));
  for (const el of [$('#home-link'), $('#footer-home')]) el.href = `index.html?lang=${lang}`;
  $('#nav-download').href = `index.html?lang=${lang}#start-download`;
  $('#home-link').title = t('nav.home');
  for (const el of $$('[data-href]')) el.href = el.dataset.href === 'docs' ? config[lang === 'en' ? 'docsEn' : 'docsZh'] : config[el.dataset.href];
  const toggle = $('#theme-toggle');
  toggle.innerHTML = icon(theme === 'dark' ? 'i-sun' : 'i-moon');
  toggle.title = toggle.ariaLabel = t(theme === 'dark' ? 'nav.themeLight' : 'nav.themeDark');
  $('#lang-toggle').title = $('#lang-toggle').ariaLabel = t('nav.langTitle');
  // 顶栏角色锚点(桌面)、手机分段跳转条、左侧目录
  const roles = sections.map(section => `<a href="#${section.id}">${escape(section.short)}</a>`).join('');
  // 桌面顶栏在角色锚点后面多两个跨页入口「插件」「GitHub」(与首页、插件页统一);手机跳转条只放本页锚点
  $('#role-links').innerHTML = roles + `<a href="plugins.html?lang=${lang}">${escape(t('nav.plugins'))}</a>`
    + (config.repo ? `<a href="${escape(config.repo)}" target="_blank" rel="noopener">${escape(t('nav.github'))}</a>` : '');
  $('#role-jump').innerHTML = roles;
  for (const el of $$('[data-plugins]')) el.href = `plugins.html?lang=${lang}`;
  for (const el of $$('[data-privacy]')) el.href = `privacy.html?lang=${lang}`;
  $('#toc').innerHTML = sections.map(section => `<li><a href="#${section.id}" data-toc="${section.id}">${escape(section.short)}</a><ol>`
    + section.blocks.filter(item => item.h3).map(item => `<li><a href="#${item.id}" data-toc="${item.id}">${inline(item.h3)}</a></li>`).join('') + '</ol></li>').join('');
  codes = 0;
  $('#guide').innerHTML = sections.map(section => `<section class="g-section" id="${section.id}"><h2>${escape(section.title)}</h2>`
    + (section.lead ? `<p class="g-lead">${escape(section.lead)}</p>` : '') + section.blocks.map(block).join('') + '</section>').join('');
  mark();
}

// 滚动高亮:已经滚过顶栏下方 140px 的最后一个标题算当前位置(滚动时每帧最多算一次)
function mark() {
  const heads = $$('#guide .g-section, #guide h3');
  let current = heads[0];
  for (const el of heads) if (el.getBoundingClientRect().top <= 140) current = el;
  const section = current.closest('.g-section').id;
  for (const link of $$('[data-toc]')) link.toggleAttribute('aria-current', link.dataset.toc === current.id || link.dataset.toc === section);
  for (const link of $$('#role-links a, #role-jump a')) link.toggleAttribute('aria-current', link.getAttribute('href') === '#' + section);
}
let frame = 0;
addEventListener('scroll', () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(mark); }, { passive: true });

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

// 一键复制(与首页同一套:优先剪贴板接口,不可用时退回选中文字 + execCommand)
$('#guide').addEventListener('click', async event => {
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

// 配图放大:点图打开,点遮罩、关闭按钮或按 Esc 关闭
const lightbox = $('#lightbox');
$('#guide').addEventListener('click', event => {
  const zoom = event.target.closest('[data-zoom]');
  if (!zoom) return;
  $('#lightbox-img').src = zoom.dataset.zoom;
  $('#lightbox-img').alt = zoom.querySelector('img').alt;
  $('#lightbox-close').title = $('#lightbox-close').ariaLabel = t('close');
  lightbox.showModal();
});
lightbox.addEventListener('click', event => { if (event.target !== $('#lightbox-img')) lightbox.close(); });

render();
// 正文是脚本渲染的,带 #锚点 打开时浏览器找不到目标,渲染完再跳一次
if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
