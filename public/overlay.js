import { overlayHtml, setHtml } from './overlay-view.js';
import { currentLanguage, translatePage } from './i18n.js';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'speaking' ? 'speaking' : 'all';
const box = document.querySelector('#overlay');
const desktop = window.__TAURI__?.event;
let lastOverlay;
function render() {
  const lang = lastOverlay?.lang || currentLanguage();
  if (!lastOverlay || document.documentElement.lang !== lang) {
    document.documentElement.lang = lang;
    translatePage(document, lang);
  }
  if (lastOverlay) setHtml(box, overlayHtml(lastOverlay, lang));
}
function showOverlay(data) {
  lastOverlay = data;
  render();
}
window.addEventListener('storage', event => { if (event.key === 'echo-lang') render(); });
render();
if (desktop) {
  // 桌面客户端悬浮窗:数据由主窗口经 Tauri 事件推送(含显示模式),不需要叠加密钥
  desktop.listen('desktop-overlay', ({ payload }) => showOverlay(payload));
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
