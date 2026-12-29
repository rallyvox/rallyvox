import { t } from './i18n.js';

// 身份参照 YY 马甲体系,按权限从高到低排列
export const roles = {
  owner: { name: 'role.owner', short: 'role.owner.short', color: '#b07cff' },
  vp: { name: 'role.vp', short: 'role.vp.short', color: '#ff9a4d' },
  ma: { name: 'role.ma', short: 'role.ma.short', color: '#f5c518' },
  ca: { name: 'role.ca', short: 'role.ca.short', color: '#ff5c5c', scoped: true },
  ca2: { name: 'role.ca2', short: 'role.ca2.short', color: '#ff7eb6', scoped: true },
  member: { name: 'role.member', short: 'role.member', color: '#5aa2ff' },
  vip: { name: 'role.vip', short: 'role.vip', color: '#3cc46e' },
  guest: { name: 'role.guest', short: 'role.guest', color: '#aab4be' },
};
export const rank = role => Object.keys(roles).indexOf(role);
// OW / VP / MA 管理全部频道
export const isGlobal = role => rank(role) >= 0 && rank(role) <= rank('ma');

export const modes = {
  free: { name: 'mode.free', hint: 'mode.free.hint' },
  chair: { name: 'mode.chair', hint: 'mode.chair.hint' },
  queue: { name: 'mode.queue', hint: 'mode.queue.hint' },
};
export const defaultMicTime = 300;

// 顶级为子频道,parent 指向上级即二级子频道
const roomDefaults = [
  { id: 'lobby', mode: 'free' },
  { id: 'command', mode: 'chair', minRole: 'ca' },
  { id: 'teams', mode: 'free' },
  { id: 'team-a', parent: 'teams', mode: 'free' },
  { id: 'team-b', parent: 'teams', mode: 'free' },
];

export const localizedInitialRooms = lang => roomDefaults.map(room => ({
  ...room, name: t(lang, `room.${room.id}`), description: t(lang, `room.${room.id}.description`),
}));
export const initialRooms = localizedInitialRooms('zh-CN');

// 社区专属入口与频道直达链接由网页分享和服务端作战通知共用。
export function guildEntryUrl(origin, slug, domain) {
  if (!slug) return '';
  if (!domain) return `${origin}/g/${slug}`;
  const url = new URL(origin);
  url.hostname = `${slug}.${domain}`;
  return url.origin;
}

export function channelLink(origin, id, slug, domain, roomNum, invite = '') {
  const url = new URL(guildEntryUrl(origin, slug, domain) || origin);
  if (!slug) url.searchParams.set('guild', id);
  url.hash = `${invite ? `invite=${encodeURIComponent(invite)}&` : ''}c=${roomNum}`;
  return url.href;
}

