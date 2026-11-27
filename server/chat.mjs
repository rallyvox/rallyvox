// 聊天:公屏消息、私聊、历史分页、已读、正在输入、表情回应、删消息、上传
import { randomBytes, randomUUID } from 'node:crypto';
import { canDeleteMessage, canEnter, isGlobal, isMutedIn, manages } from '../public/model.js';
import { data, event, guildView, imageType, limitMember, notify, persist, registerLimiter, reject, reply, sent, store, streams, tell, termParams, text, withLog } from './core.mjs';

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
function messageExtras(actor, input, room) {
  const extras = {};
  if (input.image) {
    const image = text(input.image, 64);
    if (!image.startsWith('chat-') || store.fileOwner(image) !== actor.id) reject(400, 'err.chatImage');
    extras.image = image;
  }
  if (input.replyTo) {
    const target = data.messages.find(item => item.id === input.replyTo) || store.getMessage(text(input.replyTo, 64));
    if (!target || target.room !== room) reject(400, 'err.replyMissing');
    const authorName = data.members.find(item => item.id === target.author)?.name || target.authorName;
    extras.reply = { id: target.id, author: target.author, ...(authorName && { authorName }), text: [...target.text].slice(0, 80).join(''), ...(target.image && { image: true }) };
  }
  return extras;
}

