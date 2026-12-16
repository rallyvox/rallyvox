// 聊天:公屏消息、私聊、历史分页、已读、正在输入、表情回应、删消息、上传
import { randomBytes, randomUUID } from 'node:crypto';
import { canDeleteMessage, canDmInGuild, canEnter, canManageRoom, canSeeRoom, canViewAudit, isGlobal, isMutedIn, manages } from '../public/model.js';
import { altGroups, data, logMeta, event, guildData, guildIdsOf, guildSummaries, guildView, imageType, isMemberOf, limitMember, listSources, memberIn, notify, persist, persistGuild, registerLimiter, reject, reply, rosterLogView, sent, store, streams, tell, termParams, text, userById, withLog } from './core.mjs';

const roomMessageLimit = 50;
const dmKey = (a, b) => `dm:${[a, b].sort().join(':')}`;

const messageAttempts = registerLimiter(new Map(), 10_000);
const uploadAttempts = registerLimiter(new Map(), 3_600_000);
const readAttempts = registerLimiter(new Map(), 10_000);
const chatUploadAttempts = registerLimiter(new Map(), 3_600_000);
const reactAttempts = registerLimiter(new Map(), 10_000);
const typingAttempts = registerLimiter(new Map(), 10_000);

// 聊天消息的图片与回复;回复只能引用同一频道 / 同一私聊的消息,并保存发送时的快照
const reactions = ['👍', '❤️', '😂', '😮', '😢', '🔥', '✅', '❌'];
function messageExtras(actor, input, room, g) {
  const extras = {};
  if (input.image) {
    const image = text(input.image, 64);
    if (!image.startsWith('chat-') || store.fileOwner(image) !== actor.id) reject(400, 'err.chatImage');
    extras.image = image;
  }
  if (input.replyTo) {
    const target = g?.messages.find(item => item.id === input.replyTo) || store.getMessage(text(input.replyTo, 64));
    // 系统事件(录音开始 / 停止等)不能被引用
    if (!target || target.room !== room || target.system) reject(400, 'err.replyMissing');
    const authorName = data.users.find(item => item.id === target.author)?.name || target.authorName;
    extras.reply = { id: target.id, author: target.author, ...(authorName && { authorName }), text: [...target.text].slice(0, 80).join(''), ...(target.image && { image: true }) };
  }
  return extras;
}

// 手打 @昵称 也算:按昵称从长到短扫描,已被长昵称命中的位置不再算给前缀相同的短昵称(如「阿强哥」与「阿强」)
function scanMentions(content, actor, g) {
  const taken = new Set();
  const found = new Set();
  for (const member of [...g.members].sort((a, b) => b.name.length - a.name.length)) {
    const tag = `@${member.name}`;
    for (let at = content.indexOf(tag); at !== -1; at = content.indexOf(tag, at + 1)) {
      if (taken.has(at)) continue;
      taken.add(at);
      found.add(member.id);
    }
  }
  found.delete(actor.id);
  return [...found];
}

// 会话键:可进入的频道 id,或本人参与且对方存在的私聊键
function conversation(actor, value, g) {
  const room = text(value, 160);
  const channel = g.rooms.find(item => item.id === room);
  if (channel) {
    if (!canEnter(actor, channel, guildView(g), g.rooms)) reject(403, 'err.channelMessages');
    return room;
  }
  const [prefix, a, b] = room.split(':');
  const peer = a === actor.id ? b : b === actor.id ? a : null;
  if (prefix !== 'dm' || !peer || peer === actor.id || dmKey(actor.id, peer) !== room || !data.users.some(item => item.id === peer)) reject(400, 'err.conversation');
  return room;
}

