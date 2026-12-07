import { applyOverlayStyle, overlayDefaults, overlayHtml, setHtml } from './overlay-view.js';
import { currentLanguage, t, translatePage } from './i18n.js';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'speaking' ? 'speaking' : 'all';
const box = document.querySelector('#overlay');
const desktop = window.__TAURI__?.event;
// OBS 链接里的外观参数:缺省或不在范围内的一项按默认值,旧链接效果不变;桌面悬浮窗随后以主窗口推来的外观为准
const range = (key, min, max, fallback) => {
  const value = Number(params.get(key));
  return params.has(key) && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
};
applyOverlayStyle(document.documentElement, {
  scale: range('scale', 70, 150, overlayDefaults.scale),
  fontSize: range('fs', 11, 20, overlayDefaults.fontSize),
  theme: params.get('theme') === 'light' ? 'light' : 'dark',
  opacity: range('opacity', 0, 90, overlayDefaults.opacity),
});
let lastOverlay;
function render() {
  const lang = lastOverlay?.lang || currentLanguage();
  if (!lastOverlay || document.documentElement.lang !== lang) {
    document.documentElement.lang = lang;
    translatePage(document, lang);
  }
  if (!lastOverlay) return;
  setHtml(box, overlayHtml(lastOverlay, lang));
  document.querySelector('#ov-mode').textContent = t(lang, lastOverlay.mode === 'all' ? 'app.overlay.all' : 'app.overlay.speakers');
}
function showOverlay(data) {
  lastOverlay = data;
  if (data.style) applyOverlayStyle(document.documentElement, data.style);
  render();
}
window.addEventListener('storage', event => { if (event.key === 'echo-lang') render(); });
render();
if (desktop) {
  // 桌面客户端悬浮窗:数据由主窗口经 Tauri 事件推送(含显示模式与外观),不需要叠加密钥
  desktop.listen('desktop-overlay', ({ payload }) => showOverlay(payload));
  // 解锁「调整位置」时显示虚线框与拖动抓手;抓手上可切换显示模式(交给主窗口保存)或锁定
  desktop.listen('desktop-overlay-unlock', ({ payload }) => document.documentElement.classList.toggle('ov-unlocked', payload.unlocked));
  document.querySelector('#ov-mode').onclick = () => desktop.emit('desktop-overlay-mode');
  document.querySelector('#ov-lock').onclick = () => desktop.emit('desktop-overlay-move');
  desktop.emit('desktop-overlay-ready');
} else {
  const events = new EventSource(`/overlay-events?key=${encodeURIComponent(params.get('key') || '')}`);
  events.addEventListener('overlay', message => showOverlay({ ...JSON.parse(message.data), mode }));
  events.onerror = () => {
    lastOverlay = undefined;
    setHtml(box, '<p class="ov-empty" data-i18n="overlay.reconnecting"></p>');
    render();
  };
}
