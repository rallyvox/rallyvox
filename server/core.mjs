// 核心:配置与存储、在线态与推送、HTTP / 安全通用工具(各领域模块只依赖本文件、sfu.mjs 与 public/model.js)
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { membershipKeys, openStore } from '../store.mjs';
import { availableBytes, runOnlineBackup } from './backup.mjs';
import { sendMail, smtpInfo } from './smtp.mjs';
import { t, termFor } from '../public/i18n.js';
import { canSeeCounts, compareSpeakers, activeSeconds, levelOf, manages, voiceBitrate, voiceRoomTier } from '../public/model.js';
import { canBanMembers, canManageInvites, canRecordVoice, canViewAudit, canEnter, canHear, canPeekRoom, canPersonalListen, canSeeRoom, hasPeekRule, inGroups, isSecretGroup, canPriority, canSpeakIn, defaultMicTime, initialRooms, isGlobal, isPrioritySpeaker, roles, ruleGroups, underHidden } from '../public/model.js';

export const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export function serverBuildInfo(env = process.env) {
  const sha = String(env.RALLYVOX_BUILD_SHA || '').trim();
  const build = /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : /^[a-z0-9._-]{1,24}$/i.test(sha) ? sha : 'dev';
  const raw = String(env.RALLYVOX_BUILD_TIME || '').trim();
  const builtAt = raw && raw.length <= 40 && !Number.isNaN(Date.parse(raw)) ? raw : null;
  return { version, build, builtAt };
}