// 私聊双方须至少同在一个社区;发送方在任一共同社区被全社区禁言即不能发(单个频道禁言不影响)。发私聊与「正在输入」共用。
// 社区级私聊限制:只要有一个共同社区放行就允许(A 社区收紧不影响两人在 B 社区的私聊),全都不放行才拒绝
function dmAccess(actor, peer) {
  const shared = guildIdsOf(actor.id).filter(id => isMemberOf(id, peer));
  if (!shared.length) return { canSend: false, reason: 'dmStranger' };
  if (shared.some(id => memberIn(id, actor.id).muted)) return { canSend: false, reason: 'muted' };
  if (!shared.some(id => canDmInGuild(memberIn(id, actor.id), memberIn(id, peer), guildData(id).settings))) return { canSend: false, reason: 'dmRestricted' };
  return { canSend: true, reason: null };
}
function dmAllowed(actor, peer) {
  const { reason } = dmAccess(actor, peer);
  if (reason) reject(403, `err.${reason}`);
}
function dmMeta(actor, peer) {
  const access = dmAccess(actor, peer);
  const peerName = access.reason !== 'dmStranger' && userById(peer).name;
  return { ...access, ...(peerName && { peerName }) };
}
// 频道定向事件只推给正在看该社区的连接(看别的社区的连接找不到这个频道);私聊事件仍推给双方的全部连接
function tellIn(id, guildId, name, payload) {
  for (const stream of streams.get(id) || []) if (stream.guildId === guildId) event(stream, name, payload);
}
// 已读只影响本人:按各连接正在看的社区补推已读位置与社区摘要(侧栏未读),并同步已发送的指纹,不触发全员推送。
// before / after 是写库前后的社区摘要数据源:连接此前已是最新才推进到 after,否则留给下次推送去比对
function pushReads(userId, before, after) {
  const guilds = guildSummaries(userId);
  const guildsJson = new Map(guilds.map(item => [item.id, JSON.stringify(item)]));
  for (const stream of streams.get(userId) || []) {
    const previous = sent.get(stream);
    if (!previous) continue;
    const set = {};
    const lists = {};
    const reads = memberIn(stream.guildId, userId)?.reads || {};
    const json = JSON.stringify(reads);
    if (json !== previous.reads) {
      set.reads = reads;
      previous.reads = json;
    }
    if (previous.guilds) {
      const upsert = guilds.filter(item => guildsJson.get(item.id) !== previous.guilds.get(item.id));
      const remove = [...previous.guilds.keys()].filter(id => !guildsJson.has(id));
      if (upsert.length || remove.length) lists.guilds = { upsert, remove };
      previous.guilds = guildsJson;
    }
    if (previous.sources?.guilds?.every((item, index) => item === before[index])) previous.sources.guilds = after;
    if (Object.keys(set).length || Object.keys(lists).length) event(stream, 'patch', { now: Date.now(), set, lists });
  }
}