// ===== 频道层级:最多 3 层(深度 0 顶级、1 二级、2 三级);rooms 为该社区的全部频道 =====
export const maxRoomDepth = 2;
// 祖先链 [上级, 上上级],seen 防环
export function roomAncestors(room, rooms = []) {
  const list = [];
  const seen = new Set([room.id]);
  for (let parent = rooms.find(item => item.id === room.parent); parent && !seen.has(parent.id); parent = rooms.find(item => item.id === parent.parent)) {
    seen.add(parent.id);
    list.push(parent);
  }
  return list;
}
export const roomDepth = (room, rooms = []) => roomAncestors(room, rooms).length;
// 全部子孙频道(二级 + 三级)
export function roomDescendants(roomId, rooms = []) {
  const list = [];
  const seen = new Set([roomId]);
  for (let index = -1; index < list.length; index++) {
    const id = index < 0 ? roomId : list[index].id;
    for (const kid of rooms) if (kid.parent === id && !seen.has(kid.id)) {
      seen.add(kid.id);
      list.push(kid);
    }
  }
  return list;
}
export const isAncestorOf = (ancestorId, room, rooms = []) => roomAncestors(room, rooms).some(item => item.id === ancestorId);
// 子树高度:叶子 0、带一层子 1、带两层子 2
export const subtreeHeight = (roomId, rooms = []) => Math.max(0, ...roomDescendants(roomId, rooms).map(kid => roomAncestors(kid, rooms).findIndex(item => item.id === roomId) + 1));
// 频道挪到新上级(null 为顶级)是否合法:不能挪到自己或自己的子孙下,挪完整棵子树不超过 3 层
export function canPlaceRoom(room, parent, rooms = []) {
  if (parent && (parent.id === room.id || isAncestorOf(room.id, parent, rooms))) return false;
  return (parent ? roomDepth(parent, rooms) : -1) + 1 + subtreeHeight(room.id, rooms) <= maxRoomDepth;
}
// 本身是接待频道或其任一祖先(不可删除、不可隐藏)
export const holdsReception = (room, reception, rooms = []) => Boolean(room && reception && (room.id === reception.id || isAncestorOf(room.id, reception, rooms)));
// 自己或任一祖先是隐藏频道
export const underHidden = (room, rooms = []) => Boolean(room.hidden || roomAncestors(room, rooms).some(item => item.hidden));
// 管辖频道的层级:CA 绑顶级频道,CA2 绑二级频道
export const scopeFits = (role, room, rooms = []) => Boolean(room) && roomDepth(room, rooms) === (role === 'ca' ? 0 : 1);
// 同级不重名:同一上级(顶级之间也算同级)下不分大小写不能重名,不同上级下允许;selfId 为改名 / 移动的频道自己
export const nameTaken = (rooms, parentId, name, selfId) => rooms.some(item => item.id !== selfId && (item.parent || null) === (parentId || null) && item.name.toLowerCase() === name.toLowerCase());
// 同级排序:按 order,没设的按原数组顺序
export const sortRooms = list => list.map((room, index) => [room, room.order ?? index]).sort((a, b) => a[1] - b[1]).map(([room]) => room);

// 是否管理某频道:CA 管其顶级频道及下属二级、三级频道,CA2 管自己的二级频道及其下属三级频道
export function manages(member, room, rooms = []) {
  if (!member || !room) return false;
  if (isGlobal(member.role)) return true;
  if (member.role === 'ca') return room.id === member.scope || room.parent === member.scope || isAncestorOf(member.scope, room, rooms);
  if (member.role === 'ca2') return room.id === member.scope || room.parent === member.scope;
  return false;
}

// 可授予的身份;VP 不能任命 MA,CA 只能发 CA2 及以下,CA2 不能发马甲
export function assignable(actor, subject) {
  if (rank(actor) >= rank(subject) && actor !== 'owner') return [];
  if (actor === 'owner') return subject === 'owner' ? [] : ['vp', 'ma', 'ca', 'ca2', 'member', 'vip', 'guest'];
  if (actor === 'vp') return ['ca', 'ca2', 'member', 'vip', 'guest'];
  if (actor === 'ma') return ['ca', 'ca2', 'member', 'vip', 'guest'];
  if (actor === 'ca') return ['ca2', 'member', 'vip', 'guest'];
  return [];
}

// CA 更换普通成员的身份看所在频道,更换 CA/CA2 的身份看对方管辖频道
export function canChangeRole(actor, subject, subjectRoom, scopeRoom, rooms = []) {
  if (!assignable(actor.role, subject.role).length) return false;
  if (isGlobal(actor.role)) return true;
  return roles[subject.role].scoped ? manages(actor, scopeRoom, rooms) : manages(actor, subjectRoom, rooms);
}

// 接待频道及其任一祖先不可删除(isDefault);删除二级 / 三级频道需要管理它的上级(CA 删所管顶级及其子孙,CA2 删自己二级下的三级);
// 持「管理频道」能力的可删(服务端另校验整棵子树都看得到)
export function canDeleteRoom(actor, room, parentRoom, isDefault, groups = [], rooms = []) {
  if (!room || isDefault) return false;
  if (hasPerm(actor, 'manageRooms', groups)) return true;
  return room.parent ? manages(actor, parentRoom, rooms) : isGlobal(actor.role) || (actor.role === 'ca' && actor.scope === room.id);
}