export const host = process.env.HOST || '127.0.0.1';
export const port = Number(process.env.PORT || 7419);
export const origin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : '';
// Host 头只认主机名或 IPv6 字面量(可带端口),拒绝空格、/、@、?、# 与控制字符,防止被拼进链接后指向别处
export const validHost = value => typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(value);
// 对外链接与同源校验用的本站来源:设了 PUBLIC_ORIGIN 始终用它;没设时用合法的 Host,不合法回落本机地址
export const requestOrigin = req => origin || (validHost(req.headers.host) ? `http://${req.headers.host}` : `http://localhost:${port}`);
// 多入口(可选):EXTRA_ORIGINS 是逗号分隔的额外入口来源(如 https://cn.voice.example.com),与主站一样通过写接口的同源 / CSRF 校验;没列入的照旧拒绝
export const extraOrigins = (process.env.EXTRA_ORIGINS || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  if (!URL.canParse(item) || !['http:', 'https:'].includes(new URL(item).protocol)) throw new Error('EXTRA_ORIGINS 须是逗号分隔的完整来源(如 https://cn.voice.example.com)。');
  return new URL(item).origin;
});
// 本机或内网直连(不经公网反代):带转发头说明经过了反代,一律不算(TLS 签发许可与 BOT_API_LOCAL_ONLY 共用)
const privateAddress = address => /^(?:::ffff:)?(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address) || address === '::1';
export const localRequest = req => !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'] && privateAddress(req.socket.remoteAddress);
const local = ['localhost', '127.0.0.1', '::1'].includes(host) && !origin;
// INVITE_CODE 可选(长期有效的固定邀请码);OWNER_CODE 用于注册频道所有者和找回其密码
export const invite = process.env.INVITE_CODE || '';
export const ownerCode = process.env.OWNER_CODE || (local ? randomBytes(18).toString('hex') : '');
if (ownerCode.length < 12 || (invite && (invite.length < 12 || invite === ownerCode))) {
  throw new Error('请设置至少 12 字符的 OWNER_CODE;如设置 INVITE_CODE,需至少 12 字符且与 OWNER_CODE 不同。');
}
// 首次开服的一次性初始化密钥:由 OWNER_CODE 派生(install.sh 用 sha256sum 算出同一个值),链接里不出现恢复码本身;初始化完成后随 needsSetup() 永久失效
export const setupToken = createHash('sha256').update(`rallyvox-setup-v1:${ownerCode}`).digest('hex').slice(0, 32);
const iceServers = JSON.parse(process.env.ICE_SERVERS || '[]');
export const trustProxy = process.env.TRUST_PROXY === '1';
if (trustProxy && !origin) console.warn('TRUST_PROXY=1 without PUBLIC_ORIGIN. Origin checks will rely on the Host header.');
// 强制所有语音走 TURN 中继,适合跨国或严格防火墙(站长面板可覆盖,见下方 turnConfig)
const envRelayOnly = process.env.ICE_RELAY_ONLY === '1';
// 同主域多频道切换(可选,默认关闭):几个实例部署在同一主域的不同子域名下时,前端据此写跨子域名的书签 Cookie(rv_guilds)。
// 只有请求的 Host 是 HUB_DOMAIN 本身或其子域名时才告诉前端
const hubDomain = process.env.HUB_DOMAIN || '';
if (hubDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hubDomain)) throw new Error('HUB_DOMAIN 须是小写的主域名(如 rallyvox.app),不带协议、端口和路径。');
export function hubFor(hostHeader = '') {
  const name = hostHeader.toLowerCase().replace(/:\d+$/, '');
  return hubDomain && (name === hubDomain || name.endsWith(`.${hubDomain}`)) ? hubDomain : undefined;
}
// 社区泛子域名的根域名(可选):站长面板优先,BASE_DOMAIN 兜底;空串表示不启用泛子域名(/g/<slug> 短路径照常可用)
export const domainPattern = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const envBaseDomain = process.env.BASE_DOMAIN || '';
if (envBaseDomain && !domainPattern.test(envBaseDomain)) throw new Error('BASE_DOMAIN 须是小写的主域名(如 ab.com),不带协议、端口和路径。');
export const baseDomain = () => data.system.baseDomain || envBaseDomain;
const hostName = req => (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
// 按短标识找社区(精确匹配小写)
export const guildBySlug = slug => data.guilds.find(item => item.slug && item.slug === slug);
// 请求 Host 是「<slug>.<根域名>」(严格一级子域)且该短标识属于真实社区时返回该社区文档,否则 null
export function hostGuild(req) {
  const root = baseDomain();
  const name = hostName(req);
  if (!root || !name.endsWith(`.${root}`)) return null;
  const sub = name.slice(0, -(root.length + 1));
  return (!sub.includes('.') && guildBySlug(sub)) || null;
}
// 请求 Host 是根域名本身或其子域时返回根域名的 Cookie 属性(登出与独立门户签发会话时据此清理历史的根域名 Cookie)
export function rootCookieDomain(req) {
  const root = baseDomain();
  const name = hostName(req);
  return root && (name === root || name.endsWith(`.${root}`)) ? `; Domain=.${root}` : '';
}
// 会话与设备 Cookie 挂到根域名上(子域之间免重登);独立门户的子域只发单域 Cookie,不污染同根域名下的其他站点(如另一台服务器的 us.<根域名>)
export const cookieDomain = req => (hostGuild(req)?.standalone ? '' : rootCookieDomain(req));
// coturn 共享密钥模式:按成员签发 24 小时有效的临时凭据,不下发固定密码
const envTurnUrls = (process.env.TURN_URLS || '').split(',').map(url => url.trim()).filter(Boolean);
const envTurnSecret = process.env.TURN_SECRET || '';
// 当前生效的中继:站长面板(data.system.turn)填了地址或密钥就整组用面板的,否则回落 TURN_URLS / TURN_SECRET;
// 强制中继开关单独回落:面板存了布尔值用面板的,否则看 ICE_RELAY_ONLY(只切开关不会冲掉环境变量里的中继)
function turnConfig() {
  const panel = data.system.turn;
  const fromPanel = Boolean(panel?.urls?.length || panel?.secret);
  return { source: fromPanel ? 'panel' : envTurnUrls.length || envTurnSecret ? 'env' : 'none', urls: fromPanel ? panel.urls : envTurnUrls, secret: fromPanel ? panel.secret : envTurnSecret,
    relayOnly: typeof panel?.relayOnly === 'boolean' ? panel.relayOnly : envRelayOnly };
}
// 给站长面板与诊断用:不含密钥。partial:地址与密钥只配了一个,中继不会生效
export function turnInfo() {
  const { source, urls, secret, relayOnly } = turnConfig();
  return { configured: Boolean(urls.length && secret), partial: Boolean(urls.length) !== Boolean(secret), source, urls, hasSecret: Boolean(secret), relayOnly, envRelayOnly };
}
export const iceRelayOnly = () => turnConfig().relayOnly;
export function iceFor(id) {
  const { urls, secret } = turnConfig();
  if (!urls.length || !secret) return iceServers;
  const username = `${Math.floor(Date.now() / 1000) + 86_400}:${id}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return [...iceServers, { urls, username, credential }];
}
// 数据目录:SQLite 数据库 guild.db;旧版 DATA_FILE(guild.json)首次启动时自动迁移
const dataDir = resolve(process.env.DATA_DIR || (process.env.DATA_FILE ? dirname(process.env.DATA_FILE) : 'data'));
const legacyFile = process.env.DATA_FILE ? resolve(process.env.DATA_FILE) : join(dataDir, 'guild.json');
const defaultName = (process.env.GUILD_NAME || t('zh-CN', 'guild.defaultName')).slice(0, 28);
export const store = openStore(dataDir);
if (store.migrateJson(legacyFile)) console.log('已将 guild.json 迁移到 SQLite(原文件改名为 guild.json.migrated)');
store.migrateTerms();
if (store.migrateGuilds()) console.log('已迁移为单服多社区结构(原社区成为默认社区 default)');
const loaded = store.load();
export let data = { ...loaded };
const legacyRoles = { admin: 'ma', commander: 'ma' };
export const sessionDay = 86_400_000;
const migratedAt = Date.now();
data.users = data.users.map(item => ({
  ...item, sessions: (item.sessions || []).map(session => session.expiresAt != null ? session : {
    hash: typeof session === 'string' ? session : session.hash, createdAt: migratedAt, expiresAt: migratedAt + 30 * sessionDay,
  }),
}));
data.memberships = data.memberships.map(item => ({ ...item, role: legacyRoles[item.role] || (Object.hasOwn(roles, item.role) ? item.role : 'member') }));
// 全服设置:ALLOW_USER_CREATE_GUILD=1 把「普通用户可创建社区」的默认值设为开
// smtp / turn:站长面板的发信与中继热配置(null 表示回落环境变量);siteName:裸域名访问登录页时展示的站点名称
// baseDomain:泛子域名根域名(空串回落 BASE_DOMAIN);allowGuildSlug:是否允许各社区频道所有者自己设专属域名前缀
data.system = { defaultGuildId: 'default', allowUserCreateGuild: false, maxGuildsPerUser: 3, requireEmailVerify: false, siteName: '', smtp: null, turn: null, baseDomain: '', allowGuildSlug: false, ...data.system };
// 可配置软上限(环境变量,默认不变,超出范围夹紧):单社区永久成员数、单社区频道数、个人旁听频道数
const envLimit = (name, fallback, min, max) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isNaN(value) ? fallback : Math.min(max, Math.max(min, value));
};
export const memberMax = envLimit('MEMBER_MAX', 500, 50, 5000);
export const roomMax = envLimit('ROOM_MAX', 40, 10, 200);
export const listenMax = envLimit('LISTEN_MAX', 2, 1, 8);
// 全新空库:建默认社区与初始频道(新社区公屏默认保留 7 天)
if (!data.guilds.length) data.guilds = [{ id: 'default', createdAt: Date.now(), ownerId: null, messageRetentionHours: 168 }];
if (!data.rooms.some(room => room.guildId === data.guilds[0].id) && data.guilds.length === 1) data.rooms = initialRooms.map(room => ({ ...room, guildId: data.guilds[0].id }));
data.rooms = data.rooms.map(({ group, ...room }) => ({ mode: 'free', ...room, minRole: Object.hasOwn(roles, room.minRole) ? room.minRole : legacyRoles[room.minRole] }));
// 频道数字号按社区各自编号
{
  const nextNum = new Map();
  for (const room of data.rooms) nextNum.set(room.guildId, Math.max(nextNum.get(room.guildId) || 1000, room.num || 0));
  data.rooms = data.rooms.map(room => {
    if (room.num) return room;
    nextNum.set(room.guildId, nextNum.get(room.guildId) + 1);
    return { ...room, num: nextNum.get(room.guildId) };
  });
}
export const uniqueGuildNumber = () => {
  let number;
  do number = 10_000_000 + randomInt(90_000_000); while (data.guilds.some(guild => guild.number === number));
  return number;
};
data.guilds = data.guilds.map(guild => (guild.number ? guild : { ...guild, number: uniqueGuildNumber() }));
store.save(loaded, data, store.dropUnusedFiles);
// 以下按社区取值的函数都接收「社区视图」g(见下方 guildData()),g.settings 即该社区文档
export const receptionRoom = g => g.roomById.get(g.settings.reception) || g.rooms[0];
// 社区资料:未登录也可见(登录窗口用)
export const guildView = g => ({ id: g.id, name: g.settings.name || defaultName, term: termFor('zh-CN', g.settings), termEn: termFor('en', g.settings), number: g.settings.number, intro: g.settings.intro || '', accent: g.settings.accent || '', logo: g.settings.logo || null, banner: g.settings.banner || null, reception: receptionRoom(g)?.id ?? null, guestsReceptionOnly: Boolean(g.settings.guestsReceptionOnly), publicJoin: Boolean(g.settings.publicJoin), dmPolicy: g.settings.dmPolicy || 'all', countMinRole: g.settings.countMinRole || '', peekMinRole: g.settings.peekMinRole || '', hideMemberRoom: Boolean(g.settings.hideMemberRoom), lang: guildLang(g), timeZone: guildZone(g), eveLogin: Boolean(eveConfig(g).enabled && eveConfig(g).clientId),
  slug: g.settings.slug || '', standalone: Boolean(g.settings.slug && g.settings.standalone), ...afkConfig(g), messageRetentionHours: g.settings.messageRetentionHours ?? 0, recordPolicy: g.settings.recordPolicy || 'member' });
// 挂机自动移动:独立开关 afkEnabled(默认关),关掉时保留已选的挂机频道与超时(默认 30 分钟);挂机频道被删或改成隐藏(含上级隐藏)时按关闭处理
export function afkConfig(g) {
  const target = g.roomById.get(g.settings.afkRoomId);
  const room = target && !underHidden(target, g.rooms) ? target : undefined;
  return { afkEnabled: Boolean(g.settings.afkEnabled && room), afkRoomId: room?.id || '', afkMinutes: g.settings.afkMinutes || 30 };
}
// EVE 插件配置(默认值 + 已保存的部分);clientSecret 绝不下发
const eveDefaults = { enabled: false, clientId: '', clientSecret: '', authority: 'builtin', scopeMode: 'corp', primary: null, allowSameAlliance: false, sameAllianceRole: 'vip',
  primaryAllianceId: null, primaryAllianceName: '', rules: [], unmatched: 'deny', onLeave: 'guest', syncNickname: true, protectAdmins: true };
export const eveConfig = g => ({ ...eveDefaults, ...g.settings.plugins?.eve });
// 社区默认语言与时区:用于作战通知外推与测试消息
export const guildLang = g => g.settings.lang || 'zh-CN';
export const guildZone = g => g.settings.timeZone || process.env.TZ || 'Asia/Shanghai';
export const termParams = (settings = guildData(defaultGuildId()).settings) => ({ term: { 'zh-CN': termFor('zh-CN', settings), en: termFor('en', settings) } });

export function persist(next, write) {
  store.save(data, next, write);
  if (next.guilds.length < data.guilds.length) {
    const kept = new Set(next.guilds.map(guild => guild.id));
    for (const id of views.keys()) if (!kept.has(id)) views.delete(id);
  }
  data = next;
}

// ===== 社区视图:把全局数据按社区切片 =====
// 成员 = 全局账号 + 本社区的成员关系,id 仍是账号 id;reads 合并了本社区的频道已读与本人的私聊已读。
// 切片按数据源引用缓存:数据没变,同一个社区拿到的列表与成员对象引用不变(存储层按引用比较、推送按引用缓存序列化)
export const defaultGuildId = () => (data.guilds.some(guild => guild.id === data.system.defaultGuildId) ? data.system.defaultGuildId : data.guilds[0]?.id);
// 全新空库(还没有任何设了密码的账号,也没有站长)才进首次开服向导;老库升级、或已用 OWNER_CODE 注册过会长的一律为 false
export const needsSetup = () => !data.users.some(item => item.passwordHash || item.superAdmin);
export const allowUserCreateGuild = () => process.env.ALLOW_USER_CREATE_GUILD === '1' || data.system.allowUserCreateGuild === true;
// 当前生效的发信配置(站长面板优先,回落环境变量)与按它发信;smtp.mjs 不导入 core,由这里把面板配置传进去
export const currentSmtpInfo = () => smtpInfo(data.system.smtp);
export const sendSystemMail = mail => sendMail(mail, data.system.smtp);
// 注册邮箱验证:SMTP_REQUIRE_VERIFY=1 或站长开启,且须已配好 SMTP(没配时一律不要求,免得误配锁死注册)
export const emailVerifyRequired = () => currentSmtpInfo().configured && (process.env.SMTP_REQUIRE_VERIFY === '1' || data.system.requireEmailVerify === true);
const mergedMembers = new WeakMap();
function mergeMember(user, membership) {
  const hit = mergedMembers.get(membership);
  if (hit?.user === user) return hit.member;
  const { id, userId, read, ...rest } = membership;
  const { dmRead, ...account } = user;
  const member = { ...account, ...rest, reads: { ...dmRead, ...read } };
  mergedMembers.set(membership, { user, member });
  return member;
}
// 写回时按字段归属拆开:成员关系字段与频道已读归 membership,其余归全局账号,私聊已读(dm: 开头)归账号的 dmRead
function splitMember(member, guildId) {
  const user = {};
  const membership = { id: `${guildId}:${member.id}`, guildId, userId: member.id };
  for (const [key, value] of Object.entries(member)) {
    if (key === 'reads' || key === 'guildId' || value === undefined) continue;
    if (membershipKeys.includes(key)) membership[key] = value;
    else user[key] = value;
    // 临时访客标记账号与成员关系各存一份(同一内容):全局接口按账号拦截,社区规则按成员关系判断
    if (key === 'temp') user.temp = value;
  }
  const reads = Object.entries(member.reads || {});
  const read = Object.fromEntries(reads.filter(([key]) => !key.startsWith('dm:')));
  const dmRead = Object.fromEntries(reads.filter(([key]) => key.startsWith('dm:')));
  if (Object.keys(read).length) membership.read = read;
  if (Object.keys(dmRead).length) user.dmRead = dmRead;
  return { user, membership };
}
// 内容没变就沿用旧引用,免得没改的账号 / 成员关系也写库、也让别的社区的切片失效
const same = (before, after) => before && JSON.stringify(before) === JSON.stringify(after) ? before : after;

const views = new Map();
const scopedLists = ['rooms', 'bans', 'invites', 'logs', 'alerts'];
export function guildData(guildId) {
  let cache = views.get(guildId);
  if (cache?.data === data) return cache.view;
  const guild = data.guilds.find(item => item.id === guildId);
  if (!guild) return null;
  if (!cache) views.set(guildId, cache = {});
  // deps 里任一引用变了才重算
  const pick = (key, deps, make) => {
    if (!cache[key] || deps.some((dep, index) => dep !== cache[key].deps[index])) cache[key] = { deps, value: make() };
    return cache[key].value;
  };
  const view = { id: guildId, guild, settings: guild };
  for (const key of scopedLists) view[key] = pick(key, [data[key]], () => data[key].filter(item => item.guildId === guildId));
  view.members = pick('members', [data.users, data.memberships], () => {
    const { usersById } = userIndex();
    return data.memberships.filter(item => item.guildId === guildId && usersById.has(item.userId)).map(item => mergeMember(usersById.get(item.userId), item));
  });
  view.memberById = pick('memberById', [view.members], () => new Map(view.members.map(item => [item.id, item])));
  view.roomById = pick('roomById', [view.rooms], () => new Map(view.rooms.map(item => [item.id, item])));
  view.messages = pick('messages', [data.messages, view.rooms], () => data.messages.filter(item => view.roomById.has(item.room)));
  cache.data = data;
  cache.view = view;
  return view;
}

// 把对社区视图的修改写回全局数据(modules 照旧 { ...g, members: … } 拼出下一份,再交给这里);新条目补 guildId
export function persistGuild(view, next, write) {
  const id = view.id;
  const stamp = item => (item.guildId === id ? item : { ...item, guildId: id });
  const merged = { ...data };
  // 只合并 next 里带着的部分(缺了的键视为没改,防止误把整份社区数据清空)
  for (const key of scopedLists) if (next[key] && next[key] !== view[key]) merged[key] = [...data[key].filter(item => item.guildId !== id), ...next[key].map(stamp)];
  if (next.messages && next.messages !== view.messages) {
    const ids = new Set([...view.rooms, ...(next.rooms || [])].map(room => room.id));
    merged.messages = [...data.messages.filter(item => !ids.has(item.room)), ...next.messages].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  if (next.settings && next.settings !== view.settings) merged.guilds = data.guilds.map(item => (item.id === id ? { ...next.settings, id } : item));
  if (next.members && next.members !== view.members) {
    const before = new Map(view.members.map(member => [member.id, member]));
    const users = new Map(data.users.map(user => [user.id, user]));
    const memberships = new Map(data.memberships.map(item => [item.id, item]));
    for (const member of next.members) {
      const old = before.get(member.id);
      before.delete(member.id);
      if (old === member) continue;
      const split = splitMember(member, id);
      users.set(split.user.id, same(users.get(split.user.id), split.user));
      memberships.set(split.membership.id, same(memberships.get(split.membership.id), split.membership));
    }
    // 从本社区移除的人只删成员关系,全局账号保留
    for (const userId of before.keys()) memberships.delete(`${id}:${userId}`);
    merged.users = [...users.values()];
    merged.memberships = [...memberships.values()];
  }
  persist(merged, write);
  if (next.logs && next.logs !== view.logs) {
    const previous = new Set(view.logs.map(log => log.id));
    for (const log of next.logs) if (!previous.has(log.id)) pushRosterLog(id, 'mod', log);
  }
}
// 只改全局账号字段(昵称、头像、会话…)
export function persistUser(id, change, write) {
  persist({ ...data, users: data.users.map(user => (user.id === id ? { ...user, ...change } : user)) }, write);
}
// 只改某社区的成员关系字段(如上次进入的频道):不是成员或值都没变时不写库
export function persistMembership(guildId, userId, change) {
  const membership = data.memberships.find(item => item.guildId === guildId && item.userId === userId);
  if (!membership || Object.entries(change).every(([key, value]) => membership[key] === value)) return;
  persist({ ...data, memberships: data.memberships.map(item => (item === membership ? { ...item, ...change } : item)) });
}
let indexedUsers;
function userIndex() {
  if (indexedUsers?.source === data.users) return indexedUsers;
  const usersById = new Map();
  const userBySessionHash = new Map();
  for (const user of data.users) {
    usersById.set(user.id, user);
    for (const session of user.sessions || []) userBySessionHash.set(session.hash, user);
  }
  indexedUsers = { source: data.users, usersById, userBySessionHash };
  return indexedUsers;
}
export const userById = id => userIndex().usersById.get(id);
// 本人加入的社区 id(按加入先后)
let indexedMemberships;
const guildIdsByUser = new Map();
function guildIndex(userId) {
  if (indexedMemberships !== data.memberships) {
    guildIdsByUser.clear();
    for (const item of data.memberships) {
      if (!guildIdsByUser.has(item.userId)) guildIdsByUser.set(item.userId, []);
      guildIdsByUser.get(item.userId).push(item);
    }
    for (const [id, items] of guildIdsByUser) {
      const ids = items.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0)).map(item => item.guildId);
      guildIdsByUser.set(id, { items, ids, joined: new Set(ids) });
    }
    indexedMemberships = data.memberships;
  }
  return guildIdsByUser.get(userId);
}
// Keep collection indexes intact. Publish new cursor references only after SQLite succeeds.
export function persistRead(guildId, userId, room, at) {
  const items = guildIndex(userId)?.items || [];
  const dm = room.startsWith('dm:');
  const owner = dm ? userById(userId) : items.find(item => item.guildId === guildId);
  if (!owner) return;
  const field = dm ? 'dmRead' : 'read';
  const cursors = { ...owner[field], [room]: at };
  store.saveRead(dm ? 'user' : 'membership', { ...owner, [field]: cursors });
  owner[field] = cursors;
  for (const item of dm ? items : [owner]) {
    const cached = mergedMembers.get(item);
    if (cached) cached.member.reads = { ...cached.member.reads, [room]: at };
  }
}

export const guildIdsOf = userId => guildIndex(userId)?.ids || [];
export const isMemberOf = (guildId, userId) => guildIndex(userId)?.joined.has(guildId) ?? false;
// 本人在某社区的成员视图(不是成员时为 undefined)
export const memberIn = (guildId, userId) => guildData(guildId)?.memberById.get(userId);
// 请求指定的社区:请求头 X-Guild-Id、查询参数 ?guild=、请求体 guild(社区管理接口);没指定为空串
export function requestGuild(req, searchParams, input) {
  const id = req.headers['x-guild-id'] || searchParams?.get('guild') || (typeof input?.guild === 'string' ? input.guild : '');
  return typeof id === 'string' ? id.slice(0, 64) : '';
}
// 没指定社区时默认浏览哪个:最近浏览的 → 默认社区(若已加入)→ 最早加入的 → 默认社区(访客)
export function pickGuild(user) {
  const mine = user ? guildIdsOf(user.id) : [];
  if (mine.includes(user?.lastGuildId)) return user.lastGuildId;
  if (mine.includes(defaultGuildId())) return defaultGuildId();
  return mine[0] || defaultGuildId();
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

// meta(可选,用 logMeta 生成):日志涉及的频道与权限组,快照按查看者视角过滤(见 visibleLogs)
export function withLog(next, actor, actionCode, target, detail = '', actionParams = {}, meta) {
  const log = { id: randomUUID(), at: Date.now(), actor: actor.id, actorName: actor.name, actionCode, actionParams, action: t('zh-CN', actionCode, actionParams), targetName: target?.name || '', ...meta };
  if (Array.isArray(detail)) {
    log.details = detail;
    log.detail = detail.map(({ code, params }) => t('zh-CN', code, params)).join('、');
  } else log.detail = detail;
  return { ...next, logs: [...next.logs.slice(-499), log] };
}

// 语音转发钩子:由 server.mjs 启动时挂接 sfu.mjs 的 routeVoice / dropVoice;core 不导入 sfu,保持零循环依赖
export const voiceHooks = { route() {}, drop() {}, flushSlots() {} };
export const streams = new Map();
export const sent = new Map();
export const presence = new Map();
export const talkSequences = new Map();
export const activeClients = new Map(); // userId -> { clientId, sessionHash, expiresAt }
export const recentVoice = new Map(); // userId -> { clientId, guildId, roomId, until }
export function clearClient(id) {
  talkSequences.delete(id);
  activeClients.delete(id);
  recentVoice.delete(id);
}
setInterval(() => {
  const now = Date.now();
  for (const [id, client] of activeClients) if (client.expiresAt <= now) clearClient(id);
  for (const [id, record] of recentVoice) if (record.until <= now) recentVoice.delete(id);
}, 60_000).unref();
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
  queue.timer = setTimeout(guarded('mic queue', () => {
    queue.list.shift();
    startHead(roomId);
    notify();
  }), left);
}

function dequeue(memberId) {
  for (const [roomId, queue] of queues) {
    const index = queue.list.indexOf(memberId);
    if (index === -1) continue;
    queue.list.splice(index, 1);
    if (index === 0) startHead(roomId);
  }
}

// ===== 语音进出日志(store 的 voice_logs 独立表,不进 data、不进快照):进 / 换 / 退语音都经过下面的 placeIn 与 leaveRoom,在这里统一记 =====
// 只记成员名、动作、频道名与时间。频道名取此刻的名字;频道刚被删(删频道把人挪回接待频道时)用进入时记下的名字
const spotRoomName = spot => data.rooms.find(room => room.id === spot.room)?.name ?? spot.roomName;
function logVoice(guildId, userId, action, spot, from) {
  try {
    const entry = { id: randomUUID(), userId, userName: userById(userId).name, action, roomId: spot.room, roomName: spotRoomName(spot),
      fromRoomId: from?.room ?? null, fromRoomName: from ? spotRoomName(from) : null, at: Date.now() };
    store.addVoiceLog({ ...entry, guildId });
    pushRosterLog(guildId, 'voice', entry);
  } catch (error) {
    recordError('voice', error.message);
  }
}
// ===== 频道录音的透明告知:音频只在客户端本机混音录制,服务端只记 recording 状态。开始 / 停止各记一条 voice_logs(record_start / record_stop),
// 并在该频道公屏写一条不可单条删除的系统事件(随频道消息的推送、准入与历史分页走;频道已被删时只记日志) =====
export function logRecording(id, spot, enabled) {
  logVoice(spot.guildId, id, enabled ? 'record_start' : 'record_stop', spot);
  const g = guildData(spot.guildId);
  if (!g.rooms.some(room => room.id === spot.room)) return;
  const message = { id: randomUUID(), guildId: g.id, room: spot.room, author: id, authorName: userById(id).name, system: enabled ? 'recordStart' : 'recordStop', text: '', at: Date.now() };
  const messages = [...g.messages, message];
  // 内存窗口每频道最近 50 条(同 /api/message)
  if (messages.filter(item => item.room === spot.room).length > 50) messages.splice(messages.findIndex(item => item.room === spot.room), 1);
  try {
    persistGuild(g, { ...g, messages }, () => store.addMessage(message));
  } catch (error) {
    recordError('recording', error.message);
    if (enabled) {
      spot.recording = false;
      throw error;
    }
  }
}
// 录音中的在线位置收口(换频道、离开语音、掉线、失去录音权限、被新页面顶号):清标志并给原社区原频道补写停止记录
export function endRecording(id, spot) {
  if (!spot?.recording) return;
  spot.recording = false;
  logRecording(id, spot, false);
}
// 进入某频道的语音(在线位置记下频道所属社区):没在语音里记 join;同社区换频道记一条 move;
// 从别的社区过来,原社区记 leave、新社区记 join(各记各的,原社区的日志里不出现新社区的频道名)
export function placeIn(id, room) {
  const prev = presence.get(id);
  // lastActiveAt:进 / 换频道、开麦、停麦、开优先发言时刷新(挂机自动移动按它算)
  // selfMuted / deafened:本人闭麦 / 闭听(前端经 /api/voice-state 上报,只在内存);同一次语音会话换频道保留,新进语音先按闭麦,开麦后由前端报
  const next = { guildId: room.guildId, room: room.id, roomName: room.name, talking: null, lastActiveAt: Date.now(), selfMuted: prev ? prev.selfMuted : true, deafened: Boolean(prev?.deafened) };
  // 新位置永远不继承录音:原频道补写停止记录
  endRecording(id, prev);
  next.sfuLink = prev?.sfuLink || {};
  presence.set(id, next);
  refreshRoomTiers();
  if (prev?.guildId === next.guildId) {
    if (prev.room !== next.room) logVoice(next.guildId, id, 'move', next, prev);
  } else {
    if (prev) logVoice(prev.guildId, id, 'leave', prev);
    logVoice(next.guildId, id, 'join', next);
  }
}
// 离开语音:清除在线位置与麦序,断开转发连接,记 leave。
// staying=true 是换频道的前半步:保留转发连接和在线位置,调用方随后必须 placeIn(由它按前后位置记日志,一次换频道不拆成 leave + join)
export function leaveRoom(memberId, staying = false) {
  const spot = presence.get(memberId);
  if (!staying && presence.delete(memberId)) refreshRoomTiers();
  dequeue(memberId);
  if (staying) return;
  voiceHooks.drop(memberId);
  endRecording(memberId, spot);
  if (spot) logVoice(spot.guildId, memberId, 'leave', spot);
}

// ===== 音频转发服务(SFU,sfu/ 目录的 Rust 程序)=====
// 配置 SFU_BIN 即以子进程启动,经 stdin/stdout 交换 JSON 行;未配置则退回网状直连
export const sfuBin = process.env.SFU_BIN || '';
export const sfuAdaptive = process.env.SFU_ADAPTIVE !== '0';
const roomTiers = new Map();

export function refreshRoomTiers() {
  if (!sfuBin || !sfuAdaptive) {
    roomTiers.clear();
    return;
  }
  const counts = new Map();
  for (const spot of presence.values()) {
    const key = `${spot.guildId}:${spot.room}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const [key, count] of counts) roomTiers.set(key, voiceRoomTier(count, roomTiers.get(key)));
  for (const key of roomTiers.keys()) if (!counts.has(key)) roomTiers.delete(key);
}

