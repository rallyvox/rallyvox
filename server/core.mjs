// 核心:配置与存储、在线态与推送、HTTP / 安全通用工具(各领域模块只依赖本文件、sfu.mjs 与 public/model.js)
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { openStore } from '../store.mjs';
import { runOnlineBackup } from './backup.mjs';
import { t, termFor } from '../public/i18n.js';
import { activeSeconds, levelOf } from '../public/model.js';
import { canEnter, canPersonalListen, canPriority, canSpeakIn, defaultMicTime, initialRooms, isGlobal, roles } from '../public/model.js';

export const host = process.env.HOST || '127.0.0.1';
export const port = Number(process.env.PORT || 7419);
export const origin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : '';
const local = ['localhost', '127.0.0.1', '::1'].includes(host) && !origin;
// INVITE_CODE 可选(长期有效的固定邀请码);OWNER_CODE 用于注册频道所有者和找回其密码
export const invite = process.env.INVITE_CODE || '';
export const ownerCode = process.env.OWNER_CODE || (local ? randomBytes(18).toString('hex') : '');
if (ownerCode.length < 12 || (invite && (invite.length < 12 || invite === ownerCode))) {
  throw new Error('请设置至少 12 字符的 OWNER_CODE;如设置 INVITE_CODE,需至少 12 字符且与 OWNER_CODE 不同。');
}
const iceServers = JSON.parse(process.env.ICE_SERVERS || '[]');
export const trustProxy = process.env.TRUST_PROXY === '1';
// 强制所有语音走 TURN 中继,适合跨国或严格防火墙
const iceRelayOnly = process.env.ICE_RELAY_ONLY === '1';
// 同主域多频道切换(可选,默认关闭):几个实例部署在同一主域的不同子域名下时,前端据此写跨子域名的书签 Cookie(rv_guilds)。
// 只有请求的 Host 是 HUB_DOMAIN 本身或其子域名时才告诉前端
const hubDomain = process.env.HUB_DOMAIN || '';
if (hubDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hubDomain)) throw new Error('HUB_DOMAIN 须是小写的主域名(如 rallyvox.app),不带协议、端口和路径。');
export function hubFor(hostHeader = '') {
  const name = hostHeader.toLowerCase().replace(/:\d+$/, '');
  return hubDomain && (name === hubDomain || name.endsWith(`.${hubDomain}`)) ? hubDomain : undefined;
}
// coturn 共享密钥模式:按成员签发 24 小时有效的临时凭据,不下发固定密码
const turnUrls = (process.env.TURN_URLS || '').split(',').map(url => url.trim()).filter(Boolean);
const turnSecret = process.env.TURN_SECRET || '';
// TURN_URLS 与 TURN_SECRET 只配了一个:中继不会生效(诊断接口据此告警)
export const turnPartial = Boolean(turnUrls.length) !== Boolean(turnSecret);
function iceFor(id) {
  if (!turnUrls.length || !turnSecret) return iceServers;
  const username = `${Math.floor(Date.now() / 1000) + 86_400}:${id}`;
  const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
  return [...iceServers, { urls: turnUrls, username, credential }];
}
// 数据目录:SQLite 数据库 guild.db;旧版 DATA_FILE(guild.json)首次启动时自动迁移
const dataDir = resolve(process.env.DATA_DIR || (process.env.DATA_FILE ? dirname(process.env.DATA_FILE) : 'data'));
const legacyFile = process.env.DATA_FILE ? resolve(process.env.DATA_FILE) : join(dataDir, 'guild.json');
const defaultName = (process.env.GUILD_NAME || t('zh-CN', 'guild.defaultName')).slice(0, 28);
export const store = openStore(dataDir);
if (store.migrateJson(legacyFile)) console.log('已将 guild.json 迁移到 SQLite(原文件改名为 guild.json.migrated)');
store.migrateTerms();
const loaded = store.load();
export let data = { ...loaded, rooms: loaded.rooms.length ? loaded.rooms : initialRooms };
const legacyRoles = { admin: 'ma', commander: 'ma' };
export const sessionDay = 86_400_000;
const migratedAt = Date.now();
data.members = data.members.map(item => ({
  ...item, role: legacyRoles[item.role] || (Object.hasOwn(roles, item.role) ? item.role : 'member'),
  sessions: (item.sessions || []).map(session => session.expiresAt != null ? session : {
    hash: typeof session === 'string' ? session : session.hash, createdAt: migratedAt, expiresAt: migratedAt + 30 * sessionDay,
  }),
}));
data.invites ??= [];
data.logs ??= [];
data.rooms = data.rooms.map(({ group, ...room }) => ({ mode: 'free', ...room, minRole: Object.hasOwn(roles, room.minRole) ? room.minRole : legacyRoles[room.minRole] }));
let nextNum = Math.max(1000, ...data.rooms.map(room => room.num || 0));
data.rooms = data.rooms.map(room => (room.num ? room : { ...room, num: ++nextNum }));
data.settings = data.settings.number ? data.settings : { ...data.settings, number: 10_000_000 + randomInt(90_000_000) };
store.save(loaded, data, store.dropUnusedFiles);
export const receptionRoom = () => data.rooms.find(room => room.id === data.settings.reception) || data.rooms[0];
// 公会资料:未登录也可见(登录窗口用)
export const guildView = () => ({ name: data.settings.name || defaultName, term: termFor('zh-CN', data.settings), termEn: termFor('en', data.settings), number: data.settings.number, intro: data.settings.intro || '', accent: data.settings.accent || '', logo: data.settings.logo || null, banner: data.settings.banner || null, reception: receptionRoom().id, guestsReceptionOnly: Boolean(data.settings.guestsReceptionOnly), lang: guildLang(), timeZone: guildZone(), eveLogin: Boolean(eveConfig().enabled && eveConfig().clientId) });
// EVE 插件配置(默认值 + 已保存的部分);clientSecret 绝不下发
const eveDefaults = { enabled: false, clientId: '', clientSecret: '', authority: 'builtin', scopeMode: 'corp', primary: null, allowSameAlliance: false, sameAllianceRole: 'vip',
  primaryAllianceId: null, primaryAllianceName: '', rules: [], unmatched: 'deny', onLeave: 'guest', syncNickname: true, protectAdmins: true };