// 禁言(mute / unmute)、调频道与移出频道(move / kick-room):对方权力须低于自己(canOutrank);
// 全局管理与管辖对方所在频道的 CA / CA2 照旧,另放行持对应能力的成员。不传 action 时任一能力即可(界面判断能否打开管理菜单用)
const moderatePerms = { mute: 'muteMembers', unmute: 'muteMembers', move: 'moveMembers', 'kick-room': 'moveMembers' };
export const canModerate = (actor, subject, subjectRoom, groups = [], action, rooms = []) => canOutrank(actor, subject, groups)
  && (isGlobal(actor.role) || manages(actor, subjectRoom, rooms) || (action ? hasPerm(actor, moderatePerms[action], groups) : hasPerm(actor, 'muteMembers', groups) || hasPerm(actor, 'moveMembers', groups)));
// 调频道的目的地(在 canModerate 之外另加的条件):自己管理的频道;或者对方本来就进得去的频道——
// 子频道管理员可以把自己频道里的人请到大厅、分队频道这类公开频道,但不能塞进对方进不去、自己也不管的频道
export const canMoveTo = (actor, subject, room, guild, rooms) => Boolean(actor && subject && room && (subject.temp ? room.id === subject.temp.roomId : manages(actor, room, rooms) || canEnter(subject, room, guild, rooms)));
// 踢出社区、拉黑:MA 及以上或持「移出社区与拉黑」能力,且对方权力低于自己
export const canKickGuild = (actor, subject, groups = []) => canOutrank(actor, subject, groups) && hasPerm(actor, 'kickMembers', groups);
// 定向喊话、全公会广播(按身份;持「跨频道喊话」能力的成员用 canShoutMember)
export const canShout = role => isGlobal(role);
export const canShoutMember = (member, groups = []) => hasPerm(member, 'shout', groups);

// ===== 横向频道权限组(与马甲阶梯正交):g.settings.groups 定义组,成员关系 groups 记所属组,频道 allowedGroups 限定准入 =====
export const maxGroups = 100;
// 成员是否持有频道 allowedGroups 里的任一组
export const inGroups = (member, room) => Boolean(room.allowedGroups?.some(id => member.groups?.includes(id)));
// 达到频道最低身份(没设则不限)
const meetsRole = (member, room) => !room.minRole || rank(member.role) <= rank(room.minRole);
// 频道的三条独立规则,每条都是「最低身份 + 权限组(持有其一)」:进入 minRole / allowedGroups;
// 可见 seeMinRole / seeGroups(只对隐藏频道生效,可以看得见、进不去);看人数 peekMinRole / peekGroups(覆盖社区级 peekMinRole)
// 设了的条件都要满足(与进入规则一致);两项都没设时人人满足,规则是否启用用 hasSeeRule / hasPeekRule 判断
export const passesRule = (member, minRole, groups) => Boolean(member) && (!minRole || rank(member.role) <= rank(minRole)) && (!groups?.length || groups.some(id => member.groups?.includes(id)));
export const hasSeeRule = room => Boolean(room.seeMinRole || room.seeGroups?.length);
export const hasPeekRule = room => Boolean(room.peekMinRole || room.peekGroups?.length);
// 频道三条规则引用到的全部权限组
export const ruleGroups = room => [...(room.allowedGroups || []), ...(room.seeGroups || []), ...(room.peekGroups || [])];
// 密室组:被任一隐藏频道的规则(进入 / 可见 / 看人数)引用
export const isSecretGroup = (groupId, rooms) => rooms.some(room => room.hidden && ruleGroups(room).includes(groupId));
// 增删改权限组定义:OW / VP(站长另由服务端放行)
export const canManageGroups = member => Boolean(member) && rank(member.role) >= 0 && rank(member.role) <= rank('vp');
// 给成员分配 / 撤销某个组:OW 任意;VP 普通组与自己已持有的密室组;MA 只能动普通组(站长另由服务端放行);
// 持「分配身份组」能力的其他成员只能动非私密、权重严格低于自己最高组、且所含能力自己全都有的组(防自提权)
export function canAssignGroup(actor, groupId, rooms, groups = []) {
  if (actor?.role === 'owner') return true;
  const secret = isSecretGroup(groupId, rooms);
  if (actor?.role === 'vp') return !secret || Boolean(actor.groups?.includes(groupId));
  if (actor?.role === 'ma') return !secret;
  const group = groups.find(item => item.id === groupId);
  return Boolean(group) && !secret && hasPerm(actor, 'assignGroups', groups) && (group.priority || 0) < maxGroupPriority(actor, groups)
    && (group.permissions || []).every(perm => hasPerm(actor, perm, groups));
}

