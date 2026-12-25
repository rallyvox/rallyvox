// 在线备份:工作线程导出 vacuumAsync、定时任务用的 runOnlineBackup,以及部署脚本 / 运维手动执行的命令行入口
//   node server/backup.mjs <数据目录> <目标文件>
import { DatabaseSync } from 'node:sqlite';
import fs, { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { vacuumInto } from '../store.mjs';

export function availableBytes(dir, statfs = fs.statfsSync) {
  try {
    const { blocks, bavail, bsize } = statfs(dir);
    if (Number.isFinite(blocks) && blocks > 0 && Number.isFinite(bavail) && bavail >= 0
        && Number.isFinite(bsize) && bsize > 0) return bavail * bsize;
  } catch {
    // Some filesystems cannot report free space.
  }
  return Infinity;
}

function checkSpace(dbPath, target, statfs) {
  const free = availableBytes(dirname(target), statfs);
  if (free === Infinity) return;
  let bytes = statSync(dbPath).size;
  try {
    bytes += statSync(dbPath + '-wal').size;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const required = Math.max(bytes + 32 * 1024 ** 2, Math.ceil(bytes * 1.25));
  if (free < required) throw Object.assign(new Error('Insufficient disk space for backup'), { code: 'ENOSPC' });
}

// 进程内单飞:同一时刻只跑一份导出(定时备份、立即备份、下载快照共用),防连续触发打满磁盘 IO
let backupInFlight = false;
// 在工作线程里另开连接执行 VACUUM INTO(大库要几秒到几十秒,放主线程会卡住信令、SSE 心跳与开麦)。
// 已有导出在跑时抛出带 busy 的错误,由调用方决定回 409 还是跳过本轮
export async function vacuumAsync(dbPath, target, statfs) {
  if (backupInFlight) throw Object.assign(new Error('backup already running'), { busy: true });
  checkSpace(dbPath, target, statfs);
  backupInFlight = true;
  try {
    await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./backup-worker.mjs', import.meta.url), { workerData: { dbPath, target } });
      worker.once('error', reject);
      worker.once('exit', code => (code === 0 ? resolve() : reject(new Error(`backup worker exited with code ${code}`))));
    });
  } finally {
    backupInFlight = false;
  }
}

// 导出到 dir/guild-YYYYMMDD-HHMMSS.db(本地时间;同一秒内重复则加序号),只保留最新的 keep 份
export async function runOnlineBackup(dbPath, dir, keep, statfs) {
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
  await vacuumAsync(dbPath, file, statfs);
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