export const eveConfig = () => ({ ...eveDefaults, ...data.settings.plugins?.eve });
// 社区默认语言与时区:用于作战通知外推与测试消息
export const guildLang = () => data.settings.lang || 'zh-CN';
export const guildZone = () => data.settings.timeZone || process.env.TZ || 'Asia/Shanghai';
export const termParams = (settings = data.settings) => ({ term: { 'zh-CN': termFor('zh-CN', settings), en: termFor('en', settings) } });

export function persist(next, write) {
  store.save(data, next, write);
  data = next;
}

// 最近的运行错误:只在内存里留 30 条,给诊断接口;报错里的文件路径一律抹掉
export const recentErrors = [];
const scrub = message => String(message).replace(/'[^']*[\\/][^']*'/g, "'<path>'").replace(/(?:[A-Za-z]:)?[\\/][^\s'"]+/g, '<path>').slice(0, 160);
export function recordError(source, message) {
  recentErrors.push({ at: Date.now(), source, message: scrub(message) });
  if (recentErrors.length > 30) recentErrors.shift();
}

// 定时任务里的写库出错(磁盘满等)只记日志,不让进程崩溃
export const guarded = (name, run) => () => {
  try {
    run();
  } catch (error) {
    console.error(`定时任务「${name}」失败`, error);
    recordError('timer', `${name}:${error.message}`);
  }
};

export function withLog(next, actor, actionCode, target, detail = '', actionParams = {}) {
  const log = { id: randomUUID(), at: Date.now(), actor: actor.id, actorName: actor.name, actionCode, actionParams, action: t('zh-CN', actionCode, actionParams), targetName: target?.name || '' };
  if (Array.isArray(detail)) {
    log.details = detail;
    log.detail = detail.map(({ code, params }) => t('zh-CN', code, params)).join('、');
  } else log.detail = detail;
  return { ...next, logs: [...next.logs.slice(-499), log] };
}

// 语音转发钩子:由 server.mjs 启动时挂接 sfu.mjs 的 routeVoice / dropVoice;core 不导入 sfu,保持零循环依赖
export const voiceHooks = { route() {}, drop() {} };
export const streams = new Map();
export const sent = new Map();
export const presence = new Map();
// 被移出频道的成员短时间内不能回到该频道:memberId -> { room, until }
export const roomBans = new Map();
export const roomBanMs = 5 * 60_000;
// 麦序:roomId -> { list, locked(控麦), noGrab(禁止抢麦), endsAt, remaining, timer }
export const queues = new Map();
export const queueOf = id => {
  if (!queues.has(id)) queues.set(id, { list: [], locked: false, noGrab: false, endsAt: null, remaining: null, timer: null });
  return queues.get(id);
};
const micTime = room => (room.micTime || defaultMicTime) * 1000;

// 首位麦序开始计时;控麦时暂停
export function startHead(roomId, ms) {
  const queue = queueOf(roomId);
  clearTimeout(queue.timer);
  queue.timer = null;
  queue.endsAt = null;
  const room = data.rooms.find(item => item.id === roomId);
  if (!room || !queue.list.length) return;
  const left = ms ?? micTime(room);
  if (queue.locked) {
    queue.remaining = left;
    return;
  }
  queue.remaining = null;
  queue.endsAt = Date.now() + left;
  queue.timer = setTimeout(() => {
    queue.list.shift();
    startHead(roomId);
    notify();
  }, left);
}

function dequeue(memberId) {
  for (const [roomId, queue] of queues) {
    const index = queue.list.indexOf(memberId);
    if (index === -1) continue;
    queue.list.splice(index, 1);
    if (index === 0) startHead(roomId);
  }
}

// 离开语音:清除在线位置与麦序,断开转发连接(切换频道 staying=true 时保留连接)
export function leaveRoom(memberId, staying = false) {
  presence.delete(memberId);
  dequeue(memberId);
  if (staying) return;
  voiceHooks.drop(memberId);
}

// ===== 音频转发服务(SFU,sfu/ 目录的 Rust 程序)=====
// 配置 SFU_BIN 即以子进程启动,经 stdin/stdout 交换 JSON 行;未配置则退回网状直连
export const sfuBin = process.env.SFU_BIN || '';
export const sfuSlots = Math.min(32, Math.max(1, Number(process.env.SFU_SLOTS) || 16));
// 槽位粘滞:自由说话因安静停麦后,转发槽位再保留这么久,再开口时首包不用等路由;SLOT_HOLD_MS 仅测试用
export const slotHoldMs = Number(process.env.SLOT_HOLD_MS) || 10_000;
// 收回说话态,连同槽位粘滞一起清掉
export function clearTalk(spot) {
  spot.talking = null;
  spot.slotHoldUntil = 0;
}

// 选了图却没发出去的聊天图片:超过 1 小时且未被任何消息引用即删除
store.dropOrphanChatFiles();
setInterval(guarded('清理孤儿聊天图', () => store.dropOrphanChatFiles()), 3_600_000).unref();

// ===== 定时在线备份:不停服导出到 BACKUP_DIR,滚动保留最近 BACKUP_KEEP 份 =====
const backupDir = resolve(process.env.BACKUP_DIR || join(dataDir, 'backups'));
const backupHours = Number(process.env.BACKUP_INTERVAL_HOURS || 24);
// BACKUP_INTERVAL_MS 仅测试用(优先于小时数);定时器最长约 24.8 天
const backupMs = Math.min(2_147_483_647, Number(process.env.BACKUP_INTERVAL_MS) || backupHours * 3_600_000);
const backupKeep = Math.min(90, Math.max(1, Number(process.env.BACKUP_KEEP) || 7));
// 给诊断接口的状态,不含目录路径
export const backupStatus = { enabled: backupMs > 0, intervalHours: backupHours, keep: backupKeep, lastAt: null, lastSize: null, lastError: null };
if (backupStatus.enabled) setInterval(guarded('在线备份', () => {
  try {
    const { size, at } = runOnlineBackup(store, backupDir, backupKeep);
    Object.assign(backupStatus, { lastAt: at, lastSize: size, lastError: null });
  } catch (error) {
    console.error('在线备份失败', error.message);
    backupStatus.lastError = scrub(error.message);
    recordError('backup', error.message);
  }
}), backupMs).unref();

export const roomView = room => {
  const queue = queues.get(room.id);
  // 频道级监听只在转发模式下生效:没开转发服务时不下发(配置留在库里),免得直连模式下经已有的连接悄悄听到、界面上又没有标识
  // guestTalk:游客只能在接待频道发言,这里按当前的接待频道标出来(model.js 的 guestCanTalk / canSpeakIn 据此判断,前后端同一套)
  return { ...room, queue: queue ? { list: queue.list, locked: queue.locked, noGrab: queue.noGrab, endsAt: queue.endsAt, remaining: queue.remaining } : { list: [] }, ...(!sfuBin && { listenFrom: undefined }), ...(room.id === receptionRoom().id && { guestTalk: true }) };
};
export const cookieName = 'echo_session';
export const digest = value => createHash('sha256').update(value).digest('hex');
export const matches = (left, right) => timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)));

