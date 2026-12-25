// 频道与语音:成员资料、进出频道、说话、马甲、频道管理、社区资料、麦序、管理操作、转发接入与直连信令;单服多社区管理与站长管理面板
import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, statSync, unlink } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { t, termFor } from '../public/i18n.js';
import { canAssignAnyGroup, canAssignGroup, canManageGroups, canManageQueue, canManageRoom, canOutrank, canPeekRoom, canRecordVoice, canSeeRoom, canShoutMember, groupPermissions, hasPerm, canUseNameColor, hasSeeRule, maxGroups, dmPolicies, localizedInitialRooms, nameColors, recordPolicies, ruleGroups, visibilityRoles } from '../public/model.js';
import { canPlaceRoom, holdsReception, isSecretGroup, maxRoomDepth, nameTaken, roomAncestors, roomDepth, roomDescendants, scopeFits, sortRooms, underHidden } from '../public/model.js';
import { assignable, canChangeRole, canDeleteRoom, canEnter, canKickGuild, canModerate, canMoveTo, canPersonalListen, canPriority, canSetListenFrom, canShoutTo, canSpeakIn, defaultMicTime, guestCanTalk, isGlobal, isMutedIn, manages, modes, rank, roles, voiceTiers } from '../public/model.js';
import { findInvite, newMembership, smtpConfig, useInvite, validEmail } from './auth.mjs';
import { talkSequences, listenMax, memberMax, roomMax, roomTierOf, sfuAdaptive } from './core.mjs';
import { afkConfig, backupStatus, banned, guarded, logRecording, baseDomain, domainPattern, envBaseDomain, canCreateGuild, clearClient, clearTalk, currentSmtpInfo, data, defaultGuildId, recentErrors, recentVoice, runBackupNow, sendSystemMail, sfuSlots, turnInfo, evictUnwelcome, finishKick, guildData, guildIdsOf, isMemberOf, memberIn, notify, openView, persistGuild, persistMembership, persistUser, placeIn, pruneExpiredMessages, purgeTemps, logMeta, uniqueGuildNumber, flushPendingNotify, guildLang, guildView, guildZone, leaveRoom, limitMember, notice, overlays, persist, presence, queueOf, queues, receptionRoom, registerLimiter, reject, reply, roomBanMs, roomBans, roomView, serverBuildInfo, sfuBin, slotHoldMs, startHead, store, streams, tell, termParams, text, userById, withLog } from './core.mjs';
import { applyAnswerPtime, entryAnswer, routeVoice, sfuLocalOnly, sfuOffer, sfuSend, sfuStatus, voiceProbe, voiceRouteKeys, voiceSlots } from './sfu.mjs';
import { smtpInfo } from './smtp.mjs';
import { vacuumAsync } from './backup.mjs';

const signalAttempts = registerLimiter(new Map(), 10_000);
const voiceOfferAttempts = registerLimiter(new Map(), 60_000);
const smtpTestAttempts = registerLimiter(new Map(), 60_000);
const backupAttempts = registerLimiter(new Map(), 60_000);
const downloadAttempts = registerLimiter(new Map(), 60_000);
const publicSearches = registerLimiter(new Map(), 60_000);
const roomAttempts = registerLimiter(new Map(), 10_000);
const talkAttempts = registerLimiter(new Map(), 10_000);
const priorityAttempts = registerLimiter(new Map(), 10_000);
const listenAttempts = registerLimiter(new Map(), 10_000);
const stateAttempts = registerLimiter(new Map(), 10_000);
const queueAttempts = registerLimiter(new Map(), 10_000);
const recordAttempts = registerLimiter(new Map(), 10_000);

// 社区专属域名前缀(slug):3–24 位小写字母、数字、连字符,首尾不能是连字符;保留词与全服重名拒绝;空串表示清除
const reservedSlugs = new Set(['www', 'api', 'app', 'admin', 'auth', 'mail', 'smtp', 'turn', 'sfu', 'ws', 'wss', 'cdn', 'static', 'assets', 'files', 'status', 'docs', 'guide', 'help', 'support',
  'root', 'localhost', 'ns1', 'ns2', 'ftp', 'test', 'demo', 'dev', 'staging', 'default', 'public', 'internal', 'g', 'overlay', 'events']);
function validateSlug(value, guildId) {
  if (typeof value !== 'string') reject(400, 'err.slugInvalid');
  const slug = value.trim().toLowerCase();
  if (!slug) return '';
  if (reservedSlugs.has(slug)) reject(400, 'err.slugReserved');
  if (!/^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/.test(slug)) reject(400, 'err.slugInvalid');
  if (data.guilds.some(item => item.id !== guildId && item.slug === slug)) reject(409, 'err.slugTaken');
  return slug;
}
// 按请求改社区文档的 slug 与独立门户(standalone,须已有 slug;清空 slug 时一并关闭);返回新文档与日志明细(没变化时明细为空)
function guildDomain(settings, input) {
  const next = { ...settings };
  if (input.slug !== undefined) next.slug = validateSlug(input.slug, settings.id);
  if (input.standalone !== undefined && typeof input.standalone !== 'boolean') reject(400, 'err.params');
  if (input.standalone === true && !next.slug) reject(400, 'err.params');
  next.standalone = Boolean(next.slug) && (input.standalone ?? Boolean(settings.standalone));
  const changes = [];
  if ((next.slug || '') !== (settings.slug || '')) changes.push({ code: 'log.guildDomain', params: { value: next.slug || { code: 'log.slugCleared' } } });
  if (next.standalone !== Boolean(settings.standalone)) changes.push({ code: next.standalone ? 'log.standaloneOn' : 'log.standaloneOff' });
  return { next, changes };
}