export function roomTierOf(guildId, roomId) {
  return sfuBin && sfuAdaptive ? (roomTiers.get(`${guildId}:${roomId}`) || 0) : 0;
}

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
// 语音进出日志:启动时与每小时清理一次,只留 30 天、每个社区最多 5000 条
const pruneVoiceLogs = () => store.pruneVoiceLogs(30 * sessionDay, 5000);
pruneVoiceLogs();
setInterval(guarded('清理语音进出日志', pruneVoiceLogs), 3_600_000).unref();

// ===== 定时在线备份:不停服导出到 BACKUP_DIR,滚动保留最近 BACKUP_KEEP 份 =====
function storageBytes(value) {
  const mb = Number(value?.trim() || 256);
  return (mb >= 0 && Number.isFinite(mb * 1024 ** 2) ? mb : 256) * 1024 ** 2;
}
export const maxImageStorage = storageBytes(process.env.MAX_IMAGE_STORAGE_MB);
const diskLow = storageBytes(process.env.DISK_LOW_MB);
export function lowDiskSpace(statfs) {
  return availableBytes(dataDir, statfs) < diskLow
    || (backupStatus.enabled && backupDir !== dataDir && availableBytes(backupDir, statfs) < diskLow);
}

const backupDir = resolve(process.env.BACKUP_DIR || join(dataDir, 'backups'));
const backupHours = Number(process.env.BACKUP_INTERVAL_HOURS || 24);
// BACKUP_INTERVAL_MS 仅测试用(优先于小时数);定时器最长约 24.8 天
const backupMs = Math.min(2_147_483_647, Number(process.env.BACKUP_INTERVAL_MS) || backupHours * 3_600_000);
const backupKeep = Math.min(90, Math.max(1, Number(process.env.BACKUP_KEEP) || 7));
// 给诊断接口的状态,不含目录路径
export const backupStatus = { enabled: backupMs > 0, intervalHours: backupHours, keep: backupKeep, lastAt: null, lastSize: null, lastError: null };
// 文件名决定先后(同秒按序号),界面时间统一取落盘时间。关闭定时任务也保留历史文件信息。
try {
  let latest = '';
  let serial = 0;
  for (const name of readdirSync(backupDir)) {
    const match = /^guild-(\d{8}-\d{6})(?:-(\d+))?\.db$/.exec(name);
    if (!match) continue;
    const stamp = match[1];
    const number = Number(match[2] ?? 1);
    if (stamp < latest || (stamp === latest && number <= serial)) continue;
    const stat = lstatSync(join(backupDir, name));
    if (!stat.isFile() || !stat.size) continue;
    latest = stamp;
    serial = number;
    backupStatus.lastAt = Math.trunc(stat.mtimeMs);
    backupStatus.lastSize = stat.size;
  }
} catch (error) {
  if (error.code !== 'ENOENT') backupStatus.lastError = 'Cannot read backup directory';
}
// 立即备份一次(定时任务与站长面板「立即备份」共用,导出到同一目录、按同一份数滚动保留);在工作线程里导出,不卡事件循环。
// 失败记进状态与最近错误后照旧抛出;已有备份在跑时抛出带 busy 的错误(不算失败),由调用方决定回 409 还是跳过本轮
export async function runBackupNow() {
  try {
    const result = await runOnlineBackup(store.path, backupDir, backupKeep);
    result.at = Math.trunc(lstatSync(result.file).mtimeMs);
    Object.assign(backupStatus, { lastAt: result.at, lastSize: result.size, lastError: null });
    return result;
  } catch (error) {
    if (!error.busy) {
      backupStatus.lastError = scrub(error.message);
      recordError('backup', error.message);
    }
    throw error;
  }
}
// 定时备份:上一份(或站长手动的)还没导完就跳过本轮
if (backupStatus.enabled) setInterval(() => {
  void runBackupNow().catch(error => {
    if (!error.busy) console.error('在线备份失败', error.message);
  });
}, backupMs).unref();

