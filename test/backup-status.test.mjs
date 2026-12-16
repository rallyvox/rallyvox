import assert from 'node:assert/strict';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bot, client, ownerCode, password, startServer, tempDir } from './helpers.mjs';

async function fixture(t, prepare) {
  const dir = tempDir();
  const backups = join(dir, 'backups');
  prepare?.(backups);
  let server = await startServer(dir);
  t.after(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  const admin = client(server.base);
  assert.equal((await admin.post('/api/setup', { token: ownerCode, username: 'owner', password, createGuild: true, guildName: 'Test' })).status, 201);
  async function restart() {
    await server.stop();
    server = await startServer(dir);
    return server.base;
  }
  return { dir, base: server.base, admin, backups, restart };
}

const overview = async admin => (await admin.get('/api/admin/overview')).data.backup;
const empty = { enabled: false, intervalHours: 0, keep: 7, lastAt: null, lastSize: null, lastError: null };

for (const [name, prepare] of [
  ['目录不存在', undefined],
  ['空目录', dir => mkdirSync(dir)],
  ['临时文件、日志、升级和恢复快照、空文件及同名目录', dir => {
    mkdirSync(dir);
    for (const file of ['guild-20261216-120000.db.tmp', 'guild-20261216-120000.db-journal', 'pre-upgrade-20261216-120000.db', 'before-restore-20261216-120000.db']) {
      writeFileSync(join(dir, file), 'ignored');
    }
    writeFileSync(join(dir, 'guild-20261216-120000.db'), '');
    mkdirSync(join(dir, 'guild-20261216-120001.db'));
  }],
]) test(`启动时无正式备份：${name}`, async t => {
  const { admin } = await fixture(t, prepare);
  assert.deepEqual(await overview(admin), empty);
});

test('关闭自动备份也扫描历史文件，按日期和同秒数值序号选择非空备份', async t => {
  const { admin } = await fixture(t, dir => {
    mkdirSync(dir);
    for (const suffix of ['', '-2', '-10']) writeFileSync(join(dir, `guild-20261216-120000${suffix}.db`), 'x' + suffix);
    utimesSync(join(dir, 'guild-20261216-120000-10.db'), 100, 100);
    writeFileSync(join(dir, 'guild-20261215-235959-99.db'), 'older');
    writeFileSync(join(dir, 'guild-20261216-120001.db'), '');
  });
  assert.deepEqual(await overview(admin), { ...empty, lastAt: 100000, lastSize: 4 });
});

test('目录无法读取时服务仍能启动，扫描和本进程备份失败可区分且不暴露本地路径', async t => {
  const { admin, dir } = await fixture(t, path => writeFileSync(path, 'not a directory'));
  assert.deepEqual(await overview(admin), { ...empty, lastError: 'Cannot read backup directory' });
  assert.equal((await admin.post('/api/admin/backup-now')).status, 500);
  const { lastError } = await overview(admin);
  assert(lastError && lastError !== 'Cannot read backup directory' && !lastError.includes(dir));
});

test('真实立即备份后重启，站长概览与 ops 诊断均保留文件时间和大小', async t => {
  const { admin, base, backups, restart } = await fixture(t);
  const { token } = (await admin.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data;
  const { status, data } = await admin.post('/api/admin/backup-now');
  assert.equal(status, 200);
  const stat = statSync(join(backups, data.file));
  const expected = { ...empty, lastAt: Math.trunc(stat.mtimeMs), lastSize: stat.size };
  assert(stat.size > 0);
  assert.deepEqual(data.backup, expected);
  assert.equal(data.at, expected.lastAt);
  const verify = async (base, session) => {
    assert.deepEqual(await overview(session), expected);
    assert.deepEqual((await bot(base, token, 'GET', '/api/v1/diagnostics')).data.backup, expected);
  };
  await verify(base, admin);
  const restarted = await restart();
  const session = client(restarted);
  assert.equal((await session.post('/api/login', { username: 'owner', password })).status, 200);
  await verify(restarted, session);
});
