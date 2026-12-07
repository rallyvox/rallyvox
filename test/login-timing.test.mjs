// 登录防用户名枚举(任务 45a L2):用户名不存在时也照样对假哈希跑一次 scrypt,再回 403 err.credentials。
// 进程内导入服务端模块(临时数据目录),用 setScryptForTest 记下每次派生
import assert from 'node:assert/strict';
import { scrypt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { tempDir } from './helpers.mjs';

const dir = tempDir();
// 须在导入服务端模块之前设好:core.mjs 导入时即按 DATA_DIR 打开数据库
delete process.env.DATA_FILE;
process.env.DATA_DIR = dir;
process.env.BACKUP_INTERVAL_HOURS = '0';
const { login, setScryptForTest } = await import('../server/auth.mjs');
const { store } = await import('../server/core.mjs');
after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L2:用户名不存在时仍对 16 字节盐的假哈希派生一次,再回 403 err.credentials', async () => {
  const real = promisify(scrypt);
  const salts = [];
  setScryptForTest((secret, salt, length) => {
    salts.push(salt.length);
    return real(secret, salt, length);
  });
  await assert.rejects(login(null, { password: 'whatever-password' }, 'nobody', ''), { status: 403, code: 'err.credentials' });
  assert.deepEqual(salts, [16]);
});
