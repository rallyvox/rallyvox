// 频道与语音:成员资料、进出频道、说话、马甲、频道管理、社区资料、麦序、管理操作、转发接入与直连信令
import { randomUUID } from 'node:crypto';
import { termFor } from '../public/i18n.js';
import { canUseNameColor, nameColors } from '../public/model.js';
import { assignable, canChangeRole, canDeleteRoom, canEnter, canKickGuild, canModerate, canMoveTo, canPersonalListen, canPriority, canSetListenFrom, canShout, canShoutTo, canSpeakIn, defaultMicTime, guestCanTalk, isGlobal, isMutedIn, manages, modes, roles } from '../public/model.js';
import { banned, clearTalk, data, evictUnwelcome, flushPendingNotify, guildLang, guildView, guildZone, leaveRoom, limitMember, notice, overlays, persist, presence, queueOf, queues, receptionRoom, registerLimiter, reject, reply, roomBanMs, roomBans, roomView, sfuBin, slotHoldMs, startHead, store, streams, tell, termParams, text, withLog } from './core.mjs';
import { routeVoice, sfuOffer, sfuSend, voiceRouteKeys, voiceSlots } from './sfu.mjs';

const signalAttempts = registerLimiter(new Map(), 10_000);
const voiceOfferAttempts = registerLimiter(new Map(), 60_000);