export const roomView = room => {
  const queue = queues.get(room.id);
  // 频道级监听只在转发模式下生效:没开转发服务时不下发(配置留在库里),免得直连模式下经已有的连接悄悄听到、界面上又没有标识
  // guestTalk:游客只能在接待频道发言,这里按当前的接待频道标出来(model.js 的 guestCanTalk / canSpeakIn 据此判断,前后端同一套)
  return { ...room, queue: queue ? { list: queue.list, locked: queue.locked, noGrab: queue.noGrab, endsAt: queue.endsAt, remaining: queue.remaining } : { list: [] }, ...(!sfuBin && { listenFrom: undefined }), ...(room.id === receptionRoom(guildData(room.guildId))?.id && { guestTalk: true }) };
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
    res.appendHeader('Set-Cookie', `${deviceCookie}=${raw}; Path=/; HttpOnly; SameSite=Strict; Max-Age=315360000${secure()}${cookieDomain(req)}`);
  }
  return digest(raw);
}
// 账号、昵称或任一设备命中该社区的黑名单即拒绝(黑名单按社区隔离,只挡进入 / 重新加入该社区)
// 账号是全局的:同一账号改了昵称、换了设备也挡得住;devices 是该账号用过的全部设备。空设备(EVE 回调未带设备 Cookie)不参与设备匹配
// identities:外部身份(如 EVE 角色),任一 `${provider}:${id}` 命中黑名单的 externalIds 也算(SeAT / AA 预拉黑的角色无论走哪个入口都进不来)
export const banned = (g, name, device, userId, devices, identities) => g.bans.some(ban => (userId && ban.userId === userId) || (name && ban.name.toLowerCase() === name.toLowerCase())
  || (device && ban.devices.includes(device)) || Boolean(devices?.some(item => ban.devices.includes(item)))
  || Boolean(identities?.some(item => ban.externalIds?.includes(`${item.provider}:${item.id}`))));

export function sessionKey(req) {
  const prefix = `${cookieName}=`;
  const hashes = [];
  for (const part of req.headers.cookie?.split(';') || []) {
    const cookie = part.trim();
    if (!cookie.startsWith(prefix)) continue;
    const raw = cookie.slice(prefix.length);
    if (raw !== '') hashes.push(digest(raw));
  }
  if (hashes.length < 2) return hashes[0];
  const { userBySessionHash } = userIndex();
  const now = Date.now();
  let known;
  for (const hash of hashes) {
    const user = userBySessionHash.get(hash);
    if (!user) continue;
    if (user.sessions.some(session => session.hash === hash && session.expiresAt > now)) return hash;
    known ??= hash;
  }
  return known ?? hashes[0];
}

// 按会话找全局账号(不含任何社区的身份)
export function who(key) {
  if (!key) return;
  const account = userIndex().userBySessionHash.get(key);
  if (!account) return;
  const now = Date.now();
  const sessions = account.sessions.filter(session => session.expiresAt > now);
  if (sessions.length === account.sessions.length) return account;
  const next = { ...account, sessions };
  persist({ ...data, users: data.users.map(item => item === account ? next : item) });
  closeRevokedStreams(next);
  return sessions.some(session => session.hash === key) ? next : undefined;
}

export function closeRevokedStreams(account, payload) {
  const active = activeClients.get(account.id);
  if (active && !account.sessions.some(session => session.hash === active.sessionHash)) clearClient(account.id);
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
    talkSequences.delete(account.id);
    leaveRoom(account.id);
    notify();
  }
}

// 合并后的成员引用唯一对应社区与账号,被替换或移除后旧缓存可随之回收。
const publicMembers = new WeakMap();
export function publicMember(member) {
  // 语音位置只出现在所在社区的成员视图里;人在别的社区语音中时,这里按不在语音显示
  const spot = presence.get(member.id);
  const here = spot && spot.guildId === member.guildId ? spot : null;
  const online = streams.has(member.id);
  const days = recentDays();
  const hit = publicMembers.get(member);
  const prev = hit?.view;
  if (hit && hit.days === days && prev.online === online && prev.room === (here?.room ?? null)
    && prev.talking === (here?.talking ?? null) && prev.priority === Boolean(here?.priority)
    && prev.selfMuted === Boolean(here?.selfMuted) && prev.deafened === Boolean(here?.deafened)
    && Boolean(prev.recording) === Boolean(here?.recording) && hit.listening === here?.listening) return prev;
  // 只公开主角色的展示字段(平台、角色名、军团缩写),不含小号与各类 ID
  const main = (member.identities || []).find(item => item.main);
  const view = {
    gameIdentity: main ? { provider: main.provider, name: main.name, ticker: main.corpTicker || '' } : null,
    id: member.id, name: member.name, role: member.role, scope: member.scope ?? null, muted: Boolean(member.muted), online,
    mutedIn: member.mutedIn || [],
    room: here?.room ?? null, talking: here?.talking ?? null, priority: Boolean(here?.priority),
    // 闭麦 / 闭听:不在本社区语音里时为 false
    selfMuted: Boolean(here?.selfMuted), deafened: Boolean(here?.deafened),
    // 正在频道录音(透明告知):只在录时输出,随语音位置一起按 privacyView 遮蔽
    ...(here?.recording && { recording: true }),
    // 正在旁听的频道:公开给所有人(被旁听的频道里看得到是谁在听)
    listening: here?.listening || [],
    avatar: member.avatar ?? null, bio: member.bio || '', tags: member.tags || [], nameColor: member.nameColor || '',
    // 横向权限组 id(本社区);防间谍分桶时剔除看不到的密室组(见 privacyView)
    groups: member.groups || [],
    // 临时访客:界面打「临」标签并在悬停里给到期时间;绑定的频道 id 只给本人(见 snapshot)
    ...(member.temp && { temp: { linkId: member.temp.linkId, expiresAt: member.temp.expiresAt, allowTalk: Boolean(member.temp.allowTalk) } }),
    voiceSeconds: Math.floor((member.voiceSeconds || 0) / 3600) * 3600, level: levelOf(member.voiceSeconds), active: weekSeconds(member) >= activeSeconds, joinedAt: member.joinedAt ?? null,
  };
  publicMembers.set(member, { days, listening: here?.listening, view });
  return view;
}

function sharedView(g) {
  const guild = guildView(g);
  return { label: guild.name, guild, rooms: g.rooms.map(roomView), members: g.members.map(publicMember), groups: g.settings.groups || [], iceRelayOnly: iceRelayOnly(), sfu: sfuBin ? sfuSlots : 0, emailVerify: emailVerifyRequired(), siteName: data.system.siteName || '', baseDomain: baseDomain(), allowGuildSlug: data.system.allowGuildSlug === true };
}
// 推送用:某社区的共享视图 + 按 id 查表(不下发),一次推送内浏览同一社区的连接共用
export function sharedLookup(g) {
  const shared = sharedView(g);
  return { g, shared, publicById: new Map(shared.members.map(item => [item.id, item])), ownById: g.memberById, full: new Map(), views: new Map() };
}