const deviceCookie = 'echo_device';
export const secure = () => (origin.startsWith('https:') ? '; Secure' : '');
export function deviceOf(req, res) {
  const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${deviceCookie}=`));
  let raw = cookie?.slice(deviceCookie.length + 1);
  if (!/^[0-9a-f]{32}$/.test(raw || '')) {
    raw = randomBytes(16).toString('hex');
    res.appendHeader('Set-Cookie', `${deviceCookie}=${raw}; Path=/; HttpOnly; SameSite=Strict; Max-Age=315360000${secure()}`);
  }
  return digest(raw);
}
// 昵称或任一设备命中黑名单即拒绝
// 空设备(EVE 回调未带设备 Cookie)不参与设备匹配
export const banned = (name, device) => data.bans.some(ban => ban.name.toLowerCase() === name.toLowerCase() || (device && ban.devices.includes(device)));

export function sessionKey(req) {
  const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`));
  return cookie && digest(cookie.slice(cookieName.length + 1));
}

export function who(key) {
  if (!key) return;
  const account = data.members.find(item => item.sessions.some(session => session.hash === key));
  if (!account) return;
  const now = Date.now();
  const sessions = account.sessions.filter(session => session.expiresAt > now);
  if (sessions.length === account.sessions.length) return account;
  const next = { ...account, sessions };
  persist({ ...data, members: data.members.map(item => item === account ? next : item) });
  closeRevokedStreams(next);
  return sessions.some(session => session.hash === key) ? next : undefined;
}

