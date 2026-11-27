// 在线备份:定时任务用的 runOnlineBackup,以及部署脚本 / 运维手动执行的命令行入口
//   node server/backup.mjs <数据目录> <目标文件>
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { vacuumInto } from '../store.mjs';

// 导出到 dir/guild-YYYYMMDD-HHMMSS.db(本地时间;同一秒内重复则加序号),只保留最新的 keep 份
export function runOnlineBackup(store, dir, keep) {
  mkdirSync(dir, { recursive: true });
  const at = Date.now();
  const now = new Date(at);
  const pad = value => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const existing = readdirSync(dir).filter(name => /^guild-\d{8}-\d{6}(-\d+)?\.db$/.test(name));
  // 同一秒内的序号:首份不带,之后 -2、-3…;取已有最大序号加一,不复用被清掉的名字
  const serial = name => Number(name.slice(22, -3)) || 1;
  const same = existing.filter(name => name.startsWith(`guild-${stamp}`)).map(serial);
  const name = same.length ? `guild-${stamp}-${Math.max(...same) + 1}.db` : `guild-${stamp}.db`;
  const file = join(dir, name);
  store.backup(file);
  const order = name => name.slice(6, 21) + String(serial(name)).padStart(6, '0');
  const sorted = [...existing, name].sort((a, b) => (order(a) < order(b) ? -1 : 1));
  for (const old of sorted.slice(0, -keep)) rmSync(join(dir, old));
  return { file, size: statSync(file).size, at };
}

// 命令行:直接打开数据库导出,不经 openStore(不触发建表与迁移)。
// 不能用只读连接:服务端没在运行时,只读连接会建出 -wal / -shm 却无权清理,
// 部署脚本以 root 运行,留下的文件归 root,服务用户随后就打不开数据库
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dataDir, target] = process.argv.slice(2);
  if (!dataDir || !target) {
    console.error('用法:node server/backup.mjs <数据目录> <目标文件>');
    process.exit(2);
  }
  const db = new DatabaseSync(join(dataDir, 'guild.db'));
  try {
    vacuumInto(db, target);
  } finally {
    db.close();
  }
}