// 手打 @昵称 也算:按昵称从长到短扫描,已被长昵称命中的位置不再算给前缀相同的短昵称(如「阿强哥」与「阿强」)
function scanMentions(content, actor) {
  const taken = new Set();
  const found = new Set();
  for (const member of [...data.members].sort((a, b) => b.name.length - a.name.length)) {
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
function conversation(actor, value) {
  const room = text(value, 160);
  const channel = data.rooms.find(item => item.id === room);
  if (channel) {
    if (!canEnter(actor, channel, guildView())) reject(403, 'err.channelMessages');
    return room;
  }
  const [prefix, a, b] = room.split(':');
  const peer = a === actor.id ? b : b === actor.id ? a : null;
  if (prefix !== 'dm' || !peer || peer === actor.id || dmKey(actor.id, peer) !== room || !data.members.some(item => item.id === peer)) reject(400, 'err.conversation');
  return room;
}

// 取数据的 GET 接口(键为「方法 路径」),由 server.mjs 在解析请求体之前分发
export const early = {
  'GET /api/history': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    const room = data.rooms.find(item => item.id === searchParams.get('room'));
    if (!room || room.id.startsWith('dm:')) reject(404, 'err.roomMissing');
    if (!canEnter(member, room, guildView())) reject(403, 'err.channelMessages');
    const before = searchParams.get('before');
    const cursor = store.messageCursor(before);
    if (cursor?.room !== room.id) reject(400, 'err.params');
    const messages = store.messagesBefore(room.id, cursor.at, before, roomMessageLimit + 1);
    const more = messages.length > roomMessageLimit;
    return reply(res, 200, { messages: more ? messages.slice(1) : messages, more });
  },
  'GET /api/dm': ({ res, member, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams());
    // 对方已退团 / 被踢也能查看历史(有过私聊即可);从未存在的对象仍 400
    const peer = text(searchParams.get('peer'), 64);
    const key = peer && peer !== member.id ? dmKey(member.id, peer) : '';
    if (!key || (!data.members.some(item => item.id === peer) && !store.latestDm(key, 1).length)) reject(400, 'err.dmPeer');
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
    return reply(res, 200, { messages: more ? messages.slice(1) : messages, more });
  },
  'GET /api/dms': ({ res, member }) => {
    if (!member) reject(401, 'err.join', termParams());
    return reply(res, 200, { conversations: store.dmConversations(member.id) });
  },
};

export const routes = {
  '/api/message': ({ input, actor }) => {
    const room = data.rooms.find(item => item.id === input.room);
    if (room && !canEnter(actor, room, guildView())) reject(403, 'err.channelMessages');
    if (isMutedIn(actor, room)) reject(403, 'err.muted');
    if (!room) reject(400, 'err.messageRoom');
    const content = text(input.text, 500);
    const extras = messageExtras(actor, input, room.id, content);
    if (!content && !extras.image) reject(400, 'err.messageRoom');
    // @某人:以正文扫描为准(前端补全传入的 mentions 只要确实写在正文里,必然也会被扫描命中);@全体:MA+,CA/CA2 限管辖频道
    const mentions = scanMentions(content, actor);
    const everyone = Boolean(input.everyone) && /@(全体成员|everyone)/.test(content) && manages(actor, room);
    limitMember(messageAttempts, actor.id, 10_000, 5, 'err.messageRate');
    const message = { id: randomUUID(), author: actor.id, authorName: actor.name, room: room.id, text: content, at: Date.now(), ...extras,
      ...(mentions.length && { mentions }), ...(everyone && { everyone }) };
    const messages = [...data.messages, message].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (messages.filter(item => item.room === room.id).length > roomMessageLimit) {
      messages.splice(messages.findIndex(item => item.room === room.id), 1);
    }
    persist({ ...data, messages }, () => store.addMessage(message));
  },
  '/api/dm': ({ res, input, actor }) => {
    // 全服禁言不能发私聊(单个频道禁言不影响)
    if (actor.muted) reject(403, 'err.muted');
    const to = text(input.to, 64);
    if (to === actor.id || !data.members.some(item => item.id === to)) reject(400, 'err.dmPeer');
    const content = text(input.text, 500);
    const extras = messageExtras(actor, input, dmKey(actor.id, to), content);
    if (!content && !extras.image) reject(400, 'err.messageEmpty');
    limitMember(messageAttempts, actor.id, 10_000, 5, 'err.messageRate');
    const message = { id: randomUUID(), author: actor.id, authorName: actor.name, room: dmKey(actor.id, to), to, text: content, at: Date.now(), ...extras };
    store.addMessage(message);
    tell(actor.id, 'dm', message);
    tell(to, 'dm', message);
    return reply(res, 200, { message });
  },
  '/api/read': ({ res, input, actor }) => {
    // 已读位置:只前进不后退,多端同步
    const room = conversation(actor, input.room);
    limitMember(readAttempts, actor.id, 10_000, 30, 'err.readRate');
    const at = Math.min(Number(input.at) || 0, Date.now());
    if (at <= (actor.reads?.[room] || 0)) return reply(res, 200, { ok: true });
    const reads = { ...actor.reads, [room]: at };
    persist({ ...data, members: data.members.map(item => item.id === actor.id ? { ...item, reads } : item) });
    // 已读位置只有本人需要:只推给本人的连接并同步已发送指纹,不触发全员推送
    for (const stream of streams.get(actor.id) || []) {
      event(stream, 'patch', { now: Date.now(), set: { reads }, lists: {} });
      if (sent.has(stream)) sent.get(stream).reads = JSON.stringify(reads);
    }
    return reply(res, 200, { ok: true });
  },
  '/api/typing': ({ res, input, actor }) => {
    // 正在输入:只推给能看到该会话的其他在线成员,不存库
    const room = conversation(actor, input.room);
    const channel = data.rooms.find(item => item.id === room);
    if (channel && isMutedIn(actor, channel)) reject(403, 'err.muted');
    if (!channel && actor.muted) reject(403, 'err.muted');
    limitMember(typingAttempts, actor.id, 10_000, 10, 'err.typingRate');
    const payload = { room, member: actor.id, at: Date.now() };
    const guild = guildView();
    for (const id of streams.keys()) {
      if (id === actor.id) continue;
      const member = data.members.find(item => item.id === id);
      if (channel ? member && canEnter(member, channel, guild) : room === dmKey(actor.id, id)) tell(id, 'typing', payload);
    }
    return reply(res, 200, { ok: true });
  },
  '/api/react': ({ res, input, actor }) => {
    const found = data.messages.find(item => item.id === input.message) || store.getMessage(text(input.message, 64));
    if (!found) reject(404, 'err.messageMissing');
    conversation(actor, found.room);
    if (!reactions.includes(input.emoji)) reject(400, 'err.params');
    limitMember(reactAttempts, actor.id, 10_000, 20, 'err.reactRate');
    const who = found.reactions?.[input.emoji] || [];
    const nextWho = who.includes(actor.id) ? who.filter(id => id !== actor.id) : [...who, actor.id];
    const all = { ...found.reactions, [input.emoji]: nextWho };
    if (!nextWho.length) delete all[input.emoji];
    const { reactions: _, ...rest } = found;
    const message = Object.keys(all).length ? { ...rest, reactions: all } : rest;
    store.updateMessage(message);
    // 近 50 条在内存窗口里的频道消息随增量推送更新;其余(翻出的历史、私聊)靠 message-update 事件
    if (data.messages.some(item => item.id === message.id)) {
      persist({ ...data, messages: data.messages.map(item => item.id === message.id ? message : item) });
      notify();
    }
    const channel = data.rooms.find(item => item.id === message.room);
    const guild = guildView();
    for (const id of streams.keys()) {
      const member = data.members.find(item => item.id === id);
      if (channel ? member && canEnter(member, channel, guild) : message.room === dmKey(message.author, message.to) && [message.author, message.to].includes(id)) tell(id, 'message-update', { message });
    }
    return reply(res, 200, { ok: true });
  },
  '/api/message-delete': ({ input, actor }) => {
    // 撤回 / 删除消息:库里与内存窗口一并删除,附带的聊天图立即删除
    const id = text(input.message, 64);
    const found = data.messages.find(item => item.id === id) || store.getMessage(id);
    if (!found) reject(404, 'err.messageMissing');
    const channel = data.rooms.find(item => item.id === found.room);
    // 公屏需可进频道;私聊只有双方可见(对方已退团时本人仍可撤回)
    if (channel) conversation(actor, found.room);
    else if (found.room !== dmKey(found.author, found.to) || ![found.author, found.to].includes(actor.id)) reject(403, 'err.deleteMessage');
    const author = data.members.find(item => item.id === found.author);
    if (!canDeleteMessage(actor, found, channel, author)) reject(403, 'err.deleteMessage');
    // 回复过它的消息:引用快照只留 id 与已删除标记,不留正文和图片标记(内存窗口与库里同步抹除)
    const messages = data.messages.filter(item => item.id !== id)
      .map(item => (item.room === found.room && item.reply?.id === id ? { ...item, reply: { id, deleted: true } } : item));
    const next = { ...data, messages };
    const write = () => {
      store.deleteMessage(id);
      store.clearReplyTarget(found.room, id);
      if (found.image) store.dropFile(found.image);
    };
    // 管理员删他人消息记日志:只记频道与原作者,不记正文
    persist(found.author === actor.id ? next : withLog(next, actor, 'log.deleteMessage', { name: author?.name || found.authorName || '' }, channel.name), write);
    const guild = guildView();
    for (const streamId of streams.keys()) {
      const member = data.members.find(item => item.id === streamId);
      if (channel ? member && canEnter(member, channel, guild) : [found.author, found.to].includes(streamId)) tell(streamId, 'message-delete', { id, room: found.room });
    }
  },
  '/api/upload': ({ res, input, actor }) => {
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
    if (input.purpose === 'avatar') {
      old = actor.avatar;
      next = { ...data, members: data.members.map(item => item.id === actor.id ? { ...item, avatar: id } : item) };
    } else if (input.purpose === 'room') {
      const room = data.rooms.find(item => item.id === input.room);
      if (!room || !manages(actor, room)) reject(403, 'err.manageRoom');
      old = room.image;
      next = { ...data, rooms: data.rooms.map(item => item.id === room.id ? { ...item, image: id } : item) };
    } else if (input.purpose === 'logo' || input.purpose === 'banner') {
      // 社区标志与头图(侧栏顶部的横幅图):MA 及以上可换
      if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams());
      old = data.settings[input.purpose];
      next = { ...data, settings: { ...data.settings, [input.purpose]: id } };
    } else reject(400, 'err.imageUse');
    limitMember(uploadAttempts, actor.id, 3_600_000, 10, 'err.uploadRate');
    persist(next, () => {
      store.putFile(id, mime, bytes, actor.id);
      if (old) store.dropUnusedFiles(next, [old]);
    });
  },
};