export function closeRevokedStreams(account, payload) {
  const connections = streams.get(account.id);
  for (const stream of connections || []) {
    if (account.sessions.some(session => session.hash === stream.session.hash)) continue;
    if (payload) event(stream, 'replaced', payload);
    connections.delete(stream);
    stream.end();
  }
  // 全部连接都被作废:立即清理在线状态(含说话态、麦序、转发连接),不等旧连接的 close,
  // 以免异地重登的新连接抢先接入后沿用残留的 talking
  if (connections && !connections.size) {
    streams.delete(account.id);
    leaveRoom(account.id);
    notify();
  }
}

export function publicMember(member) {
  // 只公开主角色的展示字段(平台、角色名、军团缩写),不含小号与各类 ID
  const main = (member.identities || []).find(item => item.main);
  return {
    gameIdentity: main ? { provider: main.provider, name: main.name, ticker: main.corpTicker || '' } : null,
    id: member.id, name: member.name, role: member.role, scope: member.scope ?? null, muted: Boolean(member.muted), online: streams.has(member.id),
    mutedIn: member.mutedIn || [],
    room: presence.get(member.id)?.room ?? null, talking: presence.get(member.id)?.talking ?? null, priority: Boolean(presence.get(member.id)?.priority),
    // 正在旁听的频道:公开给所有人(被旁听的频道里看得到是谁在听)
    listening: presence.get(member.id)?.listening || [],
    avatar: member.avatar ?? null, bio: member.bio || '', tags: member.tags || [], nameColor: member.nameColor || '',
    voiceSeconds: Math.floor((member.voiceSeconds || 0) / 3600) * 3600, level: levelOf(member.voiceSeconds), active: weekSeconds(member) >= activeSeconds, joinedAt: member.joinedAt ?? null,
  };
}

function sharedView() {
  const guild = guildView();
  return { label: guild.name, guild, rooms: data.rooms.map(roomView), members: data.members.map(publicMember), iceRelayOnly, sfu: sfuBin ? sfuSlots : 0 };
}
// 推送用:共享视图 + 按 id 查表(不下发),一次推送内所有连接共用
function sharedLookup() {
  const shared = sharedView();
  return { shared, publicById: new Map(shared.members.map(item => [item.id, item])), ownById: new Map(data.members.map(item => [item.id, item])) };
}

const banViews = new WeakMap();
function banView(ban) {
  if (!banViews.has(ban)) {
    const { devices, ...view } = ban;
    banViews.set(ban, view);
  }
  return banViews.get(ban);
}