// ===== 自定义身份组:组可另设颜色 color、成员列表徽章 showBadge、管理权重 priority(0–99)与原子能力 permissions(缺省即旧的纯准入组)=====
export const groupPermissions = ['prioritySpeak', 'shout', 'moveMembers', 'muteMembers', 'publishAlerts', 'manageInvites', 'kickMembers', 'manageRooms', 'viewAudit', 'assignGroups', 'record'];
// 成员所属组的定义(按社区定义顺序);临时访客与游客的组不生效任何能力
export const memberGroups = (member, groups = []) => (!member || member.temp || member.role === 'guest' ? [] : groups.filter(group => member.groups?.includes(group.id)));
// 是否有某项能力:OW / VP / MA 全有;CA / CA2 / 会员 / 嘉宾看所属组;游客与临时访客一律没有
export const hasPerm = (member, perm, groups = []) => Boolean(member && !member.temp && (isGlobal(member.role) || memberGroups(member, groups).some(group => group.permissions?.includes(perm))));
export const maxGroupPriority = (member, groups = []) => Math.max(0, ...memberGroups(member, groups).map(group => group.priority || 0));
// 权力比较(防越权核心):基础身份高者胜、低者永远不能反过来管;同一基础身份时 OW / VP / MA 互不能管,其余比所属组的最高权重(严格大于)
export function canOutrank(actor, subject, groups = []) {
  if (!actor || !subject || actor.id === subject.id) return false;
  if (rank(actor.role) !== rank(subject.role)) return rank(actor.role) < rank(subject.role);
  return !isGlobal(actor.role) && maxGroupPriority(actor, groups) > maxGroupPriority(subject, groups);
}
// 作战通知:MA 及以上、CA / CA2(管辖频道)或持「发布作战通知」能力
export const canPublishAlerts = (member, groups = []) => Boolean(member && !member.temp && (['ca', 'ca2'].includes(member.role) || hasPerm(member, 'publishAlerts', groups)));
export const canManageInvites = (member, groups = []) => hasPerm(member, 'manageInvites', groups);
export const canBanMembers = (member, groups = []) => hasPerm(member, 'kickMembers', groups);
export const canViewAudit = (member, groups = []) => hasPerm(member, 'viewAudit', groups);
export const canManageRoom = (member, room, groups = [], rooms = []) => Boolean(room) && (manages(member, room, rooms) || hasPerm(member, 'manageRooms', groups));
export const canManageQueue = (member, room, groups = [], rooms = []) => Boolean(room) && (manages(member, room, rooms) || hasPerm(member, 'muteMembers', groups));
export const canAssignAnyGroup = (member, groups = []) => hasPerm(member, 'assignGroups', groups);
// 成员列表徽章:所属组里开了徽章、权重最高的 1 个(同权重取定义靠前的)
export const badgeGroupOf = (member, groups = []) => memberGroups(member, groups).filter(group => group.showBadge).reduce((best, group) => (!best || (group.priority || 0) > (best.priority || 0) ? group : best), null);

