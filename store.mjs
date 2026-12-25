// 数据存储:Node 自带的 SQLite(node:sqlite),零 npm 依赖
// 业务层仍以内存对象 data 为准,保存时按对象引用比较新旧数据,只写入变化的行
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// 集合名 → 文档类型(单服多社区:社区、全局账号、成员关系;频道 / 黑名单 / 邀请 / 日志 / 作战通知带 guildId)
const collections = { guilds: 'guild', users: 'user', memberships: 'membership', rooms: 'room', bans: 'ban', invites: 'invite', logs: 'log', alerts: 'alert' };
// 旧版成员记录里属于「成员关系」的字段(groups 为本社区横向权限组,lastRoomId 为本社区上次进入的语音频道);其余都归全局账号
export const membershipKeys = ['role', 'scope', 'muted', 'mutedIn', 'joinedAt', 'groups', 'temp', 'lastRoomId'];
// 社区作用域的集合:迁移时补 guildId
const scopedKinds = ['room', 'ban', 'invite', 'log', 'alert'];

// 在线备份:VACUUM INTO 把运行中的数据库导出为单文件一致快照,不阻塞读写。
// 先写同目录临时文件再改名,失败时不留残余
export function vacuumInto(db, target) {
  const temp = `${target}.tmp`;
  rmSync(temp, { force: true });
  try {
    db.exec(`VACUUM INTO '${temp.replaceAll("'", "''")}'`);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function openStore(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'guild.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS docs (kind TEXT NOT NULL, id TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, PRIMARY KEY (kind, id));
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, owner TEXT, at INTEGER NOT NULL, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, room TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_room_at ON messages (room, at, id);
    CREATE INDEX IF NOT EXISTS messages_dm_second ON messages (substr(room, instr(substr(room, 4), ':') + 4)) WHERE room GLOB 'dm:*';
    CREATE INDEX IF NOT EXISTS messages_image ON messages (json_extract(body, '$.image')) WHERE json_extract(body, '$.image') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS messages_reply ON messages (room, json_extract(body, '$.reply.id')) WHERE json_extract(body, '$.reply.id') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS voice_logs (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, user_name TEXT NOT NULL, action TEXT NOT NULL,
      room_id TEXT NOT NULL, room_name TEXT NOT NULL, from_room_id TEXT, from_room_name TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS voice_logs_guild_at ON voice_logs (guild_id, at DESC, id DESC);
  `);
  const upsert = db.prepare('INSERT INTO docs (kind, id, pos, body) VALUES (?, ?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET pos = excluded.pos, body = excluded.body');
  const remove = db.prepare('DELETE FROM docs WHERE kind = ? AND id = ?');
  const updateDoc = db.prepare('UPDATE docs SET body = ? WHERE kind = ? AND id = ?');
  const list = db.prepare('SELECT body FROM docs WHERE kind = ? ORDER BY pos, id');
  const insertMessage = db.prepare('INSERT INTO messages (id, room, at, body) VALUES (?, ?, ?, ?)');
  const importMessage = db.prepare('INSERT OR IGNORE INTO messages (id, room, at, body) VALUES (?, ?, ?, ?)');
  const messageCursor = db.prepare('SELECT room, at FROM messages WHERE id = ?');
  // 逐频道取尾部,直接命中 messages_room_at;不随历史消息总量变慢
  const recent = db.prepare('SELECT body, at, id FROM messages WHERE room = ? ORDER BY at DESC, id DESC LIMIT ?');
  const before = db.prepare(`
    SELECT body FROM messages WHERE room = ? AND (at < ? OR (at = ? AND id < ?))
    ORDER BY at DESC, id DESC LIMIT ?
  `);
  const latestDm = db.prepare('SELECT body FROM messages WHERE room = ? ORDER BY at DESC, id DESC LIMIT ?');
  // 分号紧接冒号，半开区间精确匹配第一位成员；第二位成员走后段索引。
  const dmConversations = db.prepare(`
    SELECT room, body FROM (
      SELECT room, body, at, id, ROW_NUMBER() OVER (PARTITION BY room ORDER BY at DESC, id DESC) AS row_num
      FROM messages WHERE (room >= ? AND room < ?)
        OR (room GLOB 'dm:*' AND substr(room, instr(substr(room, 4), ':') + 4) = ?)
    ) WHERE row_num = 1 ORDER BY at DESC, id DESC
  `);
  const dropRoom = db.prepare('DELETE FROM messages WHERE room = ?');
  // 公屏保留时长到期:只删给定频道 id(某个社区自己的频道)里早于截止时间的,私聊键(dm: 开头)不会出现在列表里
  const pruneRooms = db.prepare('DELETE FROM messages WHERE room IN (SELECT value FROM json_each(?)) AND at < ?');

  const writeMessage = (statement, item) => statement.run(item.id, item.room, item.at, JSON.stringify(item));
  const recentMessages = perRoom => list.all('room').flatMap(row => recent.all(JSON.parse(row.body).id, perRoom))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(row => JSON.parse(row.body));
  const messagesBefore = (room, at, id, limit) => before.all(room, at, at, id, limit).reverse().map(row => JSON.parse(row.body));

  function load() {
    const data = {};
    for (const [name, kind] of Object.entries(collections)) data[name] = list.all(kind).map(row => JSON.parse(row.body));
    data.messages = recentMessages(50);
    data.system = JSON.parse(db.prepare("SELECT body FROM docs WHERE kind = 'settings' AND id = 'system'").get()?.body || '{}');
    return data;
  }

  function transaction(write) {
    db.exec('BEGIN');
    try {
      write();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const legacyMessages = list.all('message');
  if (legacyMessages.length) transaction(() => {
    for (const row of legacyMessages) writeMessage(importMessage, JSON.parse(row.body));
    db.exec("DELETE FROM docs WHERE kind = 'message'");
  });

  // 只写入有变化的文档;关联写入也在同一个事务里完成
  function save(prev, next, write) {
    transaction(() => {
      write?.(next);
      for (const [name, kind] of Object.entries(collections)) {
        const before = prev[name] || [];
        const after = next[name] || [];
        if (before === after) continue;
        const old = new Map(before.map(item => [item.id, item]));
        after.forEach((item, index) => {
          if (old.get(item.id) !== item) upsert.run(kind, item.id, name === 'logs' || name === 'alerts' ? item.at : index, JSON.stringify(item));
          old.delete(item.id);
        });
        for (const id of old.keys()) remove.run(kind, id);
      }
      if (prev.system !== next.system) upsert.run('settings', 'system', 0, JSON.stringify(next.system || {}));
    });
  }

  // 首次启动时导入旧版 guild.json,导入后改名保留
  function migrateJson(file) {
    if (!existsSync(file) || db.prepare('SELECT COUNT(*) AS n FROM docs').get().n) return false;
    const old = JSON.parse(readFileSync(file, 'utf8'));
    // 按旧版(单社区)文档写入,随后由 migrateTerms / migrateGuilds 依次升级
    transaction(() => {
      for (const [name, kind] of [['members', 'member'], ['rooms', 'room'], ['bans', 'ban']]) (old[name] || []).forEach((item, index) => upsert.run(kind, item.id, index, JSON.stringify(item)));
      for (const item of old.messages || []) writeMessage(importMessage, item);
    });
    renameSync(file, `${file}.migrated`);
    return true;
  }

  // 只迁移一次，避免新实例注册首位成员后被当作旧实例。
  function migrateTerms() {
    if (db.prepare('PRAGMA user_version').get().user_version >= 1) return;
    transaction(() => {
      if (db.prepare("SELECT 1 FROM docs WHERE kind = 'member' LIMIT 1").get()) {
        const settings = JSON.parse(list.get('settings')?.body || '{}');
        if (!settings.term) upsert.run('settings', 'guild', 0, JSON.stringify({ ...settings, term: '公会', termEn: settings.termEn || 'Guild' }));
      }
      db.exec('PRAGMA user_version = 1');
    });
  }

  // 单社区 → 单服多社区(user_version 2),单事务一次完成:原社区成为默认社区 'default',
  // 成员拆成全局账号(沿用原 id)+ 成员关系,频道 / 黑名单 / 邀请 / 日志 / 作战通知补 guildId。全新空库只记版本号,由 core 初始化默认社区
  function migrateGuilds() {
    if (db.prepare('PRAGMA user_version').get().user_version >= 2) return false;
    const legacy = db.prepare("SELECT 1 FROM docs WHERE (kind = 'settings' AND id = 'guild') OR kind IN ('member', 'room') LIMIT 1").get();
    transaction(() => {
      if (legacy) {
        const settings = JSON.parse(db.prepare("SELECT body FROM docs WHERE kind = 'settings' AND id = 'guild'").get()?.body || '{}');
        const members = list.all('member').map(row => JSON.parse(row.body));
        const now = Date.now();
        const owner = members.find(item => item.role === 'owner');
        upsert.run('guild', 'default', 0, JSON.stringify({ ...settings, id: 'default', createdAt: settings.createdAt || now, ownerId: owner?.id || null }));
        members.forEach((member, index) => {
          const user = {};
          const membership = { id: `default:${member.id}`, guildId: 'default', userId: member.id };
          for (const [key, value] of Object.entries(member)) {
            if (key === 'reads') continue;
            if (membershipKeys.includes(key)) membership[key] = value;
            else user[key] = value;
          }
          // 已读位置:频道归成员关系,私聊(dm: 开头)归全局账号
          const reads = Object.entries(member.reads || {});
          const read = Object.fromEntries(reads.filter(([key]) => !key.startsWith('dm:')));
          const dmRead = Object.fromEntries(reads.filter(([key]) => key.startsWith('dm:')));
          if (Object.keys(read).length) membership.read = read;
          if (Object.keys(dmRead).length) user.dmRead = dmRead;
          user.createdAt ??= member.joinedAt || now;
          if (member.role === 'owner') user.superAdmin = true;
          upsert.run('user', member.id, index, JSON.stringify(user));
          upsert.run('membership', membership.id, index, JSON.stringify(membership));
        });
        for (const kind of scopedKinds) {
          for (const row of db.prepare('SELECT id, pos, body FROM docs WHERE kind = ?').all(kind)) {
            upsert.run(kind, row.id, row.pos, JSON.stringify({ ...JSON.parse(row.body), guildId: 'default' }));
          }
        }
        db.exec("DELETE FROM docs WHERE kind = 'member' OR (kind = 'settings' AND id = 'guild')");
      }
      upsert.run('settings', 'system', 0, JSON.stringify({ defaultGuildId: 'default', allowUserCreateGuild: false, maxGuildsPerUser: 3 }));
      db.exec('PRAGMA user_version = 2');
    });
    return Boolean(legacy);
  }

  const putFile = db.prepare('INSERT INTO files (id, mime, size, owner, at, data) VALUES (?, ?, ?, ?, ?, ?)');
  const getFile = db.prepare('SELECT mime, data FROM files WHERE id = ?');
  // 聊天图片(chat- 开头)由消息引用,不参与头像 / 频道图 / 标志的清理
  const chatBytes = db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM files WHERE id LIKE 'chat-%'");
  const fileIds = db.prepare("SELECT id FROM files WHERE id NOT LIKE 'chat-%'");
  const fileOwner = db.prepare('SELECT owner FROM files WHERE id = ?');
  const getMessage = db.prepare('SELECT body FROM messages WHERE id = ?');
  const updateMessage = db.prepare('UPDATE messages SET body = ? WHERE id = ?');
  const dropFile = db.prepare('DELETE FROM files WHERE id = ?');
  const deleteMessage = db.prepare('DELETE FROM messages WHERE id = ?');
  // 被删消息的回复引用:只留 id 与已删除标记
  const clearReply = db.prepare(`UPDATE messages SET body = json_set(body, '$.reply', json_object('id', ?2, 'deleted', json('true')))
    WHERE room = ?1 AND json_extract(body, '$.reply.id') = ?2`);
  // 上传后没发出去的聊天图片:超过时限且没有任何消息引用
  const dropOrphanChat = db.prepare(`DELETE FROM files WHERE id LIKE 'chat-%' AND at < ?
    AND id NOT IN (SELECT json_extract(body, '$.image') FROM messages WHERE json_extract(body, '$.image') IS NOT NULL)`);

  // 所有社区的标志与头图、所有账号的头像、所有频道的图片都算在用
  function dropUnusedFiles(state, ids = fileIds.all().map(row => row.id)) {
    const used = new Set([...state.guilds.flatMap(guild => [guild.logo, guild.banner]), ...state.users.map(user => user.avatar), ...state.rooms.map(room => room.image)]);
    for (const id of ids) if (id && !used.has(id)) dropFile.run(id);
  }
  // 聊天图片所在的会话(频道 id 或私聊键):给 /files/chat-* 的访问校验用;没被任何消息引用时为 undefined
  const imageRoom = db.prepare("SELECT room FROM messages WHERE json_extract(body, '$.image') = ? LIMIT 1");
  const roomImages = db.prepare("SELECT json_extract(body, '$.image') AS image FROM messages WHERE room = ? AND json_extract(body, '$.image') IS NOT NULL");
  // 语音进出日志:独立表,不进内存 data、不随快照下发,按需分页查询
  const insertVoiceLog = db.prepare(`INSERT INTO voice_logs (id, guild_id, user_id, user_name, action, room_id, room_name, from_room_id, from_room_name, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // 成员、频道(进入的或离开的频道)、游标都可不传(NULL 即不过滤)
  const voiceLogPage = db.prepare(`SELECT id, user_id AS userId, user_name AS userName, action, room_id AS roomId, room_name AS roomName,
    from_room_id AS fromRoomId, from_room_name AS fromRoomName, at FROM voice_logs
    WHERE guild_id = ?1 AND (?2 IS NULL OR user_id = ?2) AND (?3 IS NULL OR room_id = ?3 OR from_room_id = ?3) AND (?4 IS NULL OR at < ?4 OR (at = ?4 AND id < ?5))
    ORDER BY at DESC, id DESC LIMIT ?6`);
  // 外部接口增量拉取:按写入顺序(rowid 自增)从旧到新,只取游标之后的
  const voiceLogsAfter = db.prepare(`SELECT rowid AS seq, id, user_id AS userId, user_name AS userName, action, room_id AS roomId, room_name AS roomName,
    from_room_id AS fromRoomId, from_room_name AS fromRoomName, at FROM voice_logs WHERE guild_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`);
  const pruneVoiceAge = db.prepare('DELETE FROM voice_logs WHERE at < ?');
  const pruneVoiceCount = db.prepare(`DELETE FROM voice_logs WHERE id IN (SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY guild_id ORDER BY at DESC, id DESC) AS row_num FROM voice_logs) WHERE row_num > ?)`);
  const dropGuildVoice = db.prepare('DELETE FROM voice_logs WHERE guild_id = ?');

  return {
    load,
    save,
    saveRead(kind, item) {
      const result = updateDoc.run(JSON.stringify(item), kind, item.id);
      if (!result.changes) throw new Error('Missing read cursor owner');
    },
    migrateJson,
    migrateTerms,
    addMessage: item => writeMessage(insertMessage, item),
    getMessage: id => { const row = getMessage.get(id); return row && JSON.parse(row.body); },
    updateMessage: item => updateMessage.run(JSON.stringify(item), item.id),
    deleteMessage: id => deleteMessage.run(id),
    clearReplyTarget: (room, targetId) => clearReply.run(room, targetId),
    dropFile: id => dropFile.run(id),
    fileOwner: id => fileOwner.get(id)?.owner,
    recentMessages,
    messageCursor: id => messageCursor.get(id),
    messagesBefore,
    latestDm: (key, limit) => latestDm.all(key, limit).reverse().map(row => JSON.parse(row.body)),
    dmConversations: memberId => dmConversations.all(`dm:${memberId}:`, `dm:${memberId};`, memberId).map(({ room, body }) => {
      const [, a, b] = room.split(':');
      return { peer: memberId === a ? b : a, last: JSON.parse(body) };
    }),
    // 删频道 / 删社区:连同这些频道消息里的聊天图一起删
    dropRoomMessages: roomIds => {
      for (const id of roomIds) {
        for (const { image } of roomImages.all(id)) dropFile.run(image);
        dropRoom.run(id);
      }
    },
    // 返回删除条数;其中的聊天图由调用方随后用 dropOrphanChatFiles 回收
    pruneRoomMessages: (roomIds, cutoffAt) => pruneRooms.run(JSON.stringify(roomIds), cutoffAt).changes,
    imageRoom: id => imageRoom.get(id)?.room,
    addVoiceLog: item => insertVoiceLog.run(item.id, item.guildId, item.userId, item.userName, item.action, item.roomId, item.roomName, item.fromRoomId ?? null, item.fromRoomName ?? null, item.at),
    listVoiceLogs: ({ guildId, userId, roomId, beforeAt, beforeId, limit }) => voiceLogPage.all(guildId, userId ?? null, roomId ?? null, beforeAt ?? null, beforeId ?? null, limit),
    voiceLogsAfter: (guildId, after, limit) => voiceLogsAfter.all(guildId, after, limit),
    // 超过 maxAgeMs 的删掉,每个社区只留最近 maxPerGuild 条;返回删除条数
    pruneVoiceLogs: (maxAgeMs, maxPerGuild) => {
      let changes = 0;
      transaction(() => {
        changes = pruneVoiceAge.run(Date.now() - maxAgeMs).changes + pruneVoiceCount.run(maxPerGuild).changes;
      });
      return changes;
    },
    // 解散社区:在 persist 的写库回调里调用,与社区数据同一事务删除
    dropGuildVoiceLogs: guildId => dropGuildVoice.run(guildId),
    migrateGuilds,
    chatFilesBytes: () => chatBytes.get().bytes,
    putFile: (id, mime, bytes, owner) => putFile.run(id, mime, bytes.length, owner ?? null, Date.now(), bytes),
    getFile: id => getFile.get(id),
    dropUnusedFiles,
    dropOrphanChatFiles: (olderThanMs = 3_600_000) => dropOrphanChat.run(Date.now() - olderThanMs).changes,
    // 数据库文件路径:在线备份在工作线程里另开连接导出(server/backup-worker.mjs),不占主线程
    path: join(dir, 'guild.db'),
    close: () => db.close(),
  };
}