// ===== 防间谍:服务端真隐身 =====
// 遮蔽副本按原对象缓存,各桶共用同一个引用(推送按引用缓存序列化)
const maskedMembers = new WeakMap();
const masked = member => {
  if (!maskedMembers.has(member)) maskedMembers.set(member, { ...member, room: null, talking: null, priority: false, listening: [], selfMuted: false, deafened: false, recording: undefined });
  return maskedMembers.get(member);
};
// 本人听不到的说话者:只抹掉说话态,副本同样按原对象缓存
const quietMembers = new WeakMap();
const quiet = member => {
  if (!quietMembers.has(member)) quietMembers.set(member, { ...member, talking: null });
  return quietMembers.get(member);
};
// 剔除成员身上看不到的密室组:副本按原对象 + 剔除集合缓存,同一次推送里同一桶共用引用
const strippedMembers = new WeakMap();
function stripGroups(member, hide) {
  if (!member.groups.some(id => hide.has(id))) return member;
  const key = member.groups.filter(id => hide.has(id)).join();
  if (!strippedMembers.has(member)) strippedMembers.set(member, new Map());
  const cache = strippedMembers.get(member);
  if (!cache.has(key)) cache.set(key, { ...member, groups: member.groups.filter(id => !hide.has(id)) });
  return cache.get(key);
}
// 看不到的频道 id 也不能经旁听、喊话目标、频道监听来源漏出去
const talkRoom = talking => (talking && talking !== 'current' && talking !== 'all' && !talking.startsWith('group:') ? talking.replace(/^branch:/, '') : null);
// 组内喊话的目标组:看不到的私密组不能经说话态漏出去
const talkGroup = talking => (talking?.startsWith('group:') ? talking.slice(6) : null);
// 按本人视角裁剪 rooms / members;返回 null 表示与共享视图相同(零开销快速路径:看得到全部频道与语音位置,且此刻没人说话)。
// 说话态只给听得到的人(本人与 canHear 为真者):没进语音的人谁的说话态都看不到,在 A 频道看不到别的频道里的本地说话。
// 社区里有隐藏频道或设了 peekMinRole 时,另按本人能看到的频道与能窥视的语音位置过滤。
// 同一次推送内按桶缓存:身份 | 管辖频道 | 持有的规则组(看得到全部的人合为 *)| 所在频道 | 旁听 | 持有的被喊组 | 本人在跨频道喊话时的 id
export function privacyView(self, lookup) {
  const { shared } = lookup;
  const { guild, rooms } = shared;
  const hears = member => !member.talking || member.id === self.id || canHear(member, self, rooms);
  // 临时访客:只下发绑定的 1 个频道(去掉上级关系)与此刻在该频道语音里的成员(另含本人),不下发权限组、旁听与管辖频道
  if (self.temp) {
    const roomId = lookup.ownById.get(self.id).temp.roomId;
    const key = `temp|${roomId}|${self.room === roomId ? '' : self.id}`;
    if (!lookup.views.has(key)) {
      const members = shared.members.filter(member => member.room === roomId || member.id === self.id)
        .map(member => ({ ...member, groups: [], listening: [], scope: null, ...(((talkRoom(member.talking) && talkRoom(member.talking) !== roomId) || talkGroup(member.talking) || !hears(member)) && { talking: null }) }));
      lookup.views.set(key, { key, rooms: rooms.filter(room => room.id === roomId).map(room => ({ ...room, parent: undefined, listenFrom: undefined })), members, groups: [] });
    }
    return lookup.views.get(key);
  }
  let roleKey = '*';
  if (guild.peekMinRole || rooms.some(room => room.hidden || hasPeekRule(room))) {
    // 看得到哪些频道、窥视得到哪些语音位置,取决于本人持有的这些组:分桶键必须带上它们,否则持组不同的人会共用同一份视图。
    // 包括隐藏频道的全部规则组(进入 / 可见 / 看人数)、任一频道的看人数组,以及设了看人数规则的频道的进入组
    lookup.secret ??= new Set(rooms.flatMap(room => (room.hidden ? ruleGroups(room) : hasPeekRule(room) ? [...(room.allowedGroups || []), ...(room.peekGroups || [])] : [])));
    const groupKey = `${self.role}|${self.scope ?? ''}|${self.groups.filter(id => lookup.secret.has(id)).sort().join()}`;
    if (!lookup.full.has(groupKey)) lookup.full.set(groupKey, rooms.every(room => canPeekRoom({ ...self, room: null }, room, guild, rooms)));
    if (!lookup.full.get(groupKey)) roleKey = groupKey;
  }
  lookup.talking ??= shared.members.some(member => member.talking);
  if (roleKey === '*' && !lookup.talking) return null;
  // 此刻有人在组内喊话时,本人是否持有被喊的组决定听不听得到(见 canHear),也要进分桶键;
  // 本人在本频道说话时同频道的人都看得到,共用一桶;跨频道喊话时只有本人看得到自己的说话态,单独一桶
  lookup.shouted ??= new Set(shared.members.map(member => talkGroup(member.talking)).filter(Boolean));
  const key = `${roleKey}|${self.room ?? ''}|${self.listening.join()}|${self.groups.filter(id => lookup.shouted.has(id)).sort().join()}|${self.talking && self.talking !== 'current' ? self.id : ''}`;
  let view = lookup.views.get(key);
  if (view) return view;
  if (roleKey === '*') {
    lookup.views.set(key, view = { key, rooms, members: shared.members.map(member => (hears(member) ? member : quiet(member))), groups: shared.groups });
    return view;
  }
  const seen = new Set(rooms.filter(room => canSeeRoom(self, room, guild, rooms)).map(room => room.id));
  const peek = new Set(rooms.filter(room => seen.has(room.id) && canPeekRoom(self, room, guild, rooms)).map(room => room.id));
  const visibleRooms = rooms.filter(room => seen.has(room.id))
    .map(room => (room.listenFrom?.some(id => !seen.has(id)) ? { ...room, listenFrom: room.listenFrom.filter(id => seen.has(id)) } : room));
  // 看不到的密室组(只被看不到的频道引用、本人也不持有)不下发:组定义与成员身上的组 id 一并剔除,免得借组 id 推出密室与其成员
  const shown = new Set([...visibleRooms.flatMap(ruleGroups), ...self.groups]);
  const hide = new Set([...lookup.secret].filter(id => !shown.has(id)));
  const members = shared.members.map(member => {
    // 不在语音里的、在看得到且窥视得到的频道里的照常;正在向本人听得到的频道说话(喊话、单向监听、旁听)且所在频道看得到的,保留说话态
    if (member.room && !peek.has(member.room) && !(seen.has(member.room) && canHear(member, self, rooms))) return stripGroups(masked(member), hide);
    const target = talkRoom(member.talking);
    // 喊向看不到的频道,在对看不到的私密组喊话,或本人听不到:抹掉说话态
    const blind = Boolean((target && !seen.has(target)) || hide.has(talkGroup(member.talking))) || !hears(member);
    if (!member.listening.some(id => !seen.has(id))) return stripGroups(blind ? quiet(member) : member, hide);
    return stripGroups({ ...member, listening: member.listening.filter(id => seen.has(id)), ...(blind && { talking: null }) }, hide);
  });
  const groups = hide.size ? shared.groups.filter(group => !hide.has(group.id)) : shared.groups;
  lookup.views.set(key, view = { key, rooms: visibleRooms, members, groups });
  return view;
}

// 日志涉及的频道(roomIds)与权限组(groupIds);写日志时其中有隐藏频道(含上级隐藏)或私密组就记 secret:
// 这些频道 / 组以后被删了,无从判断查看者能否看到,带 secret 的日志就只给 OW 与站长
export function logMeta(g, roomIds = [], groupIds = []) {
  const ids = [...new Set(roomIds.filter(Boolean))];
  const secret = ids.some(id => {
    const room = g.rooms.find(item => item.id === id);
    return Boolean(room && underHidden(room, g.rooms));
  }) || groupIds.some(id => isSecretGroup(id, g.rooms));
  return { ...(ids.length && { roomIds: ids }), ...(groupIds.length && { groupIds: [...new Set(groupIds)] }), ...(secret && { secret: true }) };
}
// 管理日志按查看者视角过滤(OW 与站长看全量):涉及看不到的频道或私密组(与 privacyView 同一口径)的整条剔除;没有 meta 的历史日志照常保留
function logVisibility(g, self, superAdmin) {
  if (self.role === 'owner' || superAdmin) return { roomVisible: () => true, logVisible: () => true };
  const guild = guildView(g);
  const seen = g.rooms.filter(room => canSeeRoom(self, room, guild, g.rooms));
  const visible = new Set(seen.map(room => room.id));
  const rooms = new Set(g.rooms.map(room => room.id));
  const secret = new Set(g.rooms.filter(room => room.hidden).flatMap(ruleGroups));
  const shown = new Set([...seen.flatMap(ruleGroups), ...(self.groups || [])]);
  const roomOk = id => (rooms.has(id) ? visible.has(id) : null);
  const groupOk = id => ((g.settings.groups || []).some(group => group.id === id) ? !secret.has(id) || shown.has(id) : null);
  return {
    roomVisible: id => visible.has(id),
    logVisible: log => (log.roomIds || []).every(id => roomOk(id) ?? !log.secret) && (log.groupIds || []).every(id => groupOk(id) ?? !log.secret),
  };
}
function visibleLogs(g, self, superAdmin) {
  if (self.role === 'owner' || superAdmin || !g.logs.some(log => log.roomIds || log.groupIds)) return g.logs;
  return g.logs.filter(logVisibility(g, self, superAdmin).logVisible);
}

function rosterLogScope(g, self, superAdmin) {
  if (isGlobal(self.role) || superAdmin) return { scope: 'all', roomId: null };
  const spot = presence.get(self.id);
  if (spot?.guildId === g.id && spot.room) return { scope: 'room', roomId: spot.room };
  return { scope: 'none', roomId: null };
}

// 一次查询或推送只算一次频道可见性。只看本频道的人收到无关事件时不必扫描频道树。
export function rosterLogView(g, self, superAdmin) {
  const { scope, roomId } = rosterLogScope(g, self, superAdmin);
  let visibility;
  const access = () => visibility ??= logVisibility(g, self, superAdmin);
  return {
    scope, roomId,
    viewVoiceLog(item) {
      if (scope === 'none' || (scope === 'room' && item.roomId !== roomId && item.fromRoomId !== roomId)) return null;
      // 语音历史没有删除时的私密标记。已删除频道也按不可见处理，避免历史名称泄露。
      const { roomVisible } = access();
      const toSeen = roomVisible(item.roomId);
      const fromSeen = !item.fromRoomId || roomVisible(item.fromRoomId);
      if (toSeen && fromSeen) return { ...item, kind: 'voice' };
      if (scope === 'room' && item.action === 'move') {
        const { fromRoomId, fromRoomName, ...rest } = item;
        if (item.roomId === roomId && toSeen) return { ...rest, kind: 'voice', action: 'join' };
        if (fromRoomId === roomId && fromSeen) return { ...rest, kind: 'voice', action: 'leave', roomId, roomName: fromRoomName };
      }
      return null;
    },
    viewModLog(log) {
      if (scope === 'none' || (scope === 'room' && !(Array.isArray(log.roomIds) && log.roomIds.includes(roomId))) || !access().logVisible(log)) return null;
      const { id, at, actorName, actionCode, actionParams, action, targetName, detail, details } = log;
      return { kind: 'mod', id, at, actorName, actionCode, actionParams, action, targetName, detail, details };
    },
  };
}

