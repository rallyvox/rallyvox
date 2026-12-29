import { storage as localStorage } from './i18n.js';
import { compareSpeakers, speakerRank, badgeGroupOf, canAssignAnyGroup, canManageQueue, canManageRoom, canOutrank, canRecordVoice, hasPerm } from './model.js';
import { canPlaceRoom, guildEntryUrl, holdsReception, maxRoomDepth, roomDepth, sortRooms } from './model.js';
import { assignable, canChangeRole, canDeleteMessage, canDeleteRoom, canEnter, canHear, canSeeCounts, canSeeTotal, canKickGuild, canModerate, canMoveTo, canPersonalListen, canPriority, canShoutTo, canSpeakIn, guestCanTalk, hubCookie, isPrioritySpeaker, localizedInitialRooms, isGlobal, isMutedIn, manages, modes, rank, readHubGuilds, roles } from './model.js';
import { activeSeconds, canUseNameColor, hoursToNext, levelIcons, nameColors } from './model.js';
import { currentLanguage, escapeHtml as esc, trh as translateHtml, t, termFor, translatePage } from './i18n.js';
import { setupTerms, termPresets } from './i18n/html.js';
import { Voice, probeVoice, voiceDebug, voicePosition } from './voice.js';
import { applyOverlayStyle, avatarInitial, avatarStyle, gameName, overlayDefaults, renderOverlay, setHtml } from './overlay-view.js';
import { finishSave, guardDialog, initDialogs, isDirty, trackForm } from './app/dialogs.js';
import { initComposer } from './app/composer.js';
import { initAlerts } from './app/alerts.js';
import { initIntegrations } from './app/integrations.js';
import { initMobile } from './app/mobile.js';

const $ = selector => document.querySelector(selector);
let lang = currentLanguage();
let state = { label: t(lang, 'guild.defaultName'), member: null };
const tr = (key, params) => t(lang, key, { term: termFor(lang, state.guild), ...params });
const trh = (key, params) => translateHtml(lang, key, { term: termFor(lang, state.guild), ...params });
// 身份显示名:本社区的自定义名(只随登录后的本社区快照下发 guild.roleNames,切社区即切换)优先,没设回退中英词典;
// short 取简称,OW / VP / MA / CA / CA2 这类代号不被自定义名替换。返回已转义的文本,可直接拼进 HTML
const roleText = (role, short) => (short && roles[role].short !== roles[role].name ? tr(roles[role].short) : state.guild?.roleNames?.[role] || tr(roles[role].name));
const roleLabel = (role, short) => esc(roleText(role, short));
// 服务端提示与管理日志的参数里以 { code: 'role.x' } 嵌套的身份名,同样换成本社区的自定义名
const roleCodes = new Map(Object.entries(roles).map(([id, role]) => [role.name, id]));
const withRoleNames = params => params && Object.fromEntries(Object.entries(params).map(([key, value]) => [key, state.guild?.roleNames?.[roleCodes.get(value?.code)] || (value?.params ? { ...value, params: withRoleNames(value.params) } : value)]));
const payloadText = payload => payload.code ? t(lang, payload.code, withRoleNames(payload.params)) : payload.text || payload.error;
$('#term-presets').replaceChildren(...termPresets.map(value => new Option('', value)));

const demoMembers = () => [
  { id: 'frost', name: tr('app.demo.frost'), role: 'owner', online: true, room: 'command' },
  { id: 'pilot', name: tr('app.demo.pilot'), role: 'ma', online: true, room: 'lobby', talking: 'current' },
  { id: 'mori', name: tr('app.demo.mori'), role: 'ca', scope: 'teams', online: true, room: 'team-a' },
  { id: 'luck', name: tr('app.demo.luck'), role: 'member', online: true, room: 'lobby' },
  { id: 'nova', name: tr('app.demo.nova'), role: 'vip', online: true, room: 'team-b' },
];
const demoAt = Date.now();
const demoMessages = () => [{ id: 'welcome', author: 'frost', room: 'lobby', text: tr('app.demo.welcome'), at: demoAt }];
// 频道树里收起的频道:存在本机,刷新、重开后保持;存的值被改坏(不是数组)时按全部展开
const collapsed = new Set((() => {
  try {
    const ids = JSON.parse(localStorage.getItem('echo-collapsed'));
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
})());
const older = new Map();
const olderLimit = 500;
const noMore = new Set();
// 公屏默认只显示最近 24 小时;个人清屏时间只存本机 echo-chat-cleared({ "<社区 id>:<频道 id>": 清屏时间 },只留最近 200 个频道)
const chatWindow = 24 * 3_600_000;
function storedObject(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  return {};
}
let chatCleared = storedObject('echo-chat-cleared');
// 本次停留点过「查看更早消息」的频道(<社区 id>:<频道 id>):不再折叠;换频道或刷新后恢复
const historyExpanded = new Set();
let time;
let joinedDate;
let monthDay, fullDate;
let selected = 'lobby';
function selectRoom(id) {
  if (selected === id) return;
  switchDraft(composers.chat, id);
  selected = id;
}
let target = '';
let targetGuild;
let connected = false;
let streamSettled = false;
let waitingForSeat = false;
let manualJoin = false; // 首次等位后由本人选择入房、开麦
let events;
const clientId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let noticeTimer;
let held;
let talkRequests = Promise.resolve();
let talkSeq = 0;
let renderedMessageRoom;
let loadingHistory = false;
// 服务器与本机的时钟差,用于麦序倒计时
let clockOffset = 0;
// 个人语音设置:发言方式、触发阈值、快捷键(含鼠标侧键),保存在本机
const defaultKeys = { current: 'F7', direct: 'F8', all: 'F9' };
// 触屏设备(主输入为粗指针)没有键盘:按键说话在状态栏显示为按住说话的「点击说话」按钮;默认优先用手机自带降噪(只是默认值,本机保存过的设置照旧)
const coarse = matchMedia('(pointer: coarse)').matches;
if (coarse) $('#settings-form [name=mode][value=ptt] + span').dataset.i18n = 'app.voice.tapTalk';
// pttDelay:语音保持(松开发言键后再过这么久才闭麦,0–3000 毫秒);autoMic:进语音频道时自动开麦(仅本机授权过麦克风时);
// voiceSounds:按键说话与开关麦、闭听的提示音
const settings = { mode: 'ptt', threshold: 3, overlay: 'all', channelSounds: true, voiceSounds: true, ducking: true, keepAwake: coarse, audioIn: '', audioOut: '', micGain: 100, outputVolume: 100, pttDelay: 300, autoMic: true, deafenKeepsMic: false, ...storedObject('echo-settings') };
settings.pttDelay = Math.min(3000, Math.max(0, Number(settings.pttDelay) || 0));
settings.keys = { ...defaultKeys, ...settings.keys };
settings.noise = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, rnnoise: !coarse, ...settings.noise };
// 悬浮窗外观(缩放、字号、深浅、背景不透明度、文字与内容不透明度):旧设置没有这一项(或其中某个字段)时用默认值
settings.overlayStyle = { ...overlayDefaults, ...settings.overlayStyle };
// 桌面客户端(Tauri)才有的事件接口;普通浏览器里为 undefined
const desktop = window.__TAURI__?.event;
// 本地频道录音靠 <a download> 存盘:macOS 桌面端(WKWebView)与 Android App(WebView)还没接原生存盘桥接,先不给录音按钮
const canSaveRecording = !window.RallyVoxMobile && !(desktop && /Mac/i.test(navigator.platform));
const saveSettings = () => {
  localStorage.setItem('echo-settings', JSON.stringify(settings));
  syncGate();
};
let requestedKeys, sentKeys, keyRetry, keyAckSupported;

function applyKeys(bindings) {
  if (Object.keys(defaultKeys).some(id => settings.keys?.[id] !== bindings[id])) {
    settings.keys = { current: bindings.current, direct: bindings.direct, all: bindings.all };
    saveSettings();
    if ($('#settings-dialog').open) renderSettings();
    if (state.member) renderVoice();
  }
}

function requestKeys(keys, retry = false) {
  requestedKeys = keys;
  if (sentKeys) return;
  clearTimeout(keyRetry);
  if (keyAckSupported === false) {
    requestedKeys = null;
    desktop.emit('desktop-keys', keys);
    return applyKeys(keys);
  }
  sentKeys = { keys, retry };
  keyRetry = setTimeout(() => {
    sentKeys = null;
    if (keyAckSupported) {
      requestedKeys = null;
      return notify(tr('app.key.invalid'));
    }
    // Legacy shells never acknowledge. Flush any edit queued during startup.
    keyAckSupported = false;
    if (requestedKeys !== keys) return requestKeys(requestedKeys);
    requestedKeys = null;
    applyKeys(keys);
  }, 5000);
  desktop.emit('desktop-keys', keys);
}

function acknowledgeKeys({ payload }) {
  if (!sentKeys) return;
  clearTimeout(keyRetry);
  const { keys, retry } = sentKeys;
  sentKeys = null;
  keyAckSupported = true;
  const { ok, bindings, reason, retryAfterMs, unsupported = [] } = payload || {};
  const actions = Object.keys(defaultKeys);
  const codes = actions.map(id => bindings?.[id]);
  if (typeof ok !== 'boolean' || codes.some(code => typeof code !== 'string' || !/^[A-Za-z0-9]+$/.test(code)) || new Set(codes).size !== 3
      || !Array.isArray(unsupported) || unsupported.some(id => !actions.includes(id))) {
    requestedKeys = null;
    return notify(tr('app.key.invalid'));
  }
  if (!ok && reason === 'unsupported' && keys === settings.keys && keys === requestedKeys && unsupported.length) {
    // Startup only. Reserve valid keys before choosing non-conflicting defaults.
    const repaired = Object.fromEntries(actions.filter(id => !unsupported.includes(id)).map(id => [id, keys[id]]));
    for (const id of unsupported) {
      repaired[id] = [defaultKeys[id], ...Object.values(defaultKeys)].find(code => !Object.values(repaired).includes(code));
    }
    notify(tr('app.key.unsupported'));
    return requestKeys(repaired);
  }
  applyKeys(bindings);
  if (keys !== requestedKeys) return requestKeys(requestedKeys);
  if (!ok && reason === 'rate_limited' && !retry && Number.isFinite(retryAfterMs)) {
    keyRetry = setTimeout(() => requestKeys(keys, true), retryAfterMs);
    return;
  }
  requestedKeys = null;
  if (!ok) {
    const warnings = { unsupported: 'app.key.unsupported', duplicate: 'app.key.duplicate', unfocused: 'app.key.unfocused', rate_limited: 'app.key.rateLimited' };
    notify(tr(warnings[reason] || 'app.key.invalid'));
  }
}

function setScale(value, persist = true) {
  const scale = Math.max(90, Math.min(150, Math.round((Number(value) || 100) / 10) * 10));
  settings.interfaceScale = scale;
  document.documentElement.style.setProperty('--ui-scale', scale / 100);
  $('#interface-scale').value = scale;
  if (persist) saveSettings();
}
setScale(settings.interfaceScale, false);
window.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || !['+', '=', '-', '0'].includes(event.key)) return;
  event.preventDefault();
  setScale(event.key === '0' ? 100 : settings.interfaceScale + (event.key === '-' ? -10 : 10));
});
let scaleDelta = 0;
window.addEventListener('wheel', event => {
  if (!event.ctrlKey || !event.deltaY) return;
  event.preventDefault();
  if (held) {
    scaleDelta = 0;
    return;
  }
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
  if (scaleDelta * delta < 0) scaleDelta = 0;
  scaleDelta += delta;
  if (Math.abs(scaleDelta) < 100) return;
  setScale(settings.interfaceScale - Math.sign(scaleDelta) * 10);
  scaleDelta = 0;
}, { passive: false });

// Status bar volume sliders share their limits with the settings dialog.
const volumeMax = { outputVolume: 300, micGain: 200 };
const volumeLabel = { outputVolume: 'ui.outputVolume', micGain: 'ui.micGain' };
const keyNames = { Space: 'app.key.space', Backquote: 'app.key.backquote', ControlLeft: 'app.key.ctrlLeft', ControlRight: 'app.key.ctrlRight', ShiftLeft: 'app.key.shiftLeft', ShiftRight: 'app.key.shiftRight', AltLeft: 'app.key.altLeft', AltRight: 'app.key.altRight', CapsLock: 'app.key.caps', Mouse1: 'app.key.middle', Mouse3: 'app.key.back', Mouse4: 'app.key.forward' };
const keyName = code => keyNames[code] ? tr(keyNames[code]) : String(code || tr('app.key.unbound')).replace(/^Key|^Digit/, '').replace(/^Numpad/, tr('app.key.numpad'));
const actionFor = code => Object.keys(settings.keys).find(key => settings.keys[key] === code);

// 正在浏览的社区:请求都带上 X-Guild-Id(服务端据此决定作用于哪个社区、回哪个社区的快照);还不是任何社区的成员时不带,由服务端挑默认
const guildHeader = () => (state.member && state.guild?.id ? { 'X-Guild-Id': state.guild.id } : {});
async function api(path, payload, { headers = guildHeader(), signal } = {}) {
  const options = payload ? { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) } : { headers };
  const requestError = error => {
    if (error.name === 'TimeoutError' || (error.name === 'AbortError' && signal?.reason?.name === 'TimeoutError')) {
      throw Object.assign(new Error(tr('err.timeout')), { name: 'TimeoutError' });
    }
    throw error;
  };
  const response = await fetch(path, { ...options, signal }).catch(requestError);
  const failed = () => Object.assign(new Error(`${tr('app.request.failed')} (${response.status})`), { status: response.status });
  if (!/application\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get('content-type'))) throw failed();
  const result = await response.json().catch(error => {
    if (error.name === 'SyntaxError') throw failed();
    requestError(error);
  });
  if (!response.ok) throw Object.assign(new Error(payloadText(result) || tr('app.request.failed')), { status: response.status, code: result.code, params: result.params });
  return result;
}

// 手机专属界面(public/app/mobile.js)的入口;初始化之前先用空实现占位
let isMobile = () => false, setTab = () => {}, renderMobile = () => {};
const voice = new Voice(api, () => renderVoice(), onVoiceMissing);
if (settings.audioOut) voice.setOutput(settings.audioOut);
// 麦克风音量、输出音量在设置里按百分比存
const deafenOption = document.createElement('label');
deafenOption.innerHTML = '<input type="checkbox" name="deafenKeepsMic"><span data-i18n="app.voice.deafenKeepsMic"></span>';
$('#settings-form [name=autoMic]').closest('label').after(deafenOption);
const keepMic = deafenOption.querySelector('input');
keepMic.checked = voice.deafenKeepsMic = settings.deafenKeepsMic === true;
keepMic.oninput = () => {
  settings.deafenKeepsMic = keepMic.checked;
  setDeafen(voice.deafened, keepMic.checked);
  saveSettings();
};
voice.setMicGain(settings.micGain / 100);
voice.setMasterVolume(settings.outputVolume / 100);
voice.setDucking(settings.ducking);
// 语音期间保持屏幕常亮:触屏设备默认开,桌面默认关
voice.setKeepAwake(settings.keepAwake);
const resumeAudio = () => voice.resumeAudio();
// 浏览器要求用户交互后才能出声:任意一次点击 / 按键即解锁提示音,解锁后移除监听
function unlockAudio() {
  voice.resumeAudio();
  if (voice.audioContext?.state !== 'running') return;
  removeEventListener('pointerdown', unlockAudio, true);
  removeEventListener('keydown', unlockAudio, true);
}
addEventListener('pointerdown', unlockAudio, true);
addEventListener('keydown', unlockAudio, true);

const supportsPopover = 'showPopover' in HTMLElement.prototype;
if (!supportsPopover) $('#notice').removeAttribute('popover');
function showNoticePopover(box) {
  box.hidePopover();
  // 模态弹窗外的元素无法命中，提示条需放在当前弹窗内。
  const host = $('dialog:modal') || document.body;
  if (box.parentElement !== host) host.append(box);
  box.showPopover();
}

// action:可选的快捷按钮 { label, run }(别的社区来了作战通知时「去看看」);带按钮的提示多停一会儿
function notify(message, action) {
  clearTimeout(noticeTimer);
  const box = $('#notice');
  box.hidden = false;
  box.textContent = message;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'notice-action';
    button.textContent = action.label;
    button.onclick = () => {
      hideNotice();
      action.run();
    };
    box.append(button);
  }
  if (supportsPopover) showNoticePopover(box);
  noticeTimer = setTimeout(hideNotice, action ? 10_000 : 4300);
}

function hideNotice() {
  clearTimeout(noticeTimer);
  noticeTimer = null;
  const box = $('#notice');
  if (supportsPopover) box.hidePopover();
  box.hidden = true;
}

document.addEventListener('close', event => {
  const box = $('#notice');
  if (event.target === box.parentElement && !box.hidden) showNoticePopover(box);
}, true);

// 零社区账号的快照里 rooms 是空数组:与未登录一样拿示例频道垫底(被零社区引导页盖住),免得界面没有可选中的频道
function rooms() { return state.rooms?.length ? state.rooms : localizedInitialRooms(lang); }
function members() { return state.members || demoMembers(); }
let indexedRooms, roomById;
function roomFor(id) {
  const list = rooms();
  if (list !== indexedRooms) {
    indexedRooms = list;
    roomById = new Map(list.map(room => [room.id, room]));
  }
  return roomById.get(id);
}
function roomName(id) { return roomFor(id)?.name || ''; }
// 本社区的身份组定义(看不到的私密组服务端已剔除);权限判断一律带上它
const groupDefs = () => state.groups || [];
const roomOf = member => roomFor(member?.room);
const canMoveMember = member => member.room && canModerate(state.member, member, roomOf(member), groupDefs(), 'move', rooms());
const moveTarget = (member, room) => member.room !== room.id && canMoveTo(state.member, member, room, state.guild, rooms());
const moveMember = (member, room) => api('/api/moderate', { member, action: 'move', room }).catch(error => notify(error.message));
// 拖人:本人(临时访客除外)可拖自己切频道,他人按调动权限;落点:本人须进得去,他人按调动目的地
const canDragMember = member => Boolean(member.room && (member.id === state.member?.id ? !state.member.temp : canMoveMember(member)));
const dropFits = (member, room) => (member.id === state.member?.id ? member.room !== room.id && canEnter(state.member, room, state.guild, rooms()) : canMoveMember(member) && moveTarget(member, room));
// YY 式多选:Ctrl(macOS 为 ⌘)/ Shift 点选频道树、成员列表、舞台上可拖的成员;拖其中一人即整批移动,或用侧栏底部工具条选目标频道
const selectedMembers = new Set();
let lastSelectedMember = null;
const clearBulk = () => {
  selectedMembers.clear();
  lastSelectedMember = null;
};
// 调人的目标频道菜单项:带上级前缀(prefix 为菜单动作前缀)
const targetItems = (list, prefix) => list.map(room => {
  const label = esc(room.parent ? `${roomName(room.parent)} / ${room.name}` : room.name);
  return { action: `${prefix}${room.id}`, label: `<span class="truncate" title="${label}">${label}</span>` };
});
// 多选可去的频道:已选的人里至少一人能移进去
const bulkTargets = () => rooms().filter(room => [...selectedMembers].some(id => dropFits(members().find(member => member.id === id), room)));
// 多选移人的目标频道菜单:[标题, 选项](右键菜单与工具条共用)
const bulkMenu = () => [trh('app.member.bulkMoveTitle', { count: selectedMembers.size }), targetItems(bulkTargets(), 'bulk-to-')];
// 「移动本频道成员至…」可去的频道:本频道里可调动的成员至少一人能调过去
const moveAllTargets = room => {
  const movable = members().filter(member => member.room === room.id && canMoveMember(member));
  return rooms().filter(item => item.id !== room.id && movable.some(member => moveTarget(member, item)));
};
const hasRoomNotice = room => room.notice && Number(localStorage.getItem(`echo-notice-${room.id}`)) < room.noticeAt;
// CA/CA2 在悬停提示里带上管辖频道
const roleTitle = member => `${roleText(member.role)}${member.scope ? ` \u00b7 ${roomName(member.scope)}` : ''}`;
function roleTag(role, short = false) {
  return `<span class="badge" style="--badge:${roles[role].color}" title="${roleLabel(role)}">${roleMark(role)}<span class="truncate">${roleLabel(role, short)}</span></span>`;
}
const roleMark = role => (role === 'owner' ? '<svg aria-hidden="true"><use href="#i-crown"/></svg>' : '<span class="diamond"></span>');
// 成员行显示身份小图标，悬停显示完整身份。
// 身份组徽章:所属组里开了「在成员列表显示」、权重最高的 1 个;紧凑短标签,完整组名放悬停提示
const groupBadge = member => {
  const group = badgeGroupOf(member, groupDefs());
  return group ? `<span class="badge group-badge"${group.color ? ` style="--badge:${group.color}"` : ''} title="${esc(group.name)}"><span class="truncate">${esc(group.name)}</span></span>` : '';
};
const roleIcon = member => `<span class="role-icon" style="--badge:${roles[member.role].color}" title="${esc(roleTitle(member))}" aria-label="${esc(roleTitle(member))}">${roleMark(member.role)}</span>`;
// 临时访客:频道树与成员列表里的短标签,悬停给到期时间
const tempTag = member => (member.temp ? `<span class="mode-tag" title="${trh('app.temp.tagTip', { time: new Intl.DateTimeFormat(lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(member.temp.expiresAt) })}">${tr('app.temp.tag')}</span>` : '');
const mutedMark = (member, room) => ((room ? isMutedIn(member, room, rooms()) : member.muted || member.mutedIn?.length) ? `<span class="muted-mark" title="${tr('app.member.muted')}" aria-label="${tr('app.member.muted')}">${icon('chat-off')}</span>` : '');
// 闭麦 / 闭听小标:闭听优先只显示一个;本人按本机状态即时显示,不等推送回来
function voiceStateMark(member) {
  const own = member.id === state.member?.id;
  const key = (own ? voice.deafened : member.deafened) ? 'deafened' : (own ? !voice.micActive : member.selfMuted) ? 'selfMuted' : '';
  return key ? `<span class="voice-mark" title="${tr(`app.member.${key}`)}" aria-label="${tr(`app.member.${key}`)}">${icon(key === 'deafened' ? 'head-off' : 'mic-off')}</span>` : '';
}
// 正在频道录音:频道树与成员列表行尾一个 --danger 小圆点(服务端已按隐私视角裁剪,看得到才有 recording)
const recordMark = member => (member.recording ? `<span class="record-mark" title="${tr('app.record.mark')}" aria-label="${tr('app.record.mark')}">${icon('record')}</span>` : '');
// 说话状态类名:本频道说话为 speaking;优先发言(开着优先发言的频道管理者、喊话、分层喊话、全员广播)再加 shouting(橙色)
const talkClass = member => (!member.talking ? '' : isPrioritySpeaker(member, roomOf(member), groupDefs(), rooms()) ? 'speaking shouting' : 'speaking');
function avatar(member, extra = '') {
  const face = member.avatar ? `<img src="/files/${esc(member.avatar)}" alt="" loading="lazy" draggable="false">` : esc(avatarInitial(member));
  return `<span class="avatar ${talkClass(member)} ${member.online === false ? 'offline' : ''} ${extra}" style="${avatarStyle(member.name)}" aria-hidden="true">${face}</span>`;
}
// 完整显示名(悬停提示用)
function fullName(member) {
  const game = gameName(member);
  return game ? game.tag + (game.nick ? ` / ${game.nick}` : '') : member.name;
}
// 昵称:支持颜色和彩虹渐变;game=true 时按游戏身份 + 昵称显示;
// plain=true 不带个人颜色(频道树、成员列表、舞台、手机语音控制台:公共区里名字的颜色只留给说话绿与喊话橙)
function nameHtml(member, cls = '', game = false, plain = false) {
  const color = nameColors[!plain && canUseNameColor(member, member.nameColor) ? member.nameColor : ''];
  const style = color.color ? ` style="color:${color.color}"` : '';
  const shown = game && gameName(member);
  const inner = shown ? `${esc(shown.tag)}${shown.nick ? `<span class="name-nick"> / ${esc(shown.nick)}</span>` : ''}` : esc(member.name);
  return `<span class="uname ${color.gradient ? 'rainbow' : ''} ${cls}"${style}>${inner}</span>`;
}
// 等级图标:冠 / 日 / 月 / 星
function levelHtml(member, full = false) {
  const label = trh('app.profile.levelNumber', { level: member.level || 0 });
  if (!member.level) return full ? `<span class="lv">${label}</span>` : '';
  const icons = levelIcons(member.level);
  const marks = [['crown', '♛'], ['sun', '☀'], ['moon', '☾'], ['star', '★']].map(([key, mark]) => `<i class="lv-${key}">${mark.repeat(icons[key])}</i>`).join('');
  return `<span class="lv" title="${trh('app.profile.level', { level: member.level, hours: Math.floor(member.voiceSeconds / 3600) })}">${full ? `${label} ` : ''}${marks}</span>`;
}
// 活跃黄点:近 7 天语音在线满 3 小时
const activeDot = member => (member.active ? `<span class="active-dot" title="${trh('app.profile.activeHint', { hours: activeSeconds / 3600 })}" aria-label="${tr('app.profile.active')}"></span>` : '');
const icon = (name, label = '') => `<svg ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'}><use href="#i-${name}"/></svg>`;
// 讲话去向描述
// 连接质量:延迟、丢包、抖动 → 信号格
function qualityBadge(id) {
  const quality = voice.qualityOf(id);
  if (!quality) return '';
  const { rtt, loss, jitter, relay } = quality;
  const level = loss > 0.08 || rtt > 400 ? 1 : loss > 0.03 || rtt > 200 || jitter > 40 ? 2 : 3;
  const tip = trh('app.voice.quality', { rtt: rtt ?? '?', loss: Math.round(loss * 100), jitter: jitter ?? '?', route: tr(relay ? 'app.voice.relay' : 'app.voice.direct') });
  return `<span class="signal s${level}" title="${tip}" aria-label="${tip}"><i></i><i></i><i></i></span><span class="rtt">${trh('app.voice.latency', { value: rtt ?? '\u2013' })}${relay ? tr('app.voice.relayBadge') : ''}</span>`;
}

// 喊话目标的显示名:分层喊话(branch:<顶级频道>)显示为「频道名(含子频道)」,组内喊话(group:<组 id>)显示为「「组名」组」
const groupName = id => groupDefs().find(group => group.id === id)?.name || tr('app.groups.gone');
const targetName = id => (id.startsWith('branch:') ? tr('app.voice.branchTarget', { room: roomName(id.slice(7)) }) : id.startsWith('group:') ? tr('app.voice.groupTarget', { group: groupName(id.slice(6)) }) : roomName(id));
function talkLabel(member) {
  if (!member.talking) return '';
  if (member.talking === 'current') return tr('app.voice.speaking');
  if (member.talking === 'all') return tr('app.voice.broadcast');
  if (member.talking.startsWith('branch:')) return tr('app.voice.shoutBranch', { room: roomName(member.talking.slice(7)) });
  if (member.talking.startsWith('group:')) return tr('app.voice.shoutGroup', { group: groupName(member.talking.slice(6)) });
  return tr('app.voice.shoutTo', { room: roomName(member.talking) });
}
function selectTarget(id) {
  // Cancel the original press even if the same target becomes available again.
  const changed = target !== id;
  target = id;
  if (changed) {
    if (pendingTalk?.mode === 'direct') pendingTalk = null;
    if (held?.mode === 'direct') stopTalk();
  }
  const key = 'echo-shout-' + targetGuild;
  if (id) localStorage.setItem(key, id);
  else localStorage.removeItem(key);
}

function syncTarget(guild, targets) {
  if (targetGuild !== guild) {
    targetGuild = guild;
    target = guild ? localStorage.getItem('echo-shout-' + guild) || '' : '';
  }
  if (target && target !== state.member?.room && !targets.includes(target)) selectTarget('');
}

// 定向喊话可选的目标:MA 及以上是自己所在频道以外的各频道,有子频道的顶级频道后面另跟一项「含子频道」;CA 只有自己管辖的那一支;
// 持「跨频道喊话」能力的另可向看得到的各身份组组内喊话
function shoutTargets(self) {
  const list = [];
  for (const room of rooms()) {
    if (room.id !== self.room && canShoutTo(self, room.id, rooms(), groupDefs())) list.push(room.id);
    if (rooms().some(kid => kid.parent === room.id) && canShoutTo(self, `branch:${room.id}`, rooms(), groupDefs())) list.push(`branch:${room.id}`);
  }
  for (const group of groupDefs()) if (canShoutTo(self, `group:${group.id}`, rooms(), groupDefs())) list.push(`group:${group.id}`);
  return list;
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

const tipLabels = new WeakSet();
function setTip(el, text) {
  const attr = el.hasAttribute('data-tip') ? 'data-tip' : 'title';
  if (tipLabels.has(el) && el.getAttribute('aria-label') === el.dataset.tip) el.setAttribute('aria-label', text);
  if (el.getAttribute(attr) !== text) el.setAttribute(attr, text);
  if (tipTarget === el) setText(tooltip, text);
}

// 顺序改变时，保留原下标的最长递增子序列，其他行各移动一次。
function stationaryRows(rows) {
  const tails = [];
  const previous = new Map();
  for (const row of rows) {
    let left = 0, right = tails.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (tails[mid].index < row.index) left = mid + 1;
      else right = mid;
    }
    previous.set(row, tails[left - 1]);
    tails[left] = row;
  }
  const stable = new Set();
  for (let row = tails.at(-1); row; row = previous.get(row)) stable.add(row);
  return stable;
}

const rowHtml = new WeakMap();
const rowTemplate = document.createElement('template');
function patchRows(container, rows) {
  const existing = new Map([...container.children].map((node, index) => [node.dataset.rowKey, { node, index }]));
  const retained = [];
  for (const { key, html } of rows) {
    const old = existing.get(key);
    if (old && rowHtml.get(old.node) === html) retained.push(old);
  }
  const reordered = retained.some((row, i) => i > 0 && row.index < retained[i - 1].index);
  const stable = reordered && stationaryRows(retained);
  let changed = false;
  let next = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { key, html, children, preserveScroll } = rows[i];
    const old = existing.get(key);
    let node = old?.node;
    existing.delete(key);
    const replace = !node || rowHtml.get(node) !== html;
    const move = stable && !stable.has(old);
    const focus = (replace || move) && node?.contains(document.activeElement) && document.activeElement;
    if (replace) {
      const scrollTop = preserveScroll && node?.querySelector(preserveScroll)?.scrollTop;
      rowTemplate.innerHTML = html;
      node = rowTemplate.content.firstElementChild;
      node.dataset.rowKey = key;
      rowHtml.set(node, html);
      if (old && tipTarget && old.node.contains(tipTarget)) hideTooltip();
      if (old && old.node.nextElementSibling === next) old.node.replaceWith(node);
      else {
        old?.node.remove();
        container.insertBefore(node, next);
      }
      if (scrollTop) {
        const scroller = node.querySelector(preserveScroll);
        if (scroller) scroller.scrollTop = scrollTop;
      }
      changed = true;
    } else if (move) {
      if (container.moveBefore) container.moveBefore(node, next);
      else container.insertBefore(node, next);
      changed = true;
    }
    if (children && patchRows(node, children)) changed = true;
    if (focus && focus !== document.activeElement) {
      const attr = focus.getAttributeNames().find(name => name.startsWith('data-') && name !== 'data-tip');
      const selector = focus.id ? '#' + CSS.escape(focus.id) : attr && `[${attr}="${CSS.escape(focus.getAttribute(attr))}"]`;
      const target = focus === old.node ? node : selector && node.querySelector(selector);
      target?.focus({ preventScroll: true });
    }
    next = node;
  }
  for (const { node } of existing.values()) {
    if (tipTarget && node.contains(tipTarget)) hideTooltip();
    node.remove();
    changed = true;
  }
  return changed;
}

// 多选工具条:先剔除已离开语音或已不能再拖的成员,再显示已选人数
function renderBulk() {
  for (const id of selectedMembers) {
    const member = members().find(item => item.id === id);
    if (!member || !canDragMember(member)) selectedMembers.delete(id);
  }
  $('#bulk-bar').hidden = !selectedMembers.size;
  setText($('#bulk-count'), tr('app.member.bulkCount', { count: selectedMembers.size }));
}

let treeFocus;
function syncTreeFocus(id) {
  const links = [...$('#channels').querySelectorAll('.room-link')];
  const active = links.find(link => link.dataset.room === id)
    || links.find(link => link.dataset.room === selected) || links[0];
  treeFocus = active?.dataset.room;
  for (const link of links) link.tabIndex = link === active ? 0 : -1;
}