// 取数据的 GET 接口(键为「方法 路径」),由 server.mjs 在解析请求体之前分发
export const early = {
  'GET /api/history': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    // 按频道所属社区校验:须是该社区成员且进得去该频道
    const room = data.rooms.find(item => item.id === searchParams.get('room'));
    if (!room || room.id.startsWith('dm:')) reject(404, 'err.roomMissing');
    const owner = guildData(room.guildId);
    const self = memberIn(owner.id, member.id);
    if (!self) reject(403, 'err.notGuildMember');
    if (!canEnter(self, room, guildView(owner), owner.rooms)) reject(403, 'err.channelMessages');
    // 不带 before 取最近一页(公屏已清屏或被折叠时「查看更早消息」用;latestDm 按会话键取,频道同样适用)
    const before = searchParams.get('before');
    const limit = roomMessageLimit + 1;
    let messages;
    if (before === null) messages = store.latestDm(room.id, limit);
    else {
      const cursor = store.messageCursor(before);
      if (cursor?.room !== room.id) reject(400, 'err.params');
      messages = store.messagesBefore(room.id, cursor.at, before, limit);
    }
    const more = messages.length > roomMessageLimit;
    return reply(res, 200, { messages: more ? messages.slice(1) : messages, more });
  },
  'GET /api/dm': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    // 对方已退团 / 被踢也能查看历史(有过私聊即可);从未存在的对象仍 400
    const peer = text(searchParams.get('peer'), 64);
    const key = peer && peer !== member.id ? dmKey(member.id, peer) : '';
    if (!key || (!data.users.some(item => item.id === peer) && !store.latestDm(key, 1).length)) reject(400, 'err.dmPeer');
    const before = searchParams.get('before');
    const limit = roomMessageLimit + 1;
    let messages;
    if (before === null) messages = store.latestDm(key, limit);
    else {
      const cursor = store.messageCursor(before);
      if (cursor?.room !== key) reject(400, 'err.params');
      messages = store.messagesBefore(key, cursor.at, before, limit);
    }
    const more = messages.length > roomMessageLimit;
    return reply(res, 200, { messages: more ? messages.slice(1) : messages, more, ...dmMeta(member, peer) });
  },
  'GET /api/dms': ({ res, member }) => {
    if (!member) reject(401, 'err.join', termParams());
    const conversations = store.dmConversations(member.id).map(item => ({ ...item, ...dmMeta(member, item.peer) }));
    return reply(res, 200, { conversations });
  },
  'GET /api/roster-logs': ({ res, member, self, g, requestedGuild, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams(g.settings));
    if (!self || (requestedGuild && requestedGuild !== g.id)) reject(403, 'err.notGuildMember');
    const view = rosterLogView(g, self, member.superAdmin);
    const { scope, roomId } = view;
    if (scope === 'none') return reply(res, 200, { scope, roomId, items: [], more: false });
    const before = searchParams.get('before');
    const cursor = before === null ? null : /^(\d{1,15}):([\w-]{1,64})$/.exec(before);
    if (before !== null && !cursor) reject(400, 'err.params');
    const limit = Math.min(100, Math.max(1, Math.floor(Number(searchParams.get('limit') ?? 50))));
    if (!Number.isFinite(limit)) reject(400, 'err.params');
    const beforeAt = cursor && Number(cursor[1]);
    const beforeId = cursor?.[2];
    const query = { guildId: g.id, roomId, beforeAt, beforeId, limit: limit + 1 };
    const items = [];
    for (;;) {
      const page = store.listVoiceLogs(query);
      for (const entry of page) {
        const item = view.viewVoiceLog(entry);
        if (item) items.push(item);
      }
      if (items.length > limit || page.length < query.limit) break;
      const last = page.at(-1);
      Object.assign(query, { beforeAt: last.at, beforeId: last.id });
    }
    for (const log of g.logs) {
      if (cursor && (log.at > beforeAt || (log.at === beforeAt && log.id >= beforeId))) continue;
      const item = view.viewModLog(log);
      if (item) items.push(item);
    }
    items.sort((a, b) => b.at - a.at || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
    return reply(res, 200, { scope, roomId, items: items.slice(0, limit), more: items.length > limit });
  },
  // ===== 审计(只给本社区 MA+ 或持「查看审计」能力的成员,按需拉取,不进实时推送)=====
  // 语音进出日志:member 按成员、room 按频道(进入或离开的频道)筛选;before 是上一页最后一条的「at:id」游标;limit 1–100,默认 50
  'GET /api/audit/voice': ({ res, member, self, g, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams(g.settings));
    if (!canViewAudit(self, g.settings.groups)) reject(403, 'err.manageGuild', termParams(g.settings));
    const before = searchParams.get('before');
    const cursor = before === null ? null : /^(\d{1,15}):([\w-]{1,64})$/.exec(before);
    if (before !== null && !cursor) reject(400, 'err.params');
    const limit = Math.min(100, Math.max(1, Math.floor(Number(searchParams.get('limit'))) || 50));
    // 防间谍:涉及本人看不到的隐藏频道(如 MA 看 VP / OW 密室)的记录整条略过,不足一页就接着往前取
    const guild = guildView(g);
    const hidden = new Set(g.rooms.filter(room => !canSeeRoom(self, room, guild, g.rooms)).map(room => room.id));
    const query = { guildId: g.id, userId: text(searchParams.get('member'), 64) || null, roomId: text(searchParams.get('room'), 64) || null, beforeAt: cursor && Number(cursor[1]), beforeId: cursor?.[2], limit: limit + 1 };
    const items = [];
    for (;;) {
      const page = store.listVoiceLogs(query);
      items.push(...page.filter(item => !hidden.has(item.roomId) && !hidden.has(item.fromRoomId)));
      if (!hidden.size || page.length <= limit || items.length > limit) break;
      Object.assign(query, { beforeAt: page.at(-1).at, beforeId: page.at(-1).id });
    }
    return reply(res, 200, { items: items.slice(0, limit), more: items.length > limit });
  },
  // 同设备多号关联:只列本社区成员,不带设备指纹、IP 与会话
  'GET /api/audit/alts': ({ res, member, self, g }) => {
    if (!member) reject(401, 'err.join', termParams(g.settings));
    if (!canViewAudit(self, g.settings.groups)) reject(403, 'err.manageGuild', termParams(g.settings));
    const groups = altGroups(g).groups.map(list => ({ members: list.map(item => ({ id: item.id, name: item.name, role: item.role, joinedAt: item.joinedAt ?? null, online: streams.has(item.id) })) }));
    return reply(res, 200, { groups });
  },
};