// 频道准入权限组:须是本社区已有的组,去重,最多 30 个(空数组表示不限)。增删的组须是操作者可分配的(见 model.js 的 canAssignGroup),
// 免得 MA 借频道把密室组挂到公开频道上探出它;没动的组照旧保留
function roomGroups(g, actor, user, value, before = []) {
  if (!Array.isArray(value) || value.length > maxGroups) reject(400, 'err.params');
  const ids = [...new Set(value)];
  if (ids.some(id => !(g.settings.groups || []).some(group => group.id === id))) reject(400, 'err.params');
  const changed = [...ids.filter(id => !before.includes(id)), ...before.filter(id => !ids.includes(id))];
  if (!user.superAdmin && changed.some(id => !canAssignGroup(actor, id, g.rooms, g.settings.groups))) reject(403, 'err.groupDenied');
  return ids;
}
// 身份组的可选扩展字段(颜色 / 徽章 / 管理权重 / 能力):只处理请求里带了的;默认值不落库(旧组 { id, name } 与全默认等价)
function groupExtras(input, group) {
  const next = { ...group };
  if (input.color !== undefined) {
    if (typeof input.color !== 'string' || (input.color && !/^#[0-9a-f]{6}$/i.test(input.color))) reject(400, 'err.params');
    next.color = input.color.toLowerCase();
  }
  if (input.showBadge !== undefined) {
    if (typeof input.showBadge !== 'boolean') reject(400, 'err.params');
    next.showBadge = input.showBadge;
  }
  if (input.priority !== undefined) {
    if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 99) reject(400, 'err.params');
    next.priority = input.priority;
  }
  if (input.permissions !== undefined) {
    if (!Array.isArray(input.permissions) || input.permissions.some(perm => !groupPermissions.includes(perm))) reject(400, 'err.params');
    next.permissions = groupPermissions.filter(perm => input.permissions.includes(perm));
  }
  const { color, showBadge, priority, permissions, ...rest } = next;
  return { ...rest, ...(color && { color }), ...(showBadge && { showBadge }), ...(priority && { priority }), ...(permissions?.length && { permissions }) };
}
// 管理日志明细:逐项列出改了的字段
const groupChanges = (before, after) => [
  before.name !== undefined && before.name !== after.name && { code: 'log.groupNameTo', params: { value: after.name } },
  (before.color || '') !== (after.color || '') && { code: 'log.groupColor', params: { value: after.color || { code: 'log.groupColorNone' } } },
  Boolean(before.showBadge) !== Boolean(after.showBadge) && { code: after.showBadge ? 'log.settingOn' : 'log.settingOff', params: { value: { code: 'ui.groupBadge' } } },
  (before.priority || 0) !== (after.priority || 0) && { code: 'log.groupPriority', params: { value: after.priority || 0 } },
  (before.permissions || []).join() !== (after.permissions || []).join() && { code: 'log.groupPerms', params: { value: after.permissions?.length || 0 } },
].filter(Boolean);
// 组失去「优先发言」或「跨频道喊话」能力(改配置或删组):持该组且正在说话的成员当场停麦,优先发言由 enforceTalking 按新规则收回
export function dropGroupTalk(g, group, after) {
  if (!['prioritySpeak', 'shout'].some(perm => group.permissions?.includes(perm) && !after?.permissions?.includes(perm))) return;
  for (const [id, spot] of presence) if (spot.guildId === g.id && spot.talking && g.members.find(item => item.id === id)?.groups?.includes(group.id)) clearTalk(spot);
}
// 删组(网页或外部接口):正在对该组喊话的人当场停麦
export function dropGroupShout(g, groupId) {
  for (const spot of presence.values()) if (spot.guildId === g.id && spot.talking === `group:${groupId}`) clearTalk(spot);
}
export const groupNames = (g, ids) =>ids.map(id => g.settings.groups.find(group => group.id === id).name).join('、');
// 频道记忆:记下本人在本社区上次进入的语音频道(刷新、重开时回到这里,见 server.mjs 的 /events)。
// 临时访客不记;开着的挂机频道不记(挂机自动移入后,下次仍回挂机前的频道)
function rememberRoom(g, member, room) {
  const { afkEnabled, afkRoomId } = afkConfig(g);
  if (!member.temp && !(afkEnabled && afkRoomId === room.id)) persistMembership(g.id, member.id, { lastRoomId: room.id });
}

function rememberTalkSequence(id, client, seq) {
  let sequences = talkSequences.get(id);
  if (!sequences) talkSequences.set(id, sequences = new Map());
  sequences.delete(client);
  sequences.set(client, seq);
  if (sequences.size > 8) sequences.delete(sequences.keys().next().value);
}

export const routes = {
  '/api/profile': ({ input, actor, g }) => {
    // 昵称是全局账号字段:全服唯一;名称黑名单只看本人所在的社区
    const name = text(input.name, 128) || actor.name;
    // 社区开了「锁定同步昵称」:带外部身份(由外部系统同步)的账号不能自助改名;昵称是全局账号字段,本人加入的任一社区锁定即生效
    if (name !== actor.name && actor.identities?.length && guildIdsOf(actor.id).some(id => guildData(id).settings.lockSyncedNames)) reject(403, 'err.nameLocked');
    if (data.users.some(item => item.id !== actor.id && item.name.toLowerCase() === name.toLowerCase())) reject(409, 'err.nicknameTaken');
    if (name !== actor.name && guildIdsOf(actor.id).some(id => banned(guildData(id), name, null))) reject(403, 'err.nickname');
    const tags = Array.isArray(input.tags) ? [...new Set(input.tags.map(tag => text(tag, 8)).filter(Boolean))].slice(0, 5) : [];
    let nameColor = typeof input.nameColor === 'string' && Object.hasOwn(nameColors, input.nameColor) ? input.nameColor : '';
    if (!canUseNameColor(actor, nameColor)) reject(403, 'err.nameColorLevel', { level: nameColors[nameColor].level });
    // 编辑其他资料时，禁用的旧颜色不会随表单提交，保留它以便升级后恢复。
    if (input.nameColor === undefined && actor.nameColor && !canUseNameColor(actor, actor.nameColor)) nameColor = actor.nameColor;
    persistUser(actor.id, { name, bio: text(input.bio, 120), tags, nameColor });
  },
  '/api/room': ({ input, actor, g }) => {
    recentVoice.delete(actor.id);
    if (input.room === null) {
      if (streams.has(actor.id) || presence.has(actor.id)) leaveRoom(actor.id);
      return;
    }
    limitMember(roomAttempts, actor.id, 10_000, 15, 'err.typingRate');
    if (!streams.has(actor.id)) reject(409, 'err.connection');
    const room = g.rooms.find(item => item.id === input.room);
    if (!room) reject(404, 'err.roomMissing');
    const guild = guildView(g);
    // 看不到的隐藏频道按不存在处理(与不存在的 id 同回 404),免得猜 id 探出密室
    if (!canSeeRoom(actor, room, guild, g.rooms)) reject(404, 'err.roomMissing');
    if (!canEnter(actor, room, guild, g.rooms)) {
      if (guild.guestsReceptionOnly && actor.role === 'guest' && room.id !== guild.reception) reject(403, 'err.guestReception');
      // 没设最低身份或身份已够:卡在频道权限组上(只设了权限组的频道原先会按不存在的最低身份取名而抛错 500)
      if (!room.minRole || rank(actor.role) <= rank(room.minRole)) reject(403, 'err.roomGroup', { room: room.name });
      reject(403, 'err.roomRole', { room: room.name, role: { code: roles[room.minRole].name } });
    }
    const ban = roomBans.get(actor.id);
    if (ban?.room === room.id && ban.until > Date.now()) reject(403, 'err.roomCooldown', { room: room.name, minutes: Math.ceil((ban.until - Date.now()) / 60_000) });
    // 进本社区的语音:人若在别的社区语音里,先离开那边(语音、麦序;转发连接保留,随后按新社区重算路由)
    leaveRoom(actor.id, true);
    placeIn(actor.id, room);
    rememberRoom(g, actor, room);
  },
  '/api/talk': ({ res, input, actor, user, current, g }) => {
    const { client, seq } = input;
    const ordered = typeof client === 'string' && client.length > 0 && client.length <= 64 && Number.isSafeInteger(seq);
    if (ordered && seq <= talkSequences.get(actor.id)?.get(client)) return res && reply(res, 200, { ok: true });
    if (ordered && input.target === null) rememberTalkSequence(actor.id, client, seq);
    if (!current) reject(409, 'err.joinVoice');
    const room = g.rooms.find(item => item.id === current.room);
    if (input.target !== null) {
      limitMember(talkAttempts, actor.id, 10_000, 60, 'err.typingRate');
      // 仅收听的临时访客链接:一律不能开麦
      if (actor.temp && !actor.temp.allowTalk) reject(403, 'err.tempListenOnly');
      // 游客只能在接待频道的本频道讲话;其他频道、喊话都不行
      if (!guestCanTalk(actor, input.target === 'current' && room ? roomView(room) : null)) reject(403, 'err.guestListen');
      // 分层喊话(branch:<顶级频道>):CA 向自己管辖的频道喊话时,在该频道被禁言也不行
      const branch = typeof input.target === 'string' && input.target.startsWith('branch:') && g.rooms.find(item => item.id === input.target.slice(7));
      if (isMutedIn(actor, input.target === 'current' ? room : branch && !isGlobal(actor.role) ? branch : null, g.rooms)) reject(403, 'err.muted');
      // 组内喊话(group:<组 id>):组须存在且对本人可见(非私密组,或本人持有、OW、站长),否则与不存在同回 404,不暴露私密组 id
      const shoutGroup = typeof input.target === 'string' && input.target.startsWith('group:');
      if (shoutGroup) {
        const group = (g.settings.groups || []).find(item => item.id === input.target.slice(6));
        if (!group || !(!isSecretGroup(group.id, g.rooms) || actor.groups?.includes(group.id) || actor.role === 'owner' || user.superAdmin)) reject(404, 'err.targetRoom');
      }
      if (input.target !== 'current' && !canShoutTo(actor, input.target, g.rooms, g.settings.groups)) reject(403, 'err.shout');
      if (input.target === 'current' && !canSpeakIn(actor, roomView(room), g.rooms)) reject(403, room.mode === 'chair' ? 'err.chairTalk' : 'err.queueTalk');
      if (!['all', 'current'].includes(input.target) && !branch && !shoutGroup && !g.rooms.some(room => room.id === input.target)) reject(404, 'err.targetRoom');
      // 不能向看不到的隐藏频道喊话
      const aimed = input.target !== 'current' && g.rooms.find(item => item.id === String(input.target).replace(/^branch:/, ''));
      if (aimed && !canSeeRoom(actor, aimed, guildView(g), g.rooms)) reject(404, 'err.targetRoom');
      if (ordered) rememberTalkSequence(actor.id, client, seq);
    } else if (!current.talking) {
      clearTalk(current);
      return res && reply(res, 200, { ok: true });
    }
    if (input.target !== null && !current.talking) current.since = Date.now();
    // 槽位粘滞(hold):自由说话因安静自动停麦时,说话态立即熄灭,转发槽位再留一会儿;
    // 只对本频道说话生效,喊话 / 广播、显式停麦、重新开麦都不留
    const hold = input.target === null && input.hold === true && current.talking === 'current' && canSpeakIn(actor, roomView(room), g.rooms);
    clearTalk(current);
    current.talking = input.target;
    current.lastActiveAt = Date.now();
    if (hold) Object.assign(current, { slotHoldUntil: Date.now() + slotHoldMs, slotHoldRoom: current.room });
  },
  // 优先发言开关:所在频道的管理者或持「优先发言」能力的成员能开;换频道、离开语音、失去权限时自动关(见 core 的 enforceTalking)
  '/api/priority': ({ res, input, actor, current, g }) => {
    if (!current) reject(409, 'err.joinVoice');
    const enabled = input.enabled === true;
    if (!enabled && !current.priority) return res && reply(res, 200, { ok: true });
    if (enabled) limitMember(priorityAttempts, actor.id, 10_000, 30, 'err.typingRate');
    if (enabled && !canPriority(actor, g.rooms.find(item => item.id === current.room), g.settings.groups, g.rooms)) reject(403, 'err.priorityDenied');
    current.priority = enabled;
    if (enabled) current.lastActiveAt = Date.now();
  },
  // 个人旁听:人在一个语音频道,另外多听自己管理的频道(最多 LISTEN_MAX 个,默认 2,只在转发模式下);是在线位置上的临时状态,
  // 换频道、离开语音、掉线时清零,失去权限时自动收回(见 core 的 enforceTalking)。关闭时不带 room 或 room 为 '*' 即全部停止
  '/api/listen': ({ res, input, actor, current, g }) => {
    if (!current) reject(409, 'err.joinVoice');
    const listening = current.listening || [];
    if (input.enabled !== true) {
      const next = input.room === undefined || input.room === '*' ? [] : listening.filter(id => id !== input.room);
      if (next.length === listening.length) return res && reply(res, 200, { ok: true });
      current.listening = next;
      return;
    }
    limitMember(listenAttempts, actor.id, 10_000, 30, 'err.typingRate');
    if (!sfuBin) reject(409, 'err.listenNeedSfu');
    const room = g.rooms.find(item => item.id === input.room);
    if (!canPersonalListen({ ...actor, room: current.room }, room, guildView(g), g.rooms)) reject(403, 'err.listenDenied');
    if (listening.includes(room.id)) return res && reply(res, 200, { ok: true });
    if (listening.length >= listenMax) reject(409, 'err.listenLimit', { max: listenMax });
    current.listening = [...listening, room.id];
  },
  // 闭麦 / 闭听:前端开关麦克风、切换闭听、进语音后上报,只改内存里的在线位置(不写库);跨社区浏览时同样记在语音所在的在线位置上。没变化不推送
  '/api/voice-state': ({ res, actor, input, current }) => {
    if (!current) reject(409, 'err.joinVoice');
    if ([input.selfMuted, input.deafened].some(value => value !== undefined && typeof value !== 'boolean')) reject(400, 'err.params');
    const selfMuted = input.selfMuted ?? current.selfMuted;
    const deafened = input.deafened ?? current.deafened;
    if (selfMuted === current.selfMuted && deafened === current.deafened) return res && reply(res, 200, { ok: true });
    if (actor) limitMember(stateAttempts, actor.id, 10_000, 30, 'err.typingRate');
    Object.assign(current, { selfMuted, deafened });
  },
  // 频道录音开关(只同步状态,音频在客户端本机混音录制,服务端不收不存):先经这里校验并公开(成员红点、频道提示条、公屏系统事件、语音日志),
  // 客户端成功后才开始本地录制。没变化不重复记;换频道、离开语音、掉线、失去权限时由 core 自动收口
  '/api/recording': ({ input, actor, current, g }) => {
    if (typeof input.enabled !== 'boolean') reject(400, 'err.params');
    if (!current) reject(409, 'err.joinVoice');
    if (input.enabled && !canRecordVoice(actor, guildView(g), g.settings.groups)) reject(403, 'err.recordDenied');
    if (input.enabled) limitMember(recordAttempts, actor.id, 10_000, 6, 'err.recordRate');
    if (Boolean(current.recording) === input.enabled) return;
    current.recording = input.enabled;
    current.lastActiveAt = Date.now();
    logRecording(actor.id, current, input.enabled);
  },
  '/api/role': ({ input, actor, g }) => {
    const subject = g.members.find(item => item.id === input.member);
    // 只算对方在本社区里的语音位置
    const active = subject && presence.get(subject.id)?.guildId === g.id ? presence.get(subject.id) : undefined;
    const subjectRoom = g.rooms.find(item => item.id === active?.room);
    const scopeRoom = g.rooms.find(item => item.id === subject?.scope);
    if (!subject || subject.temp || !canChangeRole(actor, subject, subjectRoom, scopeRoom, g.rooms) || !assignable(actor.role, subject.role).includes(input.role)) reject(403, 'err.assignRole');
    let scope;
    if (roles[input.role].scoped) {
      const room = g.rooms.find(item => item.id === input.scope);
      // CA 绑顶级频道,CA2 绑二级频道(三级频道不能当管辖频道)
      if (!scopeFits(input.role, room, g.rooms)) reject(400, input.role === 'ca' ? 'err.caScope' : 'err.ca2Scope');
      if (!manages(actor, room, g.rooms)) reject(403, 'err.assignScope');
      scope = room.id;
    }
    if (input.role === 'vp' && g.members.filter(item => item.role === 'vp' && item.id !== subject.id).length >= 3) reject(409, 'err.vpLimit');
    const roleName = (role, roomId) => {
      const room = roles[role].scoped && g.rooms.find(item => item.id === roomId);
      const name = { code: roles[role].name };
      return room ? { code: 'log.scopedRole', params: { role: name, room: room.name } } : name;
    };
    const detail = [{ code: 'log.roleChange', params: { from: roleName(subject.role, subject.scope), to: roleName(input.role, scope) } }];
    persistGuild(g, withLog({ ...g, members: g.members.map(item => item.id === subject.id ? { ...item, role: input.role, scope } : item) }, actor, 'log.role', subject, detail, {}, logMeta(g, [subject.scope, scope])));
    if (active) active.talking = null;
    evictUnwelcome(g, [subject.id]);
  },
  // 自定义身份组的定义:仅 OW / VP 或站长可增改删;VP 动不了自己不持有的密室组(按不存在处理);仍被频道引用的组不能删。
  // 新建 { name, color?, showBadge?, priority?, permissions? };edit: <组 id> 改请求里带了的字段;rename: <组 id> 只改名(兼容旧调用,其余字段保留)
  '/api/guild-groups': ({ input, actor, user, g }) => {
    if (!canManageGroups(actor) && !user.superAdmin) reject(403, 'err.groupPermission');
    const list = g.settings.groups || [];
    const editing = input.edit ?? input.rename;
    const named = name => {
      const value = text(name, 20);
      if (!value) reject(400, 'err.groupName');
      if (list.some(group => group.id !== editing && group.name.toLowerCase() === value.toLowerCase())) reject(409, 'err.groupDuplicate');
      return value;
    };
    const target = id => {
      const group = list.find(item => item.id === id);
      if (!group || (!user.superAdmin && !canAssignGroup(actor, id, g.rooms, list))) reject(404, 'err.groupMissing');
      return group;
    };
    const save = (groups, code, name, rest = {}, groupIds = []) => persistGuild(g, withLog({ ...g, ...rest, settings: { ...g.settings, groups } }, actor, code, { name }, '', {}, logMeta(g, [], groupIds)));
    if (input.delete !== undefined) {
      const group = target(input.delete);
      if (g.rooms.some(room => ruleGroups(room).includes(group.id))) reject(409, 'err.groupInUse');
      // 成员身上的这个组一并清掉
      const members = g.members.map(item => (item.groups?.includes(group.id) ? { ...item, groups: item.groups.filter(id => id !== group.id) } : item));
      dropGroupTalk(g, group, null);
      dropGroupShout(g, group.id);
      return save(list.filter(item => item !== group), 'log.groupDelete', group.name, { members }, [group.id]);
    }
    if (input.edit !== undefined) {
      const group = target(input.edit);
      const next = groupExtras(input, { ...group, ...(input.name !== undefined && { name: named(input.name) }) });
      const changes = groupChanges(group, next);
      if (!changes.length) return;
      persistGuild(g, withLog({ ...g, settings: { ...g.settings, groups: list.map(item => (item === group ? next : item)) } }, actor, 'log.groupUpdate', { name: next.name }, changes, {}, logMeta(g, [], [group.id])));
      dropGroupTalk(g, group, next);
      return;
    }
    if (input.rename !== undefined) {
      const group = target(input.rename);
      const name = named(input.name);
      return save(list.map(item => (item === group ? { ...item, name } : item)), 'log.groupRename', `${group.name} → ${name}`, {}, [group.id]);
    }
    const name = named(input.name);
    if (list.length >= maxGroups) reject(409, 'err.groupLimit', { max: maxGroups });
    const id = randomUUID();
    const group = groupExtras(input, { id, name });
    const changes = groupChanges({}, group);
    persistGuild(g, withLog({ ...g, settings: { ...g.settings, groups: [...list, group] } }, actor, 'log.groupCreate', { name }, changes.length ? changes : '', {}, logMeta(g, [], [id])));
  },
  // 给成员设身份组(整组替换):OW / 站长任意;VP 普通组与自己持有的密室组;MA 只能动普通组;持「分配身份组」能力的其他成员
  // 只能给权力低于自己的人动非私密、权重更低且能力是自己子集的组(见 model.js 的 canAssignGroup / canOutrank)。
  // 操作者动不了的组原样保留(界面上看不到的密室组不会被顺手清掉);想加上动不了的组返 403。撤销后已无权留下的当场移回接待频道
  '/api/member-groups': ({ input, actor, user, g }) => {
    const list = g.settings.groups || [];
    const staff = isGlobal(actor.role) || user.superAdmin;
    if (!staff && !canAssignAnyGroup(actor, list)) reject(403, 'err.groupDenied');
    const subject = g.members.find(item => item.id === input.member);
    if (!subject) reject(404, 'err.memberMissing');
    if (subject.temp || (!staff && !canOutrank(actor, subject, list))) reject(403, 'err.groupDenied');
    if (!Array.isArray(input.groups) || input.groups.length > maxGroups) reject(400, 'err.params');
    const wanted = [...new Set(input.groups)];
    if (wanted.some(id => !(g.settings.groups || []).some(group => group.id === id))) reject(400, 'err.params');
    const free = id => user.superAdmin || canAssignGroup(actor, id, g.rooms, list);
    const before = subject.groups || [];
    if (wanted.some(id => !before.includes(id) && !free(id))) reject(403, 'err.groupDenied');
    const groups = [...before.filter(id => !free(id)), ...wanted.filter(free)];
    const added = groups.filter(id => !before.includes(id));
    const removed = before.filter(id => !groups.includes(id));
    if (!added.length && !removed.length) return;
    const details = [...(added.length ? [{ code: 'log.groupsAdded', params: { value: groupNames(g, added) } }] : []), ...(removed.length ? [{ code: 'log.groupsRemoved', params: { value: groupNames(g, removed) } }] : [])];
    persistGuild(g, withLog({ ...g, members: g.members.map(item => (item.id === subject.id ? { ...item, groups } : item)) }, actor, 'log.memberGroups', subject, details, {}, logMeta(g, [], [...added, ...removed])));
    const active = presence.get(subject.id);
    if (removed.length && active?.guildId === g.id) clearTalk(active);
    evictUnwelcome(g, [subject.id]);
  },
  '/api/channels': ({ input, actor, user, g }) => {
    if (Object.hasOwn(input, 'delete')) {
      const room = g.rooms.find(item => item.id === input.delete);
      const parentRoom = g.rooms.find(item => item.id === room?.parent);
      const reception = receptionRoom(g);
      // 接待频道及其任一祖先不可删
      if (!canDeleteRoom(actor, room, parentRoom, holdsReception(room, reception, g.rooms), g.settings.groups, g.rooms)) reject(403, 'err.deleteRoom');
      // 连带整棵子树(二级 + 三级)
      const deletedRooms = [room, ...roomDescendants(room.id, g.rooms)];
      // 隐藏密室(含删上级时连带的隐藏下级频道)只有看得到它的人能删
      if (deletedRooms.some(item => !canSeeRoom(actor, item, guildView(g), g.rooms))) reject(403, 'err.deleteRoom');
      const deleted = new Set(deletedRooms.map(item => item.id));
      // 别的频道若监听着被删的频道,一并摘掉
      const rooms = g.rooms.filter(item => !deleted.has(item.id))
        .map(item => (item.listenFrom?.some(id => deleted.has(id)) ? { ...item, listenFrom: item.listenFrom.filter(id => !deleted.has(id)) } : item));
      const messages = g.messages.filter(item => !deleted.has(item.room));
      const members = g.members.map(item => {
        const demoted = roles[item.role].scoped && deleted.has(item.scope);
        const cleared = item.mutedIn?.some(id => deleted.has(id));
        if (!demoted && !cleared) return item;
        return { ...item, ...(demoted ? { role: 'member', scope: undefined } : {}), ...(cleared ? { mutedIn: item.mutedIn.filter(id => !deleted.has(id)) } : {}) };
      });
      // 绑定被删频道的临时访客链接连带吊销
      const invites = g.invites.filter(item => !(item.kind === 'temp' && deleted.has(item.roomId)));
      persistGuild(g, withLog({ ...g, rooms, messages, members, invites }, actor, 'log.deleteRoom', { name: room.name }, '', {}, logMeta(g, [...deleted])), next => {
        store.dropRoomMessages(deleted);
        store.dropUnusedFiles(next, deletedRooms.map(item => item.image));
      });
      // 锁在被删频道里的临时访客立刻清退(不挪去接待频道)
      purgeTemps(g.members.filter(item => item.temp && deleted.has(item.temp.roomId)).map(item => item.id), 'notice.tempPurged');
      for (const id of deleted) {
        clearTimeout(queues.get(id)?.timer);
        queues.delete(id);
      }
      for (const [id, spot] of presence) {
        // 只看本社区的语音位置(别的社区的频道 id 不会撞上,这里显式限定)
        if (spot.guildId !== g.id) continue;
        // 正在向被删频道喊话的人:收回说话态
        if (typeof spot.talking === 'string' && deleted.has(spot.talking.replace(/^branch:/, ''))) clearTalk(spot);
        if (!deleted.has(spot.room)) continue;
        placeIn(id, reception);
        tell(id, 'notice', notice('notice.roomDeleted', { room: reception.name }));
      }
      return;
    }
    const parent = input.parent ? g.rooms.find(item => item.id === input.parent) : null;
    if (input.parent && !parent) reject(400, 'err.parentRoom');
    // 顶级频道:MA 及以上或持「管理频道」能力;二级 / 三级频道:管理上级频道(或持该能力)且看得到它
    if (parent ? !canManageRoom(actor, parent, g.settings.groups, g.rooms) || !canSeeRoom(actor, parent, guildView(g), g.rooms) : !hasPerm(actor, 'manageRooms', g.settings.groups)) reject(403, 'err.createRoom');
    // 最多 3 层:上级已是三级频道时不能再往下建
    if (parent && roomDepth(parent, g.rooms) >= maxRoomDepth) reject(400, 'err.roomDepth');
    const name = text(input.name, 24);
    const description = text(input.description, 80);
    if (!name) reject(400, 'err.enterRoomName');
    const minRole = Object.hasOwn(roles, input.minRole) && input.minRole !== 'guest' ? input.minRole : undefined;
    if (g.rooms.length >= roomMax) reject(409, 'err.roomLimit');
    if (nameTaken(g.rooms, parent?.id, name)) reject(409, 'err.roomDuplicate');
    // 隐藏频道:须设了进入权限;创建者自己须看得到它(MA 不能建 VP / OW 级密室把自己锁在外面)
    if (input.hidden !== undefined && typeof input.hidden !== 'boolean') reject(400, 'err.params');
    // 频道权限组(可选):设了组的频道也可以直接隐藏,不必另设进入权限
    const allowedGroups = input.allowedGroups === undefined ? [] : roomGroups(g, actor, user, input.allowedGroups);
    if (input.hidden && !minRole && !allowedGroups.length) reject(400, 'err.hiddenNeedRole');
    // 按组隐藏(隐藏 + 权限组)只有 OW / VP / 站长能开,免得 MA 给自己贴个普通组就建出把 VP 锁在外面的地下密室
    if (input.hidden && allowedGroups.length && !canManageGroups(actor) && !user.superAdmin) reject(403, 'err.groupPermission');
    // 新建频道排在同级末尾
    const order = Math.max(-1, ...g.rooms.filter(item => (item.parent || null) === (parent?.id || null)).map((item, index) => item.order ?? index)) + 1;
    const room = { id: randomUUID(), num: Math.max(1000, ...g.rooms.map(item => item.num || 0)) + 1, name, description, parent: parent?.id, order, mode: 'free', minRole, ...(allowedGroups.length && { allowedGroups }), ...(input.hidden && { hidden: true }) };
    if (room.hidden && !canSeeRoom(actor, room, guildView(g), g.rooms)) reject(403, 'err.manageRoom');
    const details = [...(allowedGroups.length ? [{ code: 'log.roomGroups', params: { value: groupNames(g, allowedGroups) } }] : []), ...(room.hidden ? [{ code: 'log.roomHiddenOn' }] : [])];
    persistGuild(g, withLog({ ...g, rooms: [...g.rooms, room] }, actor, 'log.createRoom', { name }, details.length ? details : '', {}, logMeta({ ...g, rooms: [...g.rooms, room] }, [room.id], allowedGroups)));
  },
  // 频道拖拽移动与同级排序:{ room, parent: <上级 id | null>, before?: <新上级下的同级参照频道 id | null> }(不给 before 排到末尾)。
  // 须持「管理频道」能力;源频道整棵子树、新上级与参照频道都须看得到(看得到源频道即看得到旧上级);不能挪进自己的子孙,挪完不超过 3 层;
  // 接待频道或其祖先不能挪到隐藏频道下;跨上级时新上级下不能已有同名频道。重算新上级下全部同级的连续 order;
  // 管辖频道层级不再对的 CA / CA2 降为会员、清管辖并停麦;子树里已无权留下的人移回接待频道
  '/api/room-move': ({ input, actor, g }) => {
    if (!hasPerm(actor, 'manageRooms', g.settings.groups)) reject(403, 'err.manageRoom');
    const guild = guildView(g);
    const visible = item => Boolean(item) && canSeeRoom(actor, item, guild, g.rooms);
    const room = g.rooms.find(item => item.id === input.room);
    if (!visible(room)) reject(404, 'err.roomMissing');
    const subtree = [room, ...roomDescendants(room.id, g.rooms)];
    if (!subtree.every(visible)) reject(403, 'err.manageRoom');
    const parent = input.parent == null ? null : g.rooms.find(item => item.id === input.parent);
    if (input.parent != null && !visible(parent)) reject(404, 'err.roomMissing');
    const before = input.before == null ? null : g.rooms.find(item => item.id === input.before);
    if (input.before != null && !visible(before)) reject(404, 'err.roomMissing');
    if (before && (before.id === room.id || (before.parent || null) !== (parent?.id || null))) reject(400, 'err.params');
    if (!canPlaceRoom(room, parent, g.rooms)) reject(400, 'err.roomDepth');
    if (parent && holdsReception(room, receptionRoom(g), g.rooms) && underHidden(parent, g.rooms)) reject(400, 'err.reception');
    const moved = (room.parent || null) !== (parent?.id || null);
    if (moved && nameTaken(g.rooms, parent?.id, room.name, room.id)) reject(409, 'err.roomDuplicate');
    // 新上级下的同级(不含自己)按现有顺序排好,插到 before 前面,再按位置重算连续 order;没变的频道保留原对象
    const siblings = sortRooms(g.rooms.filter(item => (item.parent || null) === (parent?.id || null) && item.id !== room.id));
    const at = before ? siblings.indexOf(before) : siblings.length;
    const orders = new Map([...siblings.slice(0, at), room, ...siblings.slice(at)].map((item, index) => [item.id, index]));
    const rooms = g.rooms.map(item => {
      if (!orders.has(item.id)) return item;
      const next = { ...item, order: orders.get(item.id), ...(item.id === room.id && { parent: parent?.id }) };
      return next.order === item.order && next.parent === item.parent ? item : next;
    });
    if (rooms.every((item, index) => item === g.rooms[index])) return;
    const demoted = g.members.filter(item => roles[item.role].scoped && subtree.some(entry => entry.id === item.scope) && !scopeFits(item.role, rooms.find(entry => entry.id === item.scope), rooms));
    const members = demoted.length ? g.members.map(item => (demoted.includes(item) ? { ...item, role: 'member', scope: undefined } : item)) : g.members;
    const ids = [room.id, room.parent, parent?.id];
    // 挪前或挪后在隐藏频道下的,日志只给看得到它的人
    const meta = { ...logMeta({ ...g, rooms }, ids), ...(logMeta(g, ids).secret && { secret: true }) };
    const detail = moved ? [{ code: 'log.roomParent', params: { value: parent ? parent.name : { code: 'log.topLevel' } } }] : '';
    persistGuild(g, withLog({ ...g, rooms, members }, actor, 'log.moveRoom', { name: room.name }, detail, {}, meta));
    for (const item of demoted) {
      const spot = presence.get(item.id);
      if (spot?.guildId === g.id) clearTalk(spot);
    }
    const affected = new Set(subtree.map(item => item.id));
    evictUnwelcome(g, [...[...presence].filter(([, spot]) => spot.guildId === g.id && affected.has(spot.room)).map(([id]) => id), ...demoted.map(item => item.id)]);
  },
  '/api/guild': ({ input, actor, user, g }) => {
    // 公会资料:MA 及以上可编辑
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    const settings = { ...g.settings };
    const changes = [];
    const editingProfile = input.name !== undefined || (input.term === undefined && input.termEn === undefined);
    if (editingProfile) {
      settings.name = text(input.name, 28);
      if (!settings.name) reject(400, 'err.guildName', termParams(g.settings));
    }
    if (editingProfile || input.intro !== undefined) settings.intro = text(input.intro, 500);
    if (editingProfile || input.accent !== undefined) settings.accent = /^#[0-9a-f]{6}$/i.test(input.accent || '') ? input.accent.toLowerCase() : '';
    if (input.term !== undefined) {
      const term = typeof input.term === 'string' && input.term.trim();
      if (!term || !/^[\p{Script=Han}A-Za-z0-9]{1,4}$/u.test(term)) reject(400, 'err.term');
      if (term !== termFor('zh-CN', settings)) changes.push({ code: 'log.changeTerm', params: { value: term } });
      settings.term = term;
    }
    if (input.termEn !== undefined) {
      const termEn = typeof input.termEn === 'string' && input.termEn.trim();
      if (!termEn || !/^[A-Za-z0-9 ]{1,24}$/.test(termEn)) reject(400, 'err.termEn');
      if (termEn !== termFor('en', settings)) changes.push({ code: 'log.changeTermEn', params: { value: termEn } });
      settings.termEn = termEn;
    }
    if (input.reception !== undefined) {
      // 隐藏频道下的二级、三级频道也不能当接待频道(游客看不到它)
      if (!g.rooms.some(room => room.id === input.reception && ((!room.minRole && !room.allowedGroups?.length && !room.hidden) || room.id === g.settings.reception) && !roomAncestors(room, g.rooms).some(item => item.hidden))) reject(400, 'err.reception');
      settings.reception = input.reception;
    }
    if (typeof input.guestsReceptionOnly === 'boolean') settings.guestsReceptionOnly = input.guestsReceptionOnly;
    // 允许凭 8 位频道号直接加入(按游客),默认关
    if (typeof input.publicJoin === 'boolean') settings.publicJoin = input.publicJoin;
    // 社区级私聊限制(见 model.js 的 canDmInGuild)
    if (input.dmPolicy !== undefined) {
      if (!Object.hasOwn(dmPolicies, input.dmPolicy)) reject(400, 'err.params');
      if (input.dmPolicy !== (g.settings.dmPolicy || 'all')) changes.push({ code: 'log.dmPolicy', params: { value: { code: dmPolicies[input.dmPolicy] } } });
      settings.dmPolicy = input.dmPolicy;
    }
    // 防间谍:人数统计与其他频道成员的可见范围(见 model.js 的 canSeeCounts / canPeekRoom);改动仅限 OW / VP 或站长,防 MA 偷偷关掉
    for (const key of ['countMinRole', 'peekMinRole']) {
      if (input[key] === undefined || input[key] === (g.settings[key] || '')) continue;
      if (rank(actor.role) > rank('vp') && !user.superAdmin) reject(403, 'err.privacyPermission');
      if (input[key] !== '' && !visibilityRoles.includes(input[key])) reject(400, 'err.params');
      changes.push({ code: `log.${key}`, params: { value: { code: input[key] ? roles[input[key]].name : 'log.allRoles' } } });
      settings[key] = input[key];
    }
    // 成员列表不显示他人所在频道(只显示在线 / 离线;频道树与语音仍按 peek 规则):与上两项同一权限口径
    if (input.hideMemberRoom !== undefined && input.hideMemberRoom !== Boolean(g.settings.hideMemberRoom)) {
      if (typeof input.hideMemberRoom !== 'boolean') reject(400, 'err.params');
      if (rank(actor.role) > rank('vp') && !user.superAdmin) reject(403, 'err.privacyPermission');
      changes.push({ code: input.hideMemberRoom ? 'log.settingOn' : 'log.settingOff', params: { value: { code: 'ui.hideMemberRoom' } } });
      settings.hideMemberRoom = input.hideMemberRoom;
    }
    // 频道录音策略(见 model.js 的 canRecordVoice):与上几项同一权限口径;收紧后正在录而已无权的人由随后的 notify()(core 的 enforceTalking)当场停录
    if (input.recordPolicy !== undefined && input.recordPolicy !== (g.settings.recordPolicy || 'member')) {
      if (!Object.hasOwn(recordPolicies, input.recordPolicy)) reject(400, 'err.params');
      if (rank(actor.role) > rank('vp') && !user.superAdmin) reject(403, 'err.privacyPermission');
      changes.push({ code: 'log.recordPolicy', params: { value: { code: recordPolicies[input.recordPolicy] } } });
      settings.recordPolicy = input.recordPolicy;
    }
    // 挂机自动移动:独立开关 afkEnabled;超时 5–240 分钟;挂机频道须是本社区未隐藏的频道(空串清除)。开着时须选好挂机频道
    if (input.afkEnabled !== undefined) {
      if (typeof input.afkEnabled !== 'boolean') reject(400, 'err.params');
      if (input.afkEnabled !== Boolean(g.settings.afkEnabled)) changes.push({ code: input.afkEnabled ? 'log.afkOn' : 'log.afkOff' });
      settings.afkEnabled = input.afkEnabled;
    }
    if (input.afkMinutes !== undefined) {
      if (!Number.isInteger(input.afkMinutes) || input.afkMinutes < 5 || input.afkMinutes > 240) reject(400, 'err.afkMinutes');
      if (input.afkMinutes !== (g.settings.afkMinutes || 30)) changes.push({ code: 'log.afkMinutes', params: { value: input.afkMinutes } });
      settings.afkMinutes = input.afkMinutes;
    }
    if (input.afkRoomId !== undefined) {
      const room = input.afkRoomId === '' ? null : g.rooms.find(item => item.id === input.afkRoomId && !underHidden(item, g.rooms));
      if (input.afkRoomId !== '' && !room) reject(400, 'err.afkRoom');
      if (input.afkRoomId !== (g.settings.afkRoomId || '') && room) changes.push({ code: 'log.afkRoom', params: { value: room.name } });
      settings.afkRoomId = input.afkRoomId;
    }
    if (settings.afkEnabled && !afkConfig({ ...g, settings }).afkEnabled) reject(400, 'err.afkRoom');
    // 公屏保留时长(小时,0 为永久):只收固定档位;改短(含由永久改为有限)时保存后当场清理一次本社区到期的公屏
    const retention = guildView(g).messageRetentionHours;
    if (input.messageRetentionHours !== undefined) {
      if (![0, 1, 24, 168, 720].includes(input.messageRetentionHours)) reject(400, 'err.params');
      if (input.messageRetentionHours !== retention) changes.push({ code: 'log.chatRetention', params: { value: { code: `ui.retention${input.messageRetentionHours}` } } });
      settings.messageRetentionHours = input.messageRetentionHours;
    }
    const shorter = settings.messageRetentionHours > 0 && (!retention || settings.messageRetentionHours < retention);
    // 外部系统接管(默认全关,规则见 integrations.mjs 与 /api/profile):锁定外部身份、锁定同步昵称 MA+ 可改;
    // 允许外部接口移出 VP / MA 只有频道所有者或站长能开(免得 MA 借自己建的接口令牌移出 VP 与其他 MA)
    for (const key of ['lockExternalIdentities', 'lockSyncedNames', 'botCanRemoveProtected']) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== 'boolean') reject(400, 'err.params');
      if (input[key] === Boolean(g.settings[key])) continue;
      if (key === 'botCanRemoveProtected' && actor.role !== 'owner' && !user.superAdmin) reject(403, 'err.botRemovePermission');
      changes.push({ code: input[key] ? 'log.settingOn' : 'log.settingOff', params: { value: { code: `ui.${key}` } } });
      settings[key] = input[key];
    }
    if (input.lang !== undefined) {
      if (!['zh-CN', 'en'].includes(input.lang)) reject(400, 'err.params');
      if (input.lang !== guildLang(g)) changes.push({ code: 'log.changeLang', params: { value: input.lang === 'en' ? 'English' : '简体中文' } });
      settings.lang = input.lang;
    }
    if (input.timeZone !== undefined) {
      // 按原样保存(不用 resolvedOptions 规范化,否则 Asia/Kolkata 会变成旧名 Asia/Calcutta);非法或空字符串会抛 RangeError
      const timeZone = text(input.timeZone, 64);
      try {
        new Intl.DateTimeFormat('en', { timeZone });
      } catch {
        reject(400, 'err.timeZone');
      }
      if (timeZone !== guildZone(g)) changes.push({ code: 'log.changeTimeZone', params: { value: timeZone } });
      settings.timeZone = timeZone;
    }
    // 专属域名前缀与独立门户:站长随时可改;频道所有者须站长开启「允许社区自定义域名前缀」
    if (input.slug !== undefined || input.standalone !== undefined) {
      if (!user.superAdmin && !(actor.role === 'owner' && data.system.allowGuildSlug === true)) reject(403, 'err.slugDenied');
      const domain = guildDomain(settings, input);
      Object.assign(settings, domain.next);
      changes.push(...domain.changes);
    }
    // 移除头图(上传走 /api/upload,purpose 为 banner):文件随同一事务删掉
    const droppedBanner = input.banner === null ? settings.banner : undefined;
    if (droppedBanner) delete settings.banner;
    const guestsClosed = settings.guestsReceptionOnly && !g.settings.guestsReceptionOnly;
    const oldReception = receptionRoom(g).id;
    persistGuild(g, withLog({ ...g, settings }, actor, 'log.guild', null, changes, termParams(settings)), droppedBanner && (next => store.dropUnusedFiles(next, [droppedBanner])));
    if (shorter) pruneExpiredMessages([g.id]);
    if (receptionRoom(guildData(g.id)).id !== oldReception) {
      // 游客只在接待频道能发言:换了接待频道,原接待频道里正在说话或排在麦序里的游客当场收回(随后的 notify() 重算转发路由),不靠客户端自觉
      const isGuest = id => g.members.find(item => item.id === id)?.role === 'guest';
      for (const [id, spot] of presence) if (spot.guildId === g.id && spot.room === oldReception && isGuest(id)) clearTalk(spot);
      const queue = queues.get(oldReception);
      if (queue?.list.some(isGuest)) {
        const wasHead = queue.list[0];
        queue.list = queue.list.filter(id => !isGuest(id));
        if (queue.list[0] !== wasHead) startHead(oldReception);
      }
    }
    if (guestsClosed) evictUnwelcome(g, g.members.filter(item => item.role === 'guest').map(item => item.id));
  },
  '/api/room-settings': ({ input, actor, user, g }) => {
    const room = g.rooms.find(item => item.id === input.room);
    const guild = guildView(g);
    // 看不到的隐藏密室不能改(防 MA 偷改 VP / OW 的密室)
    if (!room || !canManageRoom(actor, room, g.settings.groups, g.rooms) || !canSeeRoom(actor, room, guild, g.rooms)) reject(403, 'err.manageRoom');
    const next = { ...room };
    if (input.mode !== undefined) {
      if (!Object.hasOwn(modes, input.mode)) reject(400, 'err.roomMode');
      next.mode = input.mode;
    }
    if (input.micTime !== undefined) {
      const seconds = Number(input.micTime);
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600) reject(400, 'err.micTime');
      next.micTime = seconds;
    }
    if (input.minRole !== undefined) next.minRole = Object.hasOwn(roles, input.minRole) && input.minRole !== 'guest' ? input.minRole : undefined;
    // 接待频道不能设最低身份,否则游客登录后进不去
    if (next.minRole && next.minRole !== room.minRole && room.id === receptionRoom(g).id) reject(400, 'err.reception');
    // 频道权限组:接待频道不能设(游客要进得去);空数组表示不限
    if (input.allowedGroups !== undefined) {
      const ids = roomGroups(g, actor, user, input.allowedGroups, room.allowedGroups);
      if (ids.length && room.id === receptionRoom(g).id) reject(400, 'err.reception');
      next.allowedGroups = ids.length ? ids : undefined;
    }
    // 隐藏频道:须设了进入权限、权限组或可见规则,且不是接待频道;都没有时自动取消隐藏;改完后操作者自己须仍看得到它。
    // 可见规则(外部接口设的 seeMinRole / seeGroups)只对隐藏频道有意义:设了它的频道不能在这里取消隐藏
    if (input.hidden !== undefined && typeof input.hidden !== 'boolean') reject(400, 'err.params');
    if (input.hidden === false && hasSeeRule(room)) reject(400, 'err.seeNeedHidden');
    // 接待频道及其任一祖先不能隐藏
    if (input.hidden === true && ((!next.minRole && !next.allowedGroups && !hasSeeRule(room)) || holdsReception(room, receptionRoom(g), g.rooms))) reject(400, 'err.hiddenNeedRole');
    if (input.hidden !== undefined) next.hidden = input.hidden || undefined;
    if (!next.minRole && !next.allowedGroups && !hasSeeRule(room)) next.hidden = undefined;
    const groupsChanged = (next.allowedGroups || []).join() !== (room.allowedGroups || []).join();
    // 按组隐藏只有 OW / VP / 站长能开或改:给设了组的频道开隐藏,或改动隐藏频道的权限组
    if (!canManageGroups(actor) && !user.superAdmin && ((next.hidden && next.allowedGroups && !room.hidden) || ((next.hidden || room.hidden) && groupsChanged))) reject(403, 'err.groupPermission');
    if (next.hidden && !canSeeRoom(actor, next, guild, g.rooms)) reject(403, 'err.manageRoom');
    if (input.name !== undefined) {
      const name = text(input.name, 24);
      if (!name) reject(400, 'err.roomName');
      if (nameTaken(g.rooms, room.parent, name, room.id)) reject(409, 'err.roomDuplicate');
      next.name = name;
    }
    if (input.description !== undefined) next.description = text(input.description, 80);
    const changes = [];
    // 单向监听其他频道(最多 3 个):本频道的人听得到来源频道的本频道讲话;须同时管理两边,只在转发模式下可设(清空不限)
    if (input.listenFrom !== undefined) {
      const sources = Array.isArray(input.listenFrom) ? [...new Set(input.listenFrom)] : null;
      if (!sources || sources.length > 3) reject(400, 'err.listenLimit', { max: listenMax });
      if (sources.length && !sfuBin) reject(409, 'err.listenNeedSfu');
      const sourceRooms = sources.map(id => g.rooms.find(item => item.id === id));
      if (sourceRooms.some(source => !canSetListenFrom(actor, room, source, g.settings.groups, g.rooms) || !canSeeRoom(actor, source, guild, g.rooms))) reject(403, 'err.listenDenied');
      next.listenFrom = sources.length ? sources : undefined;
      if (sources.join() !== (room.listenFrom || []).join()) changes.push(sources.length ? { code: 'log.listenFrom', params: { value: sourceRooms.map(source => source.name).join('、') } } : { code: 'log.listenClear' });
    }
    if (input.notice !== undefined) {
      next.notice = text(input.notice, 500);
      if (next.notice !== (room.notice || '')) {
        next.noticeAt = Date.now();
        changes.push({ code: next.notice ? 'log.noticeUpdate' : 'log.noticeClear' });
      }
    }
    if (next.mode !== room.mode) changes.push({ code: 'log.mode', params: { value: { code: modes[next.mode].name } } });
    if ((next.micTime || defaultMicTime) !== (room.micTime || defaultMicTime)) changes.push({ code: 'log.micTime', params: { value: next.micTime } });
    if (next.minRole !== room.minRole) changes.push({ code: 'log.minRole', params: { value: { code: next.minRole ? roles[next.minRole].name : 'log.allRoles' } } });
    if (groupsChanged) changes.push(next.allowedGroups ? { code: 'log.roomGroups', params: { value: groupNames(g, next.allowedGroups) } } : { code: 'log.roomGroupsClear' });
    if (Boolean(next.hidden) !== Boolean(room.hidden)) changes.push({ code: next.hidden ? 'log.roomHiddenOn' : 'log.roomHiddenOff' });
    if (next.name !== room.name) changes.push({ code: 'log.channelName', params: { value: next.name } });
    if ((next.description || '') !== (room.description || '')) changes.push({ code: 'log.description', params: { value: next.description } });
    const rooms = g.rooms.map(item => item.id === room.id ? next : item);
    // 日志按改前改后都算:改名前是隐藏频道的,频道日后被删也只给 OW 看
    const meta = logMeta({ ...g, rooms }, [room.id, ...(next.listenFrom || []), ...(room.listenFrom || [])], [...(next.allowedGroups || []), ...(room.allowedGroups || [])]);
    persistGuild(g, changes.length ? withLog({ ...g, rooms }, actor, 'log.editRoom', { name: next.name }, changes, {}, { ...meta, ...(room.hidden && { secret: true }) }) : { ...g, rooms });
    // 改了进入权限或隐藏:本频道与其下级频道里已无权留下的人移回接待频道
    const affected = new Set([room.id, ...(next.hidden || room.hidden ? roomDescendants(room.id, g.rooms).map(item => item.id) : [])]);
    if (next.minRole !== room.minRole || groupsChanged || Boolean(next.hidden) !== Boolean(room.hidden)) evictUnwelcome(g, [...presence].filter(([, spot]) => affected.has(spot.room)).map(([id]) => id));
  },
  '/api/queue': ({ input, actor, g }) => {
    const room = g.rooms.find(item => item.id === input.room);
    if (!room || !canSeeRoom(actor, room, guildView(g), g.rooms)) reject(404, 'err.roomMissing');
    if (room.mode !== 'queue') reject(409, 'err.notQueue');
    const queue = queueOf(room.id);
    const admin = canManageQueue(actor, room, g.settings.groups, g.rooms);
    const inRoom = id => presence.get(id)?.room === room.id;
    const wasHead = queue.list[0];
    const { action } = input;
    if (action !== 'leave') limitMember(queueAttempts, actor.id, 10_000, 30, 'err.typingRate');
    if (action === 'grab') {
      if (!inRoom(actor.id)) reject(409, 'err.joinChannel');
      if (!guestCanTalk(actor, roomView(room)) || isMutedIn(actor, room, g.rooms)) reject(403, 'err.takeMic');
      if (queue.noGrab && !admin) reject(403, 'err.queueClosed');
      if (!queue.list.includes(actor.id)) queue.list.push(actor.id);
    } else if (action === 'leave') {
      queue.list = queue.list.filter(id => id !== actor.id);
    } else {
      if (!admin) reject(403, 'err.manageQueue');
      const target = input.member;
      const index = queue.list.indexOf(target);
      if (action === 'add') {
        const subject = g.members.find(item => item.id === target);
        if (!subject || !inRoom(target)) reject(409, 'err.memberNotHere');
        if (index === -1) queue.list.push(target);
      } else if (action === 'remove') {
        if (index !== -1) queue.list.splice(index, 1);
      } else if (action === 'up' || action === 'down') {
        const to = index + (action === 'up' ? -1 : 1);
        if (index === -1 || to < 0 || to >= queue.list.length) reject(400, 'err.queueMove');
        [queue.list[index], queue.list[to]] = [queue.list[to], queue.list[index]];
      } else if (action === 'next') {
        queue.list.shift();
      } else if (action === 'clear') {
        queue.list = [];
      } else if (action === 'lock' || action === 'unlock') {
        if (queue.locked === (action === 'lock')) return;
        const left = queue.endsAt ? queue.endsAt - Date.now() : queue.remaining;
        queue.locked = action === 'lock';
        if (queue.list.length) startHead(room.id, left ?? undefined);
        return;
      } else if (action === 'grab-off' || action === 'grab-on') {
        queue.noGrab = action === 'grab-off';
        return;
      } else if (action === 'extend') {
        if (!queue.list.length) reject(409, 'err.queueEmpty');
        const left = (queue.endsAt ? queue.endsAt - Date.now() : queue.remaining) + 60_000;
        startHead(room.id, left);
        return;
      } else reject(400, 'err.queueAction');
    }
    if (queue.list[0] !== wasHead) startHead(room.id);
  },
  '/api/moderate': ({ input, actor, g }) => {
    const subject = g.members.find(item => item.id === input.member);
    // 只算对方在本社区里的语音位置;另按快照的隐私口径(与 /api/move-batch 同一套 canPeekRoom):本人看不到对方在哪个频道时一律当作不在语音,
    // 调动 / 移出语音与对方不在语音时同样回 409,免得借构造请求把人拉出密室,或从结果推出谁在看不到的频道里
    const here = subject && presence.get(subject.id)?.guildId === g.id ? presence.get(subject.id) : undefined;
    const mine = presence.get(actor.id);
    const viewer = { ...actor, room: mine?.guildId === g.id ? mine.room : null };
    const from = here && g.rooms.find(item => item.id === here.room);
    const active = from && canPeekRoom(viewer, from, guildView(g), g.rooms) ? here : undefined;
    const subjectRoom = active && from;
    const allowed = input.action === 'kick-guild' ? canKickGuild(actor, subject, g.settings.groups) : canModerate(actor, subject, subjectRoom, g.settings.groups, input.action, g.rooms);
    if (!subject || !allowed) reject(403, 'err.moderate');
    if (input.action === 'mute' || input.action === 'unmute') {
      const muted = input.action === 'mute';
      // 管辖对方所在频道的 CA / CA2 按频道禁言;其余(MA 及以上、凭「禁言」能力的成员)一律全社区禁言
      const global = !roles[actor.role].scoped || !manages(actor, subjectRoom, g.rooms);
      const channel = global ? '' : g.rooms.find(item => item.id === actor.scope).name;
      const next = global ? { ...subject, muted, ...(muted ? {} : { mutedIn: [] }) } : {
        ...subject,
        mutedIn: muted ? [...new Set([...(subject.mutedIn || []), actor.scope])] : (subject.mutedIn || []).filter(id => id !== actor.scope),
      };
      persistGuild(g, withLog({ ...g, members: g.members.map(item => item.id === subject.id ? next : item) }, actor, muted ? 'log.mute' : 'log.unmute', subject, channel, {}, logMeta(g, [global ? '' : actor.scope])));
      // 当场停麦按真实语音位置(含本人看不到的频道里的,禁言照样生效,回复与对方不在语音时相同)
      if (here) here.talking = null;
      const code = muted ? (global ? 'notice.muted' : 'notice.mutedRoom') : 'notice.unmuted';
      tell(subject.id, 'notice', notice(code, { name: actor.name, ...(muted && !global && { room: channel }) }));
    } else if (input.action === 'move') {
      const room = g.rooms.find(item => item.id === input.room);
      if (!room) reject(404, 'err.roomMissing');
      if (!canMoveTo(actor, subject, room, guildView(g), g.rooms) || !canSeeRoom(actor, room, guildView(g), g.rooms)) reject(403, 'err.moderate');
      if (!active) reject(409, 'err.notInVoice');
      if (active.room === room.id) reject(400, 'err.sameRoom');
      // 刚被移出目标频道、还在冷却期:只有该频道的管理者调人才解除;否则不能借「请到公开频道」绕过别人的移出
      const ban = roomBans.get(subject.id);
      if (ban?.room === room.id && ban.until > Date.now()) {
        if (!manages(actor, room, g.rooms)) reject(403, 'err.roomCooldown', { room: room.name, minutes: Math.ceil((ban.until - Date.now()) / 60_000) });
        roomBans.delete(subject.id);
      }
      persistGuild(g, withLog(g, actor, 'log.move', subject, `${subjectRoom.name} → ${room.name}`, {}, logMeta(g, [subjectRoom.id, room.id])));
      leaveRoom(subject.id, true);
      placeIn(subject.id, room);
      rememberRoom(g, subject, room);
      tell(subject.id, 'notice', notice('notice.moved', { name: actor.name, room: room.name }));
    } else if (input.action === 'kick-room') {
      if (!active) reject(409, 'err.notInVoice');
      persistGuild(g, withLog(g, actor, 'log.kickRoom', subject, subjectRoom.name, {}, logMeta(g, [subjectRoom.id])));
      roomBans.set(subject.id, { room: active.room, until: Date.now() + roomBanMs });
      recentVoice.delete(subject.id);
      leaveRoom(subject.id);
      tell(subject.id, 'notice', notice('notice.kickedRoom', { name: actor.name }));
    } else if (input.action === 'kick-guild') {
      // 删除账号即作废其所有会话;持有邀请码的人仍可重新加入
      // 只删本社区的成员关系,全局账号保留
      persistGuild(g, withLog({ ...g, members: g.members.filter(item => item.id !== subject.id) }, actor, 'log.kickGuild', subject, '', termParams(g.settings)));
      finishKick(g, subject, actor);
    } else reject(400, 'err.modAction');
  },
  // 批量调动(YY 式多选拖人、右键频道「移动本频道成员至…」):按名单 { members, room },或按来源频道 { fromRoom, room }(该频道里的人全部,含本人)。
  // 逐人与单人调动(/api/moderate 的 move)、本人进频道(/api/room)同一口径,不满足的跳过不报错;一个人也没移成且没有任何人有权调动时回 403。
  // 另按快照的隐私口径(privacyView 用的 canPeekRoom):只调动本人看得到在哪个频道的人,看不到的(隐藏频道里的、开了 peekMinRole 时别的频道里的)
  // 一律当作不在语音,免得借批量把人拉出密室,或从结果推出谁在看不到的频道里。频道记忆与汇总日志合并写一次库,只记 1 条日志、只推送一次
  '/api/move-batch': ({ res, input, actor, g }) => {
    const guild = guildView(g);
    // 看不到的隐藏频道按不存在处理(与 /api/room 一致),免得猜 id 探出密室
    const target = g.rooms.find(item => item.id === input.room);
    if (!target || !canSeeRoom(actor, target, guild, g.rooms)) reject(404, 'err.roomMissing');
    // canPeekRoom 的「自己所在的频道总看得到」按本人在本社区语音里的频道算
    const mine = presence.get(actor.id);
    const viewer = { ...actor, room: mine?.guildId === g.id ? mine.room : null };
    const source = input.fromRoom === undefined ? null : g.rooms.find(item => item.id === input.fromRoom);
    let list;
    if (input.fromRoom !== undefined) {
      if (!source || !canSeeRoom(actor, source, guild, g.rooms)) reject(404, 'err.roomMissing');
      if (source.id === target.id) reject(400, 'err.sameRoom');
      // 看不到来源频道里坐着谁:不取候选(与空频道同样结果,不泄露人数)
      list = canPeekRoom(viewer, source, guild, g.rooms) ? [...presence].filter(([, spot]) => spot.guildId === g.id && spot.room === source.id).map(([id]) => id) : [];
    } else {
      list = Array.isArray(input.members) ? [...new Set(input.members)] : [];
      if (!list.length || list.length > 500) reject(400, 'err.params');
    }
    const now = Date.now();
    const moved = [];
    let allowed = false;
    for (const id of list) {
      const subject = g.members.find(item => item.id === id);
      const spot = presence.get(id);
      const from = subject && spot?.guildId === g.id ? g.rooms.find(item => item.id === spot.room) : undefined;
      const active = from && canPeekRoom(viewer, from, guild, g.rooms) ? spot : undefined;
      const permitted = id === actor.id ? !actor.temp && canEnter(actor, target, guild, g.rooms)
        : Boolean(subject) && canModerate(actor, subject, active && from, g.settings.groups, 'move', g.rooms) && canMoveTo(actor, subject, target, guild, g.rooms);
      allowed ||= permitted;
      // 刚被移出目标频道、还在冷却期:本人一律不能进;调别人只有目标频道的管理者能解除(同单人调动)
      const ban = roomBans.get(id);
      const cooling = ban?.room === target.id && ban.until > now;
      if (!permitted || !active || active.room === target.id || (cooling && (id === actor.id || !manages(actor, target, g.rooms)))) continue;
      if (cooling) roomBans.delete(id);
      moved.push({ id, from: active.room });
    }
    const skipped = list.length - moved.length;
    if (!moved.length) {
      if (!allowed) reject(403, 'err.moderate');
      return reply(res, 200, { moved: 0, skipped });
    }
    for (const { id } of moved) {
      leaveRoom(id, true);
      placeIn(id, target);
      if (id !== actor.id) tell(id, 'notice', notice('notice.moved', { name: actor.name, room: target.name }));
    }
    // 频道记忆(同 rememberRoom):开着的挂机频道不记、临时访客不记
    const { afkEnabled, afkRoomId } = afkConfig(g);
    const remember = new Set(afkEnabled && afkRoomId === target.id ? [] : moved.map(item => item.id));
    const members = remember.size ? g.members.map(item => (remember.has(item.id) && !item.temp ? { ...item, lastRoomId: target.id } : item)) : g.members;
    const detail = source ? `${source.name} → ${target.name}` : target.name;
    persistGuild(g, withLog({ ...g, members }, actor, 'log.moveBatch', null, detail, { count: moved.length }, logMeta(g, [...moved.map(item => item.from), target.id])));
    notify();
    return reply(res, 200, { moved: moved.length, skipped });
  },
  '/api/voice/offer': async ({ req, res, input, actor, current }) => {
    if (!sfuBin) reject(404, 'err.action');
    if (!current) reject(409, 'err.joinVoice');
    if (typeof input.sdp !== 'string' || !input.sdp.startsWith('v=0')) reject(400, 'err.signal');
    limitMember(voiceOfferAttempts, actor.id, 60_000, 20, 'err.signalRate');
    const answer = await sfuOffer(actor.id, input.sdp, current.sfuLink);
    if (presence.get(actor.id) !== current) {
      if (!presence.has(actor.id)) sfuSend({ op: 'drop', peer: actor.id });
      reject(409, 'err.joinVoice');
    }
    if (answer?.op !== 'answer') reject(503, 'err.voiceServer');
    // 新连接从空槽位开始,按当前说话者重新分配
    voiceSlots.delete(actor.id);
    voiceRouteKeys.delete(actor.id);
    routeVoice();
    const ptime = sfuAdaptive ? voiceTiers[roomTierOf(current.guildId, current.room)].ptime : 20;
    return reply(res, 200, { session: answer.session, sdp: applyAnswerPtime(entryAnswer(req, answer.sdp), ptime), slots: voiceSlots.get(actor.id) || [] });
  },
  '/api/signal': ({ res, input, actor, current, g }) => {
    const peer = g.members.find(item => item.id === input.to);
    const other = peer && presence.get(peer.id);
    // 直连信令只在同一社区的语音之间转发
    if (!current || !other || actor.id === peer.id || other.guildId !== current.guildId || (current.room !== other.room && !canShoutMember(actor, g.settings.groups) && !canShoutMember(peer, g.settings.groups))) reject(403, 'err.signalTarget');
    const signal = input.signal;
    if (!signal || (!signal.candidate && !['offer', 'answer'].includes(signal.description?.type))) reject(400, 'err.signal');
    // 最多 11 个对端同时协商，为每路 offer/answer 和 ICE 候选留出突发余量。
    limitMember(signalAttempts, actor.id, 10_000, 256, 'err.signalRate');
    // 「他上线了」的状态广播合并 10 毫秒才发:后上线的人若是发起方,offer 可能先到,对端还没建连接就把它丢了。先把待发的状态发出去
    flushPendingNotify();
    tell(peer.id, 'signal', { from: actor.id, signal });
    return reply(res, 200, { ok: true });
  },
  // ===== 单服多社区:创建、加入、退出、解散、切换浏览(不要求是请求社区的成员,各自校验)=====
  '/api/guilds': ({ input, user, view }) => {
    // 默认只有站长能建;开启「普通用户可创建」后受每人上限约束(按自己是频道所有者的社区计)
    if (!canCreateGuild(user)) reject(403, 'err.createGuildDenied');
    const max = data.system.maxGuildsPerUser;
    if (!user.superAdmin && data.guilds.filter(item => item.ownerId === user.id).length >= max) reject(409, 'err.guildLimit', { max });
    const name = text(input.name, 28);
    if (!name) reject(400, 'err.guildName', termParams());
    const lang = input.lang === 'en' ? 'en' : 'zh-CN';
    const guild = { id: randomUUID(), number: uniqueGuildNumber(), name, intro: text(input.intro, 500), accent: /^#[0-9a-f]{6}$/i.test(input.accent || '') ? input.accent.toLowerCase() : '', lang, createdAt: Date.now(), ownerId: user.id, messageRetentionHours: 168 };
    if (input.term !== undefined) {
      if (typeof input.term !== 'string' || !/^[\p{Script=Han}A-Za-z0-9]{1,4}$/u.test(input.term.trim())) reject(400, 'err.term');
      guild.term = input.term.trim();
    }
    if (input.termEn !== undefined) {
      if (typeof input.termEn !== 'string' || !/^[A-Za-z0-9 ]{1,24}$/.test(input.termEn.trim())) reject(400, 'err.termEn');
      guild.termEn = input.termEn.trim();
    }
    // 初始频道按社区语言命名;频道 id 随机(默认社区保留 lobby 等原 id),免得不同社区的消息撞在同一个频道键上
    const ids = new Map(localizedInitialRooms(lang).map(room => [room.id, randomUUID()]));
    const rooms = localizedInitialRooms(lang).map((room, index) => ({ ...room, id: ids.get(room.id), ...(room.parent && { parent: ids.get(room.parent) }), guildId: guild.id, num: 1001 + index, mode: room.mode || 'free' }));
    guild.reception = ids.get('lobby');
    const { logs } = withLog({ logs: [] }, user, 'log.createGuild', { name });
    persist({ ...data, guilds: [...data.guilds, guild], rooms: [...data.rooms, ...rooms], logs: [...data.logs, { ...logs[0], guildId: guild.id }],
      memberships: [...data.memberships, newMembership(guild.id, user.id, 'owner')], users: data.users.map(item => item.id === user.id ? { ...item, lastGuildId: guild.id } : item) });
    view.guildId = guild.id;
  },
  '/api/guilds/join': ({ input, user, device, view }) => {
    // 凭邀请码加入(按邀请的默认身份);凭 8 位频道号加入须该社区开启 publicJoin(按游客加入)。
    // 两种失败都回同一个错误,不让人借此探测哪些频道号存在
    const code = text(input.code, 128);
    const entry = code ? findInvite(code) : null;
    const target = entry ? data.guilds.find(item => item.id === entry.guildId) : !code && data.guilds.find(item => item.number === Number(input.number) && item.publicJoin === true);
    if (!target) reject(403, 'err.guildJoinDenied');
    const g = guildData(target.id);
    view.guildId = g.id;
    if (!memberIn(g.id, user.id)) {
      // 按账号、昵称、当前设备与该账号用过的全部设备查本社区黑名单:同一账号改名换设备也进不来
      if (banned(g, user.name, device, user.id, user.devices, user.identities)) reject(403, 'err.banned', termParams(g.settings));
      if (g.members.filter(item => !item.temp).length >= memberMax) reject(409, 'err.memberLimit', termParams(g.settings));
      persist({ ...data, memberships: [...data.memberships, newMembership(g.id, user.id, entry ? entry.role || 'member' : 'guest')], invites: useInvite(data.invites, entry) });
    }
    persistUser(user.id, { lastGuildId: g.id });
  },
  '/api/guilds/leave': ({ input, user }) => {
    const g = guildData(text(input.guild, 64));
    const self = g && memberIn(g.id, user.id);
    if (!self) reject(403, 'err.notGuildMember');
    if (self.role === 'owner') reject(403, 'err.ownerCannotLeave');
    // 正在该社区语音里就先离开(语音、麦序、转发连接);该社区的禁入记录一并清掉
    recentVoice.delete(user.id);
    if (presence.get(user.id)?.guildId === g.id) leaveRoom(user.id);
    if (g.rooms.some(room => room.id === roomBans.get(user.id)?.room)) roomBans.delete(user.id);
    persistGuild(g, { ...g, members: g.members.filter(item => item.id !== user.id) });
    if (!guildIdsOf(user.id).length) clearClient(user.id);
  },
  '/api/guilds/delete': ({ input, user, actor }) => {
    const g = guildData(text(input.guild, 64));
    if (!g) reject(404, 'err.guildMissing');
    if (!user.superAdmin && memberIn(g.id, user.id)?.role !== 'owner') reject(403, 'err.deleteGuild');
    if (data.guilds.length <= 1) reject(400, 'err.lastGuild');
    const name = guildView(g).name;
    const roomIds = new Set(g.rooms.map(room => room.id));
    // 断开正在该社区语音里的人,清麦序与禁入记录
    for (const [id, spot] of [...presence]) {
      if (spot.guildId !== g.id) continue;
      leaveRoom(id);
    }
    for (const id of roomIds) {
      clearTimeout(queues.get(id)?.timer);
      queues.delete(id);
    }
    for (const [id, ban] of roomBans) if (roomIds.has(ban.room)) roomBans.delete(id);
    const others = data.guilds.filter(item => item.id !== g.id);
    const system = data.system.defaultGuildId === g.id ? { ...data.system, defaultGuildId: [...others].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0].id } : data.system;
    const keep = item => item.guildId !== g.id;
    persist({ ...data, system, guilds: others, rooms: data.rooms.filter(keep), bans: data.bans.filter(keep), invites: data.invites.filter(keep), logs: data.logs.filter(keep), alerts: data.alerts.filter(keep),
      memberships: data.memberships.filter(keep), messages: data.messages.filter(item => !roomIds.has(item.room)) }, next => {
      // 频道消息与其中的聊天图一起删;社区标志、头图、频道图没人再用就删;该社区的语音进出日志一并删
      store.dropRoomMessages(roomIds);
      store.dropGuildVoiceLogs(g.id);
      store.dropUnusedFiles(next, [g.settings.logo, g.settings.banner, ...g.rooms.map(room => room.image)]);
    });
    // 正在看该社区的连接在随后的推送里改看本人的其他社区(一个都不剩则断开)
    for (const member of g.members) {
      if (recentVoice.get(member.id)?.guildId === g.id) recentVoice.delete(member.id);
      if (!guildIdsOf(member.id).length) clearClient(member.id);
      else if (member.id !== actor.id) tell(member.id, 'notice', notice('notice.guildDeleted', { guild: name }));
    }
  },
  '/api/guilds/view': ({ input, user, view }) => {
    // 切换浏览的社区(不重连):只换看的内容,不动语音。单端顶号下每个账号只有一条实时连接,直接切它
    const id = text(input.guild, 64);
    if (!memberIn(id, user.id)) reject(403, 'err.notGuildMember');
    view.guildId = id;
    persistUser(user.id, { lastGuildId: id });
    for (const stream of streams.get(user.id) || []) openView(stream, user.id, id);
  },
  // 转让频道所有者:该社区的频道所有者或站长(站长可以不是该社区成员);原所有者降为总管理(不受 VP 人数上限约束),新所有者清掉管辖频道
  '/api/guilds/transfer': ({ res, input, user, g }) => {
    const target = guildData(text(input.guild, 64) || g?.id);
    if (!target) reject(404, 'err.guildMissing');
    if (!user.superAdmin && memberIn(target.id, user.id)?.role !== 'owner') reject(403, 'err.transferOwner');
    const subject = target.members.find(item => item.id === input.member);
    // 临时访客到期即被删除,不能接手社区
    if (!subject || subject.temp) reject(400, 'err.transferTarget');
    if (subject.role === 'owner') reject(400, 'err.alreadyOwner');
    const previous = target.members.filter(item => item.role === 'owner');
    const members = target.members.map(item => item.id === subject.id ? { ...item, role: 'owner', scope: undefined } : item.role === 'owner' ? { ...item, role: 'vp', scope: undefined } : item);
    persistGuild(target, withLog({ ...target, settings: { ...target.settings, ownerId: subject.id }, members }, { id: user.id, name: user.name }, 'log.transferOwner', subject));
    // 原所有者若正在该社区语音里:收回说话态,随后按新身份核对能否留在当前频道
    for (const item of previous) {
      const active = presence.get(item.id);
      if (active?.guildId === target.id) active.talking = null;
    }
    evictUnwelcome(target, previous.map(item => item.id));
    const name = guildView(target).name;
    tell(subject.id, 'notice', notice('notice.becameOwner', { guild: name, name: user.name }));
    for (const item of previous) if (item.id !== user.id) tell(item.id, 'notice', notice('notice.ownerTransferred', { guild: name, to: subject.name }));
    notify();
    return reply(res, 200, { ok: true, guildId: target.id, ownerId: subject.id, ownerName: subject.name });
  },
  // ===== 站长管理面板:只认全局账号的 superAdmin,不要求是请求社区的成员 =====
  '/api/admin/system': ({ res, input, user }) => {
    // 全服策略:只改请求里带了的项,逐项校验
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    const system = { ...data.system };
    if (input.allowUserCreateGuild !== undefined) {
      if (typeof input.allowUserCreateGuild !== 'boolean') reject(400, 'err.params');
      system.allowUserCreateGuild = input.allowUserCreateGuild;
    }
    if (input.maxGuildsPerUser !== undefined) {
      if (!Number.isInteger(input.maxGuildsPerUser) || input.maxGuildsPerUser < 1 || input.maxGuildsPerUser > 20) reject(400, 'err.params');
      system.maxGuildsPerUser = input.maxGuildsPerUser;
    }
    if (input.defaultGuildId !== undefined) {
      if (!data.guilds.some(guild => guild.id === input.defaultGuildId)) reject(400, 'err.params');
      system.defaultGuildId = input.defaultGuildId;
    }
    if (input.requireEmailVerify !== undefined) {
      if (typeof input.requireEmailVerify !== 'boolean') reject(400, 'err.params');
      if (input.requireEmailVerify && !currentSmtpInfo().configured) reject(400, 'err.smtpNotConfigured');
      system.requireEmailVerify = input.requireEmailVerify;
    }
    // 站点名称:裸域名访问登录页时展示,留空则显示社区名
    if (input.siteName !== undefined) {
      if (typeof input.siteName !== 'string') reject(400, 'err.params');
      system.siteName = text(input.siteName, 28);
    }
    // 泛子域名根域名:空串清掉面板配置、回落 BASE_DOMAIN
    if (input.baseDomain !== undefined) {
      if (typeof input.baseDomain !== 'string') reject(400, 'err.baseDomain');
      const domain = input.baseDomain.trim().toLowerCase();
      if (domain.length > 253 || (domain && !domainPattern.test(domain))) reject(400, 'err.baseDomain');
      system.baseDomain = domain;
    }
    if (input.allowGuildSlug !== undefined) {
      if (typeof input.allowGuildSlug !== 'boolean') reject(400, 'err.params');
      system.allowGuildSlug = input.allowGuildSlug;
    }
    persist({ ...data, system });
    // 在线的人随即收到新的 canCreateGuild、emailVerify、siteName、baseDomain 与 allowGuildSlug
    notify();
    return reply(res, 200, adminOverview(user));
  },
  // 站长给任意社区设置 / 清空专属域名前缀与独立门户、修改 8 位频道号(不要求是该社区成员;目标社区以请求体 guild 为准)
  '/api/admin/guild-domain': ({ res, input, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    const g = guildData(text(input.guild, 64));
    if (!g) reject(404, 'err.guildMissing');
    const { next, changes } = guildDomain(g.settings, input);
    // 8 位频道号只在这里改(不进 guildDomain:社区设置也调它,频道所有者不能自改频道号);口径与 uniqueGuildNumber 一致,全服唯一
    if (input.number !== undefined) {
      const raw = Number.isInteger(input.number) ? String(input.number) : typeof input.number === 'string' ? input.number.trim() : '';
      if (!/^[1-9]\d{7}$/.test(raw)) reject(400, 'err.guildNumberInvalid');
      const number = Number(raw);
      if (data.guilds.some(item => item.id !== g.id && item.number === number)) reject(409, 'err.guildNumberTaken');
      if (number !== g.settings.number) {
        next.number = number;
        changes.push({ code: 'log.guildNumber', params: { value: number } });
      }
    }
    if (changes.length) persistGuild(g, withLog({ ...g, settings: next }, { id: user.id, name: user.name }, 'log.guild', null, changes, termParams(next)));
    notify();
    return reply(res, 200, adminOverview(user));
  },
  // 发信热配置:保存后立即用于验证码与测试邮件;{ clear: true } 清掉面板配置回落环境变量(回落后没有可用发信就顺带关掉邮箱验证)
  '/api/admin/smtp': ({ res, input, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    const system = { ...data.system };
    if (input.clear === true) {
      system.smtp = null;
      if (system.requireEmailVerify === true && !smtpInfo(null).configured) system.requireEmailVerify = false;
    } else {
      // 密码留空不改(改端口、发件人时不用重填);clearPass 显式清空
      system.smtp = smtpConfig(input, data.system.smtp);
    }
    persist({ ...data, system });
    // 发信可用与否会改变 emailVerify
    notify();
    return reply(res, 200, adminOverview(user));
  },
  // 中继热配置:地址与密钥、强制中继开关;在线的人随推送收到新的 iceRelayOnly,下次建连 / 重连起用新凭据(已在语音里的不踢断)
  '/api/admin/turn': ({ res, input, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    const old = data.system.turn;
    let turn = null;
    if (input.clear !== true) {
      // 地址:逗号或换行分隔的字符串,或字符串数组;没传则沿用面板已存的
      const raw = input.urls === undefined ? old?.urls || [] : typeof input.urls === 'string' ? input.urls.split(/[,\n]/) : input.urls;
      if (!Array.isArray(raw) || raw.some(url => typeof url !== 'string')) reject(400, 'err.turnUrls');
      const urls = raw.map(url => url.trim()).filter(Boolean);
      if (urls.length > 8 || urls.some(url => url.length > 200 || !/^(?:turns?|stuns?):[^\s]+$/i.test(url))) reject(400, 'err.turnUrls');
      if (input.secret !== undefined && typeof input.secret !== 'string') reject(400, 'err.params');
      // 密钥留空不改;clearSecret 显式清空。地址与密钥都空时这一组回落环境变量
      const secret = input.clearSecret === true ? '' : input.secret || old?.secret || '';
      if (secret.length > 256) reject(400, 'err.params');
      if (input.relayOnly !== undefined && typeof input.relayOnly !== 'boolean') reject(400, 'err.params');
      turn = { urls, secret, relayOnly: input.relayOnly ?? old?.relayOnly ?? null };
    }
    persist({ ...data, system: { ...data.system, turn } });
    notify();
    return reply(res, 200, adminOverview(user));
  },
  // 立即在线备份:与定时备份同一目录、同一份数滚动保留;只回文件名,不回服务器路径
  // 导出在工作线程里跑,期间照常响应其他请求;已有备份(含定时的、下载快照)在跑时回 409
  '/api/admin/backup-now': async ({ res, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    limitMember(backupAttempts, user.id, 60_000, 2, 'err.attempts');
    let result;
    try {
      result = await runBackupNow();
    } catch (error) {
      if (error.busy) reject(409, 'err.backupBusy');
      if (error.code === 'ENOSPC') reject(507, 'err.backupSpace');
      console.error('立即备份失败', error.message);
      reject(500, 'err.backupFailed');
    }
    return reply(res, 200, { ok: true, file: basename(result.file), size: result.size, at: result.at, backup: { ...backupStatus } });
  },
  // 语音 UDP 连通性自测(与开服向导共用同一个探针)
  '/api/admin/voice-probe': ({ req, res, input, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    return voiceProbe(req, res, input, `admin:${user.id}`);
  },
  '/api/admin/smtp-test': async ({ res, input, user }) => {
    if (!user.superAdmin) reject(403, 'err.superAdminOnly');
    if (!currentSmtpInfo().configured) reject(400, 'err.smtpNotConfigured');
    const to = validEmail(input.to);
    limitMember(smtpTestAttempts, user.id, 60_000, 3, 'err.attempts');
    const lang = input.lang === 'en' ? 'en' : 'zh-CN';
    const product = t(lang, 'product.name');
    try {
      await sendSystemMail({ to, subject: t(lang, 'mail.testSubject', { product }), text: t(lang, 'mail.testText', { product }) });
    } catch (error) {
      console.warn('测试邮件发送失败', error.message);
      reject(502, 'err.emailSendFailed');
    }
    return reply(res, 200, { ok: true });
  },
};

// ===== 挂机自动移动:定时扫描语音里的人,超时没开口的移入社区设的挂机频道 =====
// 不移:正在说话的、已在挂机频道的、当前频道麦序首位、临时访客(锁定在绑定频道)、进不去挂机频道的
// AFK_TICK_MS(扫描间隔)与 AFK_MINUTE_MS(一分钟按多少毫秒算)仅测试用
const afkMinuteMs = Number(process.env.AFK_MINUTE_MS) || 60_000;
function moveAfk() {
  const now = Date.now();
  let moved = false;
  for (const [id, spot] of presence) {
    const g = guildData(spot.guildId);
    const { afkEnabled, afkRoomId, afkMinutes } = guildView(g);
    const afk = afkEnabled && g.rooms.find(room => room.id === afkRoomId);
    if (!afk || spot.room === afk.id || spot.talking || queues.get(spot.room)?.list[0] === id || now - spot.lastActiveAt < afkMinutes * afkMinuteMs) continue;
    const member = g.members.find(item => item.id === id);
    if (member.temp || !canEnter(member, afk, guildView(g), g.rooms)) continue;
    leaveRoom(id, true);
    placeIn(id, afk);
    tell(id, 'notice', notice('notice.movedAfk', { room: afk.name }));
    moved = true;
  }
  if (moved) notify();
}
setInterval(guarded('挂机自动移动', moveAfk), Number(process.env.AFK_TICK_MS) || 30_000).unref();

// 站长面板的全服概览:统计、全服策略(含环境变量是否强制开启)、发信与中继配置(不含密码与密钥)、转发服务与备份状态、最近运行错误(已抹掉路径)、全部社区(含站长没加入的)
function adminOverview(user) {
  const voice = new Map();
  for (const spot of presence.values()) voice.set(spot.guildId, (voice.get(spot.guildId) || 0) + 1);
  return {
    server: serverBuildInfo(),
    stats: { guilds: data.guilds.length, users: data.users.length, online: streams.size, inVoice: presence.size },
    system: { defaultGuildId: defaultGuildId(), siteName: data.system.siteName || '', allowUserCreateGuild: data.system.allowUserCreateGuild === true, envAllowUserCreateGuild: process.env.ALLOW_USER_CREATE_GUILD === '1',
      maxGuildsPerUser: data.system.maxGuildsPerUser, requireEmailVerify: data.system.requireEmailVerify === true, envRequireEmailVerify: process.env.SMTP_REQUIRE_VERIFY === '1',
      baseDomain: baseDomain(), envBaseDomain, panelBaseDomain: data.system.baseDomain || '', allowGuildSlug: data.system.allowGuildSlug === true },
    smtp: currentSmtpInfo(),
    turn: turnInfo(),
    sfu: { ...sfuStatus(), mode: sfuBin ? 'sfu' : 'mesh', slots: sfuBin ? sfuSlots : 0, localOnly: sfuLocalOnly },
    backup: { ...backupStatus },
    errors: recentErrors.slice(-30).reverse(),
    guilds: data.guilds.map(guild => {
      const g = guildData(guild.id);
      const view = guildView(g);
      return { id: g.id, number: view.number, name: view.name, accent: view.accent, logo: view.logo, ownerName: userById(guild.ownerId)?.name || '',
        memberCount: g.members.length, onlineCount: g.members.filter(member => streams.has(member.id)).length, voiceCount: voice.get(g.id) || 0,
        publicJoin: view.publicJoin, slug: view.slug, standalone: view.standalone, createdAt: guild.createdAt ?? null, isMember: isMemberOf(g.id, user.id) };
    }),
  };
}

// 请求体解析前分发的接口(键为「方法 路径」)
export const early = {
  'GET /api/admin/overview': ({ res, member }) => {
    if (!member) reject(401, 'err.join', termParams());
    if (!member.superAdmin) reject(403, 'err.superAdminOnly');
    return reply(res, 200, adminOverview(member));
  },
  // 站长移交紫马用的成员清单:只给昵称、用户名与身份(不含邮箱、设备、密码哈希、会话);所有者在前,其余按身份从高到低、再按昵称
  'GET /api/admin/guild-members': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    if (!member.superAdmin) reject(403, 'err.superAdminOnly');
    const g = guildData(text(searchParams.get('guild') || '', 64));
    if (!g) reject(404, 'err.guildMissing');
    const members = g.members.filter(item => !item.temp).map(item => ({ id: item.id, name: item.name, username: item.username, role: item.role }))
      .sort((a, b) => rank(a.role) - rank(b.role) || a.name.localeCompare(b.name));
    return reply(res, 200, { guildId: g.id, guildName: guildView(g).name, ownerId: g.settings.ownerId || null, members });
  },
  // 下载数据库快照:VACUUM INTO(工作线程)导出到系统临时目录的一次性文件,流式发出;读完、出错或客户端中断都会关掉读流并删掉临时文件。
  // 已有备份在跑时回 409
  'GET /api/admin/backup-download': async ({ res, member }) => {
    if (!member) reject(401, 'err.join', termParams());
    if (!member.superAdmin) reject(403, 'err.superAdminOnly');
    limitMember(downloadAttempts, member.id, 60_000, 3, 'err.attempts');
    const file = join(tmpdir(), `rallyvox-snap-${Date.now()}-${randomBytes(4).toString('hex')}.db`);
    try {
      await vacuumAsync(store.path, file);
    } catch (error) {
      if (error.busy) reject(409, 'err.backupBusy');
      if (error.code === 'ENOSPC') reject(507, 'err.backupSpace');
      throw error;
    }
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="rallyvox-${stamp}.db"`, 'Cache-Control': 'no-store', 'Content-Length': statSync(file).size });
    const stream = createReadStream(file);
    // 读流关闭(文件句柄已释放)后再删:Windows 上句柄没关时删不掉
    stream.on('close', () => unlink(file, () => {}));
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  },
  // 发现公开社区:只列开启了「凭频道号加入」(publicJoin)的社区,私密社区哪怕精确搜频道号也不出现。
  // q 为空列默认列表;去掉首尾空白与开头的 # 后,纯数字按频道号前缀(也匹配名称),其余按名称包含;按人数多到少、创建早到晚,最多 20 条
  'GET /api/guilds/public': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    limitMember(publicSearches, member.id, 60_000, 30, 'err.attempts');
    const q = text(searchParams.get('q') || '', 40).replace(/^#/, '').trim().toLowerCase();
    const digits = /^\d+$/.test(q.replace(/\s/g, '')) ? q.replace(/\s/g, '') : '';
    const mine = new Set(guildIdsOf(member.id));
    const guilds = data.guilds.filter(guild => guild.publicJoin === true).map(guild => {
      const g = guildData(guild.id);
      const view = guildView(g);
      return { id: g.id, number: view.number, name: view.name, intro: view.intro, accent: view.accent, logo: view.logo, memberCount: g.members.length, joined: mine.has(g.id), createdAt: guild.createdAt || 0 };
    }).filter(item => !q || item.name.toLowerCase().includes(q) || (digits && String(item.number).startsWith(digits)))
      .sort((a, b) => b.memberCount - a.memberCount || a.createdAt - b.createdAt).slice(0, 20)
      .map(({ createdAt, ...item }) => item);
    return reply(res, 200, { guilds });
  },
};