function renderTree() {
  if (deferPanels()) return;
  const self = state.member;
  // 防间谍:社区设了人数统计可见范围时,身份不够的人不显示频道人数
  const showCounts = canSeeCounts(self, state.guild);
  // 持「管理频道」能力的在桌面端可拖动频道行(移动与同级排序;触屏用右键菜单的上移 / 下移与频道设置的所属上级)
  const dragRooms = Boolean(self && !coarse && hasPerm(self, 'manageRooms', groupDefs()));
  const occupantsByRoom = new Map();
  for (const member of members()) {
    if (!member.room) continue;
    if (!occupantsByRoom.has(member.room)) occupantsByRoom.set(member.room, []);
    occupantsByRoom.get(member.room).push(member);
  }
  const kidsByParent = new Map();
  for (const room of rooms()) {
    const parent = room.parent || '';
    if (!kidsByParent.has(parent)) kidsByParent.set(parent, []);
    kidsByParent.get(parent).push(room);
  }
  // 折叠时沿子树汇总人数和未读,只遍历当前可见的频道数据。
  const kidsOf = room => kidsByParent.get(room.id) || [];
  const countTree = room => kidsOf(room).reduce((n, kid) => n + countTree(kid), occupantsByRoom.get(room.id)?.length || 0);
  function treeUnread(room, recursive) {
    const summary = readableRoom(room) ? roomUnread(room.id) : null;
    let count = summary?.count || 0;
    let mentions = summary?.mentions || 0;
    let partial = count >= 50 && count === summary?.total;
    if (recursive) for (const child of kidsOf(room)) {
      const sub = treeUnread(child, true);
      count += sub.count;
      mentions += sub.mentions;
      partial ||= sub.partial;
    }
    return { count, mentions, partial };
  }
  const row = (room, depth) => {
    const occupants = occupantsByRoom.get(room.id) || [];
    const kids = sortRooms(kidsOf(room));
    const open = !collapsed.has(room.id);
    const count = open ? occupants.length : countTree(room);
    const summary = treeUnread(room, !open);
    const unread = summary.count > 99 ? '99+' : summary.count ? String(summary.count) + (summary.partial ? '+' : '') : '';
    // 未读里有 @我 或 @全体:徽标变红并带 @
    const mention = summary.mentions;
    const bold = Boolean(unread);
    const cls = `${selected === room.id ? 'selected' : ''} ${self?.room === room.id ? 'joined' : ''} ${bold ? 'unread' : ''}`;
    // 有子频道或有人的频道都能收起(收起时连同本频道的人一起);空频道只占位
    const collapsible = kids.length > 0 || occupants.length > 0;
    const toggle = collapsible ? `<span class="chevron ${open ? 'open' : ''}" data-toggle="${room.id}" title="${open ? tr('app.ui.collapse') : tr('app.ui.expand')}"></span>` : '<span class="chevron-space"></span>';
    const reception = room.id === state.guild?.reception ? `<span class="mode-tag">${tr('app.room.reception')}</span>` : '';
    const tag = room.mode && room.mode !== 'free' ? `<span class="mode-tag ${room.mode}" title="${tr(modes[room.mode].name)}">${room.mode === 'chair' ? tr('app.room.chair') : tr('app.queue.name')}</span>` : '';
    // 隐藏频道(只有看得到它的人才收得到):锁旁加一个小标
    const hidden = room.hidden ? `<span class="mode-tag" title="${tr('app.room.hiddenTip')}">${tr('app.room.hidden')}</span>` : '';
    // 进入限制(最低身份或权限组):锁图标,悬停给出限制
    const limits = [room.minRole && trh('app.room.minimum', { role: roleText(room.minRole) }), room.allowedGroups?.length && tr('app.room.groupsOnly')].filter(Boolean).join(tr('app.list.separator'));
    const lock = limits ? `<svg class="lock" role="img" aria-label="${limits}"><title>${limits}</title><use href="#i-lock"/></svg>` : '';
    // 我正在旁听的频道:行内一个小耳机
    const listenMark = self?.listening?.includes(room.id) ? `<svg class="lock listen-mark" role="img" aria-label="${tr('app.listen.mark')}"><title>${tr('app.listen.mark')}</title><use href="#i-head"/></svg>` : '';
    const queue = room.queue?.list || [];
    const link = `<button class="room-link ${cls}" type="button" tabindex="-1" ${collapsible ? `aria-expanded="${open}"` : ''} data-room="${room.id}"${dragRooms ? ' draggable="true"' : ''} title="${trh('app.room.doubleClick', { description: room.description || room.name })}" ${selected === room.id ? 'aria-current="true"' : ''}>
      ${toggle}${icon('speaker')}<span class="name truncate">${esc(room.name)}</span>${reception}${tag}${hidden}${lock}${listenMark}${unread ? `<span class="unread-count${mention ? ' mention' : ''}" title="${trh(mention ? 'app.unread.mention' : 'app.unread.count', { count: unread })}">${mention ? '@' + mention + ' · ' : ''}${unread}</span>` : ''}${count && showCounts ? `<span class="room-count">${count}</span>` : ''}</button>`;
    const children = [{ key: `room:${room.id}`, html: link }];
    // 手机上触屏不好双击:频道行右侧给一个「进语音」按钮(桌面端不显示,仍是双击进入)
    if (self && self.room !== room.id && canEnter(self, room, state.guild, rooms())) children.push({ key: `join:${room.id}`, html: `<button class="room-join m-only" type="button" data-join="${room.id}" aria-label="${trh('app.room.join', { room: room.name })}">${icon('head')}</button>` });
    // 收起时本频道的人与子频道一起隐藏
    if (open) {
      for (const member of occupants) {
        children.push({ key: `member:${room.id}:${member.id}`, html: `<div class="tree-member ${talkClass(member)} ${member.id === self?.id ? 'self' : ''}${selectedMembers.has(member.id) ? ' bulk-selected' : ''}" data-member="${member.id}"${canDragMember(member) ? ' draggable="true"' : ''}>${voiceStateMark(member)}${avatar(member)}<span class="name truncate" title="${esc(fullName(member))}">${nameHtml(member, '', true, true)}</span>${tempTag(member)}${activeDot(member)}${member.talking ? `<span class="speak-wave" title="${esc(talkLabel(member))}" aria-label="${esc(talkLabel(member))}">${icon('waves')}</span>` : member.priority ? `<span class="priority-mark" title="${tr('app.voice.priorityArmed')}" aria-label="${tr('app.voice.priorityArmed')}">${icon('star')}</span>` : ''}${queue.includes(member.id) ? `<span class="queue-no" title="${trh('app.queue.position', { position: queue.indexOf(member.id) + 1 })}">${queue.indexOf(member.id) + 1}</span>` : ''}${recordMark(member)}${mutedMark(member, room)}${roleIcon(member)}</div>` });
      }
      children.push(...kids.map(kid => row(kid, depth + 1)));
    }
    return { key: `branch:${room.id}`, html: `<div class="branch" style="--depth:${depth}"></div>`, children };
  };
  const rows = sortRooms(kidsByParent.get('') || []).map(room => row(room, 0));
  if (waitingForSeat) rows.unshift({ key: 'full', html: `<div class="listen-bar m-only" role="status">${tr('app.status.full')}</div>` });
  patchRows($('#channels'), rows);
  syncTreeFocus(treeFocus);
  renderMobile();
}

const memberSearch = $('#member-search');
const clearSearch = $('#member-search-clear');
memberSearch.oninput = renderRoster;
clearSearch.onclick = () => {
  memberSearch.value = '';
  memberSearch.focus();
  renderRoster();
};
// 右侧成员:按身份分组,在线优先(Discord 式)
function renderRoster() {
  if (deferPanels()) return;
  const list = members();
  let online = 0;
  for (const member of list) if (member.online) online++;
  // 人数(在线 / 总数、各分组人数)默认只给 MA 及以上看;社区设了人数统计可见范围时按它(设成 VP 或 OW 时 MA 也看不到)
  const showCount = canSeeTotal(state.member, state.guild);
  const count = $('#member-count');
  count.hidden = !showCount;
  setText(count, showCount ? `${online}/${list.length}` : '');
  const countTip = showCount ? tr('app.roster.count', { online, total: list.length }) : '';
  if (count.dataset.tip !== countTip) count.dataset.tip = countTip;
  const panel = $('#members');
  if (panel.hidden || !panel.getClientRects().length || getComputedStyle(panel).visibility === 'hidden') return;
  const query = memberSearch.value.trim().toLowerCase();
  clearSearch.hidden = !memberSearch.value;
  const groups = new Map([...Object.keys(roles), 'offline'].map(role => [role, []]));
  for (const member of list) {
    if (query && !member.name.toLowerCase().includes(query) && !fullName(member).toLowerCase().includes(query)) continue;
    groups.get(member.online ? member.role : 'offline').push(member);
  }
  const rows = [];
  for (const [group, matches] of groups) {
    if (!matches.length) continue;
    const label = group === 'offline' ? tr('app.status.offline') : roleLabel(group);
    rows.push({ key: `group:${group}`, html: `<div class="role-group">${label}${showCount ? ` — ${matches.length}` : ''}</div>` });
    for (const member of matches) {
      const canEdit = canManageMemberRow(member);
      // 社区开了「成员列表不显示他人所在频道」时,他人只显示说话态或在线 / 离线;频道树与同频道语音仍按 member.room
      const room = state.guild?.hideMemberRoom && member.id !== state.member?.id ? '' : roomName(member.room);
      const sub = talkLabel(member) || room || (member.online ? tr('app.status.online') : tr('app.status.offline'));
      const contents = `${avatar(member)}<span class="member-name"><strong class="truncate" title="${esc(fullName(member))}">${nameHtml(member, 'truncate', true, true)}${activeDot(member)}</strong><small>${levelHtml(member)}<span class="truncate">${esc(sub)}</span></small></span>${tempTag(member)}${recordMark(member)}${mutedMark(member)}${groupBadge(member)}${roleIcon(member)}`;
      const cls = `member-row ${member.online ? '' : 'offline'}${selectedMembers.has(member.id) ? ' bulk-selected' : ''}`;
      const drag = canDragMember(member) ? ' draggable="true"' : '';
      const html = canEdit ? `<button class="${cls}" type="button" data-member="${member.id}"${drag} aria-haspopup="menu" title="${tr('app.member.manageHint')}" aria-label="${trh('app.roster.manage', { name: member.name })}">${contents}</button>` : `<button class="${cls}" type="button" data-member="${member.id}"${drag}>${contents}</button>`;
      rows.push({ key: `member:${member.id}`, html });
    }
  }
  if (query && !rows.length) rows.push({ key: 'empty', html: `<p class="empty">${tr('app.roster.noMatches')}</p>` });
  patchRows($('#members'), rows);
}

// 日志仅保留当前 Tab 的记录。切视角先清空，再把请求期间收到的实时条目并入服务端分页。
let rosterLogRun = 0;
let rosterFeed = null;
const rosterLogLimit = 200;

function renderRosterLogs() {
  if (!rosterFeed) return;
  const { scope, roomId, items, more, loading, error } = rosterFeed;
  const bar = $('#roster-logs-scope');
  const scopeText = scope === 'all' ? tr('ui.allChannels') : scope === 'room' ? tr('app.roster.thisChannel', { room: roomName(roomId) }) : '';
  setText(bar, scopeText);
  bar.hidden = !scopeText;
  const list = $('#roster-logs');
  const today = new Date().toDateString();
  rosterFeed.day = today;
  const pad = value => String(value).padStart(2, '0');
  const rows = (scope && scope !== 'none' ? items : []).map(item => {
    const date = new Date(item.at);
    const day = date.toDateString() === today ? '' : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} `;
    const time = `${day}${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    let text;
    if (item.kind === 'voice') {
      const action = tr(item.action === 'move' ? 'app.voiceLog.from' : `app.voiceLog.${item.action}`, { from: item.fromRoomName, room: item.roomName });
      text = `${item.userName} · ${action}`;
    } else {
      const { action, detail } = formatModLog(item);
      text = [item.actorName, action, item.targetName].filter(Boolean).join(' ') + (detail ? ` · ${detail}` : '');
    }
    return { key: item.id, html: `<div class="rl-row"><time class="rl-time" datetime="${date.toISOString()}">${time}</time><span>${esc(text)}</span></div>` };
  });
  if (!rows.length && (scope || error)) {
    const message = error || tr(scope === 'none' ? 'app.roster.joinForLogs' : 'app.roster.noLogs');
    rows.push({ key: 'empty', html: `<p class="empty">${esc(message)}</p>` });
  }
  const atTop = list.scrollTop === 0;
  patchRows(list, rows);
  if (atTop) list.scrollTop = 0;
  const button = $('#roster-logs-more');
  button.hidden = !more;
  button.disabled = loading;
}

async function loadRosterLogs(older = false) {
  const run = ++rosterLogRun;
  // 与服务端 rosterLogScope 一致，挂断回执前不能再查询旧房间。
  if (leavingVoice && !state.superAdmin && !isGlobal(state.member?.role)) {
    rosterFeed = { scope: 'none', items: [], more: false, loading: false };
    return renderRosterLogs();
  }
  if (!older) {
    rosterFeed = { items: [], more: false };
    $('#roster-logs').scrollTop = 0;
  }
  const feed = rosterFeed;
  const previous = feed.items;
  const last = older && previous.at(-1);
  feed.loading = Boolean(state.member);
  renderRosterLogs();
  if (!state.member) return;
  try {
    const query = last ? `?before=${encodeURIComponent(`${last.at}:${last.id}`)}` : '';
    const result = await api(`/api/roster-logs${query}`);
    if (run !== rosterLogRun) return;
    if (older && (feed.scope !== result.scope || feed.roomId !== result.roomId)) return loadRosterLogs();
    const merged = new Map([...previous, ...feed.items, ...result.items].map(item => [item.id, item]));
    const sorted = [...merged.values()].sort((a, b) => messageOrder(b, a));
    // 主动向前翻页时保留较旧端，实时更新时保留最新端；截断的旧记录仍可按游标继续取。
    feed.items = result.scope === 'none' ? [] : older ? sorted.slice(-rosterLogLimit) : sorted.slice(0, rosterLogLimit);
    feed.more = result.scope !== 'none' && (result.more || (!older && (feed.more || sorted.length > rosterLogLimit)));
    feed.scope = result.scope;
    feed.roomId = result.roomId;
    feed.error = '';
  } catch (error) {
    if (run !== rosterLogRun) return;
    feed.error = error.message;
    notify(error.message);
  } finally {
    if (run === rosterLogRun) {
      feed.loading = false;
      renderRosterLogs();
    }
  }
}

function selectRosterTab(tab) {
  const logs = tab.dataset.rosterTab === 'logs';
  if (logs === Boolean(rosterFeed)) return;
  for (const button of document.querySelectorAll('[data-roster-tab]')) {
    button.setAttribute('aria-selected', String(button === tab));
    button.tabIndex = button === tab ? 0 : -1;
  }
  for (const node of document.querySelectorAll('#members, .roster-search, .roster-tip, .roster .legend')) node.hidden = logs;
  $('#roster-logs-panel').hidden = !logs;
  if (logs) loadRosterLogs();
  else {
    ++rosterLogRun;
    rosterFeed = null;
    renderRoster();
    $('#roster-logs').replaceChildren();
    $('#roster-logs-scope').textContent = '';
  }
}
const rosterTabs = $('.roster-tabs');
rosterTabs.onclick = event => {
  const tab = event.target.closest('[data-roster-tab]');
  if (tab) selectRosterTab(tab);
};
rosterTabs.onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const [members, logs] = rosterTabs.querySelectorAll('button');
  const tab = event.key === 'Home' ? members : event.key === 'End' || event.target === members ? logs : members;
  tab.focus();
  selectRosterTab(tab);
};
$('#roster-logs-more').onclick = () => loadRosterLogs(true);

// 语音受阻的轻提示:每进一次语音频道最多自动弹一次(记着弹过的频道,离开语音后清空)
let blockedNoticeRoom = null;
// 上次报给 Android 原生的语音状态(见 renderVoice 末尾)
let mobileVoice = '';
// 上次报给服务端的闭麦 / 闭听(语音频道|闭麦|闭听,见 renderVoice 末尾);离开语音或断线时清空
let reportedVoiceState = '';
let sendingVoiceState = false;
let voiceStateFailed = false;
let voiceRetryTimer;
let voiceRetryDelay = 1000;

function resetVoiceRetry() {
  clearTimeout(voiceRetryTimer);
  voiceRetryTimer = undefined;
  voiceRetryDelay = 1000;
}

// An older POST can reach the server after a newer one, even after a timeout.
function reconcileVoiceState() {
  if (sendingVoiceState) return;
  const remote = state.voice?.deafened;
  const mismatch = typeof remote === 'boolean' && remote !== voice.deafened;
  const pending = voiceStateFailed || mismatch;
  if (!reportedVoiceState || !connected || !pending) {
    resetVoiceRetry();
    return;
  }
  if (voiceRetryTimer !== undefined) return;
  voiceRetryTimer = setTimeout(() => {
    voiceRetryTimer = undefined;
    if (connected && reportedVoiceState && voicePosition(state)) sendVoiceState();
  }, voiceRetryDelay);
  voiceRetryDelay = Math.min(voiceRetryDelay * 2, 30000);
}

async function sendVoiceState() {
  if (sendingVoiceState || !reportedVoiceState) return;
  sendingVoiceState = true;
  const key = reportedVoiceState;
  try {
    await api('/api/voice-state', { selfMuted: !voice.micActive, deafened: voice.deafened }, { signal: AbortSignal.timeout(5000) });
    voiceStateFailed = false;
  } catch (error) {
    console.warn('Voice state update failed', error);
    voiceStateFailed = key === reportedVoiceState;
  } finally {
    sendingVoiceState = false;
    if (key !== reportedVoiceState) sendVoiceState();
    else reconcileVoiceState();
  }
}

function syncVoiceState() {
  const position = connected && voicePosition(state);
  const key = position ? JSON.stringify([state.account?.id, position, !voice.micActive, voice.deafened]) : '';
  if (key === reportedVoiceState) {
    reconcileVoiceState();
    return false;
  }
  reportedVoiceState = key;
  voiceStateFailed = false;
  resetVoiceRetry();
  sendVoiceState();
  return true;
}
// 网络详情与信号格共用语音引擎已有的采样。
const netPop = $('#voice-net-pop');
$('#net-compat').onchange = event => voice.setNetworkCompatibility(event.target.checked);
function closeNet() {
  netPop.hidden = true;
  $('[data-action="voice-net"]')?.setAttribute('aria-expanded', 'false');
}
function connectionStatus(info) {
  if (!connected) return 'app.status.reconnecting';
  if (voice.voiceBlocked) return 'app.voice.stateBlocked';
  if (info?.stalled) return 'app.net.degraded';
  if (!info?.connected && (state.sfu || info?.total)) return 'app.net.connecting';
  if (info && (info.connected < info.total || info.loss > 0.03 || info.jitter > 40 || info.rtt > 200)) return 'app.net.degraded';
  return 'app.net.connected';
}

function networkHint(info, status) {
  if (!connected || voice.compatUnavailable) return '';
  if (info?.receiveOnlyStall) return 'app.net.receiveHint';
  const failed = !info?.connected && voice.iceFailures >= 2;
  if (voice.networkCompatibility && (info?.stalled || failed || voice.voiceBlocked)) return 'app.net.compatHint';
  if (info?.stalled || failed) return 'app.net.udpHint';
  if (voice.voiceBlocked) return 'app.voice.blockedTip';
  return status === 'app.net.degraded' ? 'app.net.degradedHint' : '';
}

// Only fixed labels, state flags and numeric measurements may reach the clipboard.
function diagnosticRows() {
  const info = voice.connectionSummary();
  const status = connectionStatus(info);
  const value = (n, unit) => Number.isFinite(n) ? `${unit === 'kbps' ? n.toFixed(1) : n} ${unit}` : '–';
  const self = state.member;
  const room = roomOf(self);
  const allowed = away() ? state.voice.canTalk : room && guestCanTalk(self, room) && canSpeakIn(self, room, rooms()) && !isMutedIn(self, room, rooms());
  const mic = !voice.micActive ? 'app.voice.stateMuted' : voice.mic?.enabled ? 'app.voice.stateLive' : 'app.voice.stateReady';
  const direct = info?.protocol === 'tcp' ? 'TCP' : info?.protocol === 'udp' ? 'UDP' : '';
  const path = info?.relay ? tr('app.probe.relay') : direct ? tr('app.voice.direct') + ' (' + direct + ')' : '–';
  const connection = [
    [state.sfu ? 'app.net.sfu' : 'app.net.mesh', `${info?.connected ?? 0}/${info?.total ?? 0}`],
    ['app.net.path', path],
    ['app.net.rtt', value(info?.rtt, 'ms')],
    ['app.net.jitter', value(info?.jitter, 'ms')],
    ['app.net.loss', info?.loss == null ? '–' : `${(info.loss * 100).toFixed(1)}%`],
    ['app.net.receive', value(info?.inKbps, 'kbps')],
    ['app.net.send', value(info?.outKbps, 'kbps')],
  ];
  const audio = [
    ['app.net.state', (voice.deafened ? tr('app.voice.stateDeafened') + ' · ' : '') + tr(mic)],
    ['app.net.permission', tr(allowed ? 'app.net.allowed' : 'app.voice.stateBlocked')],
  ];
  return { status, connection, audio, hint: networkHint(info, status) };
}

let netDevices = [];
async function refreshNetDevices() {
  if (netPop.hidden) return;
  netDevices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
  renderNet();
}
navigator.mediaDevices?.addEventListener?.('devicechange', refreshNetDevices);
netPop.onclick = event => {
  const action = event.target.closest('[data-net]')?.dataset.net;
  if (action === 'retry') {
    if (connected) voice.retryConnection();
    else connectEvents(true);
  }
  if (action === 'settings') {
    closeNet();
    openUserSettings('audio');
  }
  if (action === 'copy') {
    const { status, connection, audio } = diagnosticRows();
    copyText([tr(status), ...[...connection, ...audio].map(([key, text]) => tr(key) + ' · ' + text)].join('\n'), tr('app.chat.copied'));
  }
};
function renderNet() {
  if (netPop.hidden) return;
  const button = $('[data-action="voice-net"]');
  if (!button) return closeNet();
  const { status, connection, audio, hint } = diagnosticRows();
  const label = (kind, id) => netDevices.find(device => device.kind === kind && device.deviceId === (id || 'default'))?.label || tr('app.voice.defaultDevice');
  const devices = [
    ['ui.audioIn', voice.raw?.label || label('audioinput', settings.audioIn)],
    ['ui.audioOut', label('audiooutput', voice.outputId)],
  ];
  const rows = entries => entries.map(([key, text]) => `<dt>${trh(key)}</dt><dd>${esc(text)}</dd>`).join('');
  setText($('#net-status'), tr(status));
  $('#net-status').dataset.status = status;
  setHtml($('#net-stats'), rows(connection));
  setHtml($('#net-audio'), rows([...devices, ...audio]));
  $('#net-compat').checked = voice.networkCompatibility;
  const note = voice.compatUnavailable ? 'app.net.compatUnavailable' : voice.autoCompat ? 'app.net.autoCompat' : '';
  $('#net-compat-note').hidden = !note;
  setText($('#net-compat-note'), note ? tr(note) : '');
  $('#net-hint').hidden = !hint;
  setText($('#net-hint'), hint ? tr(hint) : '');
  $('#net-level').value = Math.min(1, (voice.micLevel || 0) * 20);
  button.setAttribute('aria-expanded', 'true');
  const rect = button.getBoundingClientRect();
  netPop.style.left = `${Math.max(8, Math.min(rect.right - netPop.offsetWidth, innerWidth - netPop.offsetWidth - 8))}px`;
  netPop.style.top = `${Math.max(8, Math.min(rect.top, innerHeight) - netPop.offsetHeight - 8)}px`;
}
window.addEventListener('resize', renderNet);
document.addEventListener('pointerdown', event => {
  if (!netPop.hidden && !event.target.closest('#voice-net-pop, [data-action="voice-net"]')) closeNet();
});
const speakerMemory = new Map();
let speakerPosition, speakerTimer;
function recentSpeakers(list, now) {
  const visible = new Set(list.map(member => member.id));
  for (const member of list) {
    if (member.talking) speakerMemory.set(member.id, { member, until: Infinity });
    else {
      const previous = speakerMemory.get(member.id);
      if (previous?.until === Infinity) previous.until = now + 600;
    }
  }
  for (const [id, entry] of speakerMemory) {
    if (!visible.has(id) || entry.until <= now) speakerMemory.delete(id);
  }
  return [...speakerMemory.values()].sort((a, b) => compareSpeakers(a.member, b.member));
}

function renderSpeakers() {
  const strip = $('#speaking-strip');
  const position = voicePosition(state);
  clearTimeout(speakerTimer);
  strip.hidden = !position || isMobile();
  if (strip.hidden || position !== speakerPosition) speakerMemory.clear();
  speakerPosition = position;
  if (strip.hidden) return;
  const now = performance.now();
  const self = state.member;
  const list = away() ? [] : members().filter(m => m.talking
    ? m.id === self?.id || canHear(m, self, rooms())
    : m.room && speakerMemory.has(m.id));
  const recent = recentSpeakers(list, now);
  const until = Math.min(...recent.map(entry => entry.until));
  if (Number.isFinite(until)) speakerTimer = setTimeout(renderSpeakers, Math.ceil(until - now));
  const ducking = $('#ducking-indicator');
  ducking.hidden = !voice.ducked;
  if (voice.ducked) setText(ducking, tr(strip.clientWidth < 610 ? 'app.voice.duckedShort' : 'app.voice.ducked'));
  const box = $('#speaking-list');
  const limit = Math.max(1, Math.floor((box.clientWidth - 44) / 104));
  const html = recent.slice(0, limit).map(({ member, until }) =>
    `<span class="speaker-pill truncate${speakerRank(member) === 0 ? ' commander' : ''}${Number.isFinite(until) ? ' fading' : ''}" title="${esc(fullName(member))}">${esc(member.name)}</span>`).join('');
  const more = recent.length - limit;
  setHtml(box, html + (more > 0 ? `<span class="speaker-more">${canSeeCounts(self, state.guild) ? '+' + more : '…'}</span>` : ''));
}
$('#ducking-indicator').onclick = () => openUserSettings('audio');
new ResizeObserver(renderSpeakers).observe($('#speaking-list'));