function pushRosterLog(guildId, kind, rawItem) {
  if (!streams.size) return;
  const g = guildData(guildId);
  const frames = new Map();
  for (const [id, connections] of streams) {
    const self = g.memberById.get(id);
    if (!self) continue;
    let frame;
    for (const stream of connections) {
      if (stream.guildId !== guildId) continue;
      if (!frame) {
        const view = rosterLogView(g, self, self.superAdmin);
        const item = kind === 'voice' ? view.viewVoiceLog(rawItem) : view.viewModLog(rawItem);
        if (!item) break;
        // 同一条日志仅有完整、move 降级为 join / leave 三种可见输出。
        const key = item.action;
        if (!frames.has(key)) frames.set(key, `event: roster-log\ndata: ${JSON.stringify({ guildId, item })}\n\n`);
        frame = frames.get(key);
      }
      eventRaw(stream, 'roster-log', frame);
    }
  }
}

const banViews = new WeakMap();
function banView(ban) {
  if (!banViews.has(ban)) {
    const { devices, userId, ...view } = ban;
    banViews.set(ban, view);
  }
  return banViews.get(ban);
}

// 已加入社区的摘要(侧栏社区图标用):未读只按内存窗口里每频道最近 50 条估算
export function guildSummaries(userId) {
  const spot = presence.get(userId);
  return guildIdsOf(userId).map(guildId => {
    const g = guildData(guildId);
    const self = g.memberById.get(userId);
    const guild = guildView(g);
    const visible = new Set(g.rooms.filter(room => canEnter(self, room, guild, g.rooms)).map(room => room.id));
    let unread = 0;
    let mention = false;
    for (const item of g.messages) {
      // 系统事件(录音开始 / 停止)不算普通聊天未读
      if (item.system || !visible.has(item.room) || item.author === userId || item.at <= (self.reads?.[item.room] || 0)) continue;
      unread++;
      if (item.everyone || item.mentions?.includes(userId)) mention = true;
    }
    return { id: guildId, number: guild.number, name: guild.name, accent: guild.accent, logo: guild.logo, role: self.role, unread, mention, inVoice: spot?.guildId === guildId };
  });
}
// 本人当前语音所在(可能不是正在浏览的社区)。viewGuildId:正在浏览的社区
export function voiceOf(userId, viewGuildId, priorityByGuild) {
  const spot = presence.get(userId);
  const g = spot && guildData(spot.guildId);
  const room = g?.roomById.get(spot.room);
  if (!room) return null;
  // 说话 / 优先发言 / 旁听态一并给出:跨社区浏览时成员列表里没有本人的语音位置,底部语音条靠这里显示。
  // canTalk:按语音所在社区的身份与频道,此刻能不能在本频道讲话(跨社区浏览时前端拿不到那边的成员与频道,不用猜)
  const self = g.memberById.get(userId);
  // canRecord / recording:同样按语音所在社区算好(跨社区浏览时底部录音按钮的显隐与计时靠它)
  const guild = guildView(g);
  const tier = roomTierOf(g.id, room.id);
  const bitrate = sfuBin && sfuAdaptive ? voiceBitrate(tier, isGlobal(self.role) || manages(self, room, g.rooms) || canPriority(self, room, g.settings.groups, g.rooms)) : 40000;
  const view = { tier, bitrate, guildId: g.id, guildName: guild.name, roomId: room.id, roomName: room.name, talking: spot.talking ?? null, priority: Boolean(spot.priority), listening: spot.listening || [], canTalk: canSpeakIn(self, roomView(room), g.rooms),
    deafened: Boolean(spot.deafened), canRecord: canRecordVoice(self, guild, g.settings.groups), recording: Boolean(spot.recording) };
  // 跨社区浏览时另给 prioritySpeakers:语音所在社区里此刻我听得到的优先发言者(喊话 / 广播 / 开着优先发言的频道管理者),前端据此压低其余人的音量。
  // 只在跨社区时算(同社区时前端按成员表自己算),免得每次推送都给每个在线的人扫一遍在线表
  if (viewGuildId !== undefined && viewGuildId !== g.id) {
    const listener = { id: userId, room: spot.room, listening: spot.listening || [], groups: self?.groups || [] };
    // 同一轮按语音社区只筛一次优先发言人,能否听到仍逐人判断。
    priorityByGuild ??= new Map();
    if (!priorityByGuild.has(g.id)) {
      const speakers = [];
      for (const [id, other] of presence) {
        if (!other.talking || other.guildId !== g.id) continue;
        const member = g.memberById.get(id);
        const speaker = member && { ...member, room: other.room, talking: other.talking, priority: other.priority };
        if (speaker && isPrioritySpeaker(speaker, g.roomById.get(other.room), g.settings.groups, g.rooms)) speakers.push(speaker);
      }
      priorityByGuild.set(g.id, speakers);
    }
    view.prioritySpeakers = priorityByGuild.get(g.id).filter(speaker => canHear(speaker, listener, g.rooms)).map(speaker => speaker.id);
  }
  return view;
}
// 全局账号的本人视图:未登录为 null;外部身份(含小号)只给本人
const accountView = user => user && { id: user.id, username: user.username || null, name: user.name, avatar: user.avatar ?? null, bio: user.bio || '', tags: user.tags || [], nameColor: user.nameColor || '',
  superAdmin: Boolean(user.superAdmin), hasPassword: Boolean(user.passwordHash), identities: user.identities || [], email: user.email || null, temp: Boolean(user.temp) };
export const canCreateGuild = user => Boolean(user && (user.superAdmin || allowUserCreateGuild()));

// 同设备多号:只在本社区成员范围内,把用过同一设备(账号 devices 里的 SHA-256 指纹,空值不算)的成员并成连通分量,每组至少 2 人;
// 组内按入群先后,组间按组里最近一次入群倒序。按 g.members 引用缓存(它只随 data.users / data.memberships 变),推送心跳不重复扫描。
// 结果只有成员,不带设备指纹
const altCache = new WeakMap();
export function altGroups(g) {
  let hit = altCache.get(g.members);
  if (hit) return hit;
  const parent = new Map(g.members.map(member => [member.id, member.id]));
  const root = id => (parent.get(id) === id ? id : root(parent.get(id)));
  const firstUser = new Map();
  for (const member of g.members) {
    for (const device of member.devices || []) {
      if (!device) continue;
      if (firstUser.has(device)) parent.set(root(member.id), root(firstUser.get(device)));
      else firstUser.set(device, member.id);
    }
  }
  const byRoot = new Map();
  for (const member of g.members) byRoot.set(root(member.id), [...(byRoot.get(root(member.id)) || []), member]);
  const joined = member => member.joinedAt || 0;
  const groups = [...byRoot.values()].filter(list => list.length > 1).map(list => list.sort((a, b) => joined(a) - joined(b)))
    .sort((a, b) => joined(b.at(-1)) - joined(a.at(-1)));
  hit = { groups, ids: groups.flat().map(member => member.id) };
  altCache.set(g.members, hit);
  return hit;
}

// 快照:g 是正在浏览的社区。skip:推送时数据源没变的个人列表不再计算(调用方沿用上次的指纹)
export function snapshot(id, g, lookup = sharedLookup(g), skip = {}) {
  const { shared, publicById, ownById } = lookup;
  if (!id) return { label: shared.label, guild: shared.guild, member: null, account: null, emailVerify: shared.emailVerify, siteName: shared.siteName, baseDomain: shared.baseDomain, allowGuildSlug: shared.allowGuildSlug, needsSetup: needsSetup() };
  const user = userById(id);
  // 临时访客本人的成员视图带上绑定的频道(共享规则据此只放行这 1 个频道)
  const self = ownById.get(id)?.temp ? { ...publicById.get(id), temp: ownById.get(id).temp } : publicById.get(id);
  const now = skip.now ?? Date.now();
  const personal = { account: skip.account ? undefined : accountView(user), guilds: skip.guilds ? undefined : guildSummaries(id), voice: skip.voice ? undefined : voiceOf(id, g?.id, skip.priorityByGuild), superAdmin: Boolean(user?.superAdmin), canCreateGuild: canCreateGuild(user), now };
  // 不是该社区成员(一个社区都没加入,或在看还没加入的社区):只给公开资料与本人账号
  if (!self) return { label: shared.label, guild: shared.guild, member: null, rooms: [], members: [], messages: [], reads: {}, iceRelayOnly: shared.iceRelayOnly, sfu: shared.sfu, emailVerify: shared.emailVerify, siteName: shared.siteName, baseDomain: shared.baseDomain, allowGuildSlug: shared.allowGuildSlug, ...personal };
  const visibleRooms = skip.messages || new Set(shared.rooms.filter(room => canEnter(self, room, shared.guild, shared.rooms)).map(room => room.id));
  // 防间谍:本人看不到的频道与语音位置不下发
  const privacy = skip.privacy === undefined ? privacyView(self, lookup) : skip.privacy;
  const messages = skip.messages ? undefined : g.messages.filter(item => visibleRooms.has(item.room));
  // 黑名单只给 MA 及以上或持「移出社区与拉黑」能力的成员看,不下发设备指纹与账号 id
  const groups = g.settings.groups || [];
  const bans = canBanMembers(self, groups) && !skip.bans ? g.bans.map(banView) : undefined;
  const own = ownById.get(id);
  // 插件配置只给频道所有者与站长,密钥只告知是否已设置
  const ownerView = self.role === 'owner' || Boolean(user?.superAdmin);
  const plugins = ownerView ? { eve: (({ clientSecret, ...cfg }) => ({ ...cfg, hasSecret: Boolean(clientSecret) }))(eveConfig(g)) } : undefined;
  // 邀请与临时访客链接:MA 及以上或持「管理邀请」能力;非 OW / 站长只给绑定频道看得到的临时链接(看不到的私密频道的链接码不能外泄)
  const invites = canManageInvites(self, groups) && !skip.invites ? g.invites.filter(item => !(item.expiresAt && item.expiresAt < now)
    && (item.kind !== 'temp' || self.role === 'owner' || user?.superAdmin || canSeeRoom(self, g.roomById.get(item.roomId), shared.guild, g.rooms))) : undefined;
  const logs = canViewAudit(self, groups) && !skip.logs ? visibleLogs(g, self, user?.superAdmin).slice(-100) : undefined;
  // 已读位置只发给本人
  const reads = own?.reads || {};
  // 作战通知:目标、发布者与 MA+ 可见最近 24 小时的;外部推送地址只给 MA+
  const alerts = skip.alerts ? undefined : g.alerts.filter(alert => alertVisible(alert, self) && now - alert.at < 86_400_000).map(alert => alertView(alert, self));
  const webhooks = isGlobal(self?.role) ? (g.settings.webhooks || []).map(webhookView) : undefined;
  // 外部接口令牌只给频道所有者与站长,不下发哈希
  const botTokens = ownerView ? (g.settings.botTokens || []).map(({ hash, ...entry }) => entry) : undefined;
  // 外部系统接管的三个开关(社区设置「外部对接与推送」):只给 MA+
  const externalPolicy = isGlobal(self?.role) ? { lockExternalIdentities: Boolean(g.settings.lockExternalIdentities), lockSyncedNames: Boolean(g.settings.lockSyncedNames), botCanRemoveProtected: Boolean(g.settings.botCanRemoveProtected) } : undefined;
  // 同设备多号提示:只给本社区 MA+ 或持「查看审计」能力的成员,只有成员 id
  const altUserIds = canViewAudit(self, groups) ? altGroups(g).ids : undefined;
  // 自定义身份显示名只随本社区成员的快照下发(未登录、非成员与临时访客拿不到,也不进公开的 /i18n.js)
  const guild = g.settings.roleNames && !self.temp ? { ...shared.guild, roleNames: g.settings.roleNames } : shared.guild;
  return { ...shared, guild, publicOrigin: origin, ...(privacy && { rooms: privacy.rooms, members: privacy.members, groups: privacy.groups }), member: self, reads, webhooks, plugins, botTokens, externalPolicy, altUserIds, messages, alerts, invites, bans, logs, iceServers: skip.iceServers ? undefined : iceFor(id), ...personal };
}

