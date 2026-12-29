import { zh as htmlZh, en as htmlEn } from './i18n/html.js';
import { zh as appZh, en as appEn } from './i18n/app.js';
import { zh as serverZh, en as serverEn } from './i18n/server.js';

export const languages = { 'zh-CN': '简体中文', en: 'English' };

export const zh = {
  'product.name': 'RallyVox',
  'app.key.unsupported': '该按键不支持设为全局热键，请换一个按键。',
  'app.key.duplicate': '三个全局热键不能重复，请分别设置。',
  'app.key.unfocused': '请先将 RallyVox 窗口切到前台后再设置热键。',
  'app.key.invalid': '无法确认全局热键，请检查快捷键设置。',
  'app.key.rateLimited': '快捷键修改过快，请等待两秒后重试。',
  'err.timeout': '请求超时，请稍后重试。',
  'product.tagline': 'Rally your voice, fight as one.',
  'guild.defaultName': '我的社区',
  'guild.defaultTerm': '社区',
  'role.owner': '频道所有者',
  'role.owner.short': 'OW',
  'role.vp': '总管理',
  'role.vp.short': 'VP',
  'role.ma': '全频道管理员',
  'role.ma.short': 'MA',
  'role.ca': '子频道管理员',
  'role.ca.short': 'CA',
  'role.ca2': '二级子频道管理员',
  'role.ca2.short': 'CA2',
  'role.member': '会员',
  'role.vip': '嘉宾',
  'role.guest': '游客',
  'mode.free': '自由模式',
  'mode.free.hint': '所有人可自由发言',
  'mode.chair': '主席模式',
  'mode.chair.hint': '仅管理员可发言',
  'mode.queue': '麦序模式',
  'mode.queue.hint': '管理员和首位麦序可发言',
  'color.default': '默认',
  'color.red': '朱红',
  'color.orange': '橙',
  'color.gold': '金',
  'color.green': '翠绿',
  'color.cyan': '青',
  'color.blue': '湛蓝',
  'color.purple': '紫',
  'color.pink': '樱粉',
  'color.rainbow': '彩虹',
  'room.lobby': '大厅',
  'room.lobby.description': '集合、闲聊和等人。',
  'room.command': '指挥室',
  'room.command.description': '集合前对齐计划,开打后跨频道协调。',
  'room.teams': '分队语音',
  'room.teams.description': '各分队的作战室。',
  'room.team-a': '一队作战室',
  'room.team-a.description': '一队的独立语音频道。',
  'room.team-b': '二队作战室',
  'room.team-b.description': '二队的独立语音频道。',
  'overlay.title': 'RallyVox · 语音叠加',
  'overlay.connecting': '正在连接…',
  'overlay.reconnecting': '连接中断,正在重连…',
  'overlay.noChannel': '未接入语音频道',
  'overlay.muted': '禁',
  'overlay.broadcast': '广播',
  'overlay.directed': '喊话',
  'overlay.listen': '旁听',
  'overlay.lock': '锁定',
  'overlay.lockHint': '锁定位置,恢复点击穿透',
  'voice.secureContext': '请在 localhost 或 HTTPS 中启用麦克风。',
  ...htmlZh, ...appZh, ...serverZh,
};