// 语音相关:左下个人面板 + 频道舞台 + 底部按住说话栏
function renderVoice() {
  renderConnection();
  const selectedRoom = rooms().find(room => room.id === selected) || rooms()[0];
  const self = state.member;
  const joined = self?.room === selectedRoom.id;
  const targets = self ? shoutTargets(self) : [];
  const canSpeak = !self || canSpeakIn(self, selectedRoom, rooms());
  // 软闭麦(设备还开着)也算关麦
  const micReady = voice.micActive;
  // 跨社区浏览:语音在别的社区,状态栏按 state.voice 显示(那边的发言权由服务端算好的 canTalk 给出;开着的麦克风总能关掉)
  const awayVoice = away() ? state.voice : null;
  const voiceRoom = awayVoice ? awayVoice.roomId : self?.room;
  // 游客只有在接待频道才能开麦
  const micAllowed = awayVoice ? awayVoice.canTalk || micReady : self && guestCanTalk(self, roomOf(self)) && !self.muted;
  const listeners = voice.connectedCount();
  const incoming = self ? members().filter(member => canHear(member, self, rooms()) && member.talking !== 'current') : [];

  // 频道舞台
  const occupants = members().filter(member => member.room === selectedRoom.id);
  const currentRoom = awayVoice ? trh('app.voice.currentRoom', { room: `${awayVoice.guildName} \xB7 ${awayVoice.roomName}` }) : self?.room ? trh('app.voice.currentRoom', { room: roomName(self.room) }) : tr('app.voice.disconnected');
  const joinHint = currentRoom + (occupants.length && canSeeCounts(self, state.guild) ? trh('app.voice.occupants', { count: occupants.length }) : '');
  // 频道里的人只在左侧频道树列出(参考 YY,人多时不挤占公屏):桌面端舞台只放麦序面板与进入频道条;手机端没有常驻频道树,仍是单行横滑的成员条
  const stageRows = !isMobile() ? [] : occupants.map(member => ({ key: `tile:${member.id}`, html: `<button type="button" class="tile${selectedMembers.has(member.id) ? ' bulk-selected' : ''}" data-member="${member.id}" title="${esc(fullName(member))}"${canDragMember(member) ? ' draggable="true"' : ''}>${avatar(member)}${voiceStateMark(member)}${nameHtml(member, 'who truncate', true, true)}${mutedMark(member, selectedRoom)}</button>` }));
  const queue = renderQueue(selectedRoom, joined);
  if (queue) {
    const tiles = stageRows.splice(0);
    if (tiles.length) stageRows.push({ key: 'occupants', html: '<div class="queue-occupants"></div>', children: tiles });
    stageRows.unshift({ key: 'queue:' + selectedRoom.id, html: queue, preserveScroll: '.queue-list' });
  }
  // 等位期间用常驻提示替代无法使用的语音入口,不遮挡草稿。
  if (waitingForSeat) {
    stageRows.length = 0;
    stageRows.push({ key: 'full', html: `<div role="status"><span class="stage-empty">${tr('app.status.full')}</span></div>` });
  } else if (!joined) {
    const label = voiceRoom ? tr('app.voice.switch') : manualJoin && connected ? trh('app.room.join', { room: selectedRoom.name }) : tr('app.voice.join');
    stageRows.push({ key: 'join', html: `<div class="stage-empty"${manualJoin ? ' style="flex-basis:100%"' : ''}><span class="grow truncate" title="${joinHint}">${joinHint}</span><button class="button primary truncate" style="max-width:100%" type="button" data-action="connect" title="${label}">${label}</button></div>` });
  }
  const stage = $('#stage');
  patchRows(stage, stageRows);
  stage.toggleAttribute('hidden', !stageRows.length);
  renderProfileVoice();
  renderSpeakers();

  // 底部状态栏(参照 YY):左侧是我的语音控制与当前说话状态,右侧是喊话与连接
  const myRoom = roomOf(self);
  const ptt = settings.mode !== 'vad';
  const tapTalk = coarse && ptt;
  const modeLabel = tapTalk ? tr('app.voice.tapTalk') : ptt ? trh('app.voice.keyButton', { key: keyName(settings.keys.current) }) : tr('app.voice.vad');
  const myTalking = awayVoice ? awayVoice.talking : self?.talking;
  const speaking = Boolean(myTalking && !voice.suppressed);
  const blocked = Boolean(myRoom && !canSpeakIn(self, myRoom, rooms()));
  // 正在开麦(等授权与降噪加载)时状态栏先说「正在开启」,不说「已关闭」
  const micOffLine = tr(voice.micOpening ? 'app.voice.micOpening' : 'app.voice.micOff');
  const [kind, line] = !self ? ['', ''] : !voiceRoom ? ['', tr('app.voice.joinHint')]
    : voice.transmissionBlocked ? ['', tr('app.voice.stateDeafened')]
    : speaking ? ['talking', tr('app.voice.speakingTo', { target: myTalking === 'all' ? tr('app.voice.everyone') : awayVoice ? awayVoice.roomName : targetName(myTalking === 'current' ? self.room : myTalking) })]
      : awayVoice ? (!awayVoice.canTalk ? ['blocked', tr('app.voice.cannotSpeak')] : !micReady ? ['', micOffLine]
        : tapTalk ? ['', tr('app.voice.holdTap')] : ptt ? ['', tr('app.voice.holdKey', { key: keyName(settings.keys.current) })] : ['talking', tr('app.voice.vadActive')])
      : incoming.length ? ['', tr('app.voice.incoming', { names: incoming.map(speaker => speaker.name).join(tr('app.list.separator')) })]
        : isMutedIn(self, myRoom, rooms()) ? ['blocked', tr('app.voice.muted')]
          : !guestCanTalk(self, myRoom) ? ['blocked', self.temp ? tr('app.temp.listenOnly') : tr('app.voice.guestOnly')]
          : blocked && myRoom.mode === 'chair' ? ['blocked', tr('app.voice.moderated')]
            : blocked && myRoom.mode === 'queue' ? ['blocked', tr('app.voice.waitTurn')]
              : blocked ? ['blocked', tr('app.voice.cannotSpeak')]
                : !micReady ? ['', micOffLine]
                  : tapTalk ? ['', tr('app.voice.holdTap')] : ptt ? ['', tr('app.voice.holdKey', { key: keyName(settings.keys.current) })] : ['talking', tr('app.voice.vadActive')];
  const micTip = tr(micReady ? 'app.voice.disableMic' : 'app.voice.enableMic');
  const deafenTip = trh(voice.deafened ? 'app.voice.undeafen' : voice.deafenKeepsMic ? 'app.voice.deafen' : 'app.voice.fullDeafen');
  const restricted = awayVoice ? !awayVoice.canTalk : myRoom && (blocked || !guestCanTalk(self, myRoom) || isMutedIn(self, myRoom, rooms()));
  const statusKey = voice.transmissionBlocked ? 'stateDeafened'
    : micReady && (speaking || voice.pressing) ? 'stateLive'
    : restricted || voice.voiceBlocked ? 'stateBlocked'
    : micReady ? 'stateReady' : 'stateMuted';
  const outputOnly = voice.deafened && !voice.transmissionBlocked;
  const badge = `<strong class="mode-tag voice-state ${statusKey}${outputOnly && micReady ? ' urgent' : ''}" role="status">${outputOnly ? trh('app.voice.stateDeafened') + ' · ' : ''}${trh('app.voice.' + statusKey)}</strong>`;
  // 逐项按键值更新,不整块重画:耳机、麦克风右侧的音量滑块在拖动途中不会被重建
  const part = (key, html) => ({ key, html });
  const volume = name => part(`vol:${name}`, `<label class="sb-vol"><input class="bar-slider" type="range" min="0" max="${volumeMax[name]}" step="5" data-setting="${name}" aria-label="${tr(volumeLabel[name])}"></label>`);
  const identity = self ? [
    part('avatar', `<button class="sb-avatar" type="button" data-member="${self.id}" title="${esc(self.name)} · ${roleLabel(self.role)}">${avatar(self)}</button>`),
    part('deafen', `<button class="panel-btn ${voice.deafened ? 'off' : ''}" type="button" data-action="deafen" aria-pressed="${voice.deafened}" ${voiceRoom ? '' : 'disabled'} title="${deafenTip}" aria-label="${deafenTip}">${icon(voice.deafened ? 'head-off' : 'head')}</button>`),
    volume('outputVolume'),
    // 麦克风按钮里的实时音量条只在手机的语音条上显示(桌面端改成右侧的音量滑块)
    part('mic', `<button class="mic-btn ${micReady ? '' : 'off'} ${voice.micOpening ? 'opening' : ''} ${speaking && held?.mode === 'current' ? 'talking' : ''}" type="button" data-action="mic" aria-pressed="${micReady}" ${voiceRoom && !voice.transmissionBlocked && (micReady || micAllowed) ? '' : 'disabled'}${voice.micOpening ? ' aria-busy="true"' : ''} title="${micTip}" aria-label="${micReady ? tr('app.voice.micOn') : tr('app.voice.enableMic')}">${icon(micReady ? 'mic' : 'mic-off')}<span class="mic-meter"><i id="mic-level"></i></span></button>`),
    volume('micGain'),
    // 频道录音(对齐 YY):本端能存盘、在语音里且本社区录音策略允许(跨社区浏览按语音所在社区算好的 canRecord)才显示;录制中高亮并显示计时(文字由 fillMicTime 每秒填,不重建按钮)
    ...(canSaveRecording && voiceRoom && (voice.recording || (awayVoice ? awayVoice.canRecord : canRecordVoice(self, state.guild, groupDefs()))) ? [part('record', `<button class="panel-btn record${voice.recording ? ' on' : ''}" type="button" data-action="record" aria-pressed="${voice.recording}" title="${tr(voice.recording ? 'app.record.stop' : 'app.record.start')}" aria-label="${tr(voice.recording ? 'app.record.stop' : 'app.record.start')}">${icon('record')}<span class="label">${tr('app.record.label')}</span>${voice.recording ? `<span class="rec-time" data-rec-since="${voice.recordingStartedAt}"></span>` : ''}</button>`)] : []),
    part('talk', tapTalk ? `<button class="talk-button tap-talk ${speaking && held?.mode === 'current' ? 'active' : ''}" type="button" data-talk="current" ${voiceRoom && !voice.transmissionBlocked && micAllowed ? '' : 'disabled'} title="${tr('app.voice.tapTalkTip')}"><span class="label">${modeLabel}</span></button>`
      : `<button class="tool drop talk-mode" type="button" data-action="talk-mode" aria-haspopup="menu" title="${tr('app.voice.mode')} · ${modeLabel}"><span class="truncate">${modeLabel}</span></button>`),
    ...(canPriority(self, myRoom, groupDefs(), rooms()) ? [part('priority', `<button class="panel-btn priority" type="button" data-action="priority" aria-pressed="${Boolean(self.priority)}" title="${tr(self.priority ? 'app.voice.priorityOff' : 'app.voice.priorityOn')}" aria-label="${tr('app.voice.priority')}">${icon('star')}<span class="label">${tr('app.voice.priority')}</span></button>`)] : []),
    part('settings', `<button class="panel-btn" type="button" data-action="settings" title="${tr('ui.userSettings')}" aria-label="${tr('ui.userSettings')}">${icon('gear')}</button>`),
    part('sep', '<span class="sb-sep"></span>'),
    part('status', '<span class="sb-status"></span>'),
  ] : [
    part('visitor', `<span class="avatar visitor">${tr('app.visitor.initial')}</span>`),
    part('preview', `<span class="sb-status">${trh('app.visitor.preview')}</span>`),
  ];
  patchRows($('#identity'), identity);
  syncVolumeSliders();
  // 个人设置里的试麦按钮跟着 voice.micTesting 走(开始、停止都经 voice.update 重画到这里)
  $('#mic-test-toggle').textContent = tr(voice.micTesting ? 'ui.micTestStop' : 'ui.micTest');
  $('#mic-test-toggle').setAttribute('aria-pressed', voice.micTesting);
  if (self) {
    const status = $('#identity .sb-status');
    status.classList.toggle('blocked', kind === 'blocked');
    status.classList.toggle('talking', kind === 'talking');
    status.classList.toggle('shouting', speaking && (awayVoice ? awayVoice.talking !== 'current' || awayVoice.priority : isPrioritySpeaker(self, myRoom, groupDefs(), rooms())));
    setTip(status, line);
    setHtml(status, `${icon(kind === 'blocked' ? 'mic-off' : kind === 'talking' ? 'mic' : 'speaker')}<span class="truncate">${esc(line)}</span>`);
  }
  const linkTip = state.sfu ? tr(listeners ? 'app.voice.sfuConnected' : 'app.voice.sfuConnecting') : trh('app.voice.connections', { count: listeners });
  const netState = connectionStatus(voiceRoom && voice.connectionSummary());
  const netLabel = trh(netState);
  const warning = voice.voiceBlocked || netState === 'app.net.degraded';
  if (!voiceRoom) blockedNoticeRoom = null;
  else if (voice.voiceBlocked && blockedNoticeRoom !== voiceRoom) {
    blockedNoticeRoom = voiceRoom;
    notify(tr('app.voice.blockedTip'));
  }
  // 语音走的是转发服务还是点对点直连(排查问题时一眼能看出来)
  const modeTag = `<span class="mode-tag voice-mode" title="${state.sfu ? linkTip : trh('app.voice.p2pTip', { count: listeners })}">${tr(state.sfu ? 'app.voice.modeSfu' : 'app.voice.modeP2p')}</span>`;
  // 我正在旁听别的频道:一颗胶囊,点一下全部停止
  // 跨社区浏览时旁听的频道在别的社区,这里没有它们的名字,提示里只给数量
  const listening = (awayVoice ? awayVoice.listening : self?.listening) || [];
  const listenTip = awayVoice ? trh('app.listen.pill', { count: listening.length }) : trh('app.listen.pillTip', { rooms: listening.map(roomName).join(tr('app.list.separator')) });
  const listenPill = state.sfu && listening.length ? `<button class="chip listen-pill" type="button" data-action="listen-stop" title="${listenTip}">${icon('head')}<span>${trh('app.listen.pill', { count: listening.length })}</span></button>` : '';
  // 跨社区浏览:显示「社区名 · 频道名」,点一下回到语音所在的社区并选中那个频道
  const awayLabel = awayVoice && `${awayVoice.guildName} · ${awayVoice.roomName}`;
  const roomLabel = awayVoice ? `<button class="sb-room sb-home" type="button" data-action="voice-home" title="${trh('app.guilds.voiceHome', { name: awayLabel })} \xB7 ${linkTip}"><span class="truncate">${esc(awayLabel)}</span></button>`
    : self?.room ? `<span class="sb-room" title="${esc(roomName(self.room))} · ${linkTip}"><span class="truncate">${esc(roomName(self.room))}</span></span>` : '';
  const network = `<button type="button" data-action="voice-net" aria-controls="voice-net-pop" aria-label="${trh('app.net.details')}" aria-expanded="false"></button>`;
  const link = $('#voice-link');
  if (!voiceRoom) patchRows(link, []);
  else {
    patchRows(link, [
      { key: 'state', html: badge },
      { key: 'room', html: roomLabel },
      { key: 'network', html: `<span class="sb-net">${network}</span>` },
      ...(listenPill ? [{ key: 'listen', html: listenPill }] : []),
      { key: 'leave', html: `<button class="panel-btn hang" type="button" data-action="leave" title="${tr('app.voice.leave')}" aria-label="${tr('app.voice.leave')}">${icon('hangup')}</button>` },
    ]);
    const trigger = $('[data-action="voice-net"]');
    const quality = netState === 'app.net.connected' && state.sfu ? qualityBadge(self.id) : '';
    setHtml(trigger, `${modeTag}<span class="sb-quality${warning ? ' mode-tag voice-blocked' : ''}">${quality || netLabel}</span>`);
    setTip(trigger, tr('app.net.details') + ' · ' + tr(netState));
  }
  renderNet();

  // 按住说话栏
  syncTarget(self && state.guild?.id, targets);
  // 喊话 / 广播只看人在不在语音里,与正在看哪个频道无关(指挥常常一边翻别的频道一边喊话)
  const off = enabled => (!enabled || (self && !self.room) ? 'disabled' : '');
  const active = mode => (held?.mode === mode && speaking ? 'active' : '');
  const commandOk = !voice.transmissionBlocked && micAllowed !== false;
  // 喊话区:MA 及以上与持「跨频道喊话」能力的有定向喊话与全员广播;CA 管辖的顶级频道下有二级频道时,只有向这一支喊话
  const broadcast = Boolean(self && canShoutTo(self, 'all', rooms(), groupDefs()));
  // 跨社区浏览时收起喊话区:目标列表是正在看的社区的频道,对着它喊会喊到语音所在社区去
  const shout = !awayVoice && (broadcast || targets.length > 0);
  $('#voice-card').toggleAttribute('hidden', !shout);
  const targetLabel = target ? targetName(target) : tr('app.voice.selectTarget');
  const shortcut = coarse ? '' : keyName(settings.keys.direct) + ' → ';
  setHtml($('#voice-card'), shout ? `<div class="talk-group"><button class="talk-button ${active('direct')}" type="button" data-talk="direct" ${off(commandOk)} title="${tr('app.voice.holdShout')}"><span class="label">${tr('app.voice.shout')}</span><span class="compact-label">${tr('app.voice.shoutShort')}</span></button><button class="tool drop target${/^(branch|group):/.test(target) ? ' branch' : ''}" type="button" data-action="target" aria-haspopup="menu" title="${esc(targetLabel)}" aria-label="${trh('app.voice.shoutTarget')} · ${esc(targetLabel)}"><span class="truncate">${esc(shortcut + targetLabel)}</span></button></div>
    ${broadcast ? `<button class="talk-button ${active('all')}" type="button" data-talk="all" ${off(commandOk)} title="${trh('app.voice.holdBroadcast')}"><span class="label">${trh('app.voice.broadcast')}</span><span class="compact-label">${tr('app.voice.broadcastShort')}</span><kbd>${keyName(settings.keys.all)}</kbd></button>` : ''}` : '');
  // Android App 的原生桥接(普通浏览器与桌面端没有 window.RallyVoxMobile):进 / 换频道、开关麦、离开语音时把语音状态告诉原生(前台保活与通知栏),没变化不重复报
  const mobileReport = voiceRoom ? [true, awayVoice ? awayVoice.guildName : state.guild.name, awayVoice ? awayVoice.roomName : roomName(self.room), !micReady] : [false, '', '', true];
  if (JSON.stringify(mobileReport) !== mobileVoice) {
    mobileVoice = JSON.stringify(mobileReport);
    window.RallyVoxMobile?.onVoiceState(...mobileReport);
  }
  // 闭麦 / 闭听报给服务端(队友的频道树与舞台显示小标),没变化不重复报;频道树里本人的小标按本机状态当场重画。
  // 跨社区浏览时照样报(服务端记在本人语音所在的在线位置上);刚离开语音时报晚了会回 409,不打扰用户
  if (syncVoiceState()) renderTree();
  renderMobile();
  fillMicTime();
}

// 麦序面板:顺序、倒计时、抢麦/下麦与管理员操作
function renderQueue(room, joined) {
  if (room.mode !== 'queue' || !state.members) return '';
  const self = state.member;
  const queue = room.queue || { list: [] };
  const admin = canManageQueue(self, room, groupDefs(), rooms());
  const mine = queue.list.includes(self.id);
  const byId = new Map(members().map(member => [member.id, member]));
  const names = queue.list.map((id, index) => {
    const member = byId.get(id);
    const timer = index === 0 ? (queue.locked ? `<b class="mic-time locked">${tr('app.queue.paused')}</b>` : `<b class="mic-time" data-ends="${queue.endsAt}"></b>`) : '';
    return `<li class="${index === 0 ? 'head' : ''}" data-member="${id}"><span class="no">${index + 1}</span><span class="truncate" title="${esc(member?.name || '')}">${esc(member?.name || tr('app.member.left'))}</span>${timer}</li>`;
  }).join('');
  const btn = (action, label, extra = '') => `<button class="chip ${extra}" type="button" data-queue="${action}">${label}</button>`;
  const userButtons = joined ? (mine ? btn('leave', tr('app.queue.leave')) : btn('grab', tr('app.queue.grab'), 'primary')) : '';
  const adminButtons = admin ? [btn('next', tr('app.queue.next')), btn('extend', tr('app.queue.extend')), queue.locked ? btn('unlock', tr('app.queue.resume')) : btn('lock', tr('app.queue.pause')), queue.noGrab ? btn('grab-on', tr('app.queue.allow')) : btn('grab-off', tr('app.queue.disallow')), btn('clear', tr('app.queue.clear'), 'danger')].join('') : '';
  return `<div class="queue-panel"><div class="queue-head"><strong>${tr('app.queue.name')}</strong><small>${trh('app.queue.summary', { count: queue.list.length, closed: queue.noGrab ? tr('app.queue.closed') : '', minutes: Math.round((room.micTime || 300) / 60 * 10) / 10 })}</small><span class="grow"></span>${userButtons}</div>
    ${names ? `<ol class="queue-list">${names}</ol>` : `<p class="queue-empty">${tr('app.queue.empty')}</p>`}${adminButtons ? `<div class="queue-admin">${adminButtons}</div>` : ''}</div>`;
}

// 麦序倒计时:每秒刷新;重画之后立刻再填一次,不留空白(行的 HTML 里不带数字,才不会每秒重建麦序面板)
function fillMicTime() {
  if (rosterFeed?.items.length && rosterFeed.day !== new Date().toDateString()) renderRosterLogs();
  for (const node of document.querySelectorAll('[data-ends]')) {
    const left = Math.max(0, Math.round((Number(node.dataset.ends) - Date.now() - clockOffset) / 1000));
    node.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }
  // 录音计时(本机时钟):MM:SS,满 1 小时为 H:MM:SS
  for (const node of document.querySelectorAll('[data-rec-since]')) {
    const passed = Math.max(0, Math.floor((Date.now() - Number(node.dataset.recSince)) / 1000));
    const pad = value => String(value).padStart(2, '0');
    node.textContent = `${passed >= 3600 ? `${Math.floor(passed / 3600)}:` : ''}${pad(Math.floor(passed / 60) % 60)}:${pad(passed % 60)}`;
  }
}
setInterval(fillMicTime, 1000);

let translatedTerm;
// 上次写进 document.title 的标题:只在变了时写(作战通知闪烁标题时不被每次重画打断);重新翻译页面会把 <title> 换回产品名,需重写
let shownTitle;
// 增量事件立即更新状态和语音,同一帧只绘制一次。主动重画会直接消费最新状态。
let deferredPanels = false;
function deferPanels() {
  if (!document.hidden) return false;
  deferredPanels = true;
  return true;
}
let renderFrame;
const dirtyFields = new Set();
function scheduleRender(previous, next) {
  for (const key of Object.keys(next)) {
    if (previous[key] !== next[key]) dirtyFields.add(key);
  }
  if (previous.member?.role !== next.member?.role || previous.member?.groups?.join() !== next.member?.groups?.join()) dirtyFields.add('permissions');
  if (!document.hidden && renderFrame === undefined) renderFrame = requestAnimationFrame(flushRender);
}
function flushRender() {
  if (document.hidden || (!dirtyFields.size && renderFrame === undefined)) return;
  render(new Set(dirtyFields));
}
function render(dirty) {
  if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
  renderFrame = undefined;
  dirtyFields.clear();
  const changed = (...keys) => !dirty || keys.some(key => dirty.has(key));
  const term = termFor(lang, state.guild);
  if (term !== translatedTerm) {
    translatedTerm = term;
    shownTitle = undefined;
    time = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    joinedDate = new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'numeric', day: 'numeric' });
    monthDay = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric' });
    fullDate = new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'short', day: 'numeric' });
    document.documentElement.lang = lang;
    translatePage(document, lang, { term });
    renderLegend();
    renderRosterLogs();
    if ($('#settings-dialog').open) renderSettings();
    if ($('#guild-dialog').open) $('#guild-intro-view').textContent = state.guild.intro || tr('app.guild.noIntro');
  }
  renderDmDot();
  const current = roomFor(selected) || rooms()[0];
  selectRoom(current.id);
  const self = state.member;
  const guildName = $('#guild-name');
  setText(guildName, state.label);
  setTip(guildName, state.label);
  const statusText = self ? (connected ? tr('app.guild.online') : tr(waitingForSeat ? 'app.status.full' : 'app.status.reconnecting')) : tr('app.status.preview');
  setText($('#status'), statusText);
  // 桌面布局下状态只显示成一个小圆点(见 styles.css 的 .has-card),文字放进悬停提示
  setTip($('#status'), statusText);
  $('#status').classList.toggle('online', Boolean(self && connected));
  // 未登录时显示登录窗口(全新空库时换成首次开服向导);已登录但一个社区都没加入时显示零社区引导页(不弹登录窗)
  $('#auth').toggleAttribute('hidden', Boolean(self || state.account || setupOpen()));
  renderSetup();
  renderRegisterEmail();
  renderResetEntry();
  renderBindEmail();
  renderEmailChange();
  renderEmptyGuild();
  // 登录页:点具体社区的链接进来展示目标社区,裸域名访问优先展示站点名称;页面标题未登录时同此,登录后为正在看的社区
  // 从社区专属入口进来(portal)同样展示目标社区的名称与标志
  const authName = (!linkQuery && !portal && state.siteName) || state.guild?.name || tr('product.name');
  setText($('#auth-guild'), authName);
  const authLogo = portal && state.guild?.logo ? `<img src="/files/${esc(state.guild.logo)}" alt="">` : '<i></i><i></i><i></i><i></i>';
  setHtml($('#auth-logo'), authLogo);
  const title = state.account ? (state.member ? state.guild.name : tr('product.name')) : authName;
  if (title !== shownTitle) document.title = shownTitle = title;
  $('#dm-open').toggleAttribute('hidden', !self || Boolean(state.account?.temp));
  $('#chat-form .attach').toggleAttribute('hidden', Boolean(state.account?.temp));
  for (const section of ['account', 'overlay']) $(`#settings-nav [data-section="${section}"]`).hidden = Boolean(state.account?.temp);
  if (changed('invites', 'rooms', 'guild', 'permissions') || ($('#guild-dialog').open && changed('members', 'member'))) renderInvites();
  if (changed('botTokens', 'guild')) renderBotTokens();
  // 旧版无密码账号:提示设置用户名和密码(用 EVE 等外部身份登录的账号不提示,可随时在「账号与安全」补设)
  if (state.account && !state.account.temp && !state.account.hasPassword && !state.account.identities.length && !promptedAccount) {
    promptedAccount = true;
    openUserSettings('account');
  }
  $('#channel-add').toggleAttribute('hidden', !self || !(hasPerm(self, 'manageRooms', groupDefs()) || roles[self.role].scoped));
  const mode = current.mode && current.mode !== 'free' ? modes[current.mode] : null;
  const parent = current.parent ? roomName(current.parent) : tr('app.room.subchannel');
  const subtitle = current.num ? trh('app.room.subtitle', { number: current.num, parent }) : esc(parent);
  const gear = self && canManageRoom(self, current, groupDefs(), rooms()) ? `<button class="ghost-icon" type="button" data-room-settings title="${tr('app.room.settings')}" aria-label="${tr('app.room.settings')}">${icon('gear')}</button>` : '';
  const thumb = current.image ? `<span class="room-thumb"><img src="/files/${esc(current.image)}" alt=""></span>` : icon('speaker');
  const heading = $('#room-heading');
  const inRoom = members().filter(member => member.room === current.id).length;
  const back = `<button class="ghost-icon m-only" type="button" data-tab-go="channels" aria-label="${tr('app.mobile.back')}">${icon('back')}</button>`;
  // 个人清屏:只影响本机视图,能读这个频道的公屏时才有
  const clearLocal = readableRoom(current) ? `<button id="chat-clear-local" class="ghost-icon" type="button" title="${tr('app.chat.clearLocal')}" aria-label="${tr('app.chat.clearLocal')}">${icon('eraser')}</button>` : '';
  const stageToggle = inRoom ? `<button class="ghost-icon m-only stage-toggle" type="button" data-stage-toggle aria-pressed="${!$('.app').classList.contains('stage-off')}" aria-label="${canSeeCounts(self, state.guild) ? trh('app.mobile.occupants', { count: inRoom }) : tr('app.mobile.occupantsToggle')}">${icon('users')}${canSeeCounts(self, state.guild) ? `<span>${inRoom}</span>` : ''}</button>` : '';
  if (setHtml(heading, `${back}${thumb}<strong class="truncate" title="${esc(current.name)}">${esc(current.name)}</strong><span class="crumb truncate" title="${subtitle}">${subtitle}</span>${mode ? `<span class="mode-tag ${current.mode}" title="${tr(mode.hint)}">${tr(mode.name)}</span>` : ''}<span class="spacer"></span>${current.description ? `<span class="desc truncate" title="${esc(current.description)}">${esc(current.description)}</span>` : ''}${stageToggle}${clearLocal}${self ? `<button class="ghost-icon" type="button" data-share title="${tr('app.room.share')}" aria-label="${tr('app.room.share')}">${icon('link')}</button>` : ''}${gear}`)) heading.append(rosterOpen);
  renderListenBar(current);
  renderRecordBar(current);
  renderRoomNotice(current);
  renderGuild();
  renderRail();
  syncDesktopIcon();
  const input = $('#chat-form').elements.text;
  const placeholder = tr('app.chat.input', { room: current.name });
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  // 先渲染公屏并同步已读,频道树就不会闪一下未读数
  const chat = selected !== renderedMessageRoom || changed('messages', 'rooms', 'reads', 'guild', 'permissions');
  if (chat) {
    renderMessages();
    syncReads();
  }
  renderBulk();
  const people = changed('members', 'member', 'rooms', 'guild', 'groups', 'altUserIds', 'superAdmin');
  if (people || chat) renderTree();
  if (people) renderRoster();
  renderVoice();
  renderPip();
  if (changed('bans', 'guild')) renderBans();
  if (changed('logs', 'guild')) renderLogs();
  renderGuildHub();
  if (changed('superAdmin')) renderAdminDialog();
  renderTyping();
  if (changed('alerts', 'webhooks', 'rooms', 'guild', 'groups', 'member') || $('#alerts-dialog').open) renderAlerts();
}

// 监听 / 旁听的透明标识(只在转发模式下有):本频道在听谁、谁在听本频道,频道里的人都看得到
function renderListenBar(room) {
  const bar = $('#room-listen-bar');
  const separator = tr('app.list.separator');
  const sources = state.sfu ? (room.listenFrom || []).map(id => rooms().find(item => item.id === id)) : [];
  const heardBy = state.sfu ? rooms().filter(item => item.listenFrom?.includes(room.id)) : [];
  const monitors = state.sfu ? members().filter(member => member.listening?.includes(room.id)) : [];
  bar.toggleAttribute('hidden', !sources.length && !heardBy.length && !monitors.length);
  const from = sources.length ? `<span class="lb-from">${icon('head')}<span class="truncate">${tr('app.listen.from')}${sources.map(item => `<button class="text-button" type="button" data-listen-goto="${item.id}">${esc(item.name)}</button>`).join(separator)}</span></span>` : '';
  // 被监听的一方:一行短提示,悬停或点一下看具体是哪些频道、哪些管理员
  const names = monitors.map(member => member.name).join(separator);
  const line = [heardBy.length && trh('app.listen.byRooms', { count: heardBy.length }), names && trh('app.listen.byMembers', { names })].filter(Boolean).join(' \xB7 ');
  const detail = [heardBy.length && trh('app.listen.detailRooms', { rooms: heardBy.map(item => item.name).join(separator) }), names && trh('app.listen.detailMembers', { names })].filter(Boolean).join(' \xB7 ');
  setHtml(bar, `${from}${line ? `<button class="text-button lb-by" type="button" data-listen-detail="${detail}" title="${detail}">${icon('waves')}<span class="truncate">${line}</span></button>` : ''}`);
}
$('#room-listen-bar').onclick = event => {
  const source = event.target.closest('[data-listen-goto]')?.dataset.listenGoto;
  const detail = event.target.closest('[data-listen-detail]')?.dataset.listenDetail;
  if (detail) notify(detail);
  if (!source) return;
  selectRoom(source);
  render();
};

// 录音的透明提示:当前浏览的频道里有人在录音时,频道头下一行轻提示(1–2 人列名字,3 人及以上「某某 等 N 人」),悬停看完整名单
function renderRecordBar(room) {
  const bar = $('#room-record-bar');
  const names = members().filter(member => member.room === room.id && member.recording).map(member => member.name);
  bar.toggleAttribute('hidden', !names.length);
  const separator = tr('app.list.separator');
  const shown = names.length <= 2 ? names.join(separator) : tr('app.record.barMany', { names: names[0], count: names.length });
  setHtml(bar, names.length ? `<span class="lb-by" title="${trh('app.record.barTip', { names: names.join(separator) })}">${icon('record')}<span class="truncate">${trh('app.record.bar', { names: shown })}</span></span>` : '');
}

function renderRoomNotice(room) {
  const bar = $('#room-notice');
  bar.toggleAttribute('hidden', !hasRoomNotice(room));
  const version = `${room.id}:${room.noticeAt}`;
  if (bar.dataset.version === version) return;
  bar.dataset.version = version;
  bar.querySelector('[aria-expanded]').setAttribute('aria-expanded', 'false');
  bar.querySelector('.truncate').textContent = room.notice || '';
}

$('#room-notice').onclick = event => {
  if (event.target.closest('.ghost-icon')) {
    const room = rooms().find(item => item.id === selected);
    localStorage.setItem(`echo-notice-${room.id}`, room.noticeAt);
    renderRoomNotice(room);
    return;
  }
  const button = event.target.closest('[aria-expanded]');
  if (button) button.setAttribute('aria-expanded', button.getAttribute('aria-expanded') === 'false');
};

// 置顶浮窗(Document Picture-in-Picture,Chrome/Edge 116+):可压在无边框窗口模式的游戏上
let pip;
// 桌面端原生悬浮窗此刻是否显示:由 Rust 回报(desktop-overlay-state),个人设置「悬浮窗」的总开关跟着它
let overlayVisible = false;
// 列本人所在频道的人,另加此刻向本人说话的别的频道的人(全员广播、喊话、组内喊话、旁听;说话态已由服务端按收听权限裁剪),标 away;组内喊话另给组名
function overlayData() {
  const self = state.member;
  const away = member => ({ ...member, away: true, ...(member.talking.startsWith('group:') && { groupName: groupName(member.talking.slice(6)) }) });
  const list = self?.room ? members().filter(member => member.room === self.room || (member.room && member.talking))
    .map(member => member.room === self.room ? member : away(member)) : [];
  return { lang, room: roomName(self?.room) || null, members: list.sort(compareSpeakers).map(
    ({ name, talking, priority, muted, away, groupName, gameIdentity }) => ({
      name, talking, priority, muted, away, groupName,
      gameIdentity: gameIdentity && { name: gameIdentity.name, ticker: gameIdentity.ticker },
    })), showCounts: canSeeCounts(self, state.guild), mode: settings.overlay, style: settings.overlayStyle };
}
let desktopOverlay;
function renderPip() {
  if (!pip && (!desktop || !overlayVisible)) return;
  const snapshot = overlayData();
  // 桌面客户端:内容有变化时推给透明悬浮窗
  if (desktop && overlayVisible) {
    const data = JSON.stringify(snapshot);
    if (data !== desktopOverlay) {
      desktopOverlay = data;
      desktop.emit('desktop-overlay', snapshot);
    }
  }
  if (!pip) return;
  pip.document.documentElement.lang = lang;
  applyOverlayStyle(pip.document.documentElement, settings.overlayStyle);
  const content = pip.document.querySelector('#ov');
  renderOverlay(content, snapshot, lang);
  setText(pip.document.querySelector('#ov-mode'), settings.overlay === 'all' ? tr('app.overlay.all') : tr('app.overlay.speakers'));
}
// 个人设置「悬浮窗」的总开关
$('#overlay-toggle').onchange = async event => {
  const toggle = event.target;
  // 桌面端只切换原生透明悬浮窗(显隐由 Rust 回报 desktop-overlay-state,开关随之同步),不再另开带浏览器边框的网页小窗
  if (desktop) return desktop.emit('desktop-overlay-toggle');
  if (!toggle.checked) return pip?.close();
  if (!window.documentPictureInPicture) {
    toggle.checked = false;
    return notify(tr('app.overlay.unsupported'));
  }
  // 浮窗只能在这次勾选的手势里打开;被浏览器拒绝或用户取消时开关复位
  try {
    pip = await documentPictureInPicture.requestWindow({ width: 240, height: 300 });
  } catch (error) {
    toggle.checked = false;
    return notify(error.message);
  }
  pip.document.head.innerHTML = `<link rel="stylesheet" href="${location.origin}/overlay.css">`;
  pip.document.body.className = 'pip';
  pip.document.body.innerHTML = '<div class="ov-wrap"><div class="ov-bar"><button id="ov-mode" type="button"></button></div><div id="ov"></div></div>';
  pip.document.querySelector('#ov-mode').onclick = () => {
    settings.overlay = settings.overlay === 'all' ? 'speaking' : 'all';
    saveSettings();
    renderPip();
  };
  pip.addEventListener('resize', renderPip);
  pip.document.querySelector('link').onload = renderPip;
  pip.addEventListener('pagehide', () => {
    pip = null;
    $('#overlay-toggle').checked = false;
  });
  // 光标停在 / 焦点落在浮窗上时,按键说话与鼠标中键、侧键照常生效
  bindTalkWindow(pip);
  renderPip();
};

// 桌面端:悬浮窗默认点击穿透,在这里解锁拖动/缩放,再点一次锁定(与托盘菜单同一操作)
if (desktop) {
  $('#overlay-move').hidden = false;
  $('#overlay-move').onclick = () => desktop.emit('desktop-overlay-move');
}
// 网页端:置顶浮窗受浏览器限制有实底,提示背景不透明度只对桌面客户端与 OBS 叠加页生效
$('#overlay-web-hint').hidden = Boolean(desktop);
$('#obs-copy').onclick = async () => {
  if (!needMember()) return;
  try {
    const { key } = await api('/api/overlay-key', {});
    // 外观只附带与默认值不同的项,默认外观的链接与旧版一致
    const style = { scale: 'scale', fontSize: 'fs', theme: 'theme', opacity: 'opacity', textOpacity: 'to' };
    const extra = Object.entries(style).filter(([name]) => settings.overlayStyle[name] !== overlayDefaults[name]).map(([name, param]) => `&${param}=${settings.overlayStyle[name]}`).join('');
    const url = `${location.origin}/overlay?key=${key}&mode=${settings.overlay}${extra}`;
    await navigator.clipboard.writeText(url);
    notify(tr('app.overlay.obsCopied'));
  } catch (error) {
    notify(error.message);
  }
};

const messageOrder = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
let indexedMessages;
const recentByRoom = new Map();
const unreadByRoom = new Map();
function channelMessages(room) {
  if (indexedMessages !== state.messages) {
    indexedMessages = state.messages;
    recentByRoom.clear();
    unreadByRoom.clear();
    for (const item of indexedMessages || []) {
      if (!recentByRoom.has(item.room)) recentByRoom.set(item.room, []);
      recentByRoom.get(item.room).push(item);
    }
  }
  const recent = state.messages ? recentByRoom.get(room) || [] : demoMessages().filter(item => item.room === room);
  const messages = new Map([...(older.get(room) || []), ...recent].map(item => [item.id, item]));
  return [...messages.values()].sort(messageOrder);
}
// 公屏的可见截止时间(按服务器时钟):24 小时以前与本地清屏以前的消息不显示、不计未读;未登录的演示与展开了历史的频道不裁剪
const roomKey = room => `${state.guild.id}:${room}`;
const roomFloor = room => (!state.member || historyExpanded.has(roomKey(room)) ? 0 : Math.max(Date.now() + clockOffset - chatWindow, chatCleared[roomKey(room)] || 0));
function visibleChannelMessages(room) {
  const floor = roomFloor(room);
  return channelMessages(room).filter(item => item.at > floor);
}

// ===== 未读与已读位置(服务器同步) =====
const convKey = peer => `dm:${[state.member.id, peer].sort().join(':')}`;
const readAt = room => state.reads?.[room] || 0;
// 系统事件(录音开始 / 停止)不算普通聊天未读
const unreadIn = (messages, room) => messages.filter(item => !item.system && item.author !== state.member?.id && item.at > readAt(room));
const atBottom = list => list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
// Recent snapshots and history pages are replaced on edits. Room access is checked by callers.
function roomUnread(room) {
  const cached = unreadByRoom.get(room);
  const floor = roomFloor(room);
  const read = readAt(room);
  const history = older.get(room);
  if (cached && indexedMessages === state.messages && cached.member === state.member && cached.guild === state.guild
      && cached.groups === state.groups && cached.history === history && cached.read === read
      && floor >= cached.floor && floor < cached.first) return cached;
  const visible = visibleChannelMessages(room);
  const list = unreadIn(visible, room);
  const mentions = list.filter(mentionsMe).length;
  const summary = {
    count: list.length, mentions, mention: mentions > 0, total: visible.length,
    first: visible[0]?.at ?? Infinity, floor, read, history, member: state.member, guild: state.guild, groups: state.groups,
  };
  if (state.member && state.messages) unreadByRoom.set(room, summary);
  return summary;
}

function unreadLabel(room) {
  if (!state.member) return '';
  const { count, total } = roomUnread(room);
  if (!count) return '';
  if (count > 99) return '99+';
  // 快照每频道只有最近 50 条,全部未读时实际可能更多
  return count === total && count >= 50 ? `${count}+` : String(count);
}
const readableRoom = room => state.member && canEnter(state.member, room, state.guild, rooms());
// 所有能进的频道的未读总数,以及其中有没有 @我(手机底部「频道」Tab 的角标)
function unreadSummary() {
  let count = 0, mention = false;
  for (const room of rooms()) {
    if (!readableRoom(room)) continue;
    const summary = roomUnread(room.id);
    count += summary.count;
    mention ||= summary.mention;
  }
  return { count, mention };
}

const pendingReads = new Map();
const sentReads = new Map();
let readTimer;
function reportRead(room, at) {
  if (at <= Math.max(readAt(room), sentReads.get(room) || 0, pendingReads.get(room) || 0)) return;
  pendingReads.set(room, at);
  // 本地先记为已读,未读数立即消失
  state = { ...state, reads: { ...state.reads, [room]: at } };
  readTimer ||= setTimeout(flushReads, 1000);
  renderTree();
  renderDmDot();
}
function flushReads() {
  readTimer = undefined;
  for (const [room, at] of pendingReads) {
    sentReads.set(room, at);
    api('/api/read', { room, at }).catch(() => {});
  }
  pendingReads.clear();
}
// 窗口可见且有焦点、看到最后一条时才算已读
function syncReads() {
  if (!state.member || !connected || document.visibilityState !== 'visible' || !document.hasFocus()) return;
  const room = rooms().find(item => item.id === selected);
  if (room && readableRoom(room) && getComputedStyle(messageList).visibility === 'visible' && atBottom(messageList)) {
    const last = channelMessages(selected).at(-1);
    if (last) reportRead(selected, last.at);
  }
  if (dmDialog.open && dm && atBottom(dmList)) {
    const last = dm.messages.at(-1);
    if (last) reportRead(convKey(dm.peer), last.at);
  }
}
window.addEventListener('focus', syncReads);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (deferredPanels) {
    deferredPanels = false;
    render();
  } else flushRender();
  syncReads();
});