export const sharedLists = ['members', 'rooms'];
export const personalLists = ['messages', 'alerts', 'invites', 'bans', 'logs', 'guilds'];
export const sharedFields = ['label', 'guild', 'groups', 'iceRelayOnly', 'sfu', 'emailVerify', 'siteName', 'baseDomain', 'allowGuildSlug'];
export const personalFields = ['member', 'account', 'reads', 'webhooks', 'plugins', 'botTokens', 'externalPolicy', 'altUserIds', 'voice', 'superAdmin', 'canCreateGuild'];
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
const listFingerprint = items => items === undefined ? null : new Map(items.map(item => [item.id, cachedJson(item)]));
export const fingerprint = (state, fields, lists) => Object.fromEntries([
  ...fields.map(key => [key, JSON.stringify(state[key])]),
  ...lists.map(key => [key, listFingerprint(state[key])]),
]);

export function event(res, name, payload) {
  eventRaw(res, name, `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
}
export function eventRaw(res, name, frame) {
  if (res.session?.expiresAt <= Date.now()) return res.end();
  if (name === 'signal' && res.writableLength >= 256 * 1024) return;
  // 积压超过 4MB 的滞后连接直接断开(连同缓冲一起释放),由客户端重连取快照,免得慢客户端拖垮内存
  if (res.writableLength >= 4 * 1024 * 1024) return res.destroy();
  res.write(frame);
}

export function tell(id, name, payload) {
  for (const stream of streams.get(id) || []) event(stream, name, payload);
}

function enforceTalking() {
  for (const [id, spot] of presence) {
    // 按本人语音所在社区的身份校验
    const g = guildData(spot.guildId);
    const member = g?.memberById.get(id);
    // 个人旁听随权限一起收回:频道被删,或不再满足 canPersonalListen(被降级、换了管辖频道);换频道、离开语音、掉线时在线位置整个重建,自然清零
    if (spot.listening?.length) {
      const kept = spot.listening.filter(target => canPersonalListen(member && { ...member, room: spot.room }, g?.roomById.get(target), g && guildView(g), g?.rooms));
      if (kept.length !== spot.listening.length) spot.listening = kept;
    }
    // 录音随权限一起收回(社区改录音策略、降为游客、撤掉或删除带「频道录音」的身份组):补写停止记录,并通知本人立即停录保存
    if (spot.recording && !canRecordVoice(member, g && guildView(g), g?.settings.groups)) {
      endRecording(id, spot);
      tell(id, 'recording-stop', { reason: 'permission' });
    }
    if (spot.talking !== 'current' && !spot.priority) continue;
    const room = g?.roomById.get(spot.room);
    // 优先发言随管理权一起收回(被降级、换了管辖频道);换频道、离开语音、掉线时在线位置整个重建,自然清零
    if (spot.priority && !canPriority(member, room, g.settings.groups, g.rooms)) spot.priority = false;
    if (spot.talking === 'current' && (!member || !room || !canSpeakIn(member, roomView(room), g.rooms))) spot.talking = null;
  }
}

// OBS 叠加页:只读,按叠加密钥推送该成员当前语音所在频道(按其语音所在社区)的人员。lookup:推送时同一社区共用(见 notifyNow)
export const overlays = new Map();
export function overlayState(id, lookup) {
  const spot = presence.get(id);
  const g = spot && guildData(spot.guildId);
  const room = g?.roomById.get(spot.room);
  if (!room) return { room: null, members: [] };
  // 成员与说话态取本人视角的快照口径(privacyView):看不到的频道、听不到的说话态都不给。
  // 列本频道的人,另加此刻向本人说话的别的频道的人(全员广播、喊话、组内喊话、旁听 / 频道监听),标 away;组内喊话另给组名(本人持有该组才听得到,组一定看得到)
  lookup ??= sharedLookup(g);
  const view = privacyView(lookup.publicById.get(id), lookup);
  const members = view?.members ?? lookup.shared.members;
  const groups = view?.groups ?? lookup.shared.groups;
  return { room: room.name, showCounts: canSeeCounts(lookup.publicById.get(id), g.settings), members: members.filter(member => member.room === room.id || (member.room && member.talking))
    .map(member => ({ name: member.name, role: member.role, muted: member.muted, talking: member.talking, priority: member.priority, gameIdentity: member.gameIdentity,
      ...(member.room !== room.id && { away: true, ...(member.talking.startsWith('group:') && { groupName: groups.find(group => group.id === member.talking.slice(6)).name }) }) })).sort(compareSpeakers) };
}

const dayKey = (offset = 0) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
// 近 7 天的日期键:同一天内复用(原先每个成员每次推送都重算,300 人时占一次推送的三分之一)
let weekKeys = { day: 0, keys: new Set() };
function recentDays() {
  const day = Math.floor(Date.now() / 86_400_000);
  if (weekKeys.day !== day) weekKeys = { day, keys: new Set(Array.from({ length: 7 }, (_, index) => dayKey(index))) };
  return weekKeys.keys;
}
export function weekSeconds(member) {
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
    // 在线时长记在全局账号上(等级、活跃跨社区通用)
    users: data.users.map(item => {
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
  refreshRoomTiers();
  voiceHooks.route(true);
  notifyTimer ??= setTimeout(guarded('flushNotify', flushNotify), 10);
}
// 有待发的状态广播就立即发出,没有则什么都不做。给「必须排在状态之后到达」的定向消息用(如直连信令):
// 不能无条件冲刷,否则每条 ICE 候选都会触发一次全员广播
export function flushPendingNotify() {
  if (notifyTimer) flushNotify();
  else voiceHooks.flushSlots();
}
export function flushNotify() {
  clearTimeout(notifyTimer);
  notifyTimer = null;
  voiceHooks.flushSlots();
  if (!notifyProfile) return notifyNow();
  const started = performance.now();
  notifyNow();
  notifyProfile.push(performance.now() - started);
}

// 各个人列表依赖的数据源:引用(及本人身份、整点)都没变,就复用上次的指纹,跳过过滤、建表与比对。
// 存储层是不可变更新,数据没变则引用不变;作战通知与邀请按时间过期,所以带上整点
export function listSources(self, g, userId, now = Date.now()) {
  const who = `${self?.role}|${self?.scope ?? ''}`;
  const hour = Math.floor(now / 3_600_000);
  const spot = presence.get(userId);
  const queue = queues.get(spot?.room);
  const memberships = guildIndex(userId)?.items || [];
  const permissions = `${who}|${self?.groups?.join() ?? ''}`;
  const own = g.memberById.get(userId);
  // 邀请、黑名单、日志的可见与否还看本人所属组及组的能力(组定义在 g.settings 里)
  return { member: [self], account: [userById(userId)], reads: [own?.reads],
    // 跨社区还要看其他人的优先发言,每轮重算。麦序原地修改,取实际影响发言权的值。
    voice: spot && spot.guildId !== g.id ? undefined : [self, g.rooms, g.settings, queue?.list[0], queue?.locked, spot ? roomTierOf(spot.guildId, spot.room) : 0],
    messages: [g.messages, g.rooms, g.settings, permissions, own?.temp],
    alerts: [g.alerts, who, hour], invites: [g.invites, g.rooms, g.settings, permissions, own?.superAdmin, hour],
    bans: [g.bans, g.settings, permissions], logs: [g.logs, g.rooms, g.settings, permissions, own?.superAdmin],
    // 只依赖本人各社区的成员关系,别人换房写入 lastRoomId 不影响我的未读。
    guilds: [data.messages, data.guilds, data.rooms, spot?.guildId, memberships.length, ...memberships, ...memberships.map(item => item.read)] };
}
const sameSource = (before, after) => Boolean(before && after) && before.every((item, index) => item === after[index]);

// 连接改看另一个社区:发整份快照并重置已发送指纹(建连、POST /api/guilds/view、被移出当前社区时用)
export function openView(stream, id, guildId) {
  const g = guildData(guildId);
  stream.guildId = guildId;
  const state = snapshot(id, g);
  event(stream, 'state', state);
  sent.set(stream, { ...fingerprint(state, allFields, allLists), sources: listSources(state.member, g, id, state.now) });
}
// 连接正在看的社区已不是本人的了(被踢、退出、社区被删):改看另一个已加入的社区;一个都不剩就按被踢出处理并断开
function rehome(stream, id, connections) {
  const user = userById(id);
  if (user && guildIdsOf(id).length) return openView(stream, id, pickGuild(user));
  clearClient(id);
  event(stream, 'kicked', notice('notice.noGuild'));
  connections.delete(stream);
  stream.end();
}

const reusableKeys = [...personalLists, 'member', 'account', 'reads', 'voice'];
const allFields = [...sharedFields, ...personalFields];
const allLists = [...sharedLists, ...personalLists];
function notifyNow() {
  const now = Date.now();
  const priorityByGuild = new Map();
  // 按社区分组:浏览同一社区的连接共用共享视图与「上次的指纹 → 差异」缓存;只推本连接正在看的社区,别的社区的变化只体现在 guilds 摘要里
  const groups = new Map();
  const groupOf = guildId => {
    if (!groups.has(guildId)) {
      const g = guildData(guildId);
      const lookup = g && sharedLookup(g);
      groups.set(guildId, g && { g, lookup, buckets: new Map() });
    }
    return groups.get(guildId);
  };
  // OBS 叠加页按叠加密钥主人的语音所在社区,与浏览该社区的连接共用同一份共享视图
  for (const [id, connections] of overlays) {
    const spot = presence.get(id);
    const state = overlayState(id, spot && groupOf(spot.guildId).lookup);
    for (const stream of connections) event(stream, 'overlay', state);
  }
  for (const [id, connections] of streams) {
    for (const stream of [...connections]) {
      const group = groupOf(stream.guildId);
      if (!group?.lookup.publicById.has(id)) {
        rehome(stream, id, connections);
        continue;
      }
      const { g, lookup, buckets } = group;
      const self = lookup.publicById.get(id);
      const sources = listSources(self, g, id, now);
      const previous = sent.get(stream);
      const privacy = privacyView(self, lookup);
      const skip = { now, iceServers: true, priorityByGuild, privacy };
      for (const key of reusableKeys) skip[key] = sameSource(previous.sources[key], sources[key]);
      const state = snapshot(id, g, lookup, skip);
      // 防间谍分桶:同一桶(看到的频道与语音位置相同)的连接共用共享列表的指纹与差异,不退化为逐人全量序列化
      const bucketKey = privacy?.key ?? 'all';
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, { common: fingerprint(state, sharedFields, sharedLists), frames: new Map(), sharedDiffs: new Map(sharedLists.map(key => [key, new Map()])) });
      const { common, sharedDiffs, frames } = buckets.get(bucketKey);
      // 顶层指纹只属于这条连接。逐项推进,桶内共享的列表 Map 只替换引用。
      const set = {};
      const lists = {};
      for (const key of allFields) {
        if (skip[key]) continue;
        const value = Object.hasOwn(common, key) ? common[key] : JSON.stringify(state[key]);
        if (value === previous[key]) continue;
        previous[key] = value;
        // 字段被取消(如降级后不再有 webhooks)时发 null,否则 JSON 会丢掉 undefined,客户端留着旧值
        set[key] = state[key] ?? null;
      }
      let signature = '';
      for (const key of allLists) {
        if (skip[key]) continue;
        const before = previous[key];
        const cache = sharedDiffs.get(key);
        const after = cache ? common[key] : listFingerprint(state[key]);
        previous[key] = after;
        if (before === null || after === null) {
          if (before !== after) set[key] = state[key] ?? null;
          continue;
        }
        let diff = cache?.get(before);
        if (diff === undefined) {
          const upsert = state[key].filter(item => after.get(item.id) !== before.get(item.id));
          const remove = [...before.keys()].filter(id => !after.has(id));
          diff = upsert.length || remove.length ? { upsert, remove } : null;
          if (cache) {
            // 同一轮同一桶的当前值固定,有序 id 序列即可区分不同旧快照产生的差异。
            if (diff) diff = { changes: diff, signature: JSON.stringify([key, upsert.map(item => item.id), remove]) };
            cache.set(before, diff);
          }
        }
        if (!diff) continue;
        if (cache) {
          lists[key] = diff.changes;
          signature += diff.signature;
        } else lists[key] = diff;
      }
      if (Object.keys(set).length || personalLists.some(key => lists[key])) {
        event(stream, 'patch', { now, set, lists });
      } else if (signature) {
        if (!frames.has(signature)) frames.set(signature, `event: patch\ndata: ${JSON.stringify({ now, set, lists })}\n\n`);
        eventRaw(stream, 'patch', frames.get(signature));
      }
      previous.sources = sources;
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

// 权限变更后的定向检查:这些成员(仅限此刻语音在社区 g 里的)若已无权留在当前频道,移回接待频道(进不去则移出语音)。
// 只查本次变更涉及的人,不全量扫描,以免踢掉管理员特意调进受限频道的成员
export function evictUnwelcome(view, ids) {
  // 按写库之后的最新数据判断(调用方手里的 g 可能是改之前的视图)
  const g = guildData(view.id);
  const guild = guildView(g);
  const reception = receptionRoom(g);
  for (const id of ids) {
    const spot = presence.get(id);
    if (spot?.guildId !== g.id) continue;
    const member = g.memberById.get(id);
    const room = member && g.roomById.get(spot.room);
    if (!room || canEnter(member, room, guild, g.rooms)) continue;
    const back = room.id !== reception.id && canEnter(member, reception, guild, g.rooms);
    leaveRoom(id, back);
    if (back) placeIn(id, reception);
    tell(id, 'notice', notice('notice.accessRevoked', { room: room.name }));
  }
}

// 降为游客:清说话态;接待频道限制开启时移回接待频道(只管语音在社区 g 里的情况)
export function demoteGuest(view, id) {
  const g = guildData(view.id);
  const active = presence.get(id);
  if (active?.guildId !== g.id) return;
  active.talking = null;
  const reception = receptionRoom(g);
  if (g.settings.guestsReceptionOnly && active.room !== reception.id) {
    leaveRoom(id, true);
    placeIn(id, reception);
  }
}

// 移出社区:只删本社区的成员关系,全局账号保留(在别的社区照常使用)
export function kickMember(g, member, actor, code = 'log.eveKick') {
  persistGuild(g, withLog({ ...g, members: g.members.filter(item => item.id !== member.id) }, actor, code, member, '', termParams(g.settings)));
  finishKick(g, member, actor);
}
// 已从社区 g 移除后的善后:离开该社区的语音、清该社区的禁入记录;
// 还有别的社区就只提示(正在看 g 的连接随后的推送里改看别的社区),一个都不剩则按原来的「被踢出」断开
export function finishKick(g, member, actor, payload = notice('notice.kickedGuild', { name: actor.name, ...termParams(g.settings) })) {
  recentVoice.delete(member.id);
  if (presence.get(member.id)?.guildId === g.id) leaveRoom(member.id);
  if (g.rooms.some(room => room.id === roomBans.get(member.id)?.room)) roomBans.delete(member.id);
  if (guildIdsOf(member.id).length) {
    tell(member.id, 'notice', notice('notice.removedFromGuild', { name: actor.name, guild: guildView(g).name }));
    return;
  }
  clearClient(member.id);
  tell(member.id, 'notice', payload);
  tell(member.id, 'kicked', payload);
  for (const stream of [...(streams.get(member.id) || []), ...(overlays.get(member.id) || [])]) stream.end();
  overlays.delete(member.id);
  streams.delete(member.id);
}

// ===== 临时访客:清退与定时清理(零残留:账号与成员关系物理删除,不进永久成员表) =====
// 离线起算时间只记在内存:清理器每轮看到不在线就记下,重新上线就清掉
const tempIdle = new Map();
const tempIdleMs = Number(process.env.TEMP_IDLE_MS) || 600_000;
// 断开这些临时访客的语音与实时连接(推送 code 对应的提示),再一次写库删掉账号与成员关系;不推送,调用方随后 notify()。返回人数
export function purgeTemps(ids, code) {
  const gone = new Set(ids);
  if (!gone.size) return 0;
  for (const id of gone) {
    clearClient(id);
    if (presence.has(id)) leaveRoom(id);
    roomBans.delete(id);
    tempIdle.delete(id);
    tell(id, 'kicked', notice(code));
    for (const stream of [...(streams.get(id) || []), ...(overlays.get(id) || [])]) stream.end();
    streams.delete(id);
    overlays.delete(id);
  }
  persist({ ...data, users: data.users.filter(user => !gone.has(user.id)), memberships: data.memberships.filter(item => !gone.has(item.userId)) });
  return gone.size;
}
// 每分钟一轮:到期、链接已吊销、绑定的频道已删、已不是社区成员(被踢 / 拉黑),或离线超过 TEMP_IDLE_MS(默认 10 分钟)的临时访客一律清除
function cleanTemps() {
  const now = Date.now();
  const doomed = [];
  for (const user of data.users) {
    if (!user.temp) continue;
    if (streams.has(user.id) || presence.has(user.id)) tempIdle.delete(user.id);
    else if (!tempIdle.has(user.id)) tempIdle.set(user.id, now);
    const gone = !data.invites.some(item => item.id === user.temp.linkId) || !data.rooms.some(room => room.id === user.temp.roomId) || !data.memberships.some(item => item.userId === user.id);
    if (now >= user.temp.expiresAt || gone || now - (tempIdle.get(user.id) ?? now) >= tempIdleMs) doomed.push(user.id);
  }
  if (purgeTemps(doomed, 'notice.tempExpired')) notify();
}
// TEMP_CLEAN_MS 仅测试用
setInterval(guarded('清理临时访客', cleanTemps), Number(process.env.TEMP_CLEAN_MS) || 60_000).unref();

// ===== 公屏保留时长(社区设置 messageRetentionHours,0 为永久;新建社区写 168 即 7 天,升级前就有、没存过该字段的老社区按永久,升级绝不静默删数据) =====
// 只按各社区自己的频道 id 删到期的公屏消息,私聊从不在列;删了就同步内存窗口、回收没人引用的聊天图并推送。
// 启动时与每 15 分钟一轮(MESSAGE_PRUNE_MS 仅测试用);/api/guild 改短保留时长时当场对该社区跑一次
export function pruneExpiredMessages(guildIds = data.guilds.map(guild => guild.id)) {
  const cutoffs = new Map();
  for (const id of guildIds) {
    const g = guildData(id);
    const hours = guildView(g).messageRetentionHours;
    const cutoff = Date.now() - hours * 3_600_000;
    if (hours && g.rooms.length && store.pruneRoomMessages(g.rooms.map(room => room.id), cutoff)) for (const room of g.rooms) cutoffs.set(room.id, cutoff);
  }
  if (!cutoffs.size) return;
  persist({ ...data, messages: data.messages.filter(item => !(item.at < cutoffs.get(item.room))) });
  store.dropOrphanChatFiles();
  notify();
}
pruneExpiredMessages();
setInterval(guarded('清理过期公屏消息', () => pruneExpiredMessages()), Number(process.env.MESSAGE_PRUNE_MS) || 15 * 60_000).unref();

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
// only=true(登录):单端顶号,只保留本次新签发的会话;按本次请求访问的域名决定 Cookie 是否挂到根域名(res.req,见 cookieDomain)
// until(临时访客):会话与 Cookie 到这个时间为止,且只发单域 Cookie
export function startSession(res, account, remember, device, only = false, until = 0) {
  const key = randomBytes(32).toString('hex');
  const createdAt = Date.now();
  const session = { hash: digest(key), createdAt, expiresAt: until || createdAt + (remember === false ? 1 : 30) * sessionDay };
  const sessions = only ? [session] : [...account.sessions.filter(item => item.expiresAt > createdAt).slice(-7), session];
  const devices = account.devices || [];
  const domain = until ? '' : cookieDomain(res.req);
  const root = rootCookieDomain(res.req);
  // 改挂根域名时先清掉同名的老单域 Cookie;独立门户反过来先清掉历史的根域名 Cookie:两条并存时浏览器先带旧的那条,会被当成已失效的会话
  if (domain) res.appendHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}`);
  else if (root) res.appendHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}${root}`);
  res.appendHeader('Set-Cookie', `${cookieName}=${key}; Path=/; HttpOnly; SameSite=Strict${until ? `; Max-Age=${Math.ceil((until - createdAt) / 1000)}` : remember === false ? '' : '; Max-Age=2592000'}${secure()}${domain}`);
  return { ...account, sessions, devices: !device || devices.includes(device) ? devices : [...devices.slice(-7), device] };
}