export const routes = {
  '/api/message': ({ input, actor, g }) => {
    const room = g.rooms.find(item => item.id === input.room);
    if (room && !canEnter(actor, room, guildView(g), g.rooms)) reject(403, 'err.channelMessages');
    if (isMutedIn(actor, room, g.rooms)) reject(403, 'err.muted');
    if (!room) reject(400, 'err.messageRoom');
    const content = text(input.text, 500);
    const extras = messageExtras(actor, input, room.id, g);
    if (!content && !extras.image) reject(400, 'err.messageRoom');
    // @某人:以正文扫描为准(前端补全传入的 mentions 只要确实写在正文里,必然也会被扫描命中);@全体:MA+,CA/CA2 限管辖频道
    const mentions = scanMentions(content, actor, g);
    const everyone = Boolean(input.everyone) && /@(全体成员|everyone)/.test(content) && manages(actor, room, g.rooms);
    limitMember(messageAttempts, actor.id, 10_000, 5, 'err.messageRate');
    const message = { id: randomUUID(), author: actor.id, authorName: actor.name, room: room.id, text: content, at: Date.now(), ...extras,
      ...(mentions.length && { mentions }), ...(everyone && { everyone }) };
    const messages = [...g.messages, message].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (messages.filter(item => item.room === room.id).length > roomMessageLimit) {
      messages.splice(messages.findIndex(item => item.room === room.id), 1);
    }
    persistGuild(g, { ...g, messages }, () => store.addMessage(message));
  },
  '/api/dm': ({ res, input, actor, g }) => {
    // 全服禁言不能发私聊(单个频道禁言不影响)
    const to = text(input.to, 64);
    if (to === actor.id || !data.users.some(item => item.id === to)) reject(400, 'err.dmPeer');
    // 私聊是全局的,但两人须至少同在一个社区
    dmAllowed(actor, to);
    const content = text(input.text, 500);
    const extras = messageExtras(actor, input, dmKey(actor.id, to), g);
    if (!content && !extras.image) reject(400, 'err.messageEmpty');
    limitMember(messageAttempts, actor.id, 10_000, 5, 'err.messageRate');
    const message = { id: randomUUID(), author: actor.id, authorName: actor.name, room: dmKey(actor.id, to), to, text: content, at: Date.now(), ...extras };
    store.addMessage(message);
    tell(actor.id, 'dm', message);
    tell(to, 'dm', message);
    return reply(res, 200, { message });
  },
  '/api/read': ({ res, input, actor, g }) => {
    // 已读位置:只前进不后退,多端同步
    const room = conversation(actor, input.room, g);
    limitMember(readAttempts, actor.id, 10_000, 30, 'err.readRate');
    const at = Math.min(Number(input.at) || 0, Date.now());
    if (at <= (actor.reads?.[room] || 0)) return reply(res, 200, { ok: true });
    const reads = { ...actor.reads, [room]: at };
    const before = listSources(null, g, actor.id).guilds;
    persistGuild(g, { ...g, members: g.members.map(item => item.id === actor.id ? { ...item, reads } : item) });
    // 已读位置与社区未读只有本人需要:只推给本人的连接,不触发全员推送
    pushReads(actor.id, before, listSources(null, g, actor.id).guilds);
    return reply(res, 200, { ok: true });
  },
  '/api/typing': ({ res, input, actor, g }) => {
    // 正在输入:只推给能看到该会话的其他在线成员,不存库
    const room = conversation(actor, input.room, g);
    const channel = g.rooms.find(item => item.id === room);
    if (channel && isMutedIn(actor, channel, g.rooms)) reject(403, 'err.muted');
    if (!channel) dmAllowed(actor, room.split(':').find(id => id !== 'dm' && id !== actor.id));
    limitMember(typingAttempts, actor.id, 10_000, 10, 'err.typingRate');
    const payload = { room, member: actor.id, at: Date.now() };
    const guild = guildView(g);
    for (const id of streams.keys()) {
      if (id === actor.id) continue;
      const member = g.members.find(item => item.id === id);
      if (channel) {
        if (member && canEnter(member, channel, guild, g.rooms)) tellIn(id, g.id, 'typing', payload);
      } else if (room === dmKey(actor.id, id)) tell(id, 'typing', payload);
    }
    return reply(res, 200, { ok: true });
  },
  '/api/react': ({ res, input, actor, g }) => {
    const found = g.messages.find(item => item.id === input.message) || store.getMessage(text(input.message, 64));
    if (!found) reject(404, 'err.messageMissing');
    conversation(actor, found.room, g);
    // 系统事件不能表情回应
    if (!reactions.includes(input.emoji) || found.system) reject(400, 'err.params');
    limitMember(reactAttempts, actor.id, 10_000, 20, 'err.reactRate');
    const who = found.reactions?.[input.emoji] || [];
    const nextWho = who.includes(actor.id) ? who.filter(id => id !== actor.id) : [...who, actor.id];
    const all = { ...found.reactions, [input.emoji]: nextWho };
    if (!nextWho.length) delete all[input.emoji];
    const { reactions: _, ...rest } = found;
    const message = Object.keys(all).length ? { ...rest, reactions: all } : rest;
    store.updateMessage(message);
    // 近 50 条在内存窗口里的频道消息随增量推送更新;其余(翻出的历史、私聊)靠 message-update 事件
    if (g.messages.some(item => item.id === message.id)) {
      persistGuild(g, { ...g, messages: g.messages.map(item => item.id === message.id ? message : item) });
      notify();
    }
    const channel = g.rooms.find(item => item.id === message.room);
    const guild = guildView(g);
    for (const id of streams.keys()) {
      const member = g.members.find(item => item.id === id);
      if (channel) {
        if (member && canEnter(member, channel, guild, g.rooms)) tellIn(id, g.id, 'message-update', { message });
      } else if (message.room === dmKey(message.author, message.to) && [message.author, message.to].includes(id)) tell(id, 'message-update', { message });
    }
    return reply(res, 200, { ok: true });
  },
  '/api/message-delete': ({ input, actor, g }) => {
    // 撤回 / 删除消息:库里与内存窗口一并删除,附带的聊天图立即删除
    const id = text(input.message, 64);
    const found = g.messages.find(item => item.id === id) || store.getMessage(id);
    if (!found) reject(404, 'err.messageMissing');
    const channel = g.rooms.find(item => item.id === found.room);
    // 公屏需可进频道;私聊只有双方可见(对方已退团时本人仍可撤回)
    if (channel) conversation(actor, found.room, g);
    else if (found.room !== dmKey(found.author, found.to) || ![found.author, found.to].includes(actor.id)) reject(403, 'err.deleteMessage');
    const author = g.members.find(item => item.id === found.author);
    if (!canDeleteMessage(actor, found, channel, author, g.settings.groups, g.rooms)) reject(403, 'err.deleteMessage');
    // 回复过它的消息:引用快照只留 id 与已删除标记,不留正文和图片标记(内存窗口与库里同步抹除)
    const messages = g.messages.filter(item => item.id !== id)
      .map(item => (item.room === found.room && item.reply?.id === id ? { ...item, reply: { id, deleted: true } } : item));
    const next = { ...g, messages };
    const write = () => {
      store.deleteMessage(id);
      store.clearReplyTarget(found.room, id);
      if (found.image) store.dropFile(found.image);
    };
    // 管理员删他人消息记日志:只记频道与原作者,不记正文
    persistGuild(g, found.author === actor.id ? next : withLog(next, actor, 'log.deleteMessage', { name: author?.name || found.authorName || '' }, channel.name, {}, logMeta(g, [channel.id])), write);
    const guild = guildView(g);
    for (const streamId of streams.keys()) {
      const member = g.members.find(item => item.id === streamId);
      if (channel) {
        if (member && canEnter(member, channel, guild, g.rooms)) tellIn(streamId, g.id, 'message-delete', { id, room: found.room });
      } else if ([found.author, found.to].includes(streamId)) tell(streamId, 'message-delete', { id, room: found.room });
    }
  },
  // 清空频道公屏(全员生效):频道管理者可清,只清这一个频道(不连带子频道),库里的消息连同其中的聊天图一并删除;
  // 看不到的隐藏频道与不存在同为 404;日志带频道 meta,隐藏频道的只给看得到的人
  '/api/room-clear': ({ input, actor, g }) => {
    const room = g.rooms.find(item => item.id === input.room);
    if (!room || !canSeeRoom(actor, room, guildView(g), g.rooms)) reject(404, 'err.roomMissing');
    if (!canManageRoom(actor, room, g.settings.groups, g.rooms)) reject(403, 'err.manageRoom');
    const next = { ...g, messages: g.messages.filter(item => item.room !== room.id) };
    persistGuild(g, withLog(next, actor, 'log.clearRoom', { name: room.name }, '', {}, logMeta(g, [room.id])), () => store.dropRoomMessages([room.id]));
  },
  '/api/upload': ({ res, input, actor, g }) => {
    // 头像、频道图片、公会标志、公会头图;图片由前端裁剪压缩,服务端限制 512KB
    const bytes = Buffer.from(String(input.data || '').replace(/^data:[^,]*,/, ''), 'base64');
    const mime = imageType(bytes);
    if (!mime) reject(400, 'err.imageType');
    if (bytes.length > 512 * 1024) reject(413, 'err.imageSize');
    // 聊天图片:单独计数,返回文件 id,由随后发送的消息引用
    if (input.purpose === 'chat') {
      limitMember(chatUploadAttempts, actor.id, 3_600_000, 30, 'err.uploadRate');
      const file = `chat-${randomBytes(12).toString('base64url')}`;
      store.putFile(file, mime, bytes, actor.id);
      return reply(res, 200, { file });
    }
    const id = randomBytes(12).toString('base64url');
    let next;
    let old;
    // 频道图、标志、头图属于社区:须是该社区成员(本接口不要求成员身份,头像与聊天图是账号自己的)
    if (!['avatar', 'chat'].includes(input.purpose) && !actor.role) reject(403, 'err.notGuildMember');
    if (input.purpose === 'avatar') {
      old = actor.avatar;
      next = { ...data, users: data.users.map(item => item.id === actor.id ? { ...item, avatar: id } : item) };
    } else if (input.purpose === 'room') {
      const room = g.rooms.find(item => item.id === input.room);
      if (!room || !canManageRoom(actor, room, g.settings.groups, g.rooms) || !canSeeRoom(actor, room, guildView(g), g.rooms)) reject(403, 'err.manageRoom');
      old = room.image;
      next = { ...g, rooms: g.rooms.map(item => item.id === room.id ? { ...item, image: id } : item) };
    } else if (input.purpose === 'logo' || input.purpose === 'banner') {
      // 社区标志与头图(侧栏顶部的横幅图):MA 及以上可换
      if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
      old = g.settings[input.purpose];
      next = { ...g, settings: { ...g.settings, [input.purpose]: id } };
    } else reject(400, 'err.imageUse');
    limitMember(uploadAttempts, actor.id, 3_600_000, 10, 'err.uploadRate');
    // 写库回调拿到的是写入后的全局数据:按全部社区 / 账号 / 频道判断旧图是否还有人用
    const write = state => {
      store.putFile(id, mime, bytes, actor.id);
      if (old) store.dropUnusedFiles(state, [old]);
    };
    if (input.purpose === 'avatar') persist(next, write);
    else persistGuild(g, next, write);
  },
};