// 临时访客(成员关系带 temp):硬隔离在链接绑定的单一频道,不含上级与其他二级频道
export const isTemp = member => Boolean(member?.temp);
// 进频道的身份规则:管理者不受限,否则看频道最低身份;设了权限组的频道须同时达到最低身份并持有其中一组
function enterRule(member, room, guild, rooms) {
  if (member.temp) return room.id === member.temp.roomId;
  if (guild?.guestsReceptionOnly && member.role === 'guest' && room.id !== guild.reception) return false;
  return manages(member, room, rooms) || passesRule(member, room.minRole, room.allowedGroups);
}
// 进频道校验:隐藏频道(或其上级是隐藏频道)须先看得到;rooms 是该社区的全部频道,不传时只看频道本身的隐藏标记
export const canEnter = (member, room, guild, rooms) => canSeeRoom(member, room, guild, rooms) && enterRule(member, room, guild, rooms);

// ===== 防间谍:隐藏频道、人数与其他频道成员的可见范围 =====
// 社区 countMinRole / peekMinRole 与可选门槛档位(空串表示不限)
export const visibilityRoles = ['owner', 'vp', 'ma', 'ca', 'member'];
// 能否看到某频道:上级频道看不到,下级频道(二级、三级逐层递归)一并看不到;隐藏频道对无权进入者整个不可见。
// owner / vp 级隐藏频道严格按身份,不走管理者后门(MA 管全部频道也看不到 VP 密室)
export function canSeeRoom(member, room, guild, rooms) {
  if (member?.temp) return room.id === member.temp.roomId;
  const parent = room.parent && rooms?.find(item => item.id === room.parent);
  if (parent && !canSeeRoom(member, parent, guild, rooms)) return false;
  if (!room.hidden) return true;
  // 设了可见规则:只按它判断(与进入规则无关),OW 兜底、管理者不走后门
  if (hasSeeRule(room)) return Boolean(member) && (member.role === 'owner' || passesRule(member, room.seeMinRole, room.seeGroups));
  // 按组隐藏的密室:只有 OW 兜底,其余(含 VP / MA)须持有其中一组并达到最低身份
  if (room.allowedGroups?.length) return Boolean(member) && (member.role === 'owner' || (meetsRole(member, room) && inGroups(member, room)));
  if (room.minRole === 'owner' || room.minRole === 'vp') return Boolean(member) && rank(member.role) <= rank(room.minRole);
  return Boolean(member) && enterRule(member, room, guild, rooms);
}
// 频道人数(频道树、舞台、手机顶栏):没设 countMinRole 时人人可见
export const canSeeCounts = (member, guild) => !guild?.countMinRole || Boolean(member && rank(member.role) <= rank(guild.countMinRole));
// 成员总数与各分组人数:没设 countMinRole 时沿用 MA 及以上可见
export const canSeeTotal = (member, guild) => (guild?.countMinRole ? canSeeCounts(member, guild) : isGlobal(member?.role));
// 能否看到某频道里有哪些人在语音:须看得到该频道;自己所在的频道总能看;频道设了看人数规则时只按它(OW 兜底、管理者不走后门);
// 否则管理者看得到自己管辖的非隐藏频道(peekMinRole 为 owner / vp 时 MA 不走这条后门),其余按 peekMinRole,没设则不限
export function canPeekRoom(member, room, guild, rooms) {
  if (!canSeeRoom(member, room, guild, rooms)) return false;
  if (member.room === room.id) return true;
  if (hasPeekRule(room)) return member.role === 'owner' || passesRule(member, room.peekMinRole, room.peekGroups);
  const strict = guild?.peekMinRole === 'owner' || guild?.peekMinRole === 'vp';
  if (manages(member, room, rooms) && !room.hidden && !(strict && isGlobal(member.role))) return true;
  return !guild?.peekMinRole || rank(member.role) <= rank(guild.peekMinRole);
}

// 频道禁言对其下级频道同样生效(本身、直属上级或任一祖先在 mutedIn 里)
export const isMutedIn = (member, room, rooms = []) => Boolean(member.muted || (room && member.mutedIn?.some(id => id === room.id || id === room.parent || isAncestorOf(id, room, rooms))));