// skip:推送时数据源没变的个人列表不再计算(调用方沿用上次的指纹)
export function snapshot(id, { shared, publicById, ownById } = sharedLookup(), skip = {}) {
  if (!id) return { label: shared.label, guild: shared.guild, member: null };
  const self = publicById.get(id);
  const visibleRooms = skip.messages || new Set(shared.rooms.filter(room => canEnter(self, room, shared.guild)).map(room => room.id));
  const messages = skip.messages ? undefined : data.messages.filter(item => visibleRooms.has(item.room));
  // 黑名单只给 MA 及以上看,不下发设备指纹
  const bans = isGlobal(self?.role) && !skip.bans ? data.bans.map(banView) : undefined;
  const own = ownById.get(id);
  // 外部身份(含小号)只给本人;插件配置只给 MA+,密钥只告知是否已设置
  const account = own && { username: own.username || null, hasPassword: Boolean(own.passwordHash), identities: own.identities || [] };
  const plugins = isGlobal(self?.role) ? { eve: (({ clientSecret, ...cfg }) => ({ ...cfg, hasSecret: Boolean(clientSecret) }))(eveConfig()) } : undefined;
  const invites = isGlobal(self?.role) && !skip.invites ? data.invites.filter(item => !(item.expiresAt && item.expiresAt < Date.now())) : undefined;
  const logs = isGlobal(self?.role) && !skip.logs ? data.logs.slice(-100) : undefined;
  // 已读位置只发给本人
  const reads = own?.reads || {};
  // 作战通知:目标、发布者与 MA+ 可见最近 24 小时的;外部推送地址只给 MA+
  const alerts = skip.alerts ? undefined : data.alerts.filter(alert => alertVisible(alert, self) && Date.now() - alert.at < 86_400_000).map(alert => alertView(alert, self));
  const webhooks = isGlobal(self?.role) ? (data.settings.webhooks || []).map(webhookView) : undefined;
  // 外部接口令牌只给 MA+,不下发哈希
  const botTokens = isGlobal(self?.role) ? (data.settings.botTokens || []).map(({ hash, ...entry }) => entry) : undefined;
  return { ...shared, member: self, account, reads, webhooks, plugins, botTokens, messages, alerts, invites, bans, logs, iceServers: iceFor(id), now: Date.now() };
}

export const sharedLists = ['members', 'rooms'];
export const personalLists = ['messages', 'alerts', 'invites', 'bans', 'logs'];
export const sharedFields = ['label', 'guild', 'iceRelayOnly', 'sfu'];
export const personalFields = ['member', 'account', 'reads', 'webhooks', 'plugins', 'botTokens'];
// 存储层不可变更新:同一对象引用的序列化结果不变,按引用缓存,300 人时 notify() 不再重复序列化
const jsonCache = new WeakMap();
function cachedJson(item) {
  let json = jsonCache.get(item);
  if (json === undefined) {
    json = JSON.stringify(item);
    jsonCache.set(item, json);
  }
  return json;
}
export const fingerprint = (state, fields, lists) => Object.fromEntries([
  ...fields.map(key => [key, JSON.stringify(state[key])]),
  ...lists.map(key => [key, state[key] === undefined ? null : new Map(state[key].map(item => [item.id, cachedJson(item)]))]),
]);

