import { storage as localStorage } from './i18n.js';
import { applyOverlayStyle, overlayDefaults, renderOverlay, setHtml } from './overlay-view.js';
import { currentLanguage, t, translatePage } from './i18n.js';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'speaking' ? 'speaking' : 'all';
const box = document.querySelector('#overlay');
const desktop = window.__TAURI__?.event;
// 外观逐项取值:OBS 链接里显式传入且在范围内的参数优先(带参链接效果稳定);其余项在网页里跟随同源本机设置 echo-settings 的 overlayStyle
// (同一浏览器直接打开 /overlay 预览时与主页面外观一致,逐项校验,坏数据不用);再缺省按默认值,旧链接效果不变。桌面悬浮窗随后以主窗口推来的外观为准
const range = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const styleItems = { scale: ['scale', range(70, 150)], fontSize: ['fs', range(11, 20)], theme: ['theme', value => value === 'dark' || value === 'light'],
  opacity: ['opacity', range(0, 90)], textOpacity: ['to', range(20, 100)] };
const savedStyle = () => {
  try {
    return JSON.parse(localStorage.getItem('echo-settings'))?.overlayStyle;
  } catch {
    return undefined; // 本机设置损坏时整份不用,按链接参数与默认值显示
  }
};
function applyStyle() {
  const saved = desktop ? undefined : savedStyle();
  applyOverlayStyle(document.documentElement, Object.fromEntries(Object.entries(styleItems).map(([name, [param, valid]]) => {
    const value = params.has(param) && (name === 'theme' ? params.get(param) : Number(params.get(param)));
    return [name, [value, saved?.[name]].find(valid) ?? overlayDefaults[name]];
  })));
}
applyStyle();
let lastOverlay;
function render() {
  const lang = lastOverlay?.lang || currentLanguage();
  if (!lastOverlay || document.documentElement.lang !== lang) {
    document.documentElement.lang = lang;
    translatePage(document, lang);
  }
  if (!lastOverlay) return;
  renderOverlay(box, lastOverlay, lang);
  document.querySelector('#ov-mode').textContent = t(lang, lastOverlay.mode === 'all' ? 'app.overlay.all' : 'app.overlay.speakers');
}
function showOverlay(data) {
  lastOverlay = data;
  if (data.style) applyOverlayStyle(document.documentElement, data.style);
  render();
}
window.addEventListener('storage', event => {
  if (event.key === 'echo-lang') render();
  // 主页面拖动外观滑块或切换配色:同源已打开的叠加页(链接里没锁定的项)立即跟随
  if (event.key === 'echo-settings' && !desktop) { applyStyle(); render(); }
});
window.addEventListener('resize', render);
render();
if (desktop) {
  // 桌面客户端悬浮窗:数据由主窗口经 Tauri 事件推送(含显示模式与外观),不需要叠加密钥
  const snapshotReady = desktop.listen('desktop-overlay', ({ payload }) => showOverlay(payload));
  // 解锁「调整位置」时显示虚线框与拖动抓手;抓手上可切换显示模式(交给主窗口保存)或锁定
  const unlockReady = desktop.listen('desktop-overlay-unlock', ({ payload }) => { document.documentElement.classList.toggle('ov-unlocked', payload.unlocked); render(); });
  document.querySelector('#ov-mode').onclick = () => desktop.emit('desktop-overlay-mode');
  document.querySelector('#ov-lock').onclick = () => desktop.emit('desktop-overlay-move');
  Promise.all([snapshotReady, unlockReady]).then(() => desktop.emit('desktop-overlay-ready'));
} else {
  const events = new EventSource(`/overlay-events?key=${encodeURIComponent(params.get('key') || '')}`);
  events.addEventListener('overlay', message => showOverlay({ ...JSON.parse(message.data), mode }));
  events.onerror = () => {
    lastOverlay = undefined;
    setHtml(box, '<p class="ov-empty" data-i18n="overlay.reconnecting"></p>');
    render();
  };
}