// 游客(白马甲)只能在接待频道发言,其他频道只能听;room.guestTalk 由服务端在下发频道时按接待频道标出(core.mjs 的 roomView)
// 临时访客不走游客规则,按链接的 allowTalk(仅收听的链接一律不能开麦)
export const guestCanTalk = (member, room) => (member?.temp ? Boolean(member.temp.allowTalk) : member?.role !== 'guest' || Boolean(room?.guestTalk));

// 当前频道能否发言:被禁言者不能;游客只在接待频道能;主席模式仅管理者;麦序模式管理者或未控麦时的首位麦序
export function canSpeakIn(member, room, rooms = []) {
  if (!member || !room || !guestCanTalk(member, room) || isMutedIn(member, room, rooms)) return false;
  if (manages(member, room, rooms)) return true;
  if (room.mode === 'chair') return false;
  if (room.mode === 'queue') return room.queue?.list[0] === member.id && !room.queue.locked;
  return true;
}

// talking 的取值:'current' 本频道、'all' 全员广播、<频道 id> 定向喊话、'branch:<顶级频道 id>' 分层喊话(该频道及其全部二级、三级频道)、
// 'group:<身份组 id>' 组内喊话(持有该组、在语音里的人,不论在哪个频道;listener 须带 groups)
// 在本频道说话另有两条单向监听(只认一跳,不链式传递):收听者所在频道监听着说话者的频道(room.listenFrom),或收听者本人正在旁听它(listening)
export function canHear(speaker, listener, rooms) {
  if (!speaker?.room || !listener?.room || !speaker.talking || speaker.id === listener.id) return false;
  if (speaker.talking === 'current') {
    return speaker.room === listener.room || Boolean(rooms?.find(room => room.id === listener.room)?.listenFrom?.includes(speaker.room)) || Boolean(listener.listening?.includes(speaker.room));
  }
  if (speaker.talking.startsWith('branch:')) {
    const branch = speaker.talking.slice(7);
    const room = rooms?.find(item => item.id === listener.room);
    return listener.room === branch || Boolean(room && isAncestorOf(branch, room, rooms));
  }
  if (speaker.talking.startsWith('group:')) return Boolean(listener.groups?.includes(speaker.talking.slice(6)));
  return speaker.talking === 'all' || speaker.talking === listener.room;
}

// 喊话权限:全员广播与单频道喊话限 MA 及以上或持「跨频道喊话」能力;分层喊话的目标须是顶级频道,另允许管辖它的 CA(联队指挥向下属全部分队喊话);
// 组内喊话须持「跨频道喊话」能力且该组存在。目标频道 / 组须看得到由服务端另行校验
export function canShoutTo(member, target, rooms, groups = []) {
  if (!member || typeof target !== 'string') return false;
  const shout = hasPerm(member, 'shout', groups);
  if (target.startsWith('group:')) return shout && groups.some(item => item.id === target.slice(6));
  if (!target.startsWith('branch:')) return shout;
  const room = rooms.find(item => item.id === target.slice(7));
  return Boolean(room && !room.parent && (shout || (member.role === 'ca' && member.scope === room.id)));
}

// 频道级单向监听(目标频道的人听得到来源频道的本频道讲话,反过来听不到):须同时管理两个频道(或持「管理频道」能力)
export const canSetListenFrom = (actor, targetRoom, sourceRoom, groups = [], rooms = []) => Boolean(actor && targetRoom && sourceRoom && targetRoom.id !== sourceRoom.id && canManageRoom(actor, targetRoom, groups, rooms) && canManageRoom(actor, sourceRoom, groups, rooms));
// 个人旁听(人在别的语音频道,另外多听一个):须本人进得去,且是该频道的管理者
export const canPersonalListen = (member, targetRoom, guild, rooms) => Boolean(member && targetRoom && member.room && member.room !== targetRoom.id && canEnter(member, targetRoom, guild, rooms) && manages(member, targetRoom, rooms));