// 没贴底时有新消息:浮出「跳到最新」
function renderJump(list, button, count) {
  const show = count > 0 && !atBottom(list);
  button.toggleAttribute('hidden', !show);
  if (show) setText(button, tr('app.chat.jumpLatest', { count }));
}
function renderJumps() {
  if (!state.member) return;
  renderJump(messageList, $('#chat-form .jump-latest'), roomUnread(selected).count);
  if (dm) renderJump(dmList, $('#dm-form .jump-latest'), unreadIn(dm.messages, convKey(dm.peer)).length);
}
for (const [form, list] of [['#chat-form', '#messages'], ['#dm-form', '#dm-messages']]) {
  $(`${form} .jump-latest`).onclick = () => {
    $(list).scrollTop = $(list).scrollHeight;
  };
}

// ===== 正在输入 =====
const typers = new Map();
let typingTimer;
let typingSent = 0;
function receiveTyping({ room, member, at }) {
  if (!typers.has(room)) typers.set(room, new Map());
  typers.get(room).set(member, { at, seen: Date.now() });
  renderTyping();
}
function typingNames(room, messages) {
  const names = [];
  for (const [id, entry] of typers.get(room) || []) {
    const member = members().find(item => item.id === id);
    // 发出消息后立即移除
    if (!member || messages.some(item => item.author === id && item.at >= entry.at)) typers.get(room).delete(id);
    // 这行提示只有一行、也没有悬停:昵称只取前 16 个字,免得「正在输入」被挤没
    else names.push([...member.name].length > 16 ? `${[...member.name].slice(0, 16).join('')}…` : member.name);
  }
  return names;
}
function typingText(names) {
  if (!names.length) return '';
  if (names.length === 1) return tr('app.typing.one', { name: names[0] });
  if (names.length <= 3) return tr('app.typing.some', { names: names.join(tr('app.list.separator')) });
  return tr('app.typing.many');
}
function renderTyping() {
  clearTimeout(typingTimer);
  const now = Date.now();
  for (const [room, list] of typers) {
    for (const [id, entry] of list) if (now - entry.seen > 6000) list.delete(id);
    if (!list.size) typers.delete(room);
  }
  const show = (el, text) => {
    el.toggleAttribute('hidden', !text);
    setText(el, text);
  };
  show($('#chat-form .typing'), state.member ? typingText(typingNames(selected, channelMessages(selected))) : '');
  // 草稿会遮住输入框占位符，改在输入状态行显示只读原因。
  const input = $('#dm-form').elements.text;
  const names = state.member && dm && dmDialog.open ? typingNames(convKey(dm.peer), dm.messages) : [];
  show($('#dm-form .typing'), input.disabled && input.value ? input.placeholder : typingText(names));
  if (typers.size) typingTimer = setTimeout(renderTyping, 1000);
}
function sendTyping(input, room) {
  if (!input.value.trim() || !connected || Date.now() - typingSent < 3000) return;
  typingSent = Date.now();
  // 其余失败照旧不打扰;私聊被社区私聊限制拦下时提示(以服务端为准,前端不猜共同社区)
  api('/api/typing', { room }).catch(error => { if (error.code === 'err.dmRestricted') notify(error.message); });
}
$('#chat-form').elements.text.addEventListener('input', event => state.member && sendTyping(event.target, selected));
$('#dm-form').elements.text.addEventListener('input', event => dm && sendTyping(event.target, convKey(dm.peer)));

