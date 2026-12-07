// 在线备份的工作线程(由 backup.mjs 的 vacuumAsync 启动):另开一条连接把数据库导出为单文件快照,完成后关连接退出
import { workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { vacuumInto } from '../store.mjs';

const db = new DatabaseSync(workerData.dbPath);
try {
  // 主线程正在写库时最多等 5 秒拿锁
  db.exec('PRAGMA busy_timeout = 5000');
  vacuumInto(db, workerData.target);
} finally {
  db.close();
}