// 优先发言(开口时压低收听者那边其他人的音量):所在频道的管理者或持「优先发言」能力的成员能开
export const canPriority = (member, room, groups = [], rooms = []) => Boolean(member && room && (manages(member, room, rooms) || hasPerm(member, 'prioritySpeak', groups)));
// 喊话 / 分层喊话 / 组内喊话 / 全员广播自带优先;在本频道讲话须本人开着优先发言且仍有权开
export const isPrioritySpeaker = (speaker, room, groups = [], rooms = []) => Boolean(speaker?.talking && (speaker.talking !== 'current' || (speaker.priority && canPriority(speaker, room, groups, rooms))));

// 私聊权限三档 → 显示名词条(社区设置下拉与管理日志共用)
export const dmPolicies = { all: 'ui.dmPolicyAll', noGuest: 'ui.dmPolicyNoGuest', staffOnly: 'ui.dmPolicyStaffOnly' };
// 社区级私聊限制(guild.dmPolicy,缺省 'all'):'noGuest' 游客只能私聊 MA+;'staffOnly' 双方至少一方是 MA+。
// actor / peer 是两人在该社区里的成员视图;服务端只要有一个共同社区放行即允许
export function canDmInGuild(actor, peer, guild) {
  // 临时访客不收发私聊
  if (actor.temp || peer.temp) return false;
  const policy = guild?.dmPolicy || 'all';
  if (policy === 'noGuest') return actor.role !== 'guest' || isGlobal(peer.role);
  if (policy === 'staffOnly') return isGlobal(actor.role) || isGlobal(peer.role);
  return true;
}

// 频道录音四档 → 显示名词条(社区设置下拉与管理日志共用)
export const recordPolicies = { off: 'ui.recordPolicyOff', staffOnly: 'ui.recordPolicyStaffOnly', member: 'ui.recordPolicyMember', all: 'ui.recordPolicyAll' };
// 能否在本社区开内置频道录音(guild.recordPolicy,缺省 'member'):临时访客一律不能;'off' 全社区禁用无例外;
// 'member' 游客以外(或持「频道录音」能力);'staffOnly' OW / VP / MA(或持该能力);'all' 全部正式成员(含游客)
export function canRecordVoice(member, guild, groups = []) {
  if (!member || member.temp) return false;
  const policy = guild?.recordPolicy || 'member';
  if (policy === 'off') return false;
  if (policy === 'all') return true;
  if (policy === 'member') return member.role !== 'guest' || hasPerm(member, 'record', groups);
  return isGlobal(member.role) || hasPerm(member, 'record', groups);
}

// ===== 个人资料:昵称颜色、等级、活跃 =====
export const nameColors = {
  '': { name: 'color.default', level: 0 },
  red: { name: 'color.red', color: '#e5484d', level: 5 },
  orange: { name: 'color.orange', color: '#f76b15', level: 0 },
  gold: { name: 'color.gold', color: '#d4a20b', level: 0 },
  green: { name: 'color.green', color: '#16a34a', level: 0 },
  cyan: { name: 'color.cyan', color: '#0891b2', level: 0 },
  blue: { name: 'color.blue', color: '#2563eb', level: 0 },
  purple: { name: 'color.purple', color: '#9333ea', level: 0 },
  pink: { name: 'color.pink', color: '#db2777', level: 0 },
  rainbow: { name: 'color.rainbow', gradient: 'linear-gradient(90deg,#f43f5e,#f59e0b,#22c55e,#3b82f6,#a855f7)', level: 10 },
};