// ===== 聊天升级:回复、@、图片、表情回应 =====
const reactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🔥', '✅', '❌'];
// 与服务端一致:中英两种写法都算 @全体
const everyonePattern = new RegExp(`@(${['zh-CN', 'en'].map(code => t(code, 'app.chat.everyone')).join('|')})`);
// 别人发的、@了我或 @全体 的消息
const mentionsMe = message => Boolean(state.member && message.author !== state.member.id && (message.mentions?.includes(state.member.id) || message.everyone));
// 网址:只认 http / https;末尾的中英文标点和不配对的右括号不算进网址
const urlPattern = /https?:\/\/[^\s<>"'`]+/g;
const urlTail = /[.,!?;:'"。，、！？；：》」】）]$/;
function trimUrl(url) {
  for (;;) {
    const close = url.endsWith(')') && url.split('(').length < url.split(')').length;
    if (!close && !urlTail.test(url)) return url;
    url = url.slice(0, -1);
  }
}
const regexpEscape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function messageBody(message) {
  const me = state.member?.id;
  const nameFor = id => members().find(member => member.id === id)?.name;
  // @ 标签按长度从长到短一次匹配,避免「@阿强哥」被截成「@阿强」+「哥」
  const tags = new Map();
  for (const id of message.mentions || []) if (nameFor(id)) tags.set(`@${nameFor(id)}`, id === me);
  if (message.everyone) for (const code of ['zh-CN', 'en']) tags.set(`@${t(code, 'app.chat.everyone')}`, true);
  const tagPattern = tags.size && new RegExp(`(${[...tags.keys()].sort((a, b) => b.length - a.length).map(regexpEscape).join('|')})`);
  const plain = part => (tagPattern ? part.split(tagPattern) : [part])
    .map((piece, index) => (index % 2 ? `<span class="mention-tag${tags.get(piece) ? ' me' : ''}">${esc(piece)}</span>` : esc(piece))).join('');
  // 先切出网址,只对普通文本段做 @ 高亮
  let text = '';
  let rest = 0;
  for (const match of message.text.matchAll(urlPattern)) {
    const url = trimUrl(match[0]);
    if (url.length <= match[0].indexOf('//') + 2) continue;
    text += plain(message.text.slice(rest, match.index)) + `<a class="msg-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    rest = match.index + url.length;
  }
  text += plain(message.text.slice(rest));
  // 原消息已撤回 / 删除:只显示提示,不可跳转
  const reply = message.reply?.deleted ? `<span class="reply-quote deleted">${icon('reply')}<span class="truncate">${tr('app.chat.replyDeleted')}</span></span>` : message.reply ? `<button class="reply-quote" type="button" data-jump="${esc(message.reply.id)}">${icon('reply')}<b title="${esc(nameFor(message.reply.author) || message.reply.authorName || '')}">${esc(nameFor(message.reply.author) || message.reply.authorName || tr('app.member.left'))}</b><span class="truncate">${message.reply.text ? esc(message.reply.text) : tr('app.chat.imageTag')}</span></button>` : '';
  const image = message.image ? `<button class="msg-image" type="button" data-image="${esc(message.image)}"><img src="/files/${esc(message.image)}" alt="${tr('app.chat.imageTag')}" loading="lazy"></button>` : '';
  const reactions = Object.entries(message.reactions || {}).map(([emoji, ids]) => `<button class="reaction${ids.includes(me) ? ' mine' : ''}" type="button" data-react="${esc(emoji)}" title="${esc(ids.map(id => nameFor(id) || tr('app.member.left')).join(tr('app.list.separator')))}">${esc(emoji)} <span>${ids.length}</span></button>`).join('');
  return `${reply}<p>${text}</p>${image}${reactions ? `<div class="reactions">${reactions}</div>` : ''}`;
}

function messageRows(messages, oldest, empty, dividerAt = Infinity) {
  const rows = [];
  const today = new Date(Date.now() + clockOffset);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const dateKey = date => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  let lastDay;
  let divided = false;
  const tool = (action, name, label) => `<button class="ghost-icon" type="button" data-action="${action}" title="${label}" aria-label="${label}">${icon(name)}</button>`;
  for (const [index, message] of messages.entries()) {
    const date = new Date(message.at);
    const day = dateKey(date);
    const newDay = day !== lastDay;
    if (newDay) {
      const label = day === dateKey(today) ? tr('app.chat.today') : day === dateKey(yesterday) ? tr('app.chat.yesterday')
        : (date.getFullYear() === today.getFullYear() ? monthDay : fullDate).format(date);
      rows.push({ key: `date:${day}`, html: `<div class="date-divider"><span>${label}</span></div>` });
      lastDay = day;
    }
    // 系统事件(录音开始 / 停止):紧凑居中的一行,没有回复、回应、复制、删除;昵称过长时截断昵称,动作文字始终完整
    if (message.system) {
      const name = members().find(member => member.id === message.author)?.name || message.authorName;
      rows.push({ key: `msg:${message.id}`, html: `<div class="system-event ${message.system}" data-message="${esc(message.id)}">${icon('record')}<p><b class="truncate" title="${esc(name)}">${esc(name)}</b><span>${tr(message.system === 'recordStart' ? 'app.chat.recordStart' : 'app.chat.recordStop')}</span></p><time>${time.format(message.at)}</time></div>` });
      continue;
    }
    // 私聊对方已退团时只读:不能回复和回应,仍可撤回自己的消息
    const peer = message.to && (message.author === state.member?.id ? message.to : message.author);
    const writable = state.member && (!peer || dmMeta.get(peer)?.canSend);
    const deletable = canDeleteMessage(state.member, message, rooms().find(room => room.id === message.room), members().find(member => member.id === message.author), groupDefs(), rooms());
    const own = message.author === state.member?.id;
    const actions = `<div class="message-actions">${writable ? tool('reply-message', 'reply', tr('app.chat.reply')) + tool('react-message', 'smile-plus', tr('app.chat.react')) : ''}${tool('copy-message', 'copy', tr('app.chat.copyText'))}${deletable ? tool('delete-message', 'trash', tr(own ? 'app.chat.recall' : 'app.chat.delete')) : ''}</div>`;
    // 作者已退团 / 被踢:用消息里保存的昵称兜底,不显示马甲,头像置灰
    const author = members().find(member => member.id === message.author)
      || { id: message.author, name: message.authorName || tr('app.member.left'), role: null, nameColor: '', left: true };
    const previous = messages[index - 1];
    const continued = !newDay && !previous.system && previous.author === message.author && previous.room === message.room && message.at - previous.at <= 5 * 60_000;
    if (!divided && message.at > dividerAt && message.author !== state.member?.id) {
      divided = true;
      rows.push({ key: 'divider', html: `<div class="new-divider"><span>${tr('app.chat.newMessages')}</span></div>` });
    }
    const stamp = `<time>${time.format(message.at)}</time>`;
    const header = continued ? '' : `<header><strong class="truncate" title="${esc(author.name)}">${nameHtml(author)}</strong>${author.role ? roleTag(author.role) : ''}${stamp}</header>`;
    rows.push({ key: `msg:${message.id}`, html: `<article class="message${continued ? ' continued' : ''}${mentionsMe(message) ? ' mention' : ''}" data-message="${esc(message.id)}" data-author="${author.id}">${continued ? stamp : avatar({ ...author, talking: null, online: !author.left })}<div>${header}${messageBody(message)}</div>${actions}</article>` });
  }
  if (!rows.length) rows.push({ key: 'empty', html: empty });
  if (messages.length && oldest) rows.unshift({ key: 'oldest', html: `<p class="empty">${tr('app.chat.oldest')}</p>` });
  return rows;
}

function replaceMessages(list, rows, keepPosition, entering = false) {
  // 向上翻页时，原组首可能变成续条。固定可见正文的位置，避免高度变化挪动阅读内容。
  const top = keepPosition && list.getBoundingClientRect().top;
  const anchor = keepPosition && [...list.children].find(row => row.dataset.message && row.getBoundingClientRect().bottom > top);
  const before = anchor && anchor.querySelector('p').getBoundingClientRect().top;
  const pinned = entering || list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
  if (!patchRows(list, rows)) return;
  if (anchor) {
    // 锚点消息本身被撤回 / 删除时不再校正位置
    const body = list.querySelector(`[data-message="${CSS.escape(anchor.dataset.message)}"] p`);
    if (body) list.scrollTop += body.getBoundingClientRect().top - before;
  } else if (pinned) {
    list.scrollTop = list.scrollHeight;
    // 刚进入频道:分隔线在可视区上方时,滚到分隔线处
    const line = entering && list.querySelector('.new-divider');
    const offset = line && line.getBoundingClientRect().top - list.getBoundingClientRect().top - 8;
    if (offset < 0) list.scrollTop += offset;
  }
}

function renderMessages(keepPosition = false) {
  if (deferPanels()) return;
  const readable = !state.member || canEnter(state.member, rooms().find(room => room.id === selected), state.guild, rooms());
  $('#chat-form').toggleAttribute('hidden', !readable);
  // 已展示的频道接续被实时窗口淘汰的消息，保留正在阅读的行。
  if (state.member && readable && !older.has(selected)) older.set(selected, []);
  // 进入频道(或换账号)时记下已读位置,本次停留期间分隔线不动;上一个频道展开的历史随之收起
  const entering = selected !== renderedMessageRoom || state.member?.id !== divider.member;
  if (entering && readable) composers.chat.fit();
  if (entering) historyExpanded.clear();
  const loaded = readable ? channelMessages(selected) : [];
  const messages = readable ? visibleChannelMessages(selected) : [];
  // 有被 24 小时或本地清屏折叠的记录:顶部给「查看更早消息」,一条都不显示时放在空状态里
  const earlier = messages.length < loaded.length;
  const more = `<button class="text-button" type="button" data-earlier>${tr('app.chat.showEarlier')}</button>`;
  // 从没读过的频道(如新成员)不显示分隔线,直接贴底
  if (entering) divider = { member: state.member?.id, at: (state.member && readAt(selected)) || Infinity };
  let empty = `<p class="empty">${tr(readable ? 'app.chat.empty' : 'err.channelMessages')}</p>`;
  if (earlier) empty = `<p class="empty">${tr('app.chat.emptyEarlier')}<br>${more}</p>`;
  else if (readable && !messages.length && state.invites && members().length < 5) {
    empty = `<div class="empty invite-card"><h3>${tr('app.invites.teammates')}</h3><p>${tr('app.invites.teammatesHint')}</p><button id="create-invite" class="button primary" type="button">${tr('app.invites.createCopy')}</button></div>`;
  }
  const rows = messageRows(messages, noMore.has(selected) && !earlier, empty, divider.at);
  if (earlier && messages.length) rows.unshift({ key: 'earlier', html: `<p class="empty">${more}</p>` });
  replaceMessages(messageList, rows, keepPosition, entering);
  renderedMessageRoom = selected;
  renderJumps();
}
let divider = { member: undefined, at: Infinity };

// 舞台或公告挤小公屏时，只给原先贴底的读者跟到底部。
const messageList = $('#messages');
let messageHeight = messageList.clientHeight;
new ResizeObserver(() => {
  const { clientHeight, scrollHeight, scrollTop } = messageList;
  if (clientHeight < messageHeight && scrollHeight - messageHeight - scrollTop <= 2) messageList.scrollTop = scrollHeight;
  messageHeight = clientHeight;
}).observe(messageList);

messageList.addEventListener('scroll', event => {
  syncReads();
  renderJumps();
  if (event.currentTarget.scrollTop < 40 && channelMessages(selected).length) loadOlder(selected);
});
// 往前翻一页历史(还没有已加载的消息时取最近一页);已翻到 24 小时(或本地清屏)界线就停,由「查看更早消息」展开
async function loadOlder(room) {
  const member = state.member;
  const [first] = channelMessages(room);
  if (!member || noMore.has(room) || loadingHistory || first?.at <= roomFloor(room)) return;
  loadingHistory = true;
  try {
    const { messages, more } = await api(`/api/history?${new URLSearchParams({ room, ...(first && { before: first.id }) })}`);
    if (state.member?.id !== member.id || !older.has(room)) return;
    older.set(room, [...messages, ...older.get(room)]);
    if (!more) noMore.add(room);
    if (selected === room) renderMessages(true);
  } catch (error) {
    notify(error.message);
  } finally {
    loadingHistory = false;
  }
}
// 只留最近 200 个频道的清屏时间(对象键按写入先后排列)
function saveCleared(next) {
  chatCleared = Object.fromEntries(Object.entries(next).slice(-200));
  localStorage.setItem('echo-chat-cleared', JSON.stringify(chatCleared));
}
// 个人清屏(只在本机,不影响他人与私聊):此刻以前的消息不再显示、不计未读,已翻出的历史一并丢掉
function clearChatLocal() {
  const key = roomKey(selected);
  const { [key]: _, ...rest } = chatCleared;
  saveCleared({ ...rest, [key]: Date.now() + clockOffset });
  historyExpanded.delete(key);
  older.delete(selected);
  noMore.delete(selected);
  renderMessages();
  renderTree();
  renderDmDot();
  notify(tr('app.chat.clearedLocal'));
}
// 「查看更早消息」:撤销本频道的本地清屏,本次停留不再折叠;已加载的不满一屏时再向服务端要一页
async function showEarlier() {
  const room = selected;
  const { [roomKey(room)]: _, ...rest } = chatCleared;
  saveCleared(rest);
  historyExpanded.add(roomKey(room));
  renderMessages(true);
  renderTree();
  renderDmDot();
  if (messageList.scrollHeight <= messageList.clientHeight) await loadOlder(room);
}

// ===== 私聊 =====
const dmDialog = $('#dm-dialog');
const dmList = $('#dm-messages');
let dmLast = new Map();
const dmMeta = new Map();
const dmHints = { dmStranger: 'app.dm.readonly', muted: 'app.dm.muted', dmRestricted: 'app.dm.restricted' };
let dmRefreshRun = 0;
let dm;
const unreadDm = (peer, last) => last.author !== state.member.id && last.at > readAt(convKey(peer));

// 私聊红点与窗口标题的未读数(未读频道数 + 未读私聊会话数)
function renderDmDot() {
  const dms = state.member ? [...dmLast].filter(([peer, last]) => unreadDm(peer, last)).length : 0;
  $('#dm-open .dot').hidden = !dms;
  const channels = state.member ? rooms().filter(room => readableRoom(room) && unreadLabel(room.id)).length : 0;
  const total = channels + dms;
  setText($('head title'), `${total ? `(${total}) ` : ''}${state.member ? `${state.label} · ${tr('product.name')}` : tr('product.name')}`);
}

// 旧版把私聊已读存在本机,迁移到服务器后删除
function migrateDmReads() {
  const key = `echo-dm-read-${state.member.id}`;
  const local = JSON.parse(localStorage.getItem(key) || 'null');
  if (!local) return;
  for (const [peer, at] of Object.entries(local)) {
    if (at > readAt(convKey(peer))) api('/api/read', { room: convKey(peer), at }).catch(() => {});
  }
  localStorage.removeItem(key);
}

function rememberDm(peer, message) {
  const last = dmLast.get(peer);
  if (!last || messageOrder(last, message) < 0) dmLast.set(peer, message);
}

function markDmRead() {
  syncReads();
  renderDmDot();
}

function dmMembersChanged(before, after) {
  return before !== after && (before.length !== after.length || after.some((item, i) => {
    const old = before[i];
    return old.id !== item.id || old.role !== item.role || old.name !== item.name;
  }));
}

async function refreshDms(openList = false) {
  const run = ++dmRefreshRun;
  const { conversations } = await api('/api/dms');
  if (run !== dmRefreshRun) return;
  for (const { peer, last, ...meta } of conversations) {
    rememberDm(peer, last);
    dmMeta.set(peer, meta);
  }
  renderDmDot();
  if (dmDialog.open) {
    // 还没有首条消息的会话不在最近列表里。
    if (!conversations.some(item => item.peer === dm.peer)) loadDm(dm);
    else renderDm(true);
  }
  if (openList || $('#context-menu[data-target="dms"]:not([hidden])')) renderDmMenu();
}

function dmMember(peer) {
  const meta = dmMeta.get(peer);
  const left = meta?.reason === 'dmStranger';
  const member = !left && members().find(item => item.id === peer);
  if (member) return member;
  const last = dmLast.get(peer);
  const name = meta?.peerName || (last?.author === peer && last.authorName)
    || (dm?.peer === peer && dm.messages.findLast(item => item.author === peer)?.authorName);
  return { id: peer, name: left && name ? tr('app.dm.departedName', { name }) : name || tr('app.dm.departed'), online: false };
}

function renderDmHeader() {
  const member = dmMember(dm.peer);
  $('#dm-avatar').innerHTML = avatar(member);
  const name = $('#dm-name');
  name.textContent = name.title = member.name;
  const meta = dmMeta.get(dm.peer);
  const form = $('#dm-form');
  const readonly = meta?.canSend === false;
  for (const control of [form.elements.text, form.querySelector('[data-attach]'), form.querySelector('[type=submit]')]) control.disabled = readonly;
  form.elements.text.placeholder = tr(readonly ? dmHints[meta.reason] : 'ui.dmMessageHint');
}

function renderDm(keepPosition = false) {
  renderDmHeader();
  const empty = `<p class="empty">${tr('app.dm.empty')}</p>`;
  replaceMessages(dmList, messageRows(dm.messages, !dm.more, empty), keepPosition);
  renderJumps();
  renderTyping();
}

async function loadDm(conversation, before) {
  conversation.loading = true;
  const previous = dmMeta.get(conversation.peer);
  try {
    const query = new URLSearchParams({ peer: conversation.peer, ...(before && { before }) });
    const { messages, more, ...meta } = await api(`/api/dm?${query}`);
    if (dm !== conversation || !dmDialog.open) return;
    if (!before && previous === dmMeta.get(dm.peer)) dmMeta.set(dm.peer, meta);
    const byId = new Map([...messages, ...dm.messages].map(message => [message.id, message]));
    dm.messages = [...byId.values()].sort(messageOrder);
    dm.more = more;
    const last = dm.messages.at(-1);
    if (last) rememberDm(dm.peer, last);
    markDmRead(dm.peer);
    renderDm(Boolean(before));
  } catch (error) {
    if (dm === conversation && dmDialog.open) notify(error.message);
  } finally {
    conversation.loading = false;
  }
}

// ===== 私聊窗口可拖动:按住标题栏拖,位置记在本机;双击标题栏回到右下角默认位置。手机上是全屏页,不处理 =====
let dmPos = null;
try {
  const saved = JSON.parse(localStorage.getItem('echo-dm-pos') || 'null');
  if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) dmPos = { x: saved.x, y: saved.y };
} catch { /* 存的位置坏了:回到右下角默认位置 */ }
function placeDm() {
  if (!dmPos || isMobile() || !dmDialog.open) return dmDialog.style.removeProperty('inset');
  // 窗口变小后收回可视范围,标题栏始终够得着
  const x = Math.max(0, Math.min(dmPos.x, innerWidth - dmDialog.offsetWidth));
  const y = Math.max(0, Math.min(dmPos.y, innerHeight - dmDialog.offsetHeight));
  dmDialog.style.inset = `${y}px auto auto ${x}px`;
}
{
  const handle = dmDialog.querySelector('.modal-title');
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || isMobile() || event.target.closest('button')) return;
    const rect = dmDialog.getBoundingClientRect();
    const [dx, dy] = [event.clientX - rect.left, event.clientY - rect.top];
    let moved = false;
    const move = next => {
      moved = true;
      dmPos = { x: next.clientX - dx, y: next.clientY - dy };
      placeDm();
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
      dmDialog.classList.remove('dragging');
      if (moved) localStorage.setItem('echo-dm-pos', JSON.stringify(dmPos));
    };
    // 捕获指针:拖得快、指针移出标题栏也跟得上
    try { handle.setPointerCapture(event.pointerId); } catch { /* 指针已失效时退化为只在标题栏范围内跟随 */ }
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
    dmDialog.classList.add('dragging');
    // 拖动时不选中文字
    event.preventDefault();
  });
  handle.addEventListener('dblclick', event => {
    if (event.target.closest('button')) return;
    dmPos = null;
    localStorage.removeItem('echo-dm-pos');
    placeDm();
  });
  window.addEventListener('resize', placeDm);
}

// 对方已退团时只读查看历史:原昵称取自对方发来的最近一条消息
function openDm(id) {
  dm = { peer: id, messages: [], more: true, loading: false };
  renderDmHeader();
  dmList.replaceChildren();
  if (!dmDialog.open) dmDialog.show();
  switchDraft(composers.dm, dm.peer);
  placeDm();
  composers.dm.form.elements.text.focus();
  markDmRead(dm.peer);
  return loadDm(dm);
}

function receiveDm(message) {
  const own = message.author === state.member.id;
  const peer = own ? message.to : message.author;
  rememberDm(peer, message);
  if (dmDialog.open && dm.peer === peer) {
    if (!dm.messages.some(item => item.id === message.id)) {
      dm.messages.push(message);
      dm.messages.sort(messageOrder);
      renderDm();
    }
    markDmRead(peer);
  } else {
    renderDmDot();
    if (!own) notify(`${members().find(item => item.id === peer)?.name || message.authorName || tr('app.member.left')}:${[...message.text].slice(0, 20).join('')}`);
  }
}

dmList.addEventListener('scroll', () => {
  syncReads();
  renderJumps();
  if (dmDialog.open && dmList.scrollTop < 40 && dm.more && !dm.loading && dm.messages.length) loadDm(dm, dm.messages[0].id);
});
new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty('--statusbar-height', `${entry.target.offsetHeight}px`);
  positionProfile();
}).observe($('.statusbar'));

function accept(next, incremental = false, reopenedStream = false) {
  // 换人登录 / 退出以账号为准(一个社区都没加入的账号 member 为空,不算退出)
  const accountChanged = state.account?.id !== next.account?.id;
  const guildChanged = state.guild?.id !== next.guild?.id;
  if (accountChanged || reopenedStream) resumeVoice = null;
  next = acceptVoice(next, accountChanged);
  // 已登录(含靠 Cookie 自动登录)时记下用户名,退出后登录页自动填好
  if (next.account?.username) localStorage.setItem(usernameKey, next.account.username);
  const room = next.member?.room;
  if (incremental && room && room === state.member?.room && next.members !== state.members && settings.channelSounds && !voice.deafened) {
    const occupants = list => new Set(list.filter(member => member.room === room).map(member => member.id));
    const before = occupants(state.members);
    const after = occupants(next.members);
    if ([...after].some(id => !before.has(id))) voice.playChannelSound(true);
    if ([...before].some(id => !after.has(id))) voice.playChannelSound(false);
  }
  if (accountChanged || guildChanged) {
    memberSearch.value = '';
    resetDrafts(accountChanged);
  }
  // 首次加载:选中服务端已放进的频道(频道记忆)或语音所在的频道,都没有时选接待频道;#c= 直达链接优先
  if (next.guild && !state.member && !pendingRoom) selectRoom((next.voice?.guildId === next.guild.id ? next.voice.roomId : next.member?.room) || next.guild.reception);
  if (next.guild && next.guild.accent !== state.guild?.accent) localStorage.setItem('rallyvox-accent', next.guild.accent);
  const previousMessages = state.messages;
  // 新到的 @我 消息:不在看这个频道或窗口不在前台时,弹系统通知
  if (incremental && previousMessages && next.messages !== previousMessages) {
    const seen = new Set(previousMessages.map(item => item.id));
    for (const message of next.messages) {
      if (seen.has(message.id) || !mentionsMe(message)) continue;
      if (message.room === selected && document.visibilityState === 'visible' && document.hasFocus()) continue;
      const author = next.members?.find(member => member.id === message.author)?.name || '';
      const title = tr('app.chat.mentioned', { name: author, room: roomName(message.room) });
      const body = message.text || tr('app.chat.imageTag');
      voice.playChannelSound(true);
      if (desktop) desktop.emit('desktop-alert', { title, body });
      else if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body, tag: message.id });
    }
  }
  // 换了浏览的社区(点左侧社区栏、加入 / 新建后切过去、被移出后服务端改看别的社区):本社区的局部视图状态清掉,
  // 选中语音所在的频道(语音就在这个社区时)或接待频道;私聊小窗、私聊列表、语音一概不动
  if (next.member && next.guild?.id && state.guild?.id !== next.guild.id && state.account?.id === next.account?.id) {
    if (pendingReads.size) flushReads();
    sentReads.clear();
    older.clear();
    noMore.clear();
    typers.clear();
    clearBulk();
    selectRoom(next.voice?.guildId === next.guild.id ? next.voice.roomId : next.guild.reception);
  }
  const previousMember = state.member?.id;
  const enteredRoom = next.member?.room && (state.member?.room !== next.member.room || previousMember !== next.member.id);
  // Browsing another guild can change member.room without moving the voice session.
  if (previousMember === next.member?.id && held?.mode === 'current'
      && voicePosition(next) !== voicePosition(state)) stopTalk();
  if (enteredRoom && previousMember === next.member.id
      && selected !== next.member.room && !pendingJoin) selectRoom(next.member.room);
  if (accountChanged) {
    pendingReads.clear();
    sentReads.clear();
    typers.clear();
    clearBulk();
  }
  // 已上报但服务器尚未回推的已读位置,不让旧值把未读数闪回来
  for (const [room, at] of [...sentReads, ...pendingReads]) {
    if (next.reads && at > (next.reads[room] || 0)) next = { ...next, reads: { ...next.reads, [room]: at } };
  }
  const previous = state;
  state = next;
  if (previous.guilds?.length && (!state.account || !state.guilds?.length)) renderConnection();
  if (rosterFeed) {
    // rooms / groups 已由服务端按本人权限裁剪，撤回可见权限后旧页也要清空。
    const idsChanged = (a, b) => a !== b && (a?.length !== b?.length || a?.some((item, i) => item.id !== b[i].id));
    if (reopenedStream || previous.guild?.id !== next.guild?.id || previousMember !== next.member?.id
        || (previous.member?.room !== next.member?.room && (!leavingVoice || rosterFeed.scope !== 'all'))
        || previous.member?.role !== next.member?.role || previous.superAdmin !== next.superAdmin
        || idsChanged(previous.rooms, next.rooms) || idsChanged(previous.groups, next.groups)) loadRosterLogs();
    else if (previous.rooms !== next.rooms || previous.guild?.roleNames !== next.guild?.roleNames) renderRosterLogs();
  }
  if (enteredRoom) {
    const room = roomOf(next.member);
    const seenKey = `echo-notice-seen-${room.id}`;
    if (hasRoomNotice(room) && Number(localStorage.getItem(seenKey)) < room.noticeAt) {
      notify(tr('app.room.newNotice', { room: room.name }));
      localStorage.setItem(seenKey, room.noticeAt);
    }
  }
  const becameMember = !previousMember && next.member;
  if (accountChanged) {
    dmLast = new Map();
    ++dmRefreshRun;
    dmMeta.clear();
    dm = undefined;
    dmDialog.close();
    dmList.replaceChildren();
    closeMenu();
    $('#context-menu').replaceChildren();
    renderDmDot();
    renderHub();
  }
  if ((accountChanged || becameMember) && next.member) migrateDmReads();
  // 仅成员关系、身份、昵称和私聊规则影响会话，在线和发言状态变化不拉列表。
  if (next.member && (accountChanged || becameMember || reopenedStream || guildChanged
      || previous.member.muted !== next.member.muted || previous.guild.dmPolicy !== next.guild.dmPolicy
      || dmMembersChanged(previous.members, next.members))) {
    refreshDms().catch(error => notify(error.message));
  }
  if (older.size) {
    const recentIds = previousMessages !== next.messages && new Set(next.messages?.map(item => item.id));
    // 服务端按保留时长清理掉的:早于截止时间的不当作被实时窗口淘汰的消息接续,已翻出的历史里的一并丢掉
    const hours = next.guild?.messageRetentionHours;
    const cutoff = hours ? Date.now() + clockOffset - hours * 3_600_000 : 0;
    for (const [room, messages] of older) {
      const channel = next.rooms?.find(item => item.id === room);
      const before = recentIds ? previousMessages.filter(item => item.room === room) : [];
      // 全员清屏:该频道一条消息都不剩,或窗口里原有的消息全没了(清屏后紧接着有人发言),已翻出的历史一并清掉,不留幽灵消息
      if (accountChanged || !channel || !canEnter(next.member, channel, next.guild, next.rooms)
        || (recentIds && (!next.messages.some(item => item.room === room) || (before.length && before.every(item => !recentIds.has(item.id)))))) {
        older.delete(room);
        noMore.delete(room);
      } else if (recentIds) {
        // 已展开的历史保留实时窗口淘汰的消息，避免新旧记录断开
        const kept = [...messages, ...before.filter(item => !recentIds.has(item.id))].filter(item => item.at >= cutoff);
        // 长时间挂机时只保留最近的一段,丢弃后允许向上翻页重新加载
        if (kept.length > olderLimit) {
          kept.splice(0, kept.length - olderLimit);
          noMore.delete(room);
        }
        older.set(room, kept);
      }
    }
  }
  applyAccent();
  for (const link of document.querySelectorAll('.eve-login')) link.hidden = !next.guild?.eveLogin;
  if ($('#settings-dialog').open) renderAccountEve();
  // 首次等位可能持续很久。保留直达链接选中的频道,获准后由用户确认入房。
  if (reopenedStream && manualJoin) pendingJoin = undefined;
  openPendingRoom();
  if (next.now) clockOffset = next.now - Date.now();
  // 游客离开接待频道(或被降为游客时不在接待频道):收回麦克风,其他频道只能听。
  // 跨社区浏览时 member 是正在看的社区的(没有语音位置),不按它收麦克风:语音所在社区的发言权由 state.voice.canTalk 管
  // 试麦中先不收(只在本机回放,停止试麦时由 voice.stopMicTest 收回临时打开的麦克风)
  if (voice.mic && !voice.micTesting && next.member && !awayFrom(next) && !guestCanTalk(next.member, next.rooms?.find(room => room.id === next.member.room))) {
    stopTalk();
    voice.releaseMic();
  }
  voice.sync(next);
  if (document.hidden) renderPip();
  // 进了语音频道:静默预热降噪与门控(之后开麦不用再等加载),并按设置自动开麦
  if (enteredRoom) {
    voice.preloadChain(settings.noise.rnnoise);
    if (!manualJoin) autoMic();
    manualJoin = false;
  }
  saveHub();
  if (incremental && !accountChanged && !guildChanged) scheduleRender(previous, next);
  else render();
}

// 进语音频道时自动开麦(个人设置可关):只在不会弹授权框时开——浏览器报告已授权,或 Windows 桌面端(客户端直接放行麦克风),
// 或查不到授权状态的桌面端此前开麦成功过;没授权过的网页与首次使用的 macOS 客户端一律不开。
// 仅收听的临时访客、被禁言、不在接待频道的游客、已开麦(含软闭麦)不开;自动开麦失败不弹引导框
async function autoMic() {
  const self = state.member;
  const room = roomOf(self);
  if (!self?.room || !settings.autoMic || voice.mic?.readyState === 'live' || voice.micOpening || !guestCanTalk(self, room) || isMutedIn(self, room, rooms())) return;
  if (voice.transmissionBlocked) { deferredAutoMic = true; return; }
  const status = await navigator.permissions?.query({ name: 'microphone' }).catch(() => null);
  const granted = status?.state === 'granted' || (desktop && (!/Mac/i.test(navigator.platform) || (!status && localStorage.getItem('rv-mic-granted') === '1')));
  // 查授权状态的工夫里已离开语音:不开
  if (voice.transmissionBlocked) { deferredAutoMic = true; return; }
  if (granted && state.member?.room) voice.enableMic(settings.noise, settings.audioIn).catch(error => console.warn('自动开麦失败', error));
}
// 跨社区浏览:人在 A 社区的语音里,界面在看 B 社区
const awayFrom = view => Boolean(view.voice && view.voice.guildId !== view.guild?.id);
const away = () => awayFrom(state);

function applyPatch(state, patch) {
  const next = { ...state, now: patch.now };
  const listFields = ['members', 'rooms', 'messages', 'alerts', 'invites', 'bans', 'logs', 'webhooks', 'plugins', 'botTokens', 'externalPolicy', 'altUserIds'];
  for (const [key, value] of Object.entries(patch.set)) next[key] = value === null && listFields.includes(key) ? undefined : value;
  for (const [key, { upsert, remove }] of Object.entries(patch.lists)) {
    const updates = new Map(upsert.map(item => [item.id, item]));
    const removed = new Set(remove);
    next[key] = next[key].filter(item => !removed.has(item.id)).map(item => {
      const updated = updates.get(item.id);
      updates.delete(item.id);
      return updated || item;
    });
    next[key].push(...updates.values());
    if (key === 'messages') next[key].sort(messageOrder);
  }
  return next;
}

// 实时连接中断时带退避重连:
// 2s → 4s → 8s → 15s 封顶,另加 0~2 秒随机抖动,避免服务重启后所有人同时涌回
let retryTimer = null;
let retryCount = 0;
let connectionNotice;
let eventsEpoch = 0;
let eventWatchdog;
let lastEventAt;
let voiceEpoch = 0;
let leavingVoice = false;
let leftVoiceAt = 0;
let resumeVoice = null;
let voiceCheck;

const inVoice = () => Boolean(voicePosition(state));
const withoutVoice = view => ({ ...view, voice: null, member: view.member && { ...view.member, room: null, talking: null } });

function checkState(headers, check = new AbortController()) {
  const timeout = setTimeout(() => check.abort(), 15_000);
  return api('/api/state', undefined, { headers, signal: check.signal }).finally(() => clearTimeout(timeout));
}

function cancelVoiceCheck() {
  voiceCheck?.abort();
  voiceCheck = null;
}

function clearLeaveVoice() {
  voiceEpoch++;
  leavingVoice = false;
  leftVoiceAt = 0;
  resumeVoice = null;
}

function acceptVoice(next, accountChanged) {
  // 挂断结果与 SSE 先后到达的顺序不定,挂断前生成的快照不能恢复本地语音
  if (!accountChanged && (leavingVoice || next.now <= leftVoiceAt)) next = withoutVoice(next);
  if (accountChanged || (!leavingVoice && voicePosition(next) !== voicePosition(state))) {
    voiceEpoch++;
    cancelVoiceCheck();
  }
  if (accountChanged) {
    leavingVoice = false;
    leftVoiceAt = 0;
  }
  return next;
}

function renderConnection() {
  $('#reconnecting').hidden = !streamSettled || connected || !state.account || !state.guilds?.length || waitingForSeat;
  $('.statusbar').classList.toggle('offline', !connected);
}

function closeEvents() {
  const source = events;
  events = null;
  connected = false;
  renderConnection();
  source?.close();
  clearInterval(eventWatchdog);
  eventWatchdog = null;
  cancelVoiceCheck();
}

function showConnectionNotice(key) {
  notify(tr(key));
  connectionNotice = noticeTimer;
}

function clearConnectionNotice() {
  if (connectionNotice && noticeTimer === connectionNotice) hideNotice();
}

function stopRetry() {
  eventsEpoch++;
  streamSettled = false;
  closeEvents();
  clearConnectionNotice();
  waitingForSeat = manualJoin = false;
  clearTimeout(retryTimer);
  retryTimer = null;
  retryCount = 0;
}

function acceptEndedSession(next) {
  resumeVoice = null;
  stopRetry();
  stopTalk();
  voice.sync(withoutVoice(state));
  voice.releaseMic();
  accept(next);
  if (!next.account) showAuth('login');
}

function retryEvents(resume = false) {
  if (retryTimer) return;
  if (!retryCount) showConnectionNotice('app.status.lost');
  const epoch = eventsEpoch;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    let next;
    try {
      next = await checkState();
      if (epoch !== eventsEpoch) return;
      if (!next.member && next.guilds?.length) {
        const guild = next.guilds.find(item => item.id === state.guild?.id) || next.guilds[0];
        next = await checkState({ 'X-Guild-Id': guild.id });
      }
    } catch {
      if (epoch === eventsEpoch) retryEvents(resume);
      return;
    }
    if (epoch !== eventsEpoch) return;
    // 会话已失效(过期):停止重试,回到登录页;账号还在但一个社区都不剩:停止重试,显示零社区引导页
    if (!next.account || !next.guilds?.length) return acceptEndedSession(next);
    // 账号已变化或失去当前社区的访问权:先接纳新的快照再连
    const guildId = state.guild?.id;
    if (next.account.id !== state.account?.id || !next.member
        || (guildId !== next.guild?.id && !next.guilds.some(item => item.id === guildId))) accept(next);
    if (next.onlineFull === true) {
      if (!waitingForSeat) {
        waitingForSeat = true;
        renderConnection();
        if (!inVoice()) manualJoin = true;
        clearConnectionNotice();
        render();
      }
      return retryEvents(resume);
    }
    connectEvents(resume);
  }, Math.min(15_000, 2000 * 2 ** retryCount++) + Math.random() * 2000);
}

function recoverEvents() {
  if (!events || !state.account) return;
  streamSettled = true;
  closeEvents();
  stopTalk();
  if (!leavingVoice) {
    if (state.voice?.roomId) resumeVoice = { guildId: state.voice.guildId, roomId: state.voice.roomId };
    else if (state.member?.room && state.guild?.id) resumeVoice = { guildId: state.guild.id, roomId: state.member.room };
  }
  voice.sync(withoutVoice(state), { preserveSession: true });
  render();
  retryEvents(true);
}

function checkEventWatchdog() {
  if (events && state.account && Date.now() - lastEventAt >= 45_000) recoverEvents();
}
window.addEventListener('online', checkEventWatchdog);
window.addEventListener('pageshow', checkEventWatchdog);

async function onVoiceMissing(origin) {
  const epoch = eventsEpoch;
  const operation = voiceEpoch;
  const current = () => epoch === eventsEpoch && operation === voiceEpoch && connected && state.account && !leavingVoice && inVoice();
  if (voiceCheck || !current()) return;
  const check = voiceCheck = new AbortController();
  try {
    const next = await checkState(undefined, check).catch(() => null);
    if (voiceCheck !== check || !current()) return;
    if (!next) return recoverEvents();
    if (!next.account || !next.guilds?.length) return acceptEndedSession(next);
    if (!next.voice || !next.member || next.guild?.id !== state.guild?.id) return recoverEvents();
    // 旧房协商过期时由 accept 立即接入新房,同房再次被拒仍需退避
    const nextOrigin = voicePosition(next);
    if (next.sfu && !voice.sfu && (!origin || nextOrigin === origin)) voice.retrySfu();
    accept(next);
  } finally {
    if (voiceCheck === check) voiceCheck = null;
  }
}

function connectEvents(resume = false) {
  const epoch = ++eventsEpoch;
  closeEvents();
  clearTimeout(retryTimer);
  retryTimer = null;
  // 带上正在浏览的社区(重连后仍看这个社区);还不是任何社区的成员时由服务端挑
  const query = new URLSearchParams({ client: clientId });
  if (state.member && state.guild?.id) query.set('guild', state.guild.id);
  if (resume) {
    query.set('resume', '1');
    if (resumeVoice) {
      query.set('vg', resumeVoice.guildId);
      query.set('vr', resumeVoice.roomId);
    }
  }
  const source = events = new EventSource(`/events?${query}`);
  lastEventAt = Date.now();
  eventWatchdog = setInterval(checkEventWatchdog, 5000);
  const current = () => epoch === eventsEpoch && events === source;
  const listen = (name, run) => source.addEventListener(name, message => {
    if (!current()) return;
    lastEventAt = Date.now();
    run?.(message);
  });
  listen('ping');
  listen('message');
  listen('state', message => {
    if (!connected) {
      connected = streamSettled = true;
      renderConnection();
    }
    retryCount = 0;
    waitingForSeat = false;
    clearConnectionNotice();
    accept(JSON.parse(message.data), false, true);
    if (state.member?.room && navigator.userActivation?.hasBeenActive === false) {
      if ($('#notice').hidden) notify(tr('app.voice.unlockAudio'));
      window.addEventListener('pointerdown', resumeAudio, { once: true });
    }
  });
  listen('patch', message => accept(applyPatch(state, JSON.parse(message.data)), true));
  listen('roster-log', message => {
    const { guildId, item } = JSON.parse(message.data);
    const feed = rosterFeed;
    if (!feed || feed.scope === 'none' || guildId !== state.guild?.id || feed.items.some(row => row.id === item.id)) return;
    feed.items = [item, ...feed.items].sort((a, b) => messageOrder(b, a));
    if (feed.items.length > rosterLogLimit) {
      feed.items.pop();
      feed.more = true;
    }
    if (feed.scope) renderRosterLogs();
  });
  listen('dm', message => receiveDm(JSON.parse(message.data)));
  listen('typing', message => receiveTyping(JSON.parse(message.data)));
  listen('alert', message => receiveAlert(JSON.parse(message.data)));
  listen('alert-response', message => receiveAlertResponse(JSON.parse(message.data)));
  listen('message-update', message => updateMessage(JSON.parse(message.data).message));
  listen('message-delete', message => removeMessage(JSON.parse(message.data).id));
  listen('signal', message => voice.receive(JSON.parse(message.data)));
  listen('voice-slots', message => voice.setSlots(JSON.parse(message.data).slots));
  listen('voice-reset', message => voice.resetSfu(JSON.parse(message.data)));
  // 失去录音权限(社区改了录音策略、被降为游客、身份组撤掉「频道录音」):服务端已补写停止记录,本机立即停录并保存已录片段
  listen('recording-stop', () => {
    voice.stopRecording().catch(error => console.warn('停止录音失败', error));
    notify(tr('app.record.stoppedPermission'));
  });
  listen('notice', message => {
    const notice = JSON.parse(message.data);
    if (notice.code !== 'notice.kickedGuild') notify(payloadText(notice));
  });
  listen('replaced', message => {
    // 单端顶号:账号已在其他地方登录 / 打开,本页断开实时连接与语音并回到登录页(不注销,以免影响新页面)
    acceptEndedSession({ label: state.label, guild: state.guild, member: null });
    notify(payloadText(JSON.parse(message.data)));
  });
  listen('kicked', async message => {
    // 被移出最后一个社区(或社区被解散):断开实时连接与语音。账号还在(登录态不变),换成零社区快照,显示引导页;取不到再回访客状态
    // 临时访客被清退:账号已删除,回到访客入口并提示通行已结束
    const wasTemp = Boolean(state.account?.temp);
    resumeVoice = null;
    stopRetry();
    const epoch = eventsEpoch;
    stopTalk();
    voice.sync(withoutVoice(state));
    voice.releaseMic();
    notify(payloadText(JSON.parse(message.data)));
    const next = await checkState().catch(() => null);
    if (epoch !== eventsEpoch) return;
    accept(next?.account ? next : { label: state.label, guild: state.guild, member: null });
    if (wasTemp) showTemp(null);
  });
  source.onerror = () => { if (current()) recoverEvents(); };
}

async function leaveVoice() {
  resumeVoice = null;
  if (leavingVoice || !state.account || !inVoice()) return;
  const operation = ++voiceEpoch;
  leavingVoice = true;
  cancelVoiceCheck();
  const recording = voice.stopRecording().catch(error => console.warn('停止录音失败', error));
  stopTalk();
  voice.releaseMic();
  accept(withoutVoice(state));
  try {
    const next = await api('/api/room', { room: null });
    if (operation === voiceEpoch) leftVoiceAt = next.now;
  } catch (error) {
    if (operation === voiceEpoch && leavingVoice) recoverEvents();
    throw error;
  } finally {
    if (operation === voiceEpoch) leavingVoice = false;
  }
  await recording;
}

function needMember() {
  if (!state.member) {
    showAuth('login');
    return false;
  }
  if (!connected) {
    showConnectionNotice(waitingForSeat ? 'app.status.full' : 'app.guild.wait');
    return false;
  }
  return true;
}

let vadPausedUntil = 0;
// 语音保持:松开发言键后延迟闭麦的定时器(同一时间只有一个,见 stopTalk)
let pttReleaseTimer = null;
// 还没开麦时按下发言键:记着这一下,麦克风开好时键还按着就直接开口
let pendingTalk = null;
// 语音操作提示音(个人设置 voiceSounds,闭听时不响):按键说话开口 / 真正停麦各一声;开关麦在开关成功(麦克风设备在)时才响
const pttSound = on => { if (settings.voiceSounds && !voice.deafened) voice.playPttSound(on); };
const micSound = () => { if (settings.voiceSounds && !voice.deafened && voice.mic?.readyState === 'live') voice.playMicSound(voice.micActive); };
let rearm = false;
let deferredAutoMic = false;
function setDeafen(deafened, keepsMic = voice.deafenKeepsMic) {
  const wasBlocked = voice.transmissionBlocked;
  const armed = voice.micActive;
  voice.deafened = deafened;
  voice.deafenKeepsMic = keepsMic;
  if (voice.transmissionBlocked && !wasBlocked) {
    rearm = armed;
    stopTalk();
    // Invalidate getUserMedia so a late grant cannot arm a previously off mic.
    if (voice.micOpening && !voice.mic) voice.releaseMic();
    voice.muteMic();
  } else if (wasBlocked && !voice.transmissionBlocked) {
    // Restore intent across device changes. An always-open gate never reports silence.
    if (rearm && voice.mic?.readyState === 'live') {
      voice.waitForSilence = settings.threshold !== 0 && Boolean(voice.gateOpen);
      voice.unmuteMic();
    } else if (!voice.mic && !voice.micOpening) voice.micMuted = false;
    rearm = false;
    if (deferredAutoMic) {
      deferredAutoMic = false;
      autoMic();
    }
  }
  voice.route();
  renderVoice();
}

function validShout(destination, guild = targetGuild) {
  return destination && destination === target && guild === targetGuild && guild === state.guild?.id
    && state.member && !away() && shoutTargets(state.member).includes(destination);
}

function speak(mode, trigger, press = {}) {
  if (voice.transmissionBlocked) return;
  const destination = press.destination ?? (mode === 'direct' ? target : mode);
  if (mode === 'direct' && !validShout(destination, press.guild)) {
    if (needMember() && !away()) {
      const targets = shoutTargets(state.member);
      syncTarget(state.guild?.id, targets);
      if (targets.length) notify(tr('app.voice.targetRequired'));
    }
    return;
  }
  // 语音保持期间又按下:同一种说话(定向喊话的目标也没变)无缝续上,不断麦、不重发;换了一种先立即停掉上一段再开始
  if (held?.releasing) {
    if (held.mode === mode && held.destination === destination) {
      clearTimeout(pttReleaseTimer);
      pttReleaseTimer = null;
      held.releasing = false;
      delete held.releaseAt;
      delete held.finishRelease;
      held.trigger = trigger;
      return;
    }
    stopTalk();
  }
  // 按键说话优先于自由说话
  if (held?.trigger === 'vad' && trigger !== 'vad') stopTalk('vad');
  if (held || !needMember() || !(away() ? state.voice.roomId : state.member.room)) return;
  // 跨社区浏览:照常向语音所在社区的本频道讲话(按那边算好的 canTalk);喊话 / 广播的目标是正在看的社区的频道,容易喊错,先不开放
  if (away() && mode !== 'current') return;
  // 游客只能在接待频道的本频道讲话
  if (!away() && (!guestCanTalk(state.member, mode === 'current' ? roomOf(state.member) : null) || (mode !== 'current' && !canShoutTo(state.member, destination, rooms(), groupDefs())))) return;
  const room = roomOf(state.member);
  const allowed = away() ? state.voice.canTalk : mode !== 'current' ? !state.member.muted : room && canSpeakIn(state.member, room, rooms()) && !isMutedIn(state.member, room, rooms());
  // 软闭麦中按发言键:当场开回(0 毫秒,不重新采集),这一下照常开口
  if (voice.mic?.readyState === 'live' && voice.micMuted) {
    // A held key takes priority over a synchronous VAD callback on unmute.
    voice.waitForSilence = Boolean(voice.gateOpen);
    voice.unmuteMic();
  }
  if (voice.mic?.readyState !== 'live') {
    // 主动按键且有权发言时自动开麦(页面打开时不会未经按键就请求权限);开好时键还按着就直接开口,已松开只提示一句
    if (trigger === 'vad' || !allowed) return notify(tr('app.voice.micRequired'));
    const pending = pendingTalk = { mode, trigger, destination, guild: state.guild?.id };
    voice.enableMic(settings.noise, settings.audioIn).then(() => {
      const mine = pendingTalk === pending;
      if (mine) pendingTalk = null;
      // 开麦途中挂断、离开语音或失去发言权(releaseMic 作废了这次开麦):既不开口,也不提示已开麦
      if (!voice.micActive) return;
      if (mine) speak(mode, pending.trigger, pending);
      else if (!pendingTalk) notify(tr('app.voice.micAutoOn'));
    }).catch(error => {
      if (pendingTalk === pending) pendingTalk = null;
      micError(error);
    });
    return;
  }
  if (!destination) return;
  Object.assign(press, { mode, trigger, destination, guild: state.guild?.id, eventsEpoch, voiceEpoch, cue: allowed && trigger !== 'vad' });
  held = press;
  syncGate();
  // 本地校验能说话(按键与自由说话都一样):立即开麦防吞字;转发服务在 /api/talk 生效前不会转发给任何人
  if (allowed) {
    voice.suppressed = false;
    voice.pressing = true;
    voice.route();
  }
  // 真的开口说话时收起试麦(防啸叫);已标记按住,试麦临时开的麦克风留着继续用
  voice.stopMicTest();
  voice.resumeAudio();
  if (press.cue) pttSound(true);
  // 与 stopTalk 一样当场重画:刚停麦(含语音保持到期)紧接着又按下时,服务端 10 毫秒内的「停 → 开」合并成没变化、不会推送,界面靠这里亮起
  renderVoice();
  talkRequests = talkRequests.then(async () => {
    if (held !== press) return;
    if (voice.transmissionBlocked || (mode === 'direct' && !validShout(destination, press.guild))) return stopTalk();
    voice.suppressed = false;
    const sentAt = voiceDebug && performance.now();
    await api('/api/talk', { target: destination, client: clientId, seq: ++talkSeq }, { signal: AbortSignal.timeout(5000) });
    press.acked = true;
    voiceDebug?.('talk', destination, trigger, `${Math.round(performance.now() - sentAt)}ms`);
  }).catch(error => {
    if (held === press) stopTalk();
    // 自由说话被拒绝后停 2 秒再触发,免得阈值为 0(常开)时不停重试、不停弹提示
    if (trigger === 'vad') vadPausedUntil = Date.now() + 2000;
    notify(error.message);
    if (destination !== null && error?.status === 409 && error?.code === 'err.joinVoice'
        && press.eventsEpoch === eventsEpoch && press.voiceEpoch === voiceEpoch) onVoiceMissing();
  });
}

// 松开发言键(trigger 为按键、鼠标侧键、触屏指针或桌面全局热键 'desktop'):先保持 pttDelay 毫秒再停,尾字与音频缓冲的尾巴不被切掉,
// 期间照常发声、说话态照常亮着;不带 trigger 的(关麦、换频道、挂断、失焦、被拒、掉线)与自由说话('vad',音频线程里自带尾音保持)一律立即停。
// hold:说话态照常熄灭,但收发通路再留一会儿(转发槽位 / 直连轨道),再开口时首字不用等——自由说话因安静自动停麦、语音保持到期的本频道说话才留
function stopTalk(trigger, hold = false) {
  // 还在等开麦时松开:开好后不再自动开口
  if (pendingTalk && (trigger === undefined || pendingTalk.trigger === trigger)) pendingTalk = null;
  if (!held || (trigger !== undefined && held.trigger !== trigger)) return;
  if (trigger !== undefined && trigger !== 'vad' && settings.pttDelay > 0) {
    if (held.releasing) return;
    const press = held;
    press.releasing = true;
    const delayMs = settings.pttDelay;
    press.releaseAt = Date.now() + delayMs;
    const finish = press.finishRelease = () => {
      if (held !== press || press.finishRelease !== finish) return;
      // 本频道说话正常结束(麦克风还开着、服务端仍算我在说话,没被收回发言权):留通路,连着说下一句时首字更快
      stopTalk(undefined, press.mode === 'current' && voice.micActive && Boolean(away() ? state.voice.talking : state.member?.talking));
      // 保持到期、真正停麦的这一刻才响(松键进入保持期时不响)
      if (press.cue) pttSound(false);
    };
    pttReleaseTimer = setTimeout(finish, delayMs);
    return;
  }
  clearTimeout(pttReleaseTimer);
  pttReleaseTimer = null;
  // 语音保持为 0 时松键即真正停麦,当场响;不带 trigger 的强制停麦(关麦、换频道、挂断、失焦、被拒、掉线)不响,关麦等由各自的提示音交代
  if (trigger !== undefined && held.cue) pttSound(false);
  held = undefined;
  syncGate();
  voice.pressing = false;
  voice.suppressed = true;
  voice.holdSend(hold);
  voice.route();
  renderVoice();
  const epoch = eventsEpoch;
  const operation = voiceEpoch;
  const payload = { target: null, ...(hold && { hold }), client: clientId, seq: ++talkSeq };
  async function release(delay = 250) {
    if (!connected || epoch !== eventsEpoch || operation !== voiceEpoch || payload.seq !== talkSeq || held) return;
    const sentAt = voiceDebug && performance.now();
    try {
      await api('/api/talk', payload, { signal: AbortSignal.timeout(5000) });
      voiceDebug?.('stop', trigger ?? 'any', hold ? 'hold' : 'release', `${Math.round(performance.now() - sentAt)}ms`);
    } catch (error) {
      if (error.status && error.status < 500) return;
      setTimeout(() => release(Math.min(delay * 2, 4000)), delay);
    }
  }
  void release();
}

const copyText = async (value, done) => {
  try {
    await navigator.clipboard.writeText(value);
    notify(done);
  } catch (error) {
    notify(error.message);
  }
};
document.addEventListener('click', event => {
  const copy = event.target.closest('[data-action="copy-message"]');
  if (copy) copyText(copy.closest('.message').querySelector('p').textContent, tr('app.chat.copied'));
});
// 直达链接:#c=子频道数字 ID
let pendingRoom = Number(new URLSearchParams(location.hash.slice(1)).get('c')) || 0;
let pendingRoomGuild;
let pendingJoin;
function openPendingRoom() {
  if (pendingRoom && state.member && !linkInvite && (!pendingRoomGuild || state.guild?.id === pendingRoomGuild)) {
    const room = state.rooms.find(item => item.num === pendingRoom);
    pendingRoom = 0;
    if (room) {
      selectRoom(room.id);
      pendingJoin = room.id;
      notify(tr('app.room.located', { room: room.name }));
    } else notify(tr('err.roomMissing'));
    history.replaceState(null, '', location.pathname);
  }
  // 登录并连上实时推送后,自动进入直达链接的语音频道
  if (!pendingJoin || !state.member || !connected) return;
  const room = rooms().find(item => item.id === pendingJoin);
  pendingJoin = undefined;
  if (room && state.member.room !== room.id && canEnter(state.member, room, state.guild, rooms())) enterRoom(room.id);
}
// 已打开的页面又收到同一入口的频道链接，浏览器只触发 hashchange。
addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('c')) location.reload();
});

// ===== 登录窗口 =====
let promptedAccount = false;
function showAuth(tab) {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('#auth').hidden = false;
  // 临时访客入口不显示登录 / 注册切换
  $('#auth .auth-tabs').hidden = tab === 'temp';
  for (const button of document.querySelectorAll('.auth-tabs [data-auth-tab]')) button.setAttribute('aria-selected', String(button.dataset.authTab === tab));
  for (const panel of document.querySelectorAll('[data-auth-panel]')) panel.hidden = panel.dataset.authPanel !== tab;
  const login = $('#login-form').elements;
  // 记住了用户名时直接把光标放在密码框
  if (tab === 'login' && fillUsername()) login.password.focus();
  else $(`[data-auth-panel="${tab}"] input`)?.focus();
}
// 本机记住上次登录的用户名(不存密码),退出后回到登录页只需输入密码
const usernameKey = 'echo-last-username';
function fillUsername() {
  const input = $('#login-form').elements.username;
  input.value ||= localStorage.getItem(usernameKey) || '';
  return Boolean(input.value);
}
fillUsername();
$('#auth').onclick = event => {
  const tab = event.target.closest('[data-auth-tab]')?.dataset.authTab;
  if (tab) showAuth(tab);
};
$('#auth-host').textContent = $('#auth-host').title = location.host;
if (desktop) {
  $('#settings-host').textContent = $('#settings-host').title = location.host;
  $('#settings-server').hidden = false;
  const switchServer = () => {
    desktop.emit('desktop-switch-server');
    setTimeout(() => {
      if (!document.hidden) notify(tr('app.switchTray'));
    }, 600);
  };
  for (const button of [$('#switch-server'), $('#settings-switch-server'), $('#empty-switch-server')]) {
    button.hidden = false;
    button.onclick = switchServer;
  }
}
// 网页登录页 / 邀请落地页的「在客户端打开」:经 rallyvox:// 把当前完整地址(含 #邀请码)交给已安装的桌面端或 Android App;客户端里不显示
$('#open-client').hidden = Boolean(desktop || window.RallyVoxMobile);
$('#open-client').onclick = event => { event.currentTarget.href = `rallyvox://open?url=${encodeURIComponent(location.href)}`; };
// 邀请链接:#invite=邀请码,自动切到注册并填好
let linkInvite = new URLSearchParams(location.hash.slice(1)).get('invite') || new URLSearchParams(location.search).get('invite');
// 点具体社区的邀请链接或社区链接(?guild=)进来:未登录时登录页展示目标社区(见文末首次取状态),而不是站点名称
const pageGuild = new URLSearchParams(location.search).get('guild');
// 社区专属入口:短路径 /g/<slug> 的前缀(子域名入口由服务端按 Host 认出);portal 只随 GET /api/state 下发,单独记着
const pageSlug = location.pathname.match(/^\/g\/([a-z0-9-]+)\/?$/i)?.[1].toLowerCase() || '';
let portal = null;
// 独立门户:经子域名访问且该社区开了独立门户,隐藏社区栏(站长改由顶栏盾牌进站长管理)
const standalone = () => Boolean(portal?.viaHost && portal.standalone);
// 社区专属网址:配了根域名用子域名(沿用当前协议与端口),否则用本站的 /g/<slug>;没设前缀为空串
const guildUrl = (slug, domain = state.baseDomain) => guildEntryUrl(location.origin, slug, domain);
// 临时访客链接:#temp=<码>,未登录时显示极简访客入口(社区名、目标频道、昵称与「加入语音」)
let linkTemp = new URLSearchParams(location.hash.slice(1)).get('temp');
const linkQuery = linkTemp ? `temp=${encodeURIComponent(linkTemp)}` : linkInvite ? `invite=${encodeURIComponent(linkInvite)}` : pageGuild ? `guild=${encodeURIComponent(pageGuild)}` : '';
if (linkInvite) {
  $('#register-form').elements.invite.value = linkInvite;
  $('#register-note span').hidden = true;
  showAuth('register');
}
// 注册邮箱验证(state.emailVerify,站长开启且服务器配好发信时为真):显示邮箱、获取验证码与验证码输入框;
// 关着时整块隐藏、输入框禁用(不进提交的数据)。发码成功后按钮倒计时,倒计时内不能重发
let emailCooldownUntil = 0;
let emailTimer = null;
function renderRegisterEmail() {
  const form = $('#register-form').elements;
  const on = Boolean(state.emailVerify);
  $('#register-email').hidden = $('#register-email-code').hidden = !on;
  form.email.disabled = form.emailCode.disabled = !on;
  renderEmailButton();
}
function renderEmailButton() {
  const left = Math.ceil((emailCooldownUntil - Date.now()) / 1000);
  const button = $('#email-code-send');
  button.disabled = left > 0;
  setText(button, left > 0 ? tr('app.email.resend', { seconds: left }) : tr('ui.emailCodeSend'));
  if (left <= 0) {
    clearInterval(emailTimer);
    emailTimer = null;
  }
}
function registrationInvite() {
  const input = $('#register-form').elements.invite;
  const value = input.value.trim();
  if (!/^(?:[a-z][\w+.-]*:|\/\/)/i.test(value)) return value;
  if (!URL.canParse(value, location.href)) throw new Error(tr('app.invite.badLink'));
  const url = new URL(value, location.href);
  if (url.origin !== location.origin) throw new Error(tr('app.invite.otherServer'));
  const code = new URLSearchParams(url.hash.slice(1)).get('invite') || url.searchParams.get('invite');
  if (!code) throw new Error(tr('app.invite.badLink'));
  input.value = code;
  return code;
}
$('#register-form').elements.invite.oninput = event => {
  if (event.inputType !== 'insertFromPaste') return;
  try {
    registrationInvite();
  } catch (error) {
    notify(error.message);
  }
};
$('#email-code-send').onclick = async () => {
  const { email } = $('#register-form').elements;
  const button = $('#email-code-send');
  button.disabled = true;
  try {
    const invite = registrationInvite();
    if (!invite || !email.value.trim() || !email.checkValidity()) return notify(tr('app.email.needInvite'));
    const { cooldown } = await api('/api/auth/email-code', { invite, email: email.value, lang });
    emailCooldownUntil = Date.now() + cooldown * 1000;
    emailTimer ??= setInterval(renderEmailButton, 1000);
    notify(tr('app.email.sent', { email: email.value.trim() }));
  } catch (error) {
    notify(error.message);
  } finally {
    renderEmailButton();
  }
};
// 忘记密码与改密补绑的「获取验证码」按钮:发码成功后按服务端回的冷却秒数倒计时,倒计时内不能重发
function codeButton(button) {
  let until = 0;
  let timer = null;
  const show = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    button.disabled = left > 0;
    setText(button, left > 0 ? tr('app.email.resend', { seconds: left }) : tr('ui.emailCodeSend'));
    if (left <= 0) {
      clearInterval(timer);
      timer = null;
    }
  };
  // send:请求发码;成功返回 true
  const send = async (path, payload) => {
    button.disabled = true;
    try {
      const { cooldown } = await api(path, payload);
      until = Date.now() + cooldown * 1000;
      timer ??= setInterval(show, 1000);
      return true;
    } catch (error) {
      notify(error.message);
      verifyOff(error);
      return false;
    } finally {
      show();
    }
  };
  return { send, reset() { until = 0; show(); } };
}
// 未登录时没有实时推送:找回接口回「邮箱验证已关闭」就重取一次状态,停在找回页的随之切回登录(见 renderResetEntry)
function verifyOff(error) {
  if (error.code === 'err.emailVerifyOff' && !state.account) api(`/api/state${linkQuery ? `?${linkQuery}` : ''}`).then(accept).catch(failure => notify(failure.message));
}
// 忘记密码(邮箱验证开启时才有入口):防枚举,不论邮箱是否注册过都提示同一句;关掉邮箱验证时停在找回页的切回登录
const resetCode = codeButton($('#reset-code-send'));
function renderResetEntry() {
  $('#reset-open').hidden = !state.emailVerify;
  if (!state.emailVerify && !state.account && !$('#reset-form').hidden) showAuth('login');
}
$('#reset-code-send').onclick = async () => {
  const { email } = $('#reset-form').elements;
  if (!email.value.trim() || !email.checkValidity()) return notify(tr('app.email.needEmail'));
  if (await resetCode.send('/api/auth/reset-code', { email: email.value, lang })) notify(tr('app.reset.sent', { email: email.value.trim() }));
};
// 改密补绑邮箱:站长开启邮箱验证、本账号还没绑邮箱时显示邮箱 + 获取验证码 + 验证码;否则整块隐藏、输入框禁用(不进提交的数据)。
// 已绑定的邮箱只读展示;随推送重画,绑好后自动换成已绑定状态
const bindCode = codeButton($('#bind-code-send'));
function renderBindEmail() {
  const email = state.account?.email;
  $('#account-email').hidden = !email;
  setText($('#account-email'), email ? tr('app.account.email', { email }) : '');
  const on = Boolean(state.emailVerify && state.account && !email);
  const form = $('#account-form').elements;
  $('#account-bind-note').hidden = $('#account-bind-email').hidden = $('#account-bind-code').hidden = !on;
  form.email.disabled = form.emailCode.disabled = !on;
}
$('#bind-code-send').onclick = async () => {
  const { email } = $('#account-form').elements;
  if (!email.value.trim() || !email.checkValidity()) return notify(tr('app.email.needEmail'));
  if (await bindCode.send('/api/account/email-code', { email: email.value, lang })) notify(tr('app.email.sent', { email: email.value.trim() }));
};
// 临时访客入口:info 为 /api/state?temp= 回的链接信息,链接失效(或访客已被清退)时为 null,允许返回登录
function showTemp(info) {
  showAuth('temp');
  const form = $('#temp-form');
  setText($('#temp-target'), info ? `${info.label ? `${info.label} · ` : ''}${tr(info.allowTalk ? 'app.temp.target' : 'app.temp.targetListen', { room: info.roomName })}` : tr('app.temp.invalid'));
  $('#temp-back').hidden = Boolean(info);
  form.elements.name.disabled = form.querySelector('[type=submit]').disabled = !info;
}
$('#temp-back').onclick = () => {
  linkTemp = null;
  history.replaceState(null, '', location.pathname + location.search);
  showAuth('login');
};
bindForm('#temp-form', async values => {
  const result = await api('/api/temp-join', { code: linkTemp, name: values.name });
  linkTemp = null;
  history.replaceState(null, '', location.pathname + location.search);
  await signedIn(result);
}, false);
// 更换已绑定邮箱:邮箱验证开启且已绑邮箱时显示;验证码发到新邮箱,凭当前密码(设过密码的账号)与验证码换绑
const changeCode = codeButton($('#change-code-send'));
function renderEmailChange() {
  const has = Boolean(state.account?.hasPassword);
  $('#email-change-form').hidden = !(state.emailVerify && state.account?.email);
  $('#change-password-field').hidden = !has;
  $('#email-change-form').elements.password.required = has;
}
$('#change-code-send').onclick = async () => {
  const { email } = $('#email-change-form').elements;
  if (!email.value.trim() || !email.checkValidity()) return notify(tr('app.email.needEmail'));
  if (await changeCode.send('/api/account/change-email-code', { email: email.value, lang })) notify(tr('app.email.sent', { email: email.value.trim() }));
};
bindForm('#email-change-form', async values => {
  await api('/api/account/change-email', values);
  changeCode.reset();
  notify(tr('app.account.emailChanged'));
}, false);
// 从社区专属入口登录 / 打开:落到该社区;还不是成员时,社区开放加入就引导一键加入,否则提示后回到自己的社区。
// 入口请求不带 X-Guild-Id,否则会覆盖链接指定的目标。每次请求单独计时,不限制人工确认时间。
async function entryState(query) {
  const next = await api('/api/state' + query, undefined, { headers: {}, signal: AbortSignal.timeout(10000) });
  if (!next?.guild?.name || (next.account !== null && !next.account?.id) || (next.member !== null && !next.member?.id)) {
    throw new Error(tr('app.boot.invalid'));
  }
  return next;
}
const stateOf = guildId => entryState(`?guild=${encodeURIComponent(guildId)}`);
async function enterPortal(next) {
  const target = pageGuild || portal?.guildId;
  if (!target || !next.account || next.account.temp || linkInvite) return next;
  if (next.guild?.id !== target) next = await stateOf(target);
  if (next.guild.id !== target) {
    pendingRoom = 0;
    notify(tr('err.guildMissing'));
    return next;
  }
  if (next.member) return next;
  accept(next);
  if (next.guild.publicJoin && document.documentElement.dataset.boot) {
    finishBoot('ready');
    renderRoster();
  }
  if (!next.guild.publicJoin) notify(tr('app.portal.private', { name: next.guild.name }));
  else if (await confirmBox(tr('app.portal.joinConfirm', { name: next.guild.name }))) {
    try {
      return await api('/api/guilds/join', { number: next.guild.number });
    } catch (error) {
      notify(error.message);
    }
  }
  pendingRoom = 0;
  return next.guilds?.length ? stateOf(next.guilds[0].id) : next;
}
async function signedIn(result) {
  result = await enterPortal(result);
  accept(result);
  // 一个社区都没加入的账号连不上实时推送(服务端回 403),停在零社区引导页
  if (result.member) connectEvents();
  // 登录时链接里还带着邀请码(注册已用掉的话,加入接口按已是成员处理,不会再问)
  if (linkInvite) acceptInviteLink();
}

// ===== 账号与安全(个人设置中心的一个分区):打开设置中心时填好 =====
function fillAccount() {
  const form = $('#account-form');
  const has = state.account?.hasPassword;
  $('#account-title').textContent = has ? tr('app.account.security') : tr('app.account.setup');
  $('#account-hint').textContent = has ? tr('app.account.signInAgain') : tr('app.account.setupHint');
  form.elements.username.value = state.account?.username || '';
  // 已绑定的邮箱只读展示,没绑时按需显示补绑区块
  renderBindEmail();
  $('#old-password-field').hidden = !has;
  form.elements.oldPassword.required = Boolean(has);
  renderAccountEve();
}
// 退出登录:资料卡与「账号与安全」分区共用
async function logout() {
  resumeVoice = null;
  stopRetry();
  stopTalk();
  // 先停录并保存到本机
  await voice.stopRecording();
  await api('/api/logout', {}).catch(() => {});
  voice.stopMicTest();
  voice.releaseMic();
  voice.sync(withoutVoice(state));
  $('#settings-dialog').close();
  accept({ label: state.label, guild: state.guild, member: null });
  showAuth('login');
}
$('#logout').onclick = logout;

messageList.addEventListener('click', async event => {
  if (event.target.closest('[data-earlier]')) return showEarlier();
  const button = event.target.closest('#create-invite');
  if (!button) return;
  button.disabled = true;
  try { await createAndCopyInvite(defaultInvite); }
  catch (error) { notify(error.message); }
  finally { button.disabled = false; }
});
function confirmDiscard(signal) {
  const answer = confirmBox(tr('app.ui.discardChanges'), { danger: true });
  signal?.addEventListener('abort', () => confirmDialog.close(), { once: true });
  return answer;
}
const canDiscard = form => !isDirty(form) || confirmDiscard();
for (const dialog of document.querySelectorAll('dialog')) guardDialog(dialog, confirmDiscard);

// 共用确认框(代替原生 confirm / prompt):确定得到 true,取消(取消按钮、关闭、Escape、点遮罩)得到 false;
// 带输入框时确定得到输入的文字,取消得到 null
const confirmDialog = $('#confirm-dialog');
confirmDialog.onclick = event => { if (event.target === confirmDialog) confirmDialog.close(); };
// value:输入框的初始值(如重命名时带上原名)
let pendingConfirm;
function confirmBox(text, { danger = false, input = false, value = '', confirmText } = {}) {
  pendingConfirm?.(false);
  const field = confirmDialog.querySelector('input');
  const ok = $('#confirm-ok');
  const normalize = str => str.trim().replace(/\s+/g, ' ');
  const typed = typeof confirmText === 'string';
  const expected = typed ? normalize(confirmText) : '';
  setText($('#confirm-text'), text);
  setText($('#confirm-prompt'), typed ? tr('app.confirm.type', { text: expected }) : '');
  field.hidden = !input && !typed;
  if (typed) field.removeAttribute('maxlength');
  else field.maxLength = 80;
  field.value = typed ? '' : value;
  field.oninput = () => { ok.disabled = typed && normalize(field.value) !== expected; };
  field.oninput();
  ok.classList.toggle('danger', danger);
  confirmDialog.returnValue = '';
  if (!confirmDialog.open) confirmDialog.showModal();
  (danger ? confirmDialog.querySelector('.dialog-actions .close') : input ? field : ok).focus();
  return new Promise(resolve => {
    pendingConfirm = resolve;
    confirmDialog.onclose = () => {
      if (confirmDialog.open) return;
      pendingConfirm = null;
      confirmDialog.onclose = field.oninput = null;
      resolve(confirmDialog.returnValue === 'ok' && !ok.disabled ? (input ? field.value : true) : (input ? null : false));
    };
  });
}

function bindForm(id, callback, close = true) {
  $(id).onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      if (await callback(Object.fromEntries(new FormData(form))) === false) return;
      finishSave(form, close);
    } catch (error) {
      notify(error.message);
      if (id === '#dm-form' && error.status === 403) refreshDms().catch(failure => notify(failure.message));
      if (error.code === 'err.tempExpired') showTemp(null);
    } finally {
      submit.disabled = id === '#dm-form' ? form.elements.text.disabled : form.id === 'temp-form' && !$('#temp-back').hidden;
    }
  };
}

bindForm('#login-form', async values => signedIn(await api('/api/login', { ...values, remember: values.remember === 'on' })));
bindForm('#register-form', async values => {
  values.invite = registrationInvite();
  if (values.password !== values.confirm) throw new Error(tr('app.account.passwordMismatch'));
  await signedIn(await api('/api/register', { ...values, remember: true }));
});
bindForm('#recover-form', async values => signedIn(await api('/api/recover', { ...values, remember: true })));
bindForm('#reset-form', async values => {
  if (values.password !== values.confirm) throw new Error(tr('app.account.passwordMismatch'));
  const result = await api('/api/auth/reset-password', { email: values.email, code: values.code, password: values.password, remember: true }).catch(error => {
    verifyOff(error);
    throw error;
  });
  await signedIn(result);
  resetCode.reset();
  notify(tr('app.reset.done'));
});
bindForm('#account-form', async values => {
  // 已连接时变化由实时补丁送达,不用接口返回的快照覆盖,避免旧快照覆盖新补丁(补绑的邮箱也随补丁到达,区块随之换成已绑定)
  await api('/api/account', values);
  bindCode.reset();
  notify(tr('app.account.saved'));
});

// ===== 语音 UDP 连通性自测(开服向导第 1 步与站长面板共用):payload 随 Offer 一起提交,ports 为排障提示里的端口段 =====
async function runVoiceProbe(button, out, path, payload, ports) {
  button.disabled = true;
  out.hidden = false;
  out.className = 'setup-probe';
  setText(out, tr('app.probe.testing'));
  try {
    const result = await probeVoice(sdp => api(path, { ...payload, sdp }));
    if (result.mode === 'mesh') setText(out, tr('app.probe.mesh'));
    else {
      out.classList.add(result.ok ? 'ok' : 'fail');
      setText(out, result.ok ? tr('app.probe.ok', { path: tr(result.relay ? 'app.probe.relay' : 'app.probe.direct'), ms: result.ms }) : tr('app.probe.fail', { ports }));
    }
  } catch (error) {
    out.classList.add('fail');
    setText(out, error.message);
  } finally {
    button.disabled = false;
  }
}
const portRange = sfu => (sfu?.port ? `${sfu.port}–${sfu.port + Math.max(1, sfu.workers) - 1}` : '3479–3486');

// ===== 首次开服向导:全新空库且未登录时代替登录窗口。?setup=<密钥> 进来时读进内存并立即从地址栏抹掉 =====
let setupKey = new URLSearchParams(location.search).get('setup') || '';
if (setupKey) history.replaceState(null, '', location.pathname);
let setupStep = 1;
let setupReached = 1;
let setupStatus = null;
// 完成页:提交成功后保留到点「进入」为止(此时已登录,界面在下面渲染好)
let setupResult = null;
const setupForm = $('#setup-form');
const setupOpen = () => Boolean(setupResult || (state.needsSetup && !state.account));
function renderSetup() {
  const open = setupOpen();
  if (open && $('#setup').hidden) startSetup();
  $('#setup').hidden = !open;
}
function startSetup() {
  $('#setup-key-ok').hidden = !setupKey;
  $('#setup-key-field').hidden = Boolean(setupKey);
  renderAccents($('#setup-accent'), '#0284c7', 'setup-accent-custom');
  // 默认选中最后一项(与默认称呼一致)
  renderSetupTerms(setupTerms.at(-1)[0]);
  renderSetupPreview();
  showSetupStep(1);
  api('/api/setup/status').then(status => {
    setupStatus = status;
    renderSetupChecks();
  }).catch(error => notify(error.message));
}
function showSetupStep(step) {
  setupStep = step;
  setupReached = Math.max(setupReached, step);
  for (const panel of setupForm.querySelectorAll('[data-setup-panel]')) panel.hidden = Number(panel.dataset.setupPanel) !== step;
  for (const button of $('#setup-steps').querySelectorAll('[data-setup-go]')) {
    const index = Number(button.dataset.setupGo);
    button.disabled = Boolean(setupResult) || index > setupReached;
    button.toggleAttribute('aria-current', !setupResult && index === step);
    button.classList.toggle('done', Boolean(setupResult) || index < setupReached);
  }
}
$('#setup-steps').onclick = event => {
  const step = Number(event.target.closest('[data-setup-go]')?.dataset.setupGo);
  if (step) showSetupStep(step);
};
// 第 1 步:3 行体检(HTTPS / 语音转发 / 数据与备份),语音转发行内置连通性自测
function renderSetupChecks() {
  const { https, sfu, backup } = setupStatus;
  const row = (title, value, warn, extra = '') => `<div class="setup-check${warn ? ' warn' : ''}"><span class="setup-dot" aria-hidden="true"></span><div><strong>${esc(tr(title))}</strong><small>${value}</small>${extra}</div></div>`;
  const sfuText = !sfu.enabled ? trh('app.setup.mesh') : sfu.running ? trh('app.setup.sfuRunning', { workers: sfu.workers, ports: portRange(sfu) }) : trh('app.setup.sfuDown');
  const probe = `${sfu.localOnly ? `<small class="admin-warn">${esc(tr('app.admin.sfu.localOnly'))}</small>` : ''}<button class="button" type="button" id="setup-probe">${tr('ui.setupProbe')}</button><small class="setup-probe" id="setup-probe-result" hidden></small>`;
  setHtml($('#setup-checks'), row('app.setup.httpsTitle', trh(https ? 'app.setup.httpsOk' : 'app.setup.httpsOff'), !https)
    + row('app.setup.sfuTitle', sfuText, sfu.localOnly || (sfu.enabled && !sfu.running), probe)
    + row('app.setup.dataTitle', backup.enabled ? trh('app.setup.backupOn', { hours: backup.intervalHours, keep: backup.keep }) : trh('app.setup.backupOff'), !backup.enabled));
}
const setupToken = () => setupKey || setupForm.elements.token.value.trim();
$('#setup-checks').onclick = event => {
  const button = event.target.closest('#setup-probe');
  if (!button) return;
  if (!setupToken()) return notify(tr('app.setup.needKey'));
  runVoiceProbe(button, $('#setup-probe-result'), '/api/setup/probe', { token: setupToken() }, portRange(setupStatus.sfu));
};
// 第 3 步:称呼快捷芯片(选中即同步中英文称呼)、主题色、实时品牌预览
let setupTerm = setupTerms.at(-1);
function renderSetupTerms(value) {
  setupTerm = setupTerms.find(([term]) => term === value);
  const box = $('#setup-terms');
  box.querySelectorAll('.chip').forEach(chip => chip.remove());
  box.insertAdjacentHTML('beforeend', setupTerms.map(([term, termEn]) => `<button class="chip${term === value ? ' primary' : ''}" type="button" data-setup-term="${esc(term)}" aria-pressed="${term === value}">${esc(lang === 'en' ? termEn : term)}</button>`).join(''));
}
$('#setup-terms').onclick = event => {
  const term = event.target.closest('[data-setup-term]')?.dataset.setupTerm;
  if (!term) return;
  renderSetupTerms(term);
  renderSetupPreview();
};
const setupAccent = () => setupForm.querySelector('#setup-accent [name=accent]:checked')?.value || $('#setup-accent-custom').value;
function renderSetupPreview() {
  const name = setupForm.elements.guildName.value.trim() || setupStatus?.defaultGuildName || tr('guild.defaultName');
  const preview = $('#setup-preview');
  const face = preview.querySelector('.admin-face');
  face.style.setProperty('--gc', setupAccent());
  face.style.setProperty('--on-gc', onAccent(setupAccent()));
  setText(face, [...name][0]);
  setText(preview.querySelector('strong'), name);
  setText(preview.querySelector('small'), termFor(lang, { term: setupTerm[0], termEn: setupTerm[1] }));
}
$('#setup-accent').addEventListener('input', renderSetupPreview);
setupForm.addEventListener('input', event => {
  const { name } = event.target;
  if (name === 'guildName') renderSetupPreview();
  if (name === 'mode') {
    $('#setup-guild').hidden = event.target.value !== 'guild';
    $('#setup-solo').hidden = event.target.value === 'guild';
  }
  if (name === 'smtpOn') $('#setup-smtp').hidden = !event.target.checked;
  if (name === 'password' || name === 'confirm') renderSetupPassword();
});
// 第 2 步:密码强度与两次一致性实时提示(只作提示,规则以服务端为准)
function renderSetupPassword() {
  const { password, confirm } = setupForm.elements;
  const value = password.value;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(value)).length;
  const level = value.length < 8 ? 'Short' : kinds >= 3 && value.length >= 12 ? 'Strong' : kinds >= 2 ? 'Fair' : 'Weak';
  setText($('#setup-strength'), value ? tr(`app.setup.strength${level}`) : '');
  $('#setup-strength').className = `setup-hint ${level === 'Strong' ? 'ok' : level === 'Fair' ? '' : 'fail'}`;
  const same = confirm.value && confirm.value === value;
  setText($('#setup-match'), confirm.value ? tr(same ? 'app.setup.match' : 'app.account.passwordMismatch') : '');
  $('#setup-match').className = `setup-hint ${same ? 'ok' : 'fail'}`;
}
// 下一步:只校验当前这一步的输入
const validFields = names => names.every(name => setupForm.elements[name].reportValidity());
function checkSetupStep() {
  const { password, confirm } = setupForm.elements;
  if (setupStep === 1 && !setupToken()) {
    notify(tr('app.setup.needKey'));
    setupForm.elements.token.focus();
    return false;
  }
  if (setupStep === 2) {
    if (!validFields(['username', 'name', 'password', 'confirm', 'email'])) return false;
    if (password.value !== confirm.value) {
      notify(tr('app.account.passwordMismatch'));
      confirm.focus();
      return false;
    }
  }
  return true;
}
setupForm.addEventListener('click', event => {
  if (event.target.closest('[data-setup-back]')) showSetupStep(setupStep - 1);
  if (event.target.closest('[data-setup-next]') && checkSetupStep()) showSetupStep(setupStep + 1);
});
// 发信预设:与站长面板一致,只填主机、端口与加密方式
$('#setup-smtp-presets').onclick = event => {
  const host = event.target.closest('[data-smtp-preset]')?.dataset.smtpPreset;
  if (!host) return;
  const mail = setupForm.elements;
  mail.host.value = host;
  mail.port.value = 465;
  mail.secure.value = '1';
  mail.user.focus();
  notify(tr('app.admin.presetFilled', { host }));
};
// 提交:「跳过发信」不带 SMTP;「保存并完成」在勾选了发信时一并提交 SMTP
setupForm.onsubmit = async event => {
  event.preventDefault();
  const f = setupForm.elements;
  const smtp = event.submitter.value === 'save' && f.smtpOn.checked;
  f.host.required = smtp;
  if (smtp && !validFields(['host', 'port', 'from'])) return;
  const createGuild = f.mode.value === 'guild';
  const payload = { token: setupToken(), username: f.username.value, name: f.name.value, password: f.password.value, email: f.email.value, siteName: f.siteName.value, createGuild,
    ...(createGuild ? { guildName: f.guildName.value, term: setupTerm[0], termEn: setupTerm[1], accent: setupAccent(), publicJoin: f.publicJoin.checked } : { allowUserCreateGuild: f.allowUserCreateGuild.checked }),
    ...(smtp && { smtp: { host: f.host.value, port: Number(f.port.value), secure: f.secure.value, user: f.user.value, pass: f.pass.value, from: f.from.value } }) };
  for (const button of setupForm.querySelectorAll('[type=submit]')) button.disabled = true;
  try {
    const result = await api('/api/setup', payload);
    setupResult = result;
    setupKey = '';
    setupForm.reset();
    showSetupDone();
    accept(result.state);
    if (result.state.member) connectEvents();
  } catch (error) {
    notify(error.message);
  } finally {
    for (const button of setupForm.querySelectorAll('[type=submit]')) button.disabled = false;
  }
};
// 完成页:建了社区给 7 天邀请链接与频道号,纯站长给「打开站长管理」
function showSetupDone() {
  const { inviteCode, guildNumber } = setupResult;
  setupForm.hidden = true;
  $('#setup-done').hidden = false;
  $('#setup-done-guild').hidden = !inviteCode;
  $('#setup-done-solo').hidden = Boolean(inviteCode);
  if (inviteCode) {
    $('#setup-invite').value = `${location.origin}${location.pathname}#invite=${encodeURIComponent(inviteCode)}`;
    $('#setup-number').value = String(guildNumber);
  }
  showSetupStep(4);
}
function closeSetup() {
  setupResult = null;
  render();
}
$('#setup-done').onclick = event => {
  const copy = event.target.closest('[data-setup-copy]')?.dataset.setupCopy;
  if (copy) copyText($(`#${copy}`).value, tr('app.setup.copied'));
};
$('#setup-enter').onclick = closeSetup;
$('#setup-plain').onclick = closeSetup;
$('#setup-admin').onclick = () => {
  closeSetup();
  openAdmin();
};
$('#room-heading').onclick = event => {
  if (event.target.closest('#chat-clear-local')) return clearChatLocal();
  if (event.target.closest('[data-share]')) return openShare();
  if (event.target.closest('[data-room-settings]')) openRoomSettings(rooms().find(item => item.id === selected));
};