export const en = {
  'product.name': 'RallyVox',
  'app.key.unsupported': 'This key is unavailable as a global hotkey. Choose another key.',
  'app.key.duplicate': 'Choose a different global hotkey for each action.',
  'app.key.unfocused': 'Bring RallyVox to the foreground and set the hotkey again.',
  'app.key.invalid': 'Could not confirm the global hotkeys. Check your key settings.',
  'app.key.rateLimited': 'Hotkeys changed too quickly. Wait two seconds and try again.',
  'err.timeout': 'The request timed out. Please try again.',
  'product.tagline': 'Rally your voice, fight as one.',
  'guild.defaultName': 'My Community',
  'guild.defaultTerm': 'Community',
  'role.owner': 'Channel Owner',
  'role.owner.short': 'OW',
  'role.vp': 'Head Admin',
  'role.vp.short': 'VP',
  'role.ma': 'Server Admin',
  'role.ma.short': 'MA',
  'role.ca': 'Channel Admin',
  'role.ca.short': 'CA',
  'role.ca2': 'Subchannel Admin',
  'role.ca2.short': 'CA2',
  'role.member': 'Member',
  'role.vip': 'VIP',
  'role.guest': 'Guest',
  'mode.free': 'Free Talk',
  'mode.free.hint': 'Everyone can speak',
  'mode.chair': 'Admins Only',
  'mode.chair.hint': 'Only channel admins can speak',
  'mode.queue': 'Mic Queue',
  'mode.queue.hint': 'Admins and the first person in the queue can speak',
  'color.default': 'Default',
  'color.red': 'Vermilion',
  'color.orange': 'Orange',
  'color.gold': 'Gold',
  'color.green': 'Emerald',
  'color.cyan': 'Teal',
  'color.blue': 'Azure',
  'color.purple': 'Purple',
  'color.pink': 'Cherry Pink',
  'color.rainbow': 'Rainbow',
  'room.lobby': 'Lobby',
  'room.lobby.description': 'Meet up, chat, or wait for your team.',
  'room.command': 'Command Room',
  'room.command.description': 'Plan the operation and coordinate across channels.',
  'room.teams': 'Squad Voice',
  'room.teams.description': 'Voice rooms for each squad.',
  'room.team-a': 'Squad A',
  'room.team-a.description': 'Voice channel for Squad A.',
  'room.team-b': 'Squad B',
  'room.team-b.description': 'Voice channel for Squad B.',
  'overlay.title': 'RallyVox · Voice Overlay',
  'overlay.connecting': 'Connecting…',
  'overlay.reconnecting': 'Connection lost. Reconnecting…',
  'overlay.noChannel': 'No voice channel connected',
  'overlay.muted': 'Muted',
  'overlay.broadcast': 'Broadcast',
  'overlay.directed': 'Shout',
  'overlay.listen': 'Listen',
  'overlay.lock': 'Lock',
  'overlay.lockHint': 'Lock position and restore click-through',
  'voice.secureContext': 'Use localhost or HTTPS to enable your microphone.',
  ...htmlEn, ...appEn, ...serverEn,
};

const dictionaries = { 'zh-CN': zh, en };
const warned = new Set();

export const escapeHtml = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function trh(lang, key, params) {
  return t(lang, key, params, escapeHtml);
}

export function t(lang, key, params = {}, encode) {
  const dictionary = dictionaries[lang] || zh;
  if (!Object.hasOwn(dictionary, key) && !warned.has(`${lang}:${key}`)) {
    warned.add(`${lang}:${key}`);
    console.warn(`Missing translation: ${lang} / ${key}`);
  }
  const template = Object.hasOwn(dictionary, key) ? dictionary[key] : Object.hasOwn(zh, key) ? zh[key] : key;
  return template.replace(/\{(\w+)\}/g, (placeholder, name) => {
    if (!Object.hasOwn(params, name)) return placeholder;
    let value = params[name];
    if (value?.code) value = t(lang, value.code, value.params);
    if (name === 'term' && typeof value === 'object' && value) value = value[lang] ?? value['zh-CN'];
    return value == null ? placeholder : encode ? encode(value) : value;
  });
}

export function termFor(lang, settings = {}) {
  return (lang === 'en' ? settings.termEn : settings.term) || t(lang, 'guild.defaultTerm');
}

// Failed writes shadow stale persisted values until the next successful change.
const volatileSettings = new Map();
export const storage = {
  getItem(key) {
    if (volatileSettings.has(key)) return volatileSettings.get(key);
    try { return globalThis.localStorage.getItem(key); } catch { return null; }
  },
  setItem(key, value) {
    try {
      globalThis.localStorage.setItem(key, String(value));
      volatileSettings.delete(key);
    } catch { volatileSettings.set(key, String(value)); }
  },
  removeItem(key) {
    try {
      globalThis.localStorage.removeItem(key);
      volatileSettings.delete(key);
    } catch { volatileSettings.set(key, null); }
  },
};

export function currentLanguage() {
  const saved = storage.getItem('echo-lang');
  return Object.hasOwn(languages, saved) ? saved : (/^zh/i.test(navigator.language) ? 'zh-CN' : 'en');
}

export function translatePage(root, lang, params) {
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(lang, node.dataset.i18n, params);
  for (const attribute of ['title', 'placeholder', 'aria-label']) {
    const marker = `data-i18n-${attribute}`;
    for (const node of root.querySelectorAll(`[${marker}]`)) {
      const target = attribute === 'title' && node.hasAttribute('data-tip') ? 'data-tip' : attribute;
      node.setAttribute(target, t(lang, node.getAttribute(marker), params));
    }
  }
}