// 等级(参照 QQ):累计语音在线 h 小时,等级 L 满足 L² + 4L ≤ h
export const levelOf = seconds => Math.max(0, Math.floor(Math.sqrt((seconds || 0) / 3600 + 4) - 2));
// 升到下一级还需要的小时数
export const hoursToNext = seconds => { const next = levelOf(seconds) + 1; return Math.max(0, next * next + 4 * next - (seconds || 0) / 3600); };
// 等级图标:4 星 = 1 月,4 月 = 1 日,4 日 = 1 冠
export function levelIcons(level) {
  const counts = [];
  let rest = level;
  for (const size of [64, 16, 4, 1]) {
    counts.push(Math.floor(rest / size));
    rest %= size;
  }
  return { crown: counts[0], sun: counts[1], moon: counts[2], star: counts[3] };
}
// 近 7 天语音在线满 3 小时即为活跃玩家(黄点标识)
export const activeSeconds = 3 * 3600;

export const canUseNameColor = (member, key) => levelOf(member.voiceSeconds) >= nameColors[key]?.level;

// 撤回 / 删除消息:本人可撤回;公屏消息由频道管理者(或持「禁言与删消息」能力的成员)删除权力低于自己或已退团成员的消息;私聊不可由第三方删除;
// 系统事件(如录音开始 / 停止)任何人都不能单条删除或撤回(只随全员清屏与保留时长清理)
export function canDeleteMessage(actor, message, room, author, groups = [], rooms = []) {
  if (!actor || message.system) return false;
  if (message.author === actor.id) return true;
  if (!room || !(manages(actor, room, rooms) || hasPerm(actor, 'muteMembers', groups))) return false;
  return !author || canOutrank(actor, author, groups);
}

// ===== 同主域多频道切换:跨子域名共享的书签 Cookie rv_guilds =====
// 只存主机、社区名、主色,不含任何账号信息;同主域下别的站点也写得了它,所以读的时候逐条严格校验。
// 主机必须是 hubDomain 本身或其子域名(只含小写字母、数字、短横线、点),可带 1–65535 的端口;别的一律不认
export function hubHost(host, hubDomain) {
  const match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([1-9]\d{0,4}))?$/.exec(host);
  return Boolean(match && hubDomain && (match[1] === hubDomain || match[1].endsWith(`.${hubDomain}`)) && (!match[2] || Number(match[2]) <= 65535));
}
// 从 document.cookie 读书签:不合规的条目丢弃,同一主机只留第一条,最多 10 条(最近访问的在前)
export function readHubGuilds(cookie, hubDomain) {
  let list;
  try {
    list = JSON.parse(decodeURIComponent(cookie.split('; ').find(item => item.startsWith('rv_guilds=')).slice(10)));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter(item => item && typeof item.h === 'string' && hubHost(item.h, hubDomain) && !seen.has(item.h) && seen.add(item.h)).slice(0, 10)
    .map(item => ({ h: item.h, n: [...String(item.n ?? '')].slice(0, 24).join(''), c: /^#[0-9a-f]{6}$/i.test(item.c) ? item.c : '' }));
}
// 要写入的 Cookie:整个主域共享,保留一年
export function hubCookie(list, hubDomain, secure) {
  return `rv_guilds=${encodeURIComponent(JSON.stringify(list.slice(0, 10)))}; Domain=.${hubDomain}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export const voiceTiers = [
  { bitrate: 40000, ptime: 20, loudest: 6 },
  { bitrate: 32000, ptime: 20, loudest: 4 },
  { bitrate: 24000, ptime: 40, loudest: 3 },
];

export function voiceRoomTier(count, prevTier = 0) {
  if (count >= 150 || (prevTier === 2 && count >= 135)) return 2;
  if (count >= 50 || (prevTier >= 1 && count >= 45)) return 1;
  return 0;
}

export function voiceBitrate(tier, privileged) {
  const base = voiceTiers[tier]?.bitrate ?? 40000;
  return privileged ? Math.max(base, 32000) : base;
}

// Sort a filtered copy only. Equal ranks retain the source roster order.
export function speakerRank(member) {
  if (!member.talking) return 2;
  return member.priority || member.away || member.talking !== 'current' ? 0 : 1;
}
export const compareSpeakers = (a, b) => speakerRank(a) - speakerRank(b);