$('#channels').addEventListener('focusin', event => {
  if (event.target.matches('.room-link')) syncTreeFocus(event.target.dataset.room);
});
function toggleBranch(id) {
  if (collapsed.has(id)) collapsed.delete(id);
  else collapsed.add(id);
  localStorage.setItem('echo-collapsed', JSON.stringify([...collapsed]));
  renderTree();
}
function navigateTree(event) {
  const link = event.target.closest('.room-link');
  if (!link || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  const links = [...event.currentTarget.querySelectorAll('.room-link')];
  const index = links.indexOf(link);
  const expanded = link.getAttribute('aria-expanded');
  const id = link.dataset.room;
  if (event.key === 'ArrowUp') return links[index - 1]?.focus();
  if (event.key === 'ArrowDown') return links[index + 1]?.focus();
  if (event.key === 'ArrowLeft') {
    if (expanded === 'true') return toggleBranch(id);
    const parent = roomFor(id)?.parent;
    return links.find(item => item.dataset.room === parent)?.focus();
  }
  if (expanded === 'false') return toggleBranch(id);
  const next = links[index + 1];
  if (next && roomFor(next.dataset.room)?.parent === id) next.focus();
}
$('#channels').addEventListener('keydown', event => {
  if (event.key.startsWith('Arrow')) return navigateTree(event);
  if (event.key !== 'Enter' || !selected || event.target.closest('[data-room]')?.dataset.room !== selected) return;
  event.preventDefault();
  if (!event.repeat) enterRoom(selected);
});

$('#channels').onclick = event => {
  const toggle = event.target.closest('[data-toggle]')?.dataset.toggle;
  const room = event.target.closest('[data-room]')?.dataset.room;
  const join = event.target.closest('[data-join]')?.dataset.join;
  if (join) {
    // 已经在别的语音频道里:先弹确认抽屉再切(手滑点到隔壁行的耳机,不至于一下子离开正在用的频道);没在语音里时一步进入
    if (state.member?.room && state.member.room !== join) {
      return showMenu(join, `<strong>${esc(roomName(join))}</strong>`, [
        { action: 'room-switch', label: trh('app.room.switchVoice', { room: roomName(state.member.room) }), icon: 'head' },
        { action: 'room-chat', label: tr('app.room.chatOnly'), icon: 'message' },
        { action: 'room-cancel', label: tr('ui.cancel'), icon: 'win-close' },
      ], event.clientX, event.clientY);
    }
    selectRoom(join);
    render();
    return enterRoom(join);
  }
  if (toggle) return toggleBranch(toggle);
  if (room) {
    selectRoom(room);
    render();
    $(`[data-room="${room}"]`)?.focus();
    // 双击频道直接进入(YY 习惯)
    if (event.detail === 2) enterRoom(room);
    else if (isMobile()) setTab('chat');
  }
};

// 拖着的成员 id 列表:拖的是多选里的一人时为整批
let draggedMembers;
// 拖频道(频道行本身)与拖成员(成员行)各记各的,数据类型也分开,互不干扰
let draggedRoom;
document.addEventListener('dragstart', event => {
  draggedRoom = event.target.closest?.('.room-link[draggable="true"]')?.dataset.room;
  if (draggedRoom) {
    event.dataTransfer.setData('application/x-echo-room', draggedRoom);
    event.dataTransfer.effectAllowed = 'move';
    return;
  }
  const id = event.target.closest?.('[draggable="true"][data-member]')?.dataset.member;
  if (!id) return;
  draggedMembers = selectedMembers.has(id) && selectedMembers.size > 1 ? [...selectedMembers] : [id];
  event.dataTransfer.setData('application/x-echo-member', id);
  event.dataTransfer.effectAllowed = 'move';
});
document.addEventListener('dragend', () => {
  draggedMembers = undefined;
  draggedRoom = undefined;
  showRoomDrop(null);
});
document.addEventListener('dragover', event => { if (!event.defaultPrevented && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'none'; } });
document.addEventListener('drop', event => { if (!event.defaultPrevented && event.dataTransfer.types.includes('Files')) event.preventDefault(); });
// 拖频道的落点:目标频道行上 25% / 下 25% 插到它前 / 后(同级排序,显示插入线),中间 50% 移入成为它的子频道(整行高亮);
// 超过 3 层或挪进自己的子孙时不给落点(规则同服务端,见 model.js 的 canPlaceRoom)
function roomDrop(event) {
  if (!draggedRoom || !event.dataTransfer.types.includes('application/x-echo-room')) return;
  const link = event.target.closest?.('.room-link');
  const room = rooms().find(item => item.id === draggedRoom);
  const over = link && rooms().find(item => item.id === link.dataset.room);
  if (!room || !over || over.id === room.id) return;
  const box = link.getBoundingClientRect();
  const y = (event.clientY - box.top) / box.height;
  const zone = y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
  const parent = zone === 'inside' ? over : rooms().find(item => item.id === over.parent) || null;
  if (!canPlaceRoom(room, parent, rooms())) return;
  const siblings = sortRooms(rooms().filter(item => (item.parent || null) === (parent?.id || null) && item.id !== room.id));
  const before = zone === 'inside' ? null : zone === 'before' ? over.id : siblings[siblings.indexOf(over) + 1]?.id ?? null;
  return { link, zone, parent: parent?.id ?? null, before };
}
function showRoomDrop(link, zone) {
  for (const node of document.querySelectorAll('#channels .room-link.drop-before, #channels .room-link.drop-after, #channels .room-link.drop-target')) {
    if (node !== link) node.classList.remove('drop-before', 'drop-after', 'drop-target');
  }
  link?.classList.toggle('drop-before', zone === 'before');
  link?.classList.toggle('drop-after', zone === 'after');
  link?.classList.toggle('drop-target', zone === 'inside');
}
// 落点:频道名那一行,或频道下面的成员行(算作拖进这个频道,不必对准频道名)
const linkAt = node => {
  const row = node?.closest?.('.room-link, .tree-member');
  return row?.classList.contains('tree-member') ? row.parentElement.querySelector(':scope > .room-link') : row;
};
function dropLink(event) {
  const link = linkAt(event.target);
  if (!link || !event.dataTransfer.types.includes('application/x-echo-member')) return;
  const room = rooms().find(item => item.id === link.dataset.room);
  // 拖一批时至少有一人能移进去就给落点(拖动途中有人离开语音的不算)
  if (draggedMembers?.some(id => {
    const member = members().find(item => item.id === id);
    return member && dropFits(member, room);
  })) return link;
}
$('#channels').ondragover = event => {
  if (draggedRoom) {
    const spot = roomDrop(event);
    showRoomDrop(spot?.link, spot?.zone);
    if (!spot) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    return;
  }
  const link = dropLink(event);
  if (!link) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const shown = $('.room-link.drop-target');
  if (shown !== link) shown?.classList.remove('drop-target');
  link.classList.add('drop-target');
};
$('#channels').ondragleave = event => {
  const link = linkAt(event.target);
  if (link && linkAt(event.relatedTarget) !== link) link.classList.remove('drop-target', 'drop-before', 'drop-after');
};
$('#channels').ondrop = event => {
  const spot = roomDrop(event);
  if (spot) {
    event.preventDefault();
    showRoomDrop(null);
    const room = draggedRoom;
    draggedRoom = undefined;
    api('/api/room-move', { room, parent: spot.parent, before: spot.before }).catch(error => notify(error.message));
    return;
  }
  const link = dropLink(event);
  if (!link) return;
  event.preventDefault();
  link.classList.remove('drop-target');
  moveMembers(draggedMembers, link.dataset.room);
  draggedMembers = undefined;
};
// 拖人 / 多选工具条移人:只有本人 → 进频道;只有一人 → 单人调动;多人 → 批量接口。移成后把这些人移出多选
async function moveMembers(ids, room) {
  try {
    if (ids.length > 1) await moveBatch({ members: ids, room }, ids.includes(state.member.id));
    else if (ids[0] !== state.member.id) await api('/api/moderate', { member: ids[0], action: 'move', room });
    else if (!await enterRoom(room)) return;
  } catch (error) {
    return notify(error.message);
  }
  for (const id of ids) selectedMembers.delete(id);
  render();
}
// 批量调动(多选 / 右键频道全体):被移的人里有本人时先停麦(与 enterRoom 一致),按返回的人数给提示
async function moveBatch(body, self) {
  if (self) stopTalk();
  const { moved, skipped } = await api('/api/move-batch', body);
  notify(tr(skipped ? 'app.member.bulkSkipped' : 'app.member.bulkMoved', { moved, skipped, room: roomName(body.room) }));
}
// Ctrl(macOS 为 ⌘)/ Shift + 点击可拖的成员:多选,不打开资料卡与管理菜单(捕获阶段拦下,资料卡的点击监听收不到)。
// Ctrl 切换这一人;Shift 按所在区域(频道树 / 成员列表 / 舞台)的显示顺序,把上次点选的人到这一人之间整段选上
const bulkRows = '#channels .tree-member[draggable="true"], #members .member-row[draggable="true"], #stage .tile[draggable="true"]';
document.addEventListener('click', event => {
  const node = (event.ctrlKey || event.metaKey || event.shiftKey) && event.target.closest(bulkRows);
  if (!node) return;
  event.preventDefault();
  event.stopPropagation();
  const id = node.dataset.member;
  if (event.shiftKey) {
    const list = [...node.closest('#channels, #members, #stage').querySelectorAll(bulkRows)].map(item => item.dataset.member);
    const from = list.indexOf(lastSelectedMember);
    const to = list.indexOf(id);
    for (const item of from === -1 ? [id] : list.slice(Math.min(from, to), Math.max(from, to) + 1)) selectedMembers.add(item);
    if (from === -1) lastSelectedMember = id;
  } else {
    if (!selectedMembers.delete(id)) selectedMembers.add(id);
    lastSelectedMember = id;
  }
  render();
}, true);
$('#bulk-bar').onclick = event => {
  const action = event.target.closest('[data-bulk]')?.dataset.bulk;
  if (action === 'move') dropMenu(event.target.closest('[data-bulk]'), ...bulkMenu());
  if (action === 'clear') {
    clearBulk();
    render();
  }
};

// 进入频道:前端先做权限提示,服务端仍会再次校验
// 返回是否已在该频道(本来就在或进入成功)
async function enterRoom(id) {
  if (!needMember()) return false;
  const room = rooms().find(item => item.id === id);
  if (state.member.room === id) return true;
  if (!canEnter(state.member, room, state.guild, rooms())) {
    if (state.guild.guestsReceptionOnly && state.member.role === 'guest' && room.id !== state.guild.reception) notify(tr('app.room.guestDenied'));
    // 没设最低身份或身份已够:卡在频道权限组上(只设了权限组的频道原先会因取不到最低身份名而报错,点了没反应)
    else if (!room.minRole || rank(state.member.role) <= rank(room.minRole)) notify(tr('app.room.groupDenied', { room: room.name }));
    else notify(tr('app.room.roleDenied', { room: room.name, role: roleText(room.minRole) }));
    return false;
  }
  try {
    stopTalk();
    voice.resumeAudio();
    clearLeaveVoice();
    await api('/api/room', { room: id });
    return true;
  } catch (error) {
    notify(error.message);
    return false;
  }
}

// 根据权限生成成员菜单项
function canManageMemberRow(member) {
  const self = state.member;
  if (!self || !state.members || member.id === self.id) return false;
  const room = roomOf(member);
  const groups = groupDefs();
  return Boolean((room?.mode === 'queue' && canManageQueue(self, room, groups, rooms()))
    || (!member.temp && (self.role === 'owner' || canChangeRole(self, member, room, roomFor(member.scope), rooms())
      || (groups.length && (isGlobal(self.role) || (canAssignAnyGroup(self, groups) && canOutrank(self, member, groups))))))
    || canModerate(self, member, room, groups, 'mute', rooms())
    || (member.room && canModerate(self, member, room, groups, 'move', rooms()))
    || canKickGuild(self, member, groups));
}

function menuItems(member) {
  const self = state.member;
  if (!self || !state.members || member.id === self.id) return [];
  const items = self.temp || member.temp ? [] : [{ action: 'dm', label: tr('app.member.dm'), icon: 'message' }];
  const room = roomOf(member);
  // 麦序管理
  if (room?.mode === 'queue' && canManageQueue(self, room, groupDefs(), rooms())) {
    const list = room.queue?.list || [];
    const index = list.indexOf(member.id);
    if (index === -1) items.push({ action: 'q-add', label: tr('app.queue.addMember'), icon: 'mic' });
    else {
      if (index > 0) items.push({ action: 'q-up', label: tr('app.queue.moveUp'), icon: 'up' });
      if (index < list.length - 1) items.push({ action: 'q-down', label: tr('app.queue.moveDown'), icon: 'down' });
      items.push({ action: 'q-remove', label: tr('app.queue.removeMember'), icon: 'mic-off' });
    }
  }
  if (!member.temp && canChangeRole(self, member, room, roomFor(member.scope), rooms())) items.push({ action: 'role', label: tr('app.member.role'), icon: 'badge' });
  // 身份组:MA 及以上可设;持「分配身份组」能力的只能给权力低于自己的人设(社区里还没有任何组时不出现;能动哪些组由弹窗与服务端按 canAssignGroup 判断)
  if (!member.temp && (isGlobal(self.role) || (canAssignAnyGroup(self, groupDefs()) && canOutrank(self, member, groupDefs()))) && state.groups?.length) items.push({ action: 'groups', label: tr('app.member.groups'), icon: 'users' });
  if (canModerate(self, member, room, groupDefs(), 'mute', rooms())) {
    // 管辖对方所在频道的 CA / CA2 按频道禁言,其余全社区禁言(与服务端一致)
    const muted = roles[self.role].scoped && manages(self, room, rooms()) ? member.mutedIn.includes(self.scope) : member.muted;
    items.push({ action: muted ? 'unmute' : 'mute', label: muted ? tr('app.member.unmute') : tr('app.member.mute'), icon: 'chat-off' });
  }
  if (member.room && canModerate(self, member, room, groupDefs(), 'move', rooms())) {
    if (rooms().some(room => moveTarget(member, room))) items.push({ action: 'move', label: tr('app.member.move'), icon: 'speaker' });
    items.push({ action: 'kick-room', label: tr('app.member.disconnect'), icon: 'out', danger: true });
  }
  if (canKickGuild(self, member, groupDefs())) {
    items.push({ action: 'kick-guild', label: trh('app.member.kick'), icon: 'out', danger: true, confirm: tr('app.member.kickConfirm', { name: member.name }) });
    items.push({ action: 'ban', label: tr('app.member.ban'), icon: 'ban', danger: true });
    // 重置密码仅频道所有者可用;已绑定外部身份的成员走外部登录,不显示
    if (self.role === 'owner' && !member.gameIdentity && !member.temp) items.push({ action: 'reset-password', label: tr('app.member.resetPassword'), icon: 'lock' });
  }
  // 转让频道所有者:只有频道所有者能把它转给本社区的其他成员
  if (self.role === 'owner' && !member.temp) items.push({ action: 'transfer-owner', label: tr('app.member.transferOwner'), icon: 'crown', danger: true });
  return items;
}

function openMenu(id, x, y) {
  const member = members().find(item => item.id === id);
  const items = member ? menuItems(member) : [];
  // 右键的是多选里的一人(含本人):最上面加「批量移至频道」
  const bulk = selectedMembers.has(id) && selectedMembers.size > 1 ? [{ action: 'bulk-move', label: trh('app.member.bulkMoveTo', { count: selectedMembers.size }), icon: 'users' }] : [];
  const volume = member && state.member && member.id !== state.member.id;
  if (!member || (!volume && !items.length && !bulk.length)) return false;
  // 其下一行:调节听到这位成员的音量(只影响本机)
  showMenu(id, `<strong>${esc(member.name)}</strong> · ${esc(roleTitle(member))}`, [...bulk, ...(volume ? [{ html: `<div class="menu-volume">${memberVolume(member)}</div>` }] : []), ...items], x, y);
  return true;
}

function openRoomMenu(id, x, y) {
  const room = rooms().find(item => item.id === id);
  const self = state.member;
  const items = [
    { action: 'room-enter', label: tr('app.room.enter'), icon: 'speaker' },
    { action: 'room-share', label: tr('app.room.share'), icon: 'link' },
  ];
  // 个人旁听:人在别的语音频道,多听一个自己管理的频道(只在转发模式下)
  if (state.sfu && canPersonalListen(self, room, state.guild, rooms())) items.push({ action: 'room-listen', label: tr(self.listening.includes(room.id) ? 'app.room.listenStop' : 'app.room.listenStart'), icon: 'head' });
  // 把本频道的人(含在这里的本人)一起调到别的频道:本频道里有可调动的成员、且有能调过去的频道
  if (moveAllTargets(room).length) items.push({ action: 'room-move-all', label: tr('app.room.moveAll'), icon: 'users' });
  if (canManageRoom(self, room, groupDefs(), rooms())) {
    items.push({ action: 'room-settings', label: tr('app.room.edit'), icon: 'gear' });
    for (const [mode, { name }] of Object.entries(modes)) {
      items.push({ action: `room-mode-${mode}`, label: tr(name), checked: mode === (room.mode || 'free') });
    }
    if (roomDepth(room, rooms()) < maxRoomDepth) items.push({ action: 'room-add', label: tr('app.room.addSubchannel'), icon: 'plus' });
  }
  // 同级上移 / 下移(触屏与键盘用户的排序入口):持「管理频道」能力
  if (self && hasPerm(self, 'manageRooms', groupDefs())) {
    const siblings = sortRooms(rooms().filter(item => (item.parent || null) === (room.parent || null)));
    const index = siblings.indexOf(room);
    if (index > 0) items.push({ action: 'room-up', label: tr('app.room.moveUp'), icon: 'up' });
    if (index < siblings.length - 1) items.push({ action: 'room-down', label: tr('app.room.moveDown'), icon: 'down' });
  }
  const reception = rooms().find(item => item.id === state.guild.reception);
  if (isGlobal(self?.role) && room.id !== reception.id) items.push({ action: 'room-reception', label: tr('app.room.setReception') });
  // 清空全员公屏(删服务器上本频道的全部消息,不连带子频道):频道管理者
  if (canManageRoom(self, room, groupDefs(), rooms())) items.push({ action: 'room-clear', label: tr('app.room.clearChat'), icon: 'trash', danger: true });
  if (self && canDeleteRoom(self, room, rooms().find(item => item.id === room.parent), holdsReception(room, reception, rooms()), groupDefs(), rooms())) {
    items.push({ action: 'room-delete', label: tr('app.room.delete'), icon: 'out', danger: true });
  }
  showMenu(id, `<strong>${esc(room.name)}</strong> #${room.num || ''}`, items, x, y);
}

let menuInvoker;
function showMenu(id, header, items, x, y) {
  if ($('#context-menu').hidden) menuInvoker = document.activeElement;
  const menu = $('#context-menu');
  menu.dataset.target = id;
  menu.style.transformOrigin = '';
  // 图标槽:菜单里只要有一项带图标或勾选,其余项也留出等宽的空位,文字才对得齐;勾选的对勾放在图标槽里
  // items 也可以直接给一段拼好的 HTML(同主域频道列表:每行两个按钮)
  const slot = Array.isArray(items) && items.some(item => item.icon || item.checked !== undefined);
  menu.innerHTML = `<header>${header}</header>${!Array.isArray(items) ? items : items.map(item => item.html ?? `<button type="button" role="menuitem" data-menu="${item.action}" class="${item.danger ? 'danger' : ''}"${item.disabled ? ' disabled' : ''}${item.checked ? ' aria-current="true"' : ''}>${item.icon ? icon(item.icon) : item.checked ? icon('check') : slot ? '<svg aria-hidden="true"></svg>' : ''}${item.label}</button>`).join('')}`;
  // 标题只占一行,过长的昵称截断,完整内容放悬停提示
  menu.querySelector('header').title = menu.querySelector('header').textContent;
  menu.hidden = false;
  // 防止菜单超出窗口
  menu.style.left = '8px';
  menu.style.right = '';
  if (menu.offsetWidth > innerWidth - 16) menu.style.right = '8px';
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  focusMenuItem([...menu.querySelectorAll('button:enabled')], 0);
}
function focusMenuItem(buttons, index) {
  buttons.forEach((button, i) => { button.tabIndex = i === index ? 0 : -1; });
  buttons[index]?.focus();
}
function closeMenu() {
  const menu = $('#context-menu');
  if (menu.hidden) return;
  menu.hidden = true;
  if (menuInvoker && !menuInvoker.isConnected) {
    const key = ['data-room', 'data-guild-id', 'data-member', 'data-action', 'data-join'].find(attr => menuInvoker.hasAttribute(attr));
    if (menuInvoker.id) menuInvoker = document.getElementById(menuInvoker.id);
    else if (key) menuInvoker = $(`${menuInvoker.localName}[${key}="${CSS.escape(menuInvoker.getAttribute(key))}"]`);
  }
  menuInvoker?.focus({ preventScroll: true });
  menuInvoker = null;
}
$('#context-menu').addEventListener('keydown', event => {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.target.matches('input')) return;
  const buttons = [...event.currentTarget.querySelectorAll('button:enabled')];
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  focusMenuItem(buttons, next);
});
function renderDmMenu() {
  const items = [...dmLast].sort((a, b) => messageOrder(b[1], a[1])).map(([peer, last]) => {
    const label = `${unreadDm(peer, last) ? '● ' : ''}${dmMember(peer).name}: ${[...last.text].slice(0, 16).join('')}`;
    return { action: `dm-peer-${esc(peer)}`, label: `<span class="truncate" title="${esc(label)}">${esc(label)}</span>` };
  });
  if (!items.length) items.push({ action: '', label: tr('app.dm.noThreads'), disabled: true });
  const rect = $('#dm-open').getBoundingClientRect();
  showMenu('dms', tr('app.member.dm'), items, rect.left, rect.bottom);
}
$('#dm-open').onclick = () => refreshDms(true).catch(error => notify(error.message));
// 下拉菜单:贴着按钮上方弹出(状态栏在窗口底部)
function dropMenu(button, header, items) {
  const rect = button.getBoundingClientRect();
  showMenu('', header, items, rect.left, rect.top);
  const menu = $('#context-menu');
  menu.style.top = `${Math.max(8, rect.top - menu.offsetHeight - 4)}px`;
  menu.style.transformOrigin = 'bottom left';
}