export function event(res, name, payload) {
  if (res.session?.expiresAt <= Date.now()) return res.end();
  if (name === 'signal' && res.writableLength >= 256 * 1024) return;
  // 积压超过 4MB 的滞后连接直接断开(连同缓冲一起释放),由客户端重连取快照,免得慢客户端拖垮内存
  if (res.writableLength >= 4 * 1024 * 1024) return res.destroy();
  res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export function tell(id, name, payload) {
  for (const stream of streams.get(id) || []) event(stream, name, payload);
}

function enforceTalking() {
  for (const [id, spot] of presence) {
    // 个人旁听随权限一起收回:频道被删,或不再满足 canPersonalListen(被降级、换了管辖频道);换频道、离开语音、掉线时在线位置整个重建,自然清零
    if (spot.listening?.length) {
      const listener = data.members.find(item => item.id === id);
      const kept = spot.listening.filter(target => canPersonalListen(listener && { ...listener, room: spot.room }, data.rooms.find(item => item.id === target), guildView()));
      if (kept.length !== spot.listening.length) spot.listening = kept;
    }
    if (spot.talking !== 'current' && !spot.priority) continue;
    const member = data.members.find(item => item.id === id);
    const room = data.rooms.find(item => item.id === spot.room);
    // 优先发言随管理权一起收回(被降级、换了管辖频道);换频道、离开语音、掉线时在线位置整个重建,自然清零
    if (spot.priority && !canPriority(member, room)) spot.priority = false;
    if (spot.talking === 'current' && (!member || !room || !canSpeakIn(member, roomView(room)))) spot.talking = null;
  }
}

// OBS 叠加页:只读,按叠加密钥推送该成员所在频道的人员
export const overlays = new Map();
export function overlayState(id) {
  const room = data.rooms.find(item => item.id === presence.get(id)?.room);
  if (!room) return { room: null, members: [] };
  const members = data.members.filter(item => presence.get(item.id)?.room === room.id)
    .map(item => ({ name: item.name, role: item.role, muted: Boolean(item.muted), talking: presence.get(item.id).talking, priority: Boolean(presence.get(item.id).priority), gameIdentity: publicMember(item).gameIdentity }));
  return { room: room.name, members };
}

const dayKey = (offset = 0) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
// 近 7 天的日期键:同一天内复用(原先每个成员每次推送都重算,300 人时占一次推送的三分之一)
let weekKeys = { day: 0, keys: new Set() };
function recentDays() {
  const day = Math.floor(Date.now() / 86_400_000);
  if (weekKeys.day !== day) weekKeys = { day, keys: new Set(Array.from({ length: 7 }, (_, index) => dayKey(index))) };
  return weekKeys.keys;
}
function weekSeconds(member) {
  const keep = recentDays();
  return Object.entries(member.voiceDays || {}).reduce((sum, [day, seconds]) => sum + (keep.has(day) ? seconds : 0), 0);
}
// 每分钟累计在线时长(库里精确到秒);只有整小时数、等级或活跃状态变了才推送,避免 300 人时每分钟全员广播
const voiceView = member => [Math.floor((member.voiceSeconds || 0) / 3600), levelOf(member.voiceSeconds), weekSeconds(member) >= activeSeconds].join();
function countVoiceTime() {
  if (!presence.size) return;
  const today = dayKey();
  const keep = new Set(Array.from({ length: 7 }, (_, index) => dayKey(index)));
  let visible = false;
  persist({
    ...data,
    members: data.members.map(item => {
      if (!presence.get(item.id)?.room) return item;
      const days = Object.fromEntries(Object.entries(item.voiceDays || {}).filter(([day]) => keep.has(day)));
      days[today] = (days[today] || 0) + 60;
      const next = { ...item, voiceSeconds: (item.voiceSeconds || 0) + 60, voiceDays: days };
      if (voiceView(next) !== voiceView(item)) visible = true;
      return next;
    }),
  });
  if (visible) notify();
}
// VOICE_TICK_MS 仅测试用(缩短统计间隔,每次仍按 60 秒累计)
setInterval(guarded('在线时长统计', countVoiceTime), Number(process.env.VOICE_TICK_MS) || 60_000).unref();

// 图片校验:只接受 PNG / JPEG / WebP / GIF(按文件头判断,拒绝 SVG 等可执行内容)
export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  return null;
}

// NOTIFY_PROFILE 仅压测用:每 5 秒打印 notify() 的次数、平均与 p95 耗时
const notifyProfile = process.env.NOTIFY_PROFILE ? [] : null;
if (notifyProfile) {
  setInterval(() => {
    if (!notifyProfile.length) return;
    const sorted = notifyProfile.splice(0).sort((a, b) => a - b);
    const avg = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
    console.log(`notify 统计 ${JSON.stringify({ count: sorted.length, avg: +avg.toFixed(2), p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(2), max: +sorted.at(-1).toFixed(2) })}`);
  }, 5000).unref();
}
// 语音路由立即生效(开麦零延迟);状态广播合并到 10 毫秒内的一次,同一时刻的多次变更只遍历一遍连接
let notifyTimer = null;
export function notify() {
  enforceTalking();
  voiceHooks.route();
  notifyTimer ??= setTimeout(flushNotify, 10);
}
// 有待发的状态广播就立即发出,没有则什么都不做。给「必须排在状态之后到达」的定向消息用(如直连信令):
// 不能无条件冲刷,否则每条 ICE 候选都会触发一次全员广播
export function flushPendingNotify() {
  if (notifyTimer) flushNotify();
}
export function flushNotify() {
  clearTimeout(notifyTimer);
  notifyTimer = null;
  if (!notifyProfile) return notifyNow();
  const started = performance.now();
  notifyNow();
  notifyProfile.push(performance.now() - started);
}

