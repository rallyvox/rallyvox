// 游戏内人员展示:置顶浮窗与 OBS 叠加页共用
import { currentLanguage, t } from './i18n.js';

const blockHtml = new WeakMap();
export function setHtml(el, html) {
  if (blockHtml.get(el) === html) return false;
  el.innerHTML = html;
  blockHtml.set(el, html);
  return true;
}

const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// 昵称同时存在于主界面与 OBS 成员数据中，两处共用同一组八色头像。
export function avatarStyle(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)) % 8;
  const hue = hash * 45;
  return `--avatar-bg:hsl(${hue} 45% 82%);--avatar-ink:hsl(${hue} 48% 22%)`;
}

// 默认头像的首字(主界面与叠加页共用):优先取游戏角色名;否则跳过昵称开头的军团前缀(「[缩写] 」「【军团名】」等方括号类,可连续多个),
// 取后面游戏 ID 的首字,免得全团头像都是「[」「【」;去掉后为空就退回原昵称
export function avatarInitial(member) {
  const name = member.gameIdentity?.name || String(member.name || '').replace(/^(?:[\[【［〖「][^\]】］〗」]*[\]】］〗」]\s*)+/, '') || member.name;
  return [...name][0];
}

// 游戏身份(主界面与叠加页共用):主文本「[缩写] 角色名」,昵称不同时以次要样式接在后面;昵称与游戏名相同(不分大小写)只显示一次;
// 昵称里已含角色名(外部同步的「军团-外号 | 角色名」)时只显示昵称,不再拼重复的「[缩写] 角色名」
export function gameName(member) {
  const game = member.gameIdentity;
  if (!game) return null;
  const tag = (game.ticker ? `[${game.ticker}] ` : '') + game.name;
  const name = String(member.name || '');
  const lower = name.toLowerCase();
  if ([tag, game.name].some(value => value.toLowerCase() === lower)) return { tag, nick: '' };
  if (game.name && lower.includes(game.name.toLowerCase())) return { tag: name, nick: '' };
  return { tag, nick: name };
}

// 悬浮窗外观(本机设置 overlayStyle 与 OBS 链接参数共用):整体缩放 70–150%、字号 11–20px、深浅、胶囊底色不透明度 0–90%、
// 文字与内容不透明度 20–100%(与底色互相独立)
export const overlayDefaults = { scale: 100, fontSize: 13, theme: 'dark', opacity: 65, textOpacity: 100 };
export function applyOverlayStyle(root, style) {
  root.style.setProperty('--ov-scale', style.scale / 100);
  root.style.setProperty('--ov-fs', `${style.fontSize}px`);
  root.style.setProperty('--ov-bg-alpha', style.opacity / 100);
  root.style.setProperty('--ov-text-alpha', (style.textOpacity ?? overlayDefaults.textOpacity) / 100);
  root.dataset.ovTheme = style.theme;
}

// 说话方式(行的类名):本频道说话为空(绿),开着优先发言(服务端只在仍管理该频道时保留 priority)为 shouting(橙);
// 全员广播 broadcast(橙)、喊向本频道(含分层喊话)directed(蓝)、组内喊话 group(粉)、别的频道经旁听 / 频道监听听到的 listen(紫)。
// away:不在本人所在频道、此刻向本人说话的人(说话态已按收听权限裁剪,见服务端 privacyView),只有他们另带同色小字标签(组内喊话显示组名 groupName)
const talkKind = member => (member.talking === 'current' ? (member.away ? 'listen' : member.priority ? 'shouting' : '')
  : member.talking === 'all' ? 'broadcast' : member.talking.startsWith('group:') ? 'group' : 'directed');

// mode: 'all' 显示频道内全部成员,'speaking' 只显示正在说话的人;别的频道向本人说话的人两种模式都在说话时列在后面
export function overlayHtml({ room, members, mode, showCounts }, lang = currentLanguage(), capacity = Infinity) {
  if (!room) return `<p class="ov-empty">${t(lang, 'overlay.noChannel')}</p>`;
  const list = mode === 'speaking' ? members.filter(member => member.talking) : members;
  const overflow = list.length > capacity;
  const visible = overflow ? Math.max(1, capacity - 1) : list.length;
  const more = showCounts ? t(lang, 'overlay.more', { count: list.length - visible }) : '…';
  const rows = list.slice(0, visible).map(member => {
    const game = gameName(member);
    // 头像底色仍按昵称取,保持稳定
    const name = game ? `${esc(game.tag)}${game.nick ? `<span class="ov-nick"> / ${esc(game.nick)}</span>` : ''}` : esc(member.name);
    const kind = member.talking && talkKind(member);
    return `<li class="ov-row ${member.talking ? `talking ${kind}` : ''}">
    <span class="ov-avatar" style="${avatarStyle(member.name)}">${esc(avatarInitial(member))}</span><span class="ov-name">${name}</span>${member.away ? `<span class="ov-tag">${kind === 'group' ? esc(member.groupName) : t(lang, `overlay.${kind}`)}</span>` : ''}${member.muted ? `<span class="ov-muted">${t(lang, 'overlay.muted')}</span>` : ''}</li>`;
  }).join('');
  const compact = overflow && capacity === 1;
  const heading = `<div class="ov-room">${esc(room)}</div>`;
  const header = compact ? `<div class="ov-header">${heading}<span class="ov-more">${more}</span></div>` : heading;
  return `${header}<ul class="ov-list">${rows}${overflow && !compact ? `<li class="ov-more">${more}</li>` : ''}</ul>`;
}

// The wrapper uses CSS zoom. Measure in viewport pixels to include PiP controls and the drag grip.
export function overlayCapacity(height, scale, fontSize) {
  const available = height / scale - (fontSize * 1.4 + 6) - 6;
  return Math.max(1, Math.floor((available + 3) / (Math.max(22, fontSize * 1.4) + 7)));
}

export function renderOverlay(box, data, lang) {
  const win = box.ownerDocument.defaultView;
  const style = win.getComputedStyle(box);
  const scale = Number(style.getPropertyValue('--ov-scale')) || 1;
  const height = win.innerHeight - box.getBoundingClientRect().top - (box.id === 'overlay' ? 6 * scale : 0);
  setHtml(box, overlayHtml(data, lang, overlayCapacity(height, scale, parseFloat(style.fontSize))));
}