// ===== 同主域多频道切换(服务端配了 HUB_DOMAIN 才有):书签存在跨子域名的 Cookie rv_guilds 里,读写规则在 model.js =====
// hubDomain 只随 GET /api/state 下发,所以单独记着,不放进会被整份替换的 state
let hubDomain = '';
let hubSaved = '';
const hubList = () => (hubDomain ? readHubGuilds(document.cookie, hubDomain) : []);
const hubDot = item => `<i class="hub-dot" style="--c:${item.c || '#0284c7'}"></i>`;
function writeHub(list) {
  document.cookie = hubCookie(list, hubDomain, location.protocol === 'https:');
  renderHub();
}
// 顶栏入口:书签里有 2 个以上才出现;登录窗口底部列出除当前站点外的其余几个
function renderHub() {
  const list = hubList();
  $('#hub-open').hidden = !state.member || list.length < 2;
  const others = list.filter(item => item.h !== location.host);
  $('#auth-hub').hidden = !others.length;
  setHtml($('#auth-hub'), others.length ? `<small>${trh('app.hub.title')}</small><div>${others.map(item => `<a class="chip" href="https://${esc(item.h)}" title="${esc(item.h)}">${hubDot(item)}<span class="truncate">${esc(item.n || item.h)}</span></a>`).join('')}</div>` : '');
}
// 登录后把当前站点记到书签最前;社区名、主色变了也重写
function saveHub() {
  if (!hubDomain || !state.member || state.account.temp) return;
  const entry = { h: location.host, n: [...state.guild.name].slice(0, 24).join(''), c: state.guild.accent || '#0284c7' };
  const key = JSON.stringify(entry);
  if (key === hubSaved) return;
  hubSaved = key;
  writeHub([entry, ...hubList().filter(item => item.h !== entry.h)]);
}
$('#hub-open').onclick = event => {
  const rect = event.currentTarget.getBoundingClientRect();
  showMenu('', trh('app.hub.title'), hubList().map(item => {
    const here = item.h === location.host;
    return `<div class="hub-row"><button type="button" role="menuitem" data-menu="hub-go" data-host="${esc(item.h)}"${here ? ' aria-current="true"' : ''}>${hubDot(item)}<span class="hub-text"><span class="truncate">${esc(item.n || item.h)}</span><small class="truncate">${esc(item.h)}</small></span>${here ? icon('check') : ''}</button><button type="button" class="ghost-icon" data-menu="hub-remove" data-host="${esc(item.h)}" title="${tr('app.hub.remove')}" aria-label="${tr('app.hub.remove')}">${icon('win-close')}</button></div>`;
  }).join(''), rect.left, rect.bottom + 4);
};
async function hubAction(action, host) {
  const item = hubList().find(entry => entry.h === host);
  if (action === 'hub-remove') return writeHub(hubList().filter(entry => entry.h !== host));
  if (!item || host === location.host) return;
  // 人在语音里:先确认,免得误触断麦
  if (state.member?.room && !await confirmBox(tr('app.hub.leaveConfirm', { name: item.n || host }))) return;
  location.href = `https://${host}`;
}

// ===== 左侧社区栏(单服多社区):登录后常驻,列出已加入的社区,底部「+」加入或新建 =====
// 切换浏览的社区:不重连实时连接,服务端随后在这条连接上推新社区的整份快照(语音、私聊都不动)
async function switchGuild(id) {
  if (!id || (id === state.guild?.id && state.member)) return;
  try {
    const next = await api('/api/guilds/view', { guild: id });
    // 实时连接断着时直接用接口回的快照;连着时等推送(免得与途中旧社区的补丁交错)
    if (!connected) accept(next);
  } catch (error) {
    notify(error.message);
  }
}
const guildInitial = item => [...(item.name || '').trim()][0] || '#';
function guildTip(item) {
  return [item.name, tr(roles[item.role]?.name || 'role.member'), item.inVoice && tr('app.guilds.inVoice')].filter(Boolean).join(' · ');
}
function renderRail() {
  const list = state.account && !state.account.temp && !standalone() ? state.guilds || [] : null;
  $('#guild-rail').hidden = !list;
  $('#admin-top').hidden = !(standalone() && state.superAdmin);
  setTip($('#admin-top'), tr('ui.adminTitle'));
  if (paneApp.classList.contains('has-rail') !== Boolean(list)) {
    paneApp.classList.toggle('has-rail', Boolean(list));
    fitPaneWidths();
  }
  paneApp.classList.toggle('no-guild', Boolean(list && !list.length));
  if (!list) return;
  setTip($('#guild-add-open'), tr('app.guilds.add'));
  // 站长入口:只有站长看得到
  $('#admin-open').hidden = !state.superAdmin;
  setTip($('#admin-open'), tr('ui.adminTitle'));
  patchRows($('#guild-list'), list.map(item => {
    const current = Boolean(state.member) && item.id === state.guild?.id;
    const count = item.unread > 99 ? '99+' : String(item.unread || '');
    const face = item.logo ? `<img src="/files/${esc(item.logo)}" alt="">` : `<span class="gi-initial">${esc(guildInitial(item))}</span>`;
    // 选中:左侧一条高的主色指示条;有未读(没被 @):左侧一小段低调的点;被 @:右下角红底数字;在语音里:右上角绿色小喇叭。
    // 没设主色的社区用默认星际青蓝(不用 var(--green):它随正在看的社区的主色变,图标会跟着变色)
    const flags = `${current ? ' current' : item.unread && !item.mention ? ' unread' : ''}`;
    const tip = guildTip(item);
    return { key: `guild:${item.id}`, html: `<button class="guild-icon${flags}" type="button" data-guild-id="${esc(item.id)}" title="${esc(tip)}" aria-label="${esc(tip)}"${current ? ' aria-current="true"' : ''} style="--gc:${esc(item.accent || '#0284c7')};--on-gc:${onAccent(item.accent)}"><i class="gi-pill" aria-hidden="true"></i><span class="gi-face">${face}</span>${item.inVoice ? `<b class="gi-voice">${icon('speaker')}</b>` : ''}${item.mention ? `<b class="gi-badge" aria-label="${trh('app.unread.mention', { count })}">${count || '@'}</b>` : ''}</button>` };
  }));
}
$('#admin-top').onclick = () => openAdmin();
$('#guild-rail').onclick = event => {
  if (event.target.closest('#guild-add-open')) return openGuildAdd();
  if (event.target.closest('#admin-open')) return openAdmin();
  const id = event.target.closest('[data-guild-id]')?.dataset.guildId;
  if (id) switchGuild(id);
};
// 社区图标的右键菜单 / 手机长按抽屉:切换、复制频道号、退出、解散
function openGuildMenu(id, x, y) {
  const item = state.guilds?.find(entry => entry.id === id);
  if (!item) return;
  const items = [];
  if (!(state.member && id === state.guild?.id)) items.push({ action: 'guild-view', label: tr('app.guilds.switch'), icon: 'speaker' });
  items.push({ action: 'guild-copy', label: tr('ui.copyNumber'), icon: 'copy' });
  if (item.role !== 'owner') items.push({ action: 'guild-leave', label: tr('app.guilds.leave'), icon: 'out', danger: true });
  // 解散:该社区的频道所有者或站长;服务器上只剩这一个社区时由服务端拒绝(err.lastGuild)
  if (item.role === 'owner' || state.superAdmin) items.push({ action: 'guild-delete', label: tr('app.guilds.delete'), icon: 'trash', danger: true });
  showMenu(id, `<strong>${esc(item.name)}</strong> ${trh('app.guild.number', { number: item.number })}`, items, x, y);
}
async function guildAction(action, id) {
  const item = state.guilds?.find(entry => entry.id === id);
  if (!item) return;
  if (action === 'guild-view') return switchGuild(id);
  if (action === 'guild-copy') return copyText(String(item.number), tr('app.guild.idCopied'));
  const leave = action === 'guild-leave';
  if (!await confirmBox(tr(leave ? 'app.guilds.leaveConfirm' : 'app.guilds.deleteConfirm', { name: item.name }), { danger: true, confirmText: leave ? undefined : item.name })) return;
  try {
    // 退出 / 解散后实时连接由服务端改看别的社区(一个都不剩时推 kicked,转到零社区引导页)
    await api(leave ? '/api/guilds/leave' : '/api/guilds/delete', { guild: id });
    $('#guild-dialog').close();
    notify(tr(leave ? 'app.guilds.left' : 'app.guilds.deleted', { name: item.name }));
  } catch (error) {
    notify(error.message);
  }
}

// ===== 加入或新建社区(社区栏底部「+」、零社区引导页、已登录时打开邀请链接)=====
// 输入框认三种:完整邀请链接(?invite= / #invite=)、邀请码、8 位纯数字频道号(须对方社区开启「凭频道号加入」)
function joinPayload(raw) {
  const value = raw.trim();
  const link = value.match(/[#?&]invite=([^&#\s]+)/)?.[1];
  if (link) {
    try { return { code: decodeURIComponent(link) }; } catch { return { code: link }; }
  }
  return /^\d{8}$/.test(value) ? { number: Number(value) } : { code: value };
}
// 加入 / 新建成功:接口回的是新社区的快照。实时连接连着就让它改看新社区,没连(零社区账号)就用这份快照并连上
async function enterGuild(next) {
  if (connected && events?.readyState !== EventSource.CLOSED) return switchGuild(next.guild.id);
  accept(next);
  connectEvents();
}
async function joinGuild(raw) {
  const next = await api('/api/guilds/join', joinPayload(raw));
  await enterGuild(next);
  notify(tr('app.guilds.joined', { name: next.guild.name }));
  return next.guild.id;
}
const guildAddDialog = $('#guild-add-dialog');
function showGuildTab(tab) {
  for (const button of guildAddDialog.querySelectorAll('[data-guild-tab]')) button.setAttribute('aria-selected', String(button.dataset.guildTab === tab));
  for (const panel of guildAddDialog.querySelectorAll('[data-guild-panel]')) panel.hidden = panel.dataset.guildPanel !== tab;
  guildAddDialog.querySelector(`[data-guild-panel="${tab}"] input`)?.focus();
}
// 发现公开社区(「加入社区」弹窗与零社区引导页各一份,共用这一套):打开时拉一次默认列表,输入后 200ms 防抖搜索,序号让迟到的旧结果作废。
// 未加入的「加入」走凭频道号加入,已加入的「前往」直接切过去;成功后关掉弹窗
function discover(box) {
  const input = box.querySelector('input');
  const list = box.querySelector('.discover-list');
  let run = 0;
  let timer;
  async function load() {
    const mine = ++run;
    const q = input.value.trim();
    try {
      const { guilds } = await api(`/api/guilds/public?q=${encodeURIComponent(q)}`);
      if (mine !== run) return;
      setHtml(list, guilds.length ? guilds.map(item => {
        const face = item.logo ? `<img src="/files/${esc(item.logo)}" alt="">` : esc(guildInitial(item));
        const meta = `${trh('app.guild.number', { number: item.number })} \xB7 ${trh('app.discover.members', { count: item.memberCount })}`;
        const action = item.joined ? `<button class="button" type="button" data-discover-go="${esc(item.id)}">${tr('app.discover.go')}</button>`
          : `<button class="button primary" type="button" data-discover-join="${item.number}">${tr('app.discover.join')}</button>`;
        return `<div class="ban-row"><span class="admin-face" style="--gc:${esc(item.accent || '#0284c7')};--on-gc:${onAccent(item.accent)}">${face}</span><div><strong class="truncate" title="${esc(item.name)}">${esc(item.name)}</strong>`
          + `<small class="truncate">${meta}</small>${item.intro ? `<small class="truncate" title="${esc(item.intro)}">${esc(item.intro)}</small>` : ''}</div>${action}</div>`;
      }).join('') : `<p class="empty">${tr(q ? 'app.discover.noMatch' : 'app.discover.none')}</p>`);
    } catch (error) {
      if (mine === run) notify(error.message);
    }
  }
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(load, 200);
  };
  list.onclick = async event => {
    const go = event.target.closest('[data-discover-go]')?.dataset.discoverGo;
    const join = event.target.closest('[data-discover-join]');
    if (go) {
      guildAddDialog.close();
      return switchGuild(go);
    }
    if (!join) return;
    join.disabled = true;
    try {
      await joinGuild(join.dataset.discoverJoin);
      guildAddDialog.close();
    } catch (error) {
      notify(error.message);
      join.disabled = false;
    }
  };
  return () => {
    clearTimeout(timer);
    input.value = '';
    load();
  };
}
const refreshDiscover = discover($('#guild-discover'));
const refreshEmptyDiscover = discover($('#empty-discover'));
function openGuildAdd(tab = 'join') {
  // 不能建社区时只有「加入」
  $('#guild-add-tabs').hidden = !state.canCreateGuild;
  refreshDiscover();
  const create = $('#guild-create-form');
  create.elements.lang.value = lang === 'en' ? 'en' : 'zh-CN';
  renderAccents($('#guild-create-accent'), '#0284c7', 'guild-create-accent-custom');
  trackForm(create);
  guildAddDialog.showModal();
  showGuildTab(state.canCreateGuild ? tab : 'join');
}
$('#guild-add-tabs').onclick = event => {
  const tab = event.target.closest('[data-guild-tab]')?.dataset.guildTab;
  if (tab) showGuildTab(tab);
};
bindForm('#guild-join-form', values => joinGuild(values.code));
bindForm('#guild-create-form', async values => {
  const next = await api('/api/guilds', { name: values.name, intro: values.intro, lang: values.lang, accent: values.accent || $('#guild-create-accent-custom').value });
  await enterGuild(next);
  notify(tr('app.guilds.created', { name: next.guild.name }));
});
// 零社区引导页:登录用户名 / 昵称、内嵌加入框、能建社区时的「新建」、退出登录
function renderEmptyGuild() {
  const empty = Boolean(state.account && !state.guilds?.length);
  // 引导页刚出现时拉一次公开社区列表
  if (empty && $('#empty-guild').hidden) refreshEmptyDiscover();
  $('#empty-guild').hidden = !empty;
  if (!empty) return;
  const who = state.account.username ? `${state.account.name} (@${state.account.username})` : state.account.name;
  setText($('#empty-guild-name'), who);
  setTip($('#empty-guild-name'), who);
  $('#empty-create').hidden = !state.canCreateGuild;
  // 零社区的站长:社区栏没有图标可点,在这里直达站长管理
  $('#empty-admin').hidden = !state.superAdmin;
}
$('#empty-admin').onclick = () => openAdmin();
bindForm('#empty-join-form', values => joinGuild(values.code), false);
$('#empty-create').onclick = () => openGuildAdd('create');
$('#empty-logout').onclick = logout;
// 已登录时打开带邀请码的链接:先看是哪个社区,确认后加入并切过去。已是该社区成员(或邀请码无效,服务端回的是自己的社区)时不问,直接交给加入接口
async function acceptInviteLink() {
  const code = linkInvite;
  try {
    // 不带 X-Guild-Id，让服务端按邀请码找社区。加入确认前保留目标频道。
    const target = await fetch(`/api/state?invite=${encodeURIComponent(code)}`).then(response => response.json());
    if (!target.member && !await confirmBox(tr('app.guilds.inviteConfirm', { name: target.guild.name }))) {
      pendingRoom = 0;
      return;
    }
    pendingRoomGuild = await joinGuild(`#invite=${encodeURIComponent(code)}`);
  } catch (error) {
    pendingRoom = 0;
    notify(error.message);
  } finally {
    linkInvite = null;
    history.replaceState(null, '', location.pathname);
    openPendingRoom();
  }
}

document.addEventListener('contextmenu', event => {
  const invoker = event.target.closest('button[data-guild-id], button[data-room], button[data-member], [data-member][tabindex]');
  invoker?.focus({ preventScroll: true });
  const guildId = event.target.closest('#guild-rail [data-guild-id]')?.dataset.guildId;
  if (guildId) {
    event.preventDefault();
    return openGuildMenu(guildId, event.clientX, event.clientY);
  }
  const id = event.target.closest('[data-member]')?.dataset.member;
  const room = event.target.closest('#channels [data-room]')?.dataset.room;
  if (room && state.member) {
    event.preventDefault();
    openRoomMenu(room, event.clientX, event.clientY);
  } else if (id && openMenu(id, event.clientX, event.clientY)) event.preventDefault();
  else if (!event.target.closest('input, textarea, [contenteditable], .message p') && getSelection().isCollapsed) event.preventDefault();
});

// ===== 悬停提示 =====
const tooltip = $('#tooltip');
let tipTarget;
let tipTimer;
let tipDescription;
const tipObserver = new MutationObserver(() => {
  if (!tipTarget.isConnected) hideTooltip();
});

function hideTooltip() {
  if (tipDescription !== undefined) {
    if (tipDescription === null) tipTarget.removeAttribute('aria-describedby');
    else tipTarget.setAttribute('aria-describedby', tipDescription);
    tipDescription = undefined;
  }
  clearTimeout(tipTimer);
  tipObserver.disconnect();
  tipTarget = null;
  tooltip.hidden = true;
  if (tooltip.parentElement !== document.body) $('#context-menu').after(tooltip);
}

for (const type of ['mouseover', 'focusin']) document.addEventListener(type, event => {
  if (type === 'focusin' && !event.target.matches?.(':focus-visible')) return;
  const target = event.target.closest('[title], [data-tip]');
  if (!target || target === tipTarget) return;
  hideTooltip();
  // 同时清除祖先的 title，避免浏览器回退到祖先的原生提示。
  for (let node = target; node; node = node.parentElement?.closest('[title]')) {
    if (!node.hasAttribute('title')) continue;
    node.dataset.tip = node.getAttribute('title');
    if (node.dataset.tip && !node.textContent.trim() && !node.hasAttribute('aria-label') && !node.hasAttribute('aria-labelledby')) {
      node.setAttribute('aria-label', node.dataset.tip);
      tipLabels.add(node);
    }
    node.removeAttribute('title');
  }
  if (!target.dataset.tip) return;
  tipTarget = target;
  tipTimer = setTimeout(() => {
    if (!target.isConnected) return hideTooltip();
    // 原生模态弹窗位于顶层，提示需要在同一个弹窗内显示。
    target.closest('dialog')?.append(tooltip);
    tooltip.textContent = target.dataset.tip;
    if (target.getAttribute('aria-label') !== target.dataset.tip) {
      tipDescription = target.getAttribute('aria-describedby');
      target.setAttribute('aria-describedby', [tipDescription, tooltip.id].filter(Boolean).join(' '));
    }
    tooltip.style.left = '8px';
    tooltip.hidden = false;
    const { offsetWidth: width, offsetHeight: height } = tooltip;
    const rect = target.getBoundingClientRect();
    const left = rect.left + (rect.width - width) / 2;
    const top = rect.bottom + 6;
    tooltip.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
    tooltip.style.top = `${top + height <= innerHeight ? top : rect.top - height - 6}px`;
    tipObserver.observe(document.body, { childList: true, subtree: true });
  }, 400);
});
for (const type of ['mouseout', 'focusout']) document.addEventListener(type, event => {
  if (tipTarget && !tipTarget.contains(event.relatedTarget)) hideTooltip();
});
window.addEventListener('mousedown', hideTooltip, true);
window.addEventListener('keydown', hideTooltip, true);
document.addEventListener('scroll', hideTooltip, true);
window.addEventListener('blur', hideTooltip);

document.addEventListener('click', event => {
  if (!matchMedia('(hover: none)').matches) return;
  const row = event.target.closest('.message');
  const active = document.querySelector('.message.active');
  if (active && active !== row) active.classList.remove('active');
  if (row && !event.target.closest('a, button, img, input, select, textarea, [role="button"], [contenteditable], [data-member], .reaction')) row.classList.toggle('active');
}, true);

document.addEventListener('pointerdown', event => { if (!event.target.closest('#context-menu')) closeMenu(); });
function dismissLayer(event) {
  if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  // Modal dialogs own native cancellation and unsaved-form confirmation.
  if ($('dialog:modal')) return;
  if (!$('#chat-form .mention-picker').hidden) ctx.closeMentions();
  else if (!$('#context-menu').hidden) closeMenu();
  else if (!$('#profile-card').hidden) ctx.closeProfile();
  else if (!netPop.hidden) closeNet();
  else if (dmDialog.open && dmDialog.contains(document.activeElement)) dmDialog.close();
  else if (memberSearch.value) clearSearch.click();
  else if (selectedMembers.size) {
    clearBulk();
    render();
  } else return;
  event.preventDefault();
  event.stopPropagation();
}
document.addEventListener('keydown', dismissLayer);
window.addEventListener('blur', closeMenu);

$('#context-menu').onclick = async event => {
  const action = event.target.closest('[data-menu]')?.dataset.menu;
  if (!action) return;
  const id = $('#context-menu').dataset.target;
  closeMenu();
  if (action.startsWith('hub-')) return hubAction(action, event.target.closest('[data-menu]').dataset.host);
  if (action.startsWith('guild-')) return guildAction(action, id);
  if (action.startsWith('pick-mode-')) {
    // 换说话方式:正在说的(含语音保持中的)立即停
    stopTalk();
    settings.mode = action.slice('pick-mode-'.length);
    saveSettings();
    return renderVoice();
  }
  if (action.startsWith('pick-target-')) {
    selectTarget(action.slice('pick-target-'.length));
    return renderVoice();
  }
  if (action.startsWith('room-')) {
    const room = rooms().find(item => item.id === id);
    if (!room) return;
    if (action === 'room-enter') return enterRoom(id);
    // 手机「进语音」确认抽屉的两项:切过去(与桌面端双击一样先选中),或只看这个频道的聊天;「取消」不带动作,关掉菜单即可
    if (action === 'room-switch' || action === 'room-chat') {
      selectRoom(id);
      render();
      return action === 'room-chat' ? setTab('chat') : enterRoom(id);
    }
    if (action === 'room-share') {
      selectRoom(id);
      render();
      return openShare();
    }
    if (action === 'room-listen') return api('/api/listen', { room: id, enabled: !state.member.listening.includes(id) }).catch(error => notify(error.message));
    // 移动本频道成员:原地换成目标频道清单,选定后由服务端逐人校验(本人在这个频道且进得去目标时一并移过去)
    if (action === 'room-move-all') return showMenu(id, trh('app.room.moveAllTitle', { room: room.name }), targetItems(moveAllTargets(room), 'room-to-'), event.clientX, event.clientY);
    if (action.startsWith('room-to-')) return moveBatch({ fromRoom: id, room: action.slice('room-to-'.length) }, state.member.room === id).catch(error => notify(error.message));
    if (action === 'room-settings') return openRoomSettings(room);
    if (action === 'room-add') return openChannelDialog(id);
    if (action === 'room-up' || action === 'room-down') {
      const siblings = sortRooms(rooms().filter(item => (item.parent || null) === (room.parent || null)));
      const index = siblings.indexOf(room);
      // 上移:插到前一个前面;下移:插到后面第二个前面(没有则排到末尾)
      const before = action === 'room-up' ? siblings[index - 1].id : siblings[index + 2]?.id ?? null;
      return api('/api/room-move', { room: id, parent: room.parent ?? null, before }).catch(error => notify(error.message));
    }
    if (action.startsWith('room-mode-')) {
      return api('/api/room-settings', { room: id, mode: action.slice('room-mode-'.length) }).catch(error => notify(error.message));
    }
    if (action === 'room-reception') {
      const { name, intro, accent, guestsReceptionOnly } = state.guild;
      return api('/api/guild', { name, intro, accent, guestsReceptionOnly, reception: id }).catch(error => notify(error.message));
    }
    if (action === 'room-clear' && await confirmBox(tr('app.room.clearChatConfirm', { room: room.name }), { danger: true, confirmText: room.name })) {
      return api('/api/room-clear', { room: id }).then(() => notify(tr('app.room.chatCleared', { room: room.name })), error => notify(error.message));
    }
    if (action === 'room-delete' && await confirmBox(tr('app.room.deleteConfirm', { room: room.name, reception: roomName(state.guild.reception) }), { danger: true })) {
      return api('/api/channels', { delete: id }).catch(error => notify(error.message));
    }
    return;
  }
  if (action === 'dm') return openDm(id);
  if (action.startsWith('dm-peer-')) return openDm(action.slice('dm-peer-'.length));
  if (action === 'bulk-move') return showMenu('', ...bulkMenu(), event.clientX, event.clientY);
  if (action.startsWith('bulk-to-')) return moveMembers([...selectedMembers], action.slice('bulk-to-'.length));
  const member = members().find(item => item.id === id);
  if (!member) return;
  if (action === 'move') return showMenu(id, trh('app.member.moveTitle', { name: member.name }), targetItems(rooms().filter(room => moveTarget(member, room)), 'move-'), event.clientX, event.clientY);
  if (action.startsWith('move-')) return moveMember(id, action.slice('move-'.length));
  if (action === 'role') return openRoleDialog(member);
  if (action === 'groups') return openMemberGroups(member);
  if (action.startsWith('q-')) {
    const queueAction = { 'q-add': 'add', 'q-up': 'up', 'q-down': 'down', 'q-remove': 'remove' }[action];
    return api('/api/queue', { room: member.room, action: queueAction, member: id }).catch(error => notify(error.message));
  }
  if (action === 'ban') {
    const reason = await confirmBox(tr('app.member.banPrompt', { name: member.name }), { danger: true, input: true });
    if (typeof reason !== 'string') return;
    return api('/api/ban', { member: id, reason }).then(() => notify(tr('app.member.banned', { name: member.name }))).catch(error => notify(error.message));
  }
  if (action === 'reset-password') {
    if (!await confirmBox(tr('app.member.resetConfirm', { name: member.name }), { danger: true })) return;
    return api('/api/reset-password', { member: id }).then(result => showResetPassword(member, result)).catch(error => notify(error.message));
  }
  if (action === 'transfer-owner') {
    if (!await confirmBox(tr('app.member.transferConfirm', { guild: state.guild.name, name: member.name }), { danger: true, confirmText: member.name })) return;
    return api('/api/guilds/transfer', { guild: state.guild.id, member: id }).then(() => notify(tr('app.member.transferred', { name: member.name }))).catch(error => notify(error.message));
  }
  const item = menuItems(member).find(entry => entry.action === action);
  if (item?.confirm && !await confirmBox(item.confirm, { danger: true })) return;
  try {
    await api('/api/moderate', { member: id, action });
  } catch (error) {
    notify(error.message);
  }
};

// 频道录音开关:开启先经服务端校验并公开(成员红点、频道提示条、公屏系统事件、语音日志),成功后才在本机开录;本机开录失败立即补报停止。
// 停止先在本机停录保存,再告知服务端熄灭标识
async function toggleRecord() {
  if (voice.recording) {
    await voice.stopRecording();
    notify(tr('app.record.saved'));
    await api('/api/recording', { enabled: false });
    return;
  }
  await api('/api/recording', { enabled: true });
  try {
    await voice.startRecording(state.voice.roomName);
  } catch (error) {
    await api('/api/recording', { enabled: false }).catch(() => {});
    throw new Error(tr('app.record.failed', { reason: error.message }));
  }
}
voice.onRecordLimit = () => notify(tr('app.record.limit'));

const onAction = async event => {
  const queueAction = event.target.closest('[data-queue]')?.dataset.queue;
  if (queueAction) {
    if (queueAction === 'clear' && !await confirmBox(tr('app.queue.confirmClear'), { danger: true })) return;
    return api('/api/queue', { room: selected, action: queueAction }).catch(error => notify(error.message));
  }
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'settings') return openUserSettings();
  if (action === 'voice-net') {
    // 手机语音条也监听模式和信号格的点击,看详情时不同时拉起控制台。
    event.stopImmediatePropagation();
    if (!netPop.hidden) return closeNet();
    hideTooltip();
    netPop.hidden = false;
    refreshNetDevices();
    return renderNet();
  }
  // 状态栏下拉:说话模式、定向喊话目标(复用右键菜单样式)
  if (action === 'talk-mode') {
    const ptt = settings.mode !== 'vad';
    return dropMenu(event.target.closest('button'), tr('app.voice.mode'), [
      { action: 'pick-mode-ptt', label: coarse ? tr('app.voice.tapTalk') : trh('app.voice.pttChoice', { key: keyName(settings.keys.current) }), checked: ptt },
      { action: 'pick-mode-vad', label: tr('app.voice.vad'), checked: !ptt }]);
  }
  if (action === 'target') {
    return dropMenu(event.target.closest('button'), tr('app.voice.targetMenu'), shoutTargets(state.member).map(id => {
      const room = rooms().find(item => item.id === id);
      const name = esc(room?.parent ? `${roomName(room.parent)} / ${room.name}` : targetName(id));
      return { action: `pick-target-${id}`, label: `<span class="truncate" title="${name}">${name}</span>`, checked: id === target };
    }));
  }
  if (action === 'leave') return leaveVoice().catch(error => micError(error));
  if (!action || !needMember()) return;
  if (action === 'record') return toggleRecord().catch(error => notify(error.message));
  try {
    if (action === 'connect') {
      // 换频道前先停录并保存(服务端随换频道自动补写停止记录)
      await voice.stopRecording();
      stopTalk();
      voice.resumeAudio();
      clearLeaveVoice();
      await api('/api/room', { room: selected });
    }
    if (action === 'mic') {
      if (voice.transmissionBlocked) return;
      // 语音频道里关麦是软闭麦(先立即停掉说话与语音保持,设备留着);软闭麦中再点 0 毫秒开回;设备没开时才真正开麦
      if (voice.micActive) {
        stopTalk();
        voice.muteMic();
      } else if (voice.mic?.readyState === 'live') voice.unmuteMic();
      else await voice.enableMic(settings.noise, settings.audioIn);
      micSound();
    }
    if (action === 'priority') await api('/api/priority', { enabled: !state.member.priority });
    if (action === 'voice-home' && state.voice) await switchGuild(state.voice.guildId);
    if (action === 'listen-stop') await api('/api/listen', { enabled: false });
    if (action === 'deafen') {
      setDeafen(!voice.deafened);
      // 取消闭听时唤醒播放;开着语音操作提示音时开 / 关闭听都响一声确认(提示音要上下文在运行)
      if (!voice.deafened || settings.voiceSounds) voice.resumeAudio();
      if (settings.voiceSounds) voice.playDeafenSound(voice.deafened);
    }
  } catch (error) {
    micError(error);
  }
};
for (const id of ['#voice-card', '#identity', '#voice-link', '#stage']) $(id).onclick = onAction;
// Android App 通知栏按钮(原生经 evaluateJavascript 调用):toggle-mute 开关麦克风,leave 离开语音;与状态栏的麦克风、挂断按钮同一套处理
if (window.RallyVoxMobile) window.__rallyvoxMobileAction = action => {
  if (action === 'leave') return leaveVoice().catch(error => notify(error.message));
  if (!state.member || !(away() ? state.voice.roomId : state.member.room)) return;
  if (voice.transmissionBlocked) return;
  stopTalk();
  if (voice.micActive) voice.muteMic();
  else if (voice.mic?.readyState === 'live') voice.unmuteMic();
  else voice.enableMic(settings.noise, settings.audioIn).then(micSound).catch(error => notify(error.name === 'NotAllowedError' ? tr('app.voice.micDenied') : error.message));
  // 开关麦的提示音;开麦中(设备还没好)此处不响
  micSound();
};