// 各个人列表依赖的数据源:引用(及本人身份、整点)都没变,就复用上次的指纹,跳过过滤、建表与比对。
// 存储层是不可变更新,数据没变则引用不变;作战通知与邀请按时间过期,所以带上整点
export function listSources(self) {
  const who = `${self.role}|${self.scope ?? ''}`;
  const hour = Math.floor(Date.now() / 3_600_000);
  return { messages: [data.messages, data.rooms, data.settings, who], alerts: [data.alerts, who, hour], invites: [data.invites, who, hour], bans: [data.bans, who], logs: [data.logs, who] };
}
const sameSource = (before, after) => Boolean(before) && before.every((item, index) => item === after[index]);

function notifyNow() {
  for (const [id, connections] of overlays) {
    const state = overlayState(id);
    for (const stream of connections) event(stream, 'overlay', state);
  }
  const lookup = sharedLookup();
  const common = fingerprint(lookup.shared, sharedFields, sharedLists);
  // 共享列表(成员、频道):上次推送后各连接手里是同一份指纹,差异按「上次的指纹」只算一次
  const sharedDiffs = new Map(sharedLists.map(key => [key, new Map()]));
  for (const [id, connections] of streams) {
    const sources = listSources(lookup.publicById.get(id));
    for (const stream of connections) {
      const previous = sent.get(stream);
      const skip = Object.fromEntries(personalLists.map(key => [key, sameSource(previous.sources?.[key], sources[key])]));
      const state = snapshot(id, lookup, skip);
      const current = { ...common, ...fingerprint(state, personalFields, personalLists.filter(key => !skip[key])), sources };
      for (const key of personalLists) if (skip[key]) current[key] = previous[key];
      const set = {};
      const lists = {};
      for (const key of [...sharedFields, ...personalFields]) {
        // 字段被取消(如降级后不再有 webhooks)时发 null,否则 JSON 会丢掉 undefined,客户端留着旧值
        if (current[key] !== previous[key]) set[key] = state[key] ?? null;
      }
      for (const key of [...sharedLists, ...personalLists]) {
        if (skip[key]) continue;
        const before = previous[key];
        const after = current[key];
        if (before === null || after === null) {
          if (before !== after) set[key] = state[key] ?? null;
          continue;
        }
        let diff = sharedDiffs.get(key)?.get(before);
        if (diff === undefined) {
          const upsert = state[key].filter(item => after.get(item.id) !== before.get(item.id));
          const remove = [...before.keys()].filter(id => !after.has(id));
          diff = upsert.length || remove.length ? { upsert, remove } : null;
          sharedDiffs.get(key)?.set(before, diff);
        }
        if (diff) lists[key] = diff;
      }
      if (Object.keys(set).length || Object.keys(lists).length) event(stream, 'patch', { now: state.now, set, lists });
      sent.set(stream, current);
    }
  }
}

export function reply(res, status, json) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(json));
}

export function reject(status, code, params = {}) {
  throw Object.assign(new Error(t('zh-CN', code, params)), { status, code, params });
}

export function notice(code, params) {
  return { text: t('zh-CN', code, params), code, params };
}

export async function body(req, max = 32_768) {
  if (!req.headers['content-type']?.startsWith('application/json')) reject(415, 'err.json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) reject(413, 'err.tooLarge');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') reject(400, 'err.format');
    return value;
  } catch {
    reject(400, 'err.format');
  }
}

