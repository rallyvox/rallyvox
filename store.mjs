// 数据存储:Node 自带的 SQLite(node:sqlite),零 npm 依赖
// 业务层仍以内存对象 data 为准,保存时按对象引用比较新旧数据,只写入变化的行
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// 集合名 → 文档类型
const collections = { members: 'member', rooms: 'room', bans: 'ban', invites: 'invite', logs: 'log', alerts: 'alert' };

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
  `);
  const upsert = db.prepare('INSERT INTO docs (kind, id, pos, body) VALUES (?, ?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET pos = excluded.pos, body = excluded.body');
  const remove = db.prepare('DELETE FROM docs WHERE kind = ? AND id = ?');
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

  const writeMessage = (statement, item) => statement.run(item.id, item.room, item.at, JSON.stringify(item));
  const recentMessages = perRoom => list.all('room').flatMap(row => recent.all(JSON.parse(row.body).id, perRoom))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(row => JSON.parse(row.body));
  const messagesBefore = (room, at, id, limit) => before.all(room, at, at, id, limit).reverse().map(row => JSON.parse(row.body));

  function load() {
    const data = {};
    for (const [name, kind] of Object.entries(collections)) data[name] = list.all(kind).map(row => JSON.parse(row.body));
    data.messages = recentMessages(50);
    data.settings = JSON.parse(list.get('settings')?.body || '{}');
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
      if (prev.settings !== next.settings) upsert.run('settings', 'guild', 0, JSON.stringify(next.settings || {}));
    });
  }

  // 首次启动时导入旧版 guild.json,导入后改名保留
  function migrateJson(file) {
    if (!existsSync(file) || db.prepare('SELECT COUNT(*) AS n FROM docs').get().n) return false;
    const old = JSON.parse(readFileSync(file, 'utf8'));
    save({}, { members: old.members || [], rooms: old.rooms || [], bans: old.bans || [], invites: [], logs: [], settings: {} }, () => {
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

  const putFile = db.prepare('INSERT INTO files (id, mime, size, owner, at, data) VALUES (?, ?, ?, ?, ?, ?)');
  const getFile = db.prepare('SELECT mime, data FROM files WHERE id = ?');
  // 聊天图片(chat- 开头)由消息引用,不参与头像 / 频道图 / 标志的清理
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

  function dropUnusedFiles(state, ids = fileIds.all().map(row => row.id)) {
    const used = new Set([state.settings.logo, state.settings.banner, ...state.members.map(member => member.avatar), ...state.rooms.map(room => room.image)]);
    for (const id of ids) if (id && !used.has(id)) dropFile.run(id);
  }

  return {
    load,
    save,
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
    dropRoomMessages: roomIds => { for (const id of roomIds) dropRoom.run(id); },
    putFile: (id, mime, bytes, owner) => putFile.run(id, mime, bytes.length, owner ?? null, Date.now(), bytes),
    getFile: id => getFile.get(id),
    dropUnusedFiles,
    dropOrphanChatFiles: (olderThanMs = 3_600_000) => dropOrphanChat.run(Date.now() - olderThanMs).changes,
    backup: target => vacuumInto(db, target),
    close: () => db.close(),
  };
}