// ===== 状态栏音量滑块:拖动即生效;滚轮每格 5%,双击回到 100% =====
// 数值、填充比例与悬停时上方的数值气泡都跟着设置走(在设置弹窗里拖,这里也同步)
function syncVolumeSliders() {
  for (const input of document.querySelectorAll('#identity [data-setting]')) {
    const name = input.dataset.setting;
    const value = settings[name];
    if (Number(input.value) !== value) input.value = value;
    // 耳机关着(关闭声音)时输出音量滑块禁用,麦克风没开时麦克风音量滑块禁用;设置弹窗里那两项不受影响
    input.disabled = name === 'outputVolume' ? Boolean(voice.deafened) : !voice.micActive;
    input.style.setProperty('--fill', `${value / volumeMax[name] * 100}%`);
    input.parentElement.dataset.value = `${tr(volumeLabel[name])} ${value}%`;
  }
}
function setVolumeSetting(name, value) {
  settings[name] = Math.max(0, Math.min(volumeMax[name], value));
  if (name === 'micGain') voice.setMicGain(settings.micGain / 100);
  else voice.setMasterVolume(settings.outputVolume / 100);
  saveSettings();
  syncVolumeSliders();
  if ($('#settings-dialog').open) renderSettings();
}
const volumeInput = event => event.target.closest?.('.sb-vol')?.querySelector('input:enabled');
$('#identity').addEventListener('input', event => {
  if (event.target.dataset.setting) setVolumeSetting(event.target.dataset.setting, Number(event.target.value));
});
$('#identity').addEventListener('wheel', event => {
  const input = volumeInput(event);
  if (!input) return;
  event.preventDefault();
  setVolumeSetting(input.dataset.setting, settings[input.dataset.setting] + (event.deltaY < 0 ? 5 : -5));
}, { passive: false });
$('#identity').addEventListener('dblclick', event => {
  const input = volumeInput(event);
  if (input) setVolumeSetting(input.dataset.setting, 100);
});

// ===== 按成员调节收听音量(只影响本机):成员右键菜单里的一行滑块;触屏没有右键,资料卡里另放一份 =====
function memberVolume(member) {
  const value = Math.round((voice.volumes.get(member.id) ?? 1) * 100);
  return `<label class="volume" title="${tr('app.voice.localVolume')}">${icon('speaker')}<input class="bar-slider" style="--fill:${value / 3}%" type="range" min="0" max="300" step="5" value="${value}" data-volume="${member.id}" aria-label="${trh('app.voice.memberVolume', { name: member.name })}"><span>${value}%</span></label>`;
}
document.addEventListener('input', event => {
  const id = event.target.dataset?.volume;
  if (!id) return;
  voice.setVolume(id, event.target.value / 100);
  event.target.style.setProperty('--fill', `${event.target.value / 3}%`);
  event.target.nextElementSibling.textContent = `${event.target.value}%`;
});

// 明暗主题切换
function onAccent(hex) {
  if (/^#[0-9a-f]{3}$/i.test(hex)) hex = hex.replace(/[0-9a-f]/gi, digit => digit + digit);
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return '#000';
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? '#000' : '#fff';
}
document.documentElement.style.setProperty('--on-accent', onAccent(document.documentElement.style.getPropertyValue('--accent')));

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  desktop?.emit('desktop-theme', theme);
  $('#theme-toggle use').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  // 手机浏览器的状态栏颜色跟着轻顶栏(--bar)走
  document.querySelector('meta[name=theme-color]').setAttribute('content', theme === 'dark' ? '#0b0d11' : '#f4f6f9');
}
applyTheme(document.documentElement.dataset.theme);
$('#theme-toggle').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('echo-theme', next);
  applyTheme(next);
  if ($('#settings-dialog').open) renderSettings();
};

// 界面语言:顶栏、登录页与开服向导的一键切换和「个人设置 → 外观与语言」共用;写进本机设置,刷新界面、弹窗与私聊,同步给桌面端。
// 按钮文字与提示走词典(data-i18n),随界面重新翻译
function setLanguage(value) {
  lang = value;
  localStorage.setItem('echo-lang', lang);
  translatedTerm = undefined;
  hideTooltip();
  hideNotice();
  render();
  if (dm) renderDm();
  // 开服向导里用脚本拼的内容(体检行、称呼芯片、品牌预览、密码提示)不走 data-i18n,一并重画;体检结果还没回来时不画
  if (!$('#setup').hidden) {
    if (setupStatus) renderSetupChecks();
    renderSetupTerms(setupTerm[0]);
    renderSetupPreview();
    renderSetupPassword();
  }
  desktop?.emit('desktop-lang', lang);
}
for (const button of [$('#lang-toggle'), ...document.querySelectorAll('[data-lang-toggle]')]) {
  Object.assign(button.dataset, { i18n: 'ui.langToggle', i18nTitle: 'ui.langToggleTitle', i18nAriaLabel: 'ui.langToggleTitle' });
  button.onclick = () => setLanguage(lang === 'en' ? 'zh-CN' : 'en');
}

// 两侧各 200px、聊天区 360px、社区栏 56px 均放得下时，右栏占独立网格列。
const paneApp = $('.app');
const rosterDocked = matchMedia('(min-width: 816px)');
const rosterWide = matchMedia('(min-width: 1081px)');
const rosterOpen = $('#roster-open');
const rosterToggle = $('#roster-toggle');
const paneDefaults = { side: 248, roster: 232 };
const paneWidths = { ...paneDefaults };
const clampPane = (width, max = 420) => Math.max(200, Math.min(420, max, Math.round(width)));
try {
  const saved = JSON.parse(localStorage.getItem('echo-pane-widths'));
  for (const pane of Object.keys(paneWidths)) {
    if (Number.isFinite(saved?.[pane])) paneWidths[pane] = clampPane(saved[pane]);
  }
} catch { /* 本机记录损坏时使用默认栏宽 */ }

const paneSpace = () => window.innerWidth - parseFloat(getComputedStyle(paneApp).getPropertyValue('--rail-w')) - 360;
const bothPanesDocked = () => rosterDocked.matches && !paneApp.classList.contains('no-roster');
function fitPaneWidths() {
  if (window.innerWidth <= 680) return;
  const space = paneSpace();
  const both = bothPanesDocked();
  // 空间不足时平分可用宽度；一侧用不满半数时，余量给另一侧。窗口变化保留本机偏好。
  const roster = both ? clampPane(paneWidths.roster, space - Math.min(paneWidths.side, Math.floor(space / 2))) : paneWidths.roster;
  const side = clampPane(paneWidths.side, space - (both ? roster : 0));
  paneApp.style.setProperty('--side-w', `${side}px`);
  paneApp.style.setProperty('--roster-w', `${roster}px`);
}
for (const handle of paneApp.querySelectorAll('.pane-resizer')) {
  const pane = handle.dataset.pane;
  const other = $(pane === 'side' ? '.roster' : '.sidebar');
  let drag;
  const resize = width => {
    const max = bothPanesDocked() ? paneSpace() - other.getBoundingClientRect().width : pane === 'side' ? paneSpace() : 420;
    const applied = clampPane(width, max);
    paneApp.style.setProperty(`--${pane}-w`, `${applied}px`);
    return applied;
  };
  const save = width => {
    paneWidths[pane] = width;
    localStorage.setItem('echo-pane-widths', JSON.stringify(paneWidths));
  };
  handle.onpointerdown = event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, width: handle.parentElement.getBoundingClientRect().width };
    handle.classList.add('resizing');
    document.body.classList.add('col-resizing');
    event.preventDefault();
  };
  handle.onpointermove = event => {
    if (drag?.id !== event.pointerId) return;
    const delta = (event.clientX - drag.x) * (pane === 'side' ? 1 : -1);
    drag.applied = resize(drag.width + delta);
  };
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = event => {
    if (drag?.id !== event.pointerId) return;
    if (event.type === 'pointerup' && drag.applied !== undefined) {
      // 另一栏可能也已夹紧；主动拖动时记住实际看到的两栏，刷新后保持同一布局。
      if (bothPanesDocked()) paneWidths[pane === 'side' ? 'roster' : 'side'] = other.getBoundingClientRect().width;
      save(drag.applied);
    }
    if (event.type !== 'pointerup') fitPaneWidths();
    drag = null;
    handle.classList.remove('resizing');
    document.body.classList.remove('col-resizing');
  };
  handle.ondblclick = () => {
    save(paneDefaults[pane]);
    fitPaneWidths();
  };
}

// Closing the narrow drawer must not change the docked preference.
let dockedRosterShown = false;
function setRoster(shown, remember = false) {
  if (remember && rosterDocked.matches) dockedRosterShown = shown;
  const wide = rosterWide.matches;
  paneApp.classList.toggle('no-roster', rosterDocked.matches && !shown);
  paneApp.classList.toggle('show-roster', !rosterDocked.matches && shown);
  fitPaneWidths();
  rosterOpen.hidden = !wide || shown;
  for (const button of document.querySelectorAll('[aria-controls="roster"]')) button.setAttribute('aria-pressed', String(shown));
  if (shown) renderRoster();
  if (wide && remember) localStorage.setItem('echo-roster', shown ? 'shown' : 'hidden');
}
const restoreRoster = () => {
  if (rosterWide.matches) dockedRosterShown = localStorage.getItem('echo-roster') !== 'hidden';
  setRoster(rosterDocked.matches && dockedRosterShown);
};
restoreRoster();
rosterWide.addEventListener('change', restoreRoster);
rosterDocked.addEventListener('change', restoreRoster);
window.addEventListener('resize', fitPaneWidths);
rosterToggle.onclick = () => setRoster(rosterToggle.getAttribute('aria-pressed') !== 'true', true);
$('#roster-close').onclick = () => isMobile() ? setTab('channels') : setRoster(false, true);
rosterOpen.onclick = () => setRoster(true, true);

$('#identity').onpointerdown = event => {
  const talk = event.target.closest('[data-talk]:enabled');
  if (talk && event.button === 0) return speak(talk.dataset.talk, event.pointerId);
};
$('#voice-card').onpointerdown = event => {
  const button = event.target.closest('[data-talk]:enabled');
  if (button && event.button === 0) speak(button.dataset.talk, event.pointerId);
};
window.addEventListener('pointerup', event => stopTalk(event.pointerId));
window.addEventListener('pointercancel', event => stopTalk(event.pointerId));
// 切到游戏等其他窗口时立即松开按键说话(不走语音保持);自由说话、桌面端全局热键(本来就在游戏里按)不受影响
const keepOnBlur = () => {
  const press = held || pendingTalk;
  if (press?.trigger === 'vad' || press?.trigger === 'desktop') return true;
  if (!press || !desktop || press.releasing || settings.keys[press.mode] !== press.trigger) return false;
  // Allow the native poller to confirm the physical hold, even if blur arrives first.
  setTimeout(() => {
    if ((held || pendingTalk) === press && press.trigger !== 'desktop') stopTalk();
  }, 200);
  return true;
};
function desktopPtt({ payload: { action, down } }, takeover = false) {
  const press = held || pendingTalk;
  if (!down) {
    if (press?.mode === action) stopTalk('desktop');
  } else if (press?.mode === action && !press.releasing && press.trigger === settings.keys[action]) {
    press.trigger = 'desktop';
  } else if (!takeover) speak(action, 'desktop');
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkEventWatchdog();
  else if (!keepOnBlur()) stopTalk();
});
// 鼠标中键(滚轮按下 1)与侧键(后退 3 / 前进 4)也可绑定为按键说话;绑定了的中键拦下自动滚动与中键开链接(没绑定时不拦,保留浏览器习惯)
const talkButton = button => button === 1 || button >= 3;
// 按键说话的键盘与鼠标键监听:主窗口与浏览器置顶浮窗(光标停在 / 焦点落在浮窗上时)共用一套
function bindTalkWindow(win) {
  win.addEventListener('blur', () => { if (!keepOnBlur()) stopTalk(); });
  win.addEventListener('keydown', event => {
    if (['Space', 'Enter'].includes(event.code) && event.target.closest?.('[data-action="mic"]')) return;
    const focused = event.target.closest?.('[data-talk]:enabled');
    const mode = actionFor(event.code) || (['Space', 'Enter'].includes(event.code) ? focused?.dataset.talk : undefined);
    // 在输入框里打字时不触发;F1–F24 打不出字,照常触发(默认的 F7 / F8 / F9 点过聊天框后也能按住说话);
    // 音量滑块不算输入框,否则拖完滑块(焦点还留在上面)按键说话会失灵
    const typing = event.target.matches?.('input:not([type=range]), select, textarea') && !/^F\d+$/.test(event.code);
    if (!mode || $('dialog[open]:not(.dm-window)') || typing) return;
    event.preventDefault();
    if (!event.repeat) speak(mode, event.code);
  });
  win.addEventListener('keyup', event => stopTalk(event.code));
  win.addEventListener('mousedown', event => {
    const mode = talkButton(event.button) && actionFor(`Mouse${event.button}`);
    if (!mode || $('dialog[open]:not(.dm-window)')) return;
    event.preventDefault();
    speak(mode, `Mouse${event.button}`);
  });
  win.addEventListener('auxclick', event => {
    if (event.button === 1 && actionFor('Mouse1') && !$('dialog[open]:not(.dm-window)')) event.preventDefault();
  });
  win.addEventListener('mouseup', event => {
    if (!talkButton(event.button)) return;
    // 侧键的后退 / 前进:桌面端一律拦(用不到,「切换服务器」后误按会绕过确认退回旧服务器);浏览器里绑定了或人在语音频道里时拦,免得误触后退掉线
    if (event.button >= 3 && (desktop || actionFor(`Mouse${event.button}`) || (away() ? state.voice?.roomId : state.member?.room))) event.preventDefault();
    stopTalk(`Mouse${event.button}`);
  });
}
bindTalkWindow(window);

// 自由说话:开口与收声由音频线程里的门控判定(voice.gateSpeaking,见 vad-core.js),这里只负责申请和交还发言。
// 门控的工作方式:自由说话模式且没按着键时由它判定,其余(按键说话 / 喊话 / 广播)直通
function syncGate() {
  voice.setGate({ mode: settings.mode === 'vad' && !(held && held.trigger !== 'vad') ? 'vad' : 'open', threshold: settings.threshold });
}
// 门一开 / 一关立即调用;另外每次音量回报(约 43 毫秒一次,来自音频线程,窗口在后台也不会被降频)再查一遍,下面两条兜底靠它
function vadTick() {
  if (voice.transmissionBlocked || voice.waitForSilence) return;
  const self = state.member;
  const now = Date.now();
  const loud = Boolean(voice.gateSpeaking);
  const room = roomOf(self);
  // 自由说话中,服务端答复后仍连续 2 秒不在发言态(换身份、被调频道、禁言时服务端会收回),或麦克风没了:松开,之后按当前权限重新判断
  // 阈值为 0(常开)时门不会关,只能靠这里收场
  const mine = held?.trigger === 'vad' ? held : null;
  if (mine && (!mine.acked || (away() ? state.voice.talking : self?.talking) || !mine.okAt)) mine.okAt = now;
  const dropped = mine && (now - mine.okAt > 2000 || !voice.micActive);
  // 被拒绝后的 2 秒内(vadPausedUntil)不再申请
  // 试麦期间不自动开口:试麦临时开的麦克风不会因为自由说话被发进频道
  if (settings.mode === 'vad' && loud && !held && !voice.micTesting && now >= vadPausedUntil && connected && (away() ? state.voice.canTalk : room && canSpeakIn(self, room, rooms())) && voice.micActive) speak('current', 'vad');
  // 只有「还在自由说话模式、麦克风还在、没被服务端收回」的安静停麦才保留通路(hold)
  else if (mine && (!loud || settings.mode !== 'vad' || dropped)) stopTalk('vad', settings.mode === 'vad' && !dropped);
}
voice.onVad = vadTick;
// 音量条满格为 0.05,与滑块(0~30,门限 = 阈值 / 600)同一刻度
voice.onMeter = level => {
  if (held?.releasing && Date.now() >= held.releaseAt) held.finishRelease();
  if (document.hidden) return vadTick();
  if ($('#settings-dialog').open) $('#vad-level').style.width = $('#mic-test-level').style.width = `${Math.min(100, level * 2000)}%`;
  if (!netPop.hidden) $('#net-level').value = Math.min(1, level * 20);
  const meter = $('#mic-level');
  if (meter) meter.style.width = `${Math.min(100, level * 2000)}%`;
  vadTick();
};
syncGate();

// 桌面端:任务栏与托盘图标跟随社区——上传了标志就用标志,没有就在主色底上画默认的声波图形(与 icon.svg 同形)。
// 画成 64×64 的 RGBA 像素交给 Rust(desktop-icon);标志或主色没变就不重发
let desktopIconKey;
async function syncDesktopIcon() {
  if (!desktop || !state.guild) return;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--green').trim() || '#0284c7';
  const key = `${state.guild.logo || ''}|${accent}`;
  if (key === desktopIconKey) return;
  desktopIconKey = key;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const pen = canvas.getContext('2d');
  pen.beginPath();
  pen.roundRect(0, 0, size, size, 14);
  pen.clip();
  try {
    if (state.guild.logo) {
      const image = new Image();
      image.src = `/files/${state.guild.logo}`;
      await image.decode();
      pen.drawImage(image, 0, 0, size, size);
    } else {
      pen.fillStyle = accent;
      pen.fillRect(0, 0, size, size);
      pen.fillStyle = '#fff';
      for (const [x, y, height] of [[123, 192, 128], [197, 128, 256], [271, 160, 192], [345, 192, 128]]) {
        pen.beginPath();
        pen.roundRect(x / 8, y / 8, 5.5, height / 8, 2.75);
        pen.fill();
      }
    }
    // 等图片解码的工夫里标志又换了:让后来的那次去发
    if (key === desktopIconKey) desktop.emit('desktop-icon', { size, rgba: Array.from(pen.getImageData(0, 0, size, size).data) });
  } catch {
    desktopIconKey = undefined;
  }
}

function renderLegend() {
  $('#legend-roles').innerHTML = Object.keys(roles).map(id => `${roleTag(id)}<small>${trh(`app.duty.${id}`)}</small>`).join('');
}
if (desktop) {
  document.documentElement.classList.add('desktop-app');
  // macOS 用系统交通灯标题栏(main.rs),隐藏 Windows 风格的右上角三键;后台按键说话需要系统的输入监控权限,快捷键分区下给一行说明
  const mac = /Mac/i.test(navigator.platform);
  document.documentElement.classList.toggle('desktop-mac', mac);
  $('#mac-hotkey-hint').hidden = !mac;
  $('.titlebar').dataset.tauriDragRegion = 'deep';
  $('.title-actions').insertAdjacentHTML('beforeend', `<div class="win-controls">
    <button id="win-min" class="tb-button" type="button" data-i18n-aria-label="app.window.minimize" data-i18n-title="app.window.minimize" data-tip="">${icon('win-min')}</button>
    <button id="win-max" class="tb-button" type="button" data-i18n-aria-label="app.window.maximize" data-i18n-title="app.window.maximize" data-tip="">${icon('win-max')}</button>
    <button id="win-close" class="tb-button" type="button" data-i18n-aria-label="app.window.close" data-i18n-title="app.window.close" data-tip="">${icon('win-close')}</button>
  </div>`);
  const win = window.__TAURI__.window.getCurrentWindow();
  const maxButton = $('#win-max');
  $('#win-min').onclick = () => win.minimize();
  maxButton.onclick = () => win.toggleMaximize();
  $('#win-close').onclick = () => win.close();
  const updateMaxButton = async () => {
    const maximized = await win.isMaximized();
    const key = maximized ? 'app.window.restore' : 'app.window.maximize';
    maxButton.setAttribute('data-i18n-aria-label', key);
    maxButton.setAttribute('data-i18n-title', key);
    maxButton.dataset.tip = tr(key);
    maxButton.setAttribute('aria-label', maxButton.dataset.tip);
    maxButton.querySelector('use').setAttribute('href', maximized ? '#i-win-restore' : '#i-win-max');
    if (tipTarget === maxButton) tooltip.textContent = maxButton.dataset.tip;
  };
  win.onResized(updateMaxButton);
  updateMaxButton();

  window.addEventListener('keydown', event => {
    // key 同时覆盖主键盘和小键盘，关闭 Num Lock 后的 Insert 仍可用于复制。
    if (event.key === 'F5' || (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'r')) event.preventDefault();
  });

  // 全局按键说话(游戏在前台也有效)、悬浮窗就绪、托盘切换悬浮窗显示模式
  desktop.listen('desktop-keys-ack', acknowledgeKeys).then(() => requestKeys(settings.keys));
  desktop.emit('desktop-lang', lang);
  desktop.listen('desktop-ptt', desktopPtt);
  desktop.listen('desktop-ptt-held', event => desktopPtt(event, true));
  desktop.listen('desktop-overlay-ready', () => { desktopOverlay = ''; renderPip(); });
  // 原生悬浮窗显隐与解锁状态(托盘、设置里的总开关、关闭按钮都会改):同步设置里的总开关与「调整 / 锁定」按钮文案
  const overlayStateReady = desktop.listen('desktop-overlay-state', ({ payload: { visible, unlocked } }) => {
    const opening = visible && !overlayVisible;
    overlayVisible = visible;
    if (opening) {
      desktopOverlay = '';
      renderPip();
    }
    $('#overlay-toggle').checked = visible;
    const move = $('#overlay-move');
    move.dataset.i18n = unlocked ? 'ui.lockOverlay' : 'ui.moveOverlay';
    move.textContent = tr(move.dataset.i18n);
  });
  desktop.listen('desktop-overlay-mode', () => {
    settings.overlay = settings.overlay === 'all' ? 'speaking' : 'all';
    saveSettings();
    renderPip();
  });
  // 桌面端有新版本(检查、签名校验、确认与安装都在 Rust 侧):同一版本每次会话只提示一次,按钮交回托盘同一流程;
  // 监听注册好再报就绪,让 Rust 回放主窗口加载前已发现的新版本
  let notifiedUpdate = '';
  const available = desktop.listen('desktop-update-available', ({ payload: { version, portable } }) => {
    if (version === notifiedUpdate) return;
    notifiedUpdate = version;
    notify(tr(portable ? 'app.update.portable' : 'app.update.available', { version }), { label: tr(portable ? 'app.update.download' : 'app.update.now'), run: () => desktop.emit('desktop-update-run') });
  });
  const progress = desktop.listen('desktop-update-state', ({ payload }) => {
    const { phase, version, percent, downloaded, total, silent } = payload;
    const bar = $('#desktop-update');
    if (phase === 'idle') {
      bar.hidden = true;
      return;
    }
    // 首次主动检查由桌面端显式传 silent: false,无标记的后台检查不弹条。
    if (phase === 'checking' && (silent || (bar.hidden && silent !== false))) return;
    const downloading = phase === 'downloading';
    const measured = downloading && percent != null;
    const label = $('#update-phase');
    label.dataset.i18n = 'app.update.' + phase;
    setText(label, tr(label.dataset.i18n));
    setText($('#update-detail'), (downloading && version ? ` v${version}` : '') + (measured ? ` ${percent}%` : ''));
    $('#update-progress').hidden = !measured;
    if (measured) $('#update-progress').value = percent;
    const mb = bytes => (bytes / 1048576).toFixed(1);
    setText($('#update-size'), downloading && downloaded != null && total ? `${mb(downloaded)} / ${mb(total)} MB` : '');
    bar.hidden = false;
  });
  Promise.all([available, progress]).then(() => desktop.emit('desktop-update-ready'));
  // 主窗口加载完也报一次就绪:Rust 回报悬浮窗当前显隐(启动时可能按上次保存的隐藏态创建)
  overlayStateReady.then(() => desktop.emit('desktop-overlay-ready'));
}
// 子模块(public/app/*.js)只经 ctx 取用主文件的函数与状态;可变状态用 getter / setter,其余是引用
const ctx = {
  get lang() { return lang; }, set lang(value) { lang = value; },
  get state() { return state; }, set state(value) { state = value; },
  get joinedDate() { return joinedDate; },
  get selected() { return selected; }, set selected(value) { selectRoom(value); },
  get translatedTerm() { return translatedTerm; }, set translatedTerm(value) { translatedTerm = value; },
  get dm() { return dm; },
  get typingSent() { return typingSent; }, set typingSent(value) { typingSent = value; },
  get dmLast() { return dmLast; },
  get clockOffset() { return clockOffset; },
  get overlayVisible() { return overlayVisible; },
  get pip() { return pip; },
  $, esc, tr, trh, trackForm, canDiscard, roleText, roleLabel, withRoleNames, defaultKeys, settings, desktop, saveSettings, keyName, requestKeys, get requestedKeys() { return requestedKeys; }, api, voice, notify, hideNotice, rooms, members, roomName, roleTag,
    patchRows, avatar, fullName, nameHtml, levelHtml, activeDot, icon, qualityBadge, talkLabel, setText, setTip, renderVoice, render, renderPip, renderDm, openDm,
    stopTalk, copyText, logout, bindForm, menuItems, openMenu, hideTooltip, older, renderTree, renderRoster, reactionEmojis, everyonePattern, renderMessages,
    renderDmDot, needMember, enterRoom, renderQueue, fillMicTime, confirmBox, mutedMark, voiceStateMark, openRoomMenu, unreadSummary, memberVolume, coarse,
    guildAction, openGuildMenu, switchGuild, away, applyTheme, onAccent, setScale, fillAccount, runVoiceProbe, portRange, guildUrl, setLanguage,
};
const {
  renderBans, renderLogs, formatModLog, renderGuild, openShare, applyAccent, defaultInvite, createAndCopyInvite, renderInvites, openChannelDialog, openRoomSettings,
    positionProfile, renderProfileVoice, eveRow, showResetPassword, openRoleDialog, renderSettings, renderAccents, renderGuildHub, openUserSettings, openAdmin, renderAdminDialog, openMemberGroups,
    micError,
} = Object.assign(ctx, initDialogs(ctx));
const {
  composers, switchDraft, resetDrafts, updateMessage, removeMessage,
} = Object.assign(ctx, initComposer(ctx));
const {
  renderAlerts, receiveAlert, receiveAlertResponse,
} = Object.assign(ctx, initAlerts(ctx));
const {
  renderAccountEve, renderBotTokens,
} = Object.assign(ctx, initIntegrations(ctx));
({ isMobile, setTab, renderMobile } = Object.assign(ctx, initMobile(ctx)));

render();
async function startApp() {
  document.documentElement.dataset.boot = 'loading';
  $('#boot-retry').hidden = true;
  setText($('#boot-status'), tr('ui.connecting'));
  let next = await entryState(pageGuild ? `?guild=${encodeURIComponent(pageGuild)}` : pageSlug ? `?slug=${pageSlug}` : '');
  hubDomain = next.hubDomain || '';
  portal = next.portal || null;
  pendingRoomGuild = pageGuild || portal?.guildId;
  // 未登录又是点具体社区的链接进来的:换成目标社区的公开资料给登录页展示
  if (!next.account && (linkInvite || linkTemp)) next = await entryState(`?${linkQuery}`);
  next = await enterPortal(next);
  accept(next);
  renderHub();
  if (next.member) connectEvents();
  if (next.account && linkInvite) acceptInviteLink();
  // 已登录的账号打开临时访客链接:保持原账号不动,只提示(临时访客链接只给未登录的访客)
  if (linkTemp && next.account) {
    if (!next.account.temp) notify(tr('app.temp.signedIn'));
    linkTemp = null;
    history.replaceState(null, '', location.pathname + location.search);
  } else if (linkTemp) showTemp(next.tempLink);
  finishBoot(next.account ? 'ready' : setupOpen() ? 'setup' : 'auth');
  renderRoster();
}
function retryBoot() {
  startApp().catch(error => {
    const offline = error.name === 'TimeoutError' || error instanceof TypeError;
    setText($('#boot-status'), tr(offline ? 'app.boot.offline' : 'app.boot.invalid'));
    $('#boot-retry').hidden = false;
    finishBoot('error');
    console.error(error);
  });
}
$('#boot-retry').onclick ||= retryBoot;
if ($('#boot-retry').onclick === retryBoot) retryBoot();