// ===== 快照用到的作战通知与外推视图(纯函数;其余作战通知逻辑在 alerts.mjs)=====
export const alertVisible = (alert, member) => Boolean(member && (alert.targets.includes(member.id) || alert.by === member.id || isGlobal(member.role)));
// 每人视角的作战通知:统计与本人响应人人可见;完整目标与响应名单只给发布者与 MA+
export function alertCounts(alert) {
  const counts = { ack: 0, omw: 0, no: 0, pending: alert.targets.length };
  for (const { status } of Object.values(alert.responses)) {
    counts[status]++;
    counts.pending--;
  }
  return counts;
}
export const alertFull = (alert, member) => alert.by === member.id || isGlobal(member.role);
export function alertView(alert, self) {
  const { targets, responses, ...rest } = alert;
  return { ...rest, counts: alertCounts(alert), myResponse: responses[self.id]?.status ?? null, targeted: targets.includes(self.id), ...(alertFull(alert, self) && { targets, responses }) };
}
// 下发给 MA+ 的外推地址:只给主机名与末 4 位,完整地址含密钥不出服务器
export const webhookView = ({ id, type, url, lastAt, lastError }) => ({ id, type, host: new URL(url).host, tail: url.slice(-4), lastAt, lastError });

// 权限变更后的定向检查:这些成员若已无权留在当前频道,移回接待频道(进不去则移出语音)。
// 只查本次变更涉及的人,不全量扫描,以免踢掉管理员特意调进受限频道的成员
export function evictUnwelcome(ids) {
  const guild = guildView();
  const reception = receptionRoom();
  for (const id of ids) {
    const spot = presence.get(id);
    const member = spot && data.members.find(item => item.id === id);
    const room = member && data.rooms.find(item => item.id === spot.room);
    if (!room || canEnter(member, room, guild)) continue;
    const back = room.id !== reception.id && canEnter(member, reception, guild);
    leaveRoom(id, back);
    if (back) presence.set(id, { room: reception.id, talking: null });
    tell(id, 'notice', notice('notice.accessRevoked', { room: room.name }));
  }
}

// 降为游客:清说话态;接待频道限制开启时移回接待频道
export function demoteGuest(id) {
  const active = presence.get(id);
  if (!active) return;
  active.talking = null;
  const reception = receptionRoom();
  if (data.settings.guestsReceptionOnly && active.room !== reception.id) {
    leaveRoom(id, true);
    presence.set(id, { room: reception.id, talking: null });
  }
}

export function kickMember(member, actor, code = 'log.eveKick') {
  persist(withLog({ ...data, members: data.members.filter(item => item.id !== member.id) }, actor, code, member, '', termParams()), next => store.dropUnusedFiles(next, [member.avatar]));
  finishKick(member, actor);
}
// 已从成员列表移除后的善后:下线、清禁入记录、通知并断开连接
export function finishKick(member, actor) {
  leaveRoom(member.id);
  roomBans.delete(member.id);
  const payload = notice('notice.kickedGuild', { name: actor.name, ...termParams() });
  tell(member.id, 'notice', payload);
  tell(member.id, 'kicked', payload);
  for (const stream of [...(streams.get(member.id) || []), ...(overlays.get(member.id) || [])]) stream.end();
  overlays.delete(member.id);
  streams.delete(member.id);
}

export function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
export const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function limitMember(attempts, id, windowMs, max, error) {
  const now = Date.now();
  const recent = (attempts.get(id) || []).filter(time => now - time < windowMs);
  if (recent.length >= max) reject(429, error);
  attempts.set(id, [...recent, now]);
}

// 各模块把自己的限流表注册进来,由下面的定时器统一清理过期键
const limiters = [];
export const registerLimiter = (map, windowMs) => {
  limiters.push([map, windowMs]);
  return map;
};
export function sweepLimiters() {
  const now = Date.now();
  for (const [map, windowMs] of limiters) {
    for (const [key, times] of map) if (now - times.at(-1) >= windowMs) map.delete(key);
  }
}
setInterval(sweepLimiters, 60_000).unref();

// 登录成功:签发会话 Cookie;remember=false 时为浏览器会话 Cookie
// only=true(登录):单端顶号,只保留本次新签发的会话
export function startSession(res, account, remember, device, only = false) {
  const key = randomBytes(32).toString('hex');
  const createdAt = Date.now();
  const session = { hash: digest(key), createdAt, expiresAt: createdAt + (remember === false ? 1 : 30) * sessionDay };
  const sessions = only ? [session] : [...account.sessions.filter(item => item.expiresAt > createdAt).slice(-7), session];
  const devices = account.devices || [];
  res.appendHeader('Set-Cookie', `${cookieName}=${key}; Path=/; HttpOnly; SameSite=Strict${remember === false ? '' : '; Max-Age=2592000'}${secure()}`);
  return { ...account, sessions, devices: !device || devices.includes(device) ? devices : [...devices.slice(-7), device] };
}