export const routes = {
  '/api/profile': ({ input, actor }) => {
    const name = text(input.name, 24) || actor.name;
    if (data.members.some(item => item.id !== actor.id && item.name.toLowerCase() === name.toLowerCase())) reject(409, 'err.nicknameTaken');
    if (banned(name, null) && name !== actor.name) reject(403, 'err.nickname');
    const tags = Array.isArray(input.tags) ? [...new Set(input.tags.map(tag => text(tag, 8)).filter(Boolean))].slice(0, 5) : [];
    let nameColor = typeof input.nameColor === 'string' && Object.hasOwn(nameColors, input.nameColor) ? input.nameColor : '';
    if (!canUseNameColor(actor, nameColor)) reject(403, 'err.nameColorLevel', { level: nameColors[nameColor].level });
    // 编辑其他资料时，禁用的旧颜色不会随表单提交，保留它以便升级后恢复。
    if (input.nameColor === undefined && actor.nameColor && !canUseNameColor(actor, actor.nameColor)) nameColor = actor.nameColor;
    persist({ ...data, members: data.members.map(item => item.id === actor.id ? { ...item, name, bio: text(input.bio, 120), tags, nameColor } : item) });
  },
  '/api/room': ({ input, actor }) => {
    if (!streams.has(actor.id)) reject(409, 'err.connection');
    const room = input.room === null ? null : data.rooms.find(item => item.id === input.room);
    if (input.room !== null && !room) reject(404, 'err.roomMissing');
    const guild = guildView();
    if (room && !canEnter(actor, room, guild)) {
      if (guild.guestsReceptionOnly && actor.role === 'guest' && room.id !== guild.reception) reject(403, 'err.guestReception');
      reject(403, 'err.roomRole', { room: room.name, role: { code: roles[room.minRole].name } });
    }
    const ban = roomBans.get(actor.id);
    if (room && ban?.room === room.id && ban.until > Date.now()) reject(403, 'err.roomCooldown', { room: room.name, minutes: Math.ceil((ban.until - Date.now()) / 60_000) });
    leaveRoom(actor.id, Boolean(room));
    if (room) presence.set(actor.id, { room: room.id, talking: null });
  },
  '/api/talk': ({ input, actor, current }) => {
    if (!current) reject(409, 'err.joinVoice');
    const room = data.rooms.find(item => item.id === current.room);
    if (input.target !== null) {
      // 游客只能在接待频道的本频道讲话;其他频道、喊话都不行
      if (!guestCanTalk(actor, input.target === 'current' && room ? roomView(room) : null)) reject(403, 'err.guestListen');
      // 分层喊话(branch:<顶级频道>):CA 向自己管辖的频道喊话时,在该频道被禁言也不行
      const branch = typeof input.target === 'string' && input.target.startsWith('branch:') && data.rooms.find(item => item.id === input.target.slice(7));
      if (isMutedIn(actor, input.target === 'current' ? room : branch && !isGlobal(actor.role) ? branch : null)) reject(403, 'err.muted');
      if (input.target !== 'current' && !canShoutTo(actor, input.target, data.rooms)) reject(403, 'err.shout');
      if (input.target === 'current' && !canSpeakIn(actor, roomView(room))) reject(403, room.mode === 'chair' ? 'err.chairTalk' : 'err.queueTalk');
      if (!['all', 'current'].includes(input.target) && !branch && !data.rooms.some(room => room.id === input.target)) reject(404, 'err.targetRoom');
    }
    // 记录开口时间,转发槽位按先开口者优先
    if (input.target !== null && !current.talking) current.since = Date.now();
    // 槽位粘滞(hold):自由说话因安静自动停麦时,说话态立即熄灭,转发槽位再留一会儿;
    // 只对本频道说话生效,喊话 / 广播、显式停麦、重新开麦都不留
    const hold = input.target === null && input.hold === true && current.talking === 'current' && canSpeakIn(actor, roomView(room));
    clearTalk(current);
    current.talking = input.target;
    if (hold) Object.assign(current, { slotHoldUntil: Date.now() + slotHoldMs, slotHoldRoom: current.room });
  },
  // 优先发言开关:只有所在频道的管理者能开;换频道、离开语音、失去管理权时自动关(见 core 的 enforceTalking)
  '/api/priority': ({ input, actor, current }) => {
    if (!current) reject(409, 'err.joinVoice');
    const enabled = input.enabled === true;
    if (enabled && !canPriority(actor, data.rooms.find(item => item.id === current.room))) reject(403, 'err.priorityDenied');
    current.priority = enabled;
  },
  // 个人旁听:人在一个语音频道,另外多听自己管理的频道(最多 2 个,只在转发模式下);是在线位置上的临时状态,
  // 换频道、离开语音、掉线时清零,失去权限时自动收回(见 core 的 enforceTalking)。关闭时不带 room 或 room 为 '*' 即全部停止
  '/api/listen': ({ input, actor, current }) => {
    if (!current) reject(409, 'err.joinVoice');
    const listening = current.listening || [];
    if (input.enabled !== true) {
      current.listening = input.room === undefined || input.room === '*' ? [] : listening.filter(id => id !== input.room);
      return;
    }
    if (!sfuBin) reject(409, 'err.listenNeedSfu');
    const room = data.rooms.find(item => item.id === input.room);
    if (!canPersonalListen({ ...actor, room: current.room }, room, guildView())) reject(403, 'err.listenDenied');
    if (listening.includes(room.id)) return;
    if (listening.length >= 2) reject(409, 'err.listenLimit');
    current.listening = [...listening, room.id];
  },
  '/api/role': ({ input, actor }) => {
    const subject = data.members.find(item => item.id === input.member);
    const active = subject && presence.get(subject.id);
    const subjectRoom = data.rooms.find(item => item.id === active?.room);
    const scopeRoom = data.rooms.find(item => item.id === subject?.scope);
    if (!subject || !canChangeRole(actor, subject, subjectRoom, scopeRoom) || !assignable(actor.role, subject.role).includes(input.role)) reject(403, 'err.assignRole');
    let scope;
    if (roles[input.role].scoped) {
      const room = data.rooms.find(item => item.id === input.scope);
      if (!room || (input.role === 'ca') !== !room.parent) reject(400, input.role === 'ca' ? 'err.caScope' : 'err.ca2Scope');
      if (!manages(actor, room)) reject(403, 'err.assignScope');
      scope = room.id;
    }
    if (input.role === 'vp' && data.members.filter(item => item.role === 'vp' && item.id !== subject.id).length >= 3) reject(409, 'err.vpLimit');
    const roleName = (role, roomId) => {
      const room = roles[role].scoped && data.rooms.find(item => item.id === roomId);
      const name = { code: roles[role].name };
      return room ? { code: 'log.scopedRole', params: { role: name, room: room.name } } : name;
    };
    const detail = [{ code: 'log.roleChange', params: { from: roleName(subject.role, subject.scope), to: roleName(input.role, scope) } }];
    persist(withLog({ ...data, members: data.members.map(item => item.id === subject.id ? { ...item, role: input.role, scope } : item) }, actor, 'log.role', subject, detail));
    if (active) active.talking = null;
    evictUnwelcome([subject.id]);
  },
  '/api/channels': ({ input, actor }) => {
    if (Object.hasOwn(input, 'delete')) {
      const room = data.rooms.find(item => item.id === input.delete);
      const parentRoom = data.rooms.find(item => item.id === room?.parent);
      const reception = receptionRoom();
      if (!canDeleteRoom(actor, room, parentRoom, room?.id === reception.id || room?.id === reception.parent)) reject(403, 'err.deleteRoom');
      const deletedRooms = data.rooms.filter(item => item.id === room.id || item.parent === room.id);
      const deleted = new Set(deletedRooms.map(item => item.id));
      // 别的频道若监听着被删的频道,一并摘掉
      const rooms = data.rooms.filter(item => !deleted.has(item.id))
        .map(item => (item.listenFrom?.some(id => deleted.has(id)) ? { ...item, listenFrom: item.listenFrom.filter(id => !deleted.has(id)) } : item));
      const messages = data.messages.filter(item => !deleted.has(item.room));
      const members = data.members.map(item => {
        const demoted = roles[item.role].scoped && deleted.has(item.scope);
        const cleared = item.mutedIn?.some(id => deleted.has(id));
        if (!demoted && !cleared) return item;
        return { ...item, ...(demoted ? { role: 'member', scope: undefined } : {}), ...(cleared ? { mutedIn: item.mutedIn.filter(id => !deleted.has(id)) } : {}) };
      });
      persist(withLog({ ...data, rooms, messages, members }, actor, 'log.deleteRoom', { name: room.name }), next => {
        store.dropRoomMessages(deleted);
        store.dropUnusedFiles(next, deletedRooms.map(item => item.image));
      });
      for (const id of deleted) {
        clearTimeout(queues.get(id)?.timer);
        queues.delete(id);
      }
      for (const [id, spot] of presence) {
        // 正在向被删频道喊话的人:收回说话态
        if (typeof spot.talking === 'string' && deleted.has(spot.talking.replace(/^branch:/, ''))) clearTalk(spot);
        if (!deleted.has(spot.room)) continue;
        presence.set(id, { room: reception.id, talking: null });
        tell(id, 'notice', notice('notice.roomDeleted', { room: reception.name }));
      }
      return;
    }
    const parent = input.parent ? data.rooms.find(item => item.id === input.parent && !item.parent) : null;
    if (input.parent && !parent) reject(400, 'err.parentRoom');
    if (parent ? !manages(actor, parent) : !canShout(actor.role)) reject(403, 'err.createRoom');
    const name = text(input.name, 24);
    const description = text(input.description, 80);
    if (!name) reject(400, 'err.enterRoomName');
    const minRole = Object.hasOwn(roles, input.minRole) && input.minRole !== 'guest' ? input.minRole : undefined;
    if (data.rooms.length >= 40 || data.rooms.some(room => room.name === name)) reject(409, 'err.roomLimit');
    persist(withLog({ ...data, rooms: [...data.rooms, { id: randomUUID(), num: Math.max(1000, ...data.rooms.map(room => room.num || 0)) + 1, name, description, parent: parent?.id, mode: 'free', minRole }] }, actor, 'log.createRoom', { name }));
  },
  '/api/guild': ({ input, actor }) => {
    // 公会资料:MA 及以上可编辑
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams());
    const settings = { ...data.settings };
    const changes = [];
    const editingProfile = input.name !== undefined || (input.term === undefined && input.termEn === undefined);
    if (editingProfile) {
      settings.name = text(input.name, 28);
      if (!settings.name) reject(400, 'err.guildName', termParams());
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
      if (!data.rooms.some(room => room.id === input.reception && (!room.minRole || room.id === data.settings.reception))) reject(400, 'err.reception');
      settings.reception = input.reception;
    }
    if (typeof input.guestsReceptionOnly === 'boolean') settings.guestsReceptionOnly = input.guestsReceptionOnly;
    if (input.lang !== undefined) {
      if (!['zh-CN', 'en'].includes(input.lang)) reject(400, 'err.params');
      if (input.lang !== guildLang()) changes.push({ code: 'log.changeLang', params: { value: input.lang === 'en' ? 'English' : '简体中文' } });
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
      if (timeZone !== guildZone()) changes.push({ code: 'log.changeTimeZone', params: { value: timeZone } });
      settings.timeZone = timeZone;
    }
    // 移除头图(上传走 /api/upload,purpose 为 banner):文件随同一事务删掉
    const droppedBanner = input.banner === null ? settings.banner : undefined;
    if (droppedBanner) delete settings.banner;
    const guestsClosed = settings.guestsReceptionOnly && !data.settings.guestsReceptionOnly;
    const oldReception = receptionRoom().id;
    persist(withLog({ ...data, settings }, actor, 'log.guild', null, changes, termParams(settings)), droppedBanner && (next => store.dropUnusedFiles(next, [droppedBanner])));
    if (receptionRoom().id !== oldReception) {
      // 游客只在接待频道能发言:换了接待频道,原接待频道里正在说话或排在麦序里的游客当场收回(随后的 notify() 重算转发路由),不靠客户端自觉
      const isGuest = id => data.members.find(item => item.id === id)?.role === 'guest';
      for (const [id, spot] of presence) if (spot.room === oldReception && isGuest(id)) clearTalk(spot);
      const queue = queues.get(oldReception);
      if (queue?.list.some(isGuest)) {
        const wasHead = queue.list[0];
        queue.list = queue.list.filter(id => !isGuest(id));
        if (queue.list[0] !== wasHead) startHead(oldReception);
      }
    }
    if (guestsClosed) evictUnwelcome(data.members.filter(item => item.role === 'guest').map(item => item.id));
  },
  '/api/room-settings': ({ input, actor }) => {
    const room = data.rooms.find(item => item.id === input.room);
    if (!room || !manages(actor, room)) reject(403, 'err.manageRoom');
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
    if (next.minRole && next.minRole !== room.minRole && room.id === receptionRoom().id) reject(400, 'err.reception');
    if (input.name !== undefined) {
      const name = text(input.name, 24);
      if (!name) reject(400, 'err.roomName');
      if (data.rooms.some(item => item.id !== room.id && item.name === name)) reject(409, 'err.roomDuplicate');
      next.name = name;
    }
    if (input.description !== undefined) next.description = text(input.description, 80);
    const changes = [];
    // 单向监听其他频道(最多 3 个):本频道的人听得到来源频道的本频道讲话;须同时管理两边,只在转发模式下可设(清空不限)
    if (input.listenFrom !== undefined) {
      const sources = Array.isArray(input.listenFrom) ? [...new Set(input.listenFrom)] : null;
      if (!sources || sources.length > 3) reject(400, 'err.listenLimit');
      if (sources.length && !sfuBin) reject(409, 'err.listenNeedSfu');
      const sourceRooms = sources.map(id => data.rooms.find(item => item.id === id));
      if (sourceRooms.some(source => !canSetListenFrom(actor, room, source))) reject(403, 'err.listenDenied');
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
    if (next.name !== room.name) changes.push({ code: 'log.channelName', params: { value: next.name } });
    if ((next.description || '') !== (room.description || '')) changes.push({ code: 'log.description', params: { value: next.description } });
    const rooms = data.rooms.map(item => item.id === room.id ? next : item);
    persist(changes.length ? withLog({ ...data, rooms }, actor, 'log.editRoom', { name: next.name }, changes) : { ...data, rooms });
    if (next.minRole !== room.minRole) evictUnwelcome([...presence].filter(([, spot]) => spot.room === room.id).map(([id]) => id));
  },
  '/api/queue': ({ input, actor }) => {
    const room = data.rooms.find(item => item.id === input.room);
    if (!room) reject(404, 'err.roomMissing');
    if (room.mode !== 'queue') reject(409, 'err.notQueue');
    const queue = queueOf(room.id);
    const admin = manages(actor, room);
    const inRoom = id => presence.get(id)?.room === room.id;
    const wasHead = queue.list[0];
    const { action } = input;
    if (action === 'grab') {
      if (!inRoom(actor.id)) reject(409, 'err.joinChannel');
      if (!guestCanTalk(actor, roomView(room)) || isMutedIn(actor, room)) reject(403, 'err.takeMic');
      if (queue.noGrab && !admin) reject(403, 'err.queueClosed');
      if (!queue.list.includes(actor.id)) queue.list.push(actor.id);
    } else if (action === 'leave') {
      queue.list = queue.list.filter(id => id !== actor.id);
    } else {
      if (!admin) reject(403, 'err.manageQueue');
      const target = input.member;
      const index = queue.list.indexOf(target);
      if (action === 'add') {
        const subject = data.members.find(item => item.id === target);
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
  '/api/moderate': ({ input, actor }) => {
    const subject = data.members.find(item => item.id === input.member);
    const active = subject && presence.get(subject.id);
    const subjectRoom = active && data.rooms.find(item => item.id === active.room);
    const allowed = input.action === 'kick-guild' ? canKickGuild(actor, subject) : canModerate(actor, subject, subjectRoom);
    if (!subject || !allowed) reject(403, 'err.moderate');
    if (input.action === 'mute' || input.action === 'unmute') {
      const muted = input.action === 'mute';
      const global = isGlobal(actor.role);
      const channel = global ? '' : data.rooms.find(item => item.id === actor.scope).name;
      const next = global ? { ...subject, muted, ...(muted ? {} : { mutedIn: [] }) } : {
        ...subject,
        mutedIn: muted ? [...new Set([...(subject.mutedIn || []), actor.scope])] : (subject.mutedIn || []).filter(id => id !== actor.scope),
      };
      persist(withLog({ ...data, members: data.members.map(item => item.id === subject.id ? next : item) }, actor, muted ? 'log.mute' : 'log.unmute', subject, channel));
      if (active) active.talking = null;
      const code = muted ? (global ? 'notice.muted' : 'notice.mutedRoom') : 'notice.unmuted';
      tell(subject.id, 'notice', notice(code, { name: actor.name, ...(muted && !global && { room: channel }) }));
    } else if (input.action === 'move') {
      const room = data.rooms.find(item => item.id === input.room);
      if (!room) reject(404, 'err.roomMissing');
      if (!canMoveTo(actor, subject, room, guildView())) reject(403, 'err.moderate');
      if (!active) reject(409, 'err.notInVoice');
      if (active.room === room.id) reject(400, 'err.sameRoom');
      // 刚被移出目标频道、还在冷却期:只有该频道的管理者调人才解除;否则不能借「请到公开频道」绕过别人的移出
      const ban = roomBans.get(subject.id);
      if (ban?.room === room.id && ban.until > Date.now()) {
        if (!manages(actor, room)) reject(403, 'err.roomCooldown', { room: room.name, minutes: Math.ceil((ban.until - Date.now()) / 60_000) });
        roomBans.delete(subject.id);
      }
      persist(withLog(data, actor, 'log.move', subject, `${subjectRoom.name} → ${room.name}`));
      leaveRoom(subject.id, true);
      presence.set(subject.id, { room: room.id, talking: null });
      tell(subject.id, 'notice', notice('notice.moved', { name: actor.name, room: room.name }));
    } else if (input.action === 'kick-room') {
      if (!active) reject(409, 'err.notInVoice');
      persist(withLog(data, actor, 'log.kickRoom', subject, subjectRoom.name));
      roomBans.set(subject.id, { room: active.room, until: Date.now() + roomBanMs });
      leaveRoom(subject.id);
      tell(subject.id, 'notice', notice('notice.kickedRoom', { name: actor.name }));
    } else if (input.action === 'kick-guild') {
      // 删除账号即作废其所有会话;持有邀请码的人仍可重新加入
      persist(withLog({ ...data, members: data.members.filter(item => item.id !== subject.id) }, actor, 'log.kickGuild', subject, '', termParams()), next => store.dropUnusedFiles(next, [subject.avatar]));
      leaveRoom(subject.id);
      roomBans.delete(subject.id);
      const payload = notice('notice.kickedGuild', { name: actor.name, ...termParams() });
      tell(subject.id, 'notice', payload);
      tell(subject.id, 'kicked', payload);
      for (const stream of [...(streams.get(subject.id) || []), ...(overlays.get(subject.id) || [])]) stream.end();
      overlays.delete(subject.id);
      streams.delete(subject.id);
    } else reject(400, 'err.modAction');
  },
  '/api/voice/offer': async ({ res, input, actor, current }) => {
    if (!sfuBin) reject(404, 'err.action');
    if (!current) reject(409, 'err.joinVoice');
    if (typeof input.sdp !== 'string' || !input.sdp.startsWith('v=0')) reject(400, 'err.signal');
    limitMember(voiceOfferAttempts, actor.id, 60_000, 20, 'err.signalRate');
    const answer = await sfuOffer(actor.id, input.sdp);
    if (answer?.op !== 'answer') reject(503, 'err.voiceServer');
    if (!presence.has(actor.id)) {
      sfuSend({ op: 'drop', peer: actor.id });
      reject(409, 'err.joinVoice');
    }
    // 新连接从空槽位开始,按当前说话者重新分配
    voiceSlots.delete(actor.id);
    voiceRouteKeys.delete(actor.id);
    routeVoice();
    return reply(res, 200, { sdp: answer.sdp, slots: voiceSlots.get(actor.id) || [] });
  },
  '/api/signal': ({ res, input, actor, current }) => {
    const peer = data.members.find(item => item.id === input.to);
    const other = peer && presence.get(peer.id);
    if (!current || !other || actor.id === peer.id || (current.room !== other.room && !canShout(actor.role) && !canShout(peer.role))) reject(403, 'err.signalTarget');
    const signal = input.signal;
    if (!signal || (!signal.candidate && !['offer', 'answer'].includes(signal.description?.type))) reject(400, 'err.signal');
    // 最多 11 个对端同时协商，为每路 offer/answer 和 ICE 候选留出突发余量。
    limitMember(signalAttempts, actor.id, 10_000, 256, 'err.signalRate');
    // 「他上线了」的状态广播合并 10 毫秒才发:后上线的人若是发起方,offer 可能先到,对端还没建连接就把它丢了。先把待发的状态发出去
    flushPendingNotify();
    tell(peer.id, 'signal', { from: actor.id, signal });
    return reply(res, 200, { ok: true });
  },
};
