import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { bot, client, ownerCode, password, startServer, tempDir } from './helpers.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const sha = 'aB12cDeF'.repeat(5);
const builtAt = '2026-12-14T08:00:00Z';

test('构建信息:提交短哈希、自定义标识与时间边界', async t => {
  const dir = tempDir();
  delete process.env.DATA_FILE;
  Object.assign(process.env, { DATA_DIR: dir, BACKUP_INTERVAL_HOURS: '0' });
  const { serverBuildInfo, store } = await import('../server/core.mjs');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(serverBuildInfo({}), { version, build: 'dev', builtAt: null });
  assert.deepEqual(serverBuildInfo({ RALLYVOX_BUILD_SHA: ' ' + sha, RALLYVOX_BUILD_TIME: builtAt + ' ' }), { version, build: 'ab12cde', builtAt });
  for (const [raw, build] of [['ABCDEF0', 'abcdef0'], ['ABCDEF', 'ABCDEF'], [' RC.1_x-2 ', 'RC.1_x-2'], ['x'.repeat(24), 'x'.repeat(24)],
    ['x'.repeat(25), 'dev'], [sha + '1', 'dev'], ['a/b', 'dev'], ['  ', 'dev']]) {
    assert.equal(serverBuildInfo({ RALLYVOX_BUILD_SHA: raw }).build, build);
  }
  const long = builtAt.replace('Z', '.' + '0'.repeat(20) + 'Z');
  assert(!Number.isNaN(Date.parse(long)));
  for (const raw of ['', 'not-a-date', long]) assert.equal(serverBuildInfo({ RALLYVOX_BUILD_TIME: raw }).builtAt, null);
});

test('站长概览与 ops:read 诊断返回同一构建信息,诊断不暴露原始环境或令牌', async t => {
  const dir = tempDir();
  const env = { RALLYVOX_BUILD_SHA: sha, RALLYVOX_BUILD_TIME: builtAt, HOSTNAME: 'private-host.invalid', TURN_SECRET: 'private-turn-secret' };
  const server = await startServer(dir, env);
  t.after(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  const admin = client(server.base);
  assert.equal((await admin.post('/api/setup', { token: ownerCode, username: 'buildowner', password, createGuild: true, guildName: 'Build Test' })).status, 201);
  const overview = await admin.get('/api/admin/overview');
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.data.server, { version, build: 'ab12cde', builtAt });
  const { token } = (await admin.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data;
  const { status, data } = await bot(server.base, token, 'GET', '/api/v1/diagnostics');
  assert.equal(status, 200);
  assert.deepEqual({ version: data.version, build: data.build, builtAt: data.builtAt }, overview.data.server);
  assert.equal(data.node, process.version);
  assert(Number.isInteger(data.uptimeSec));
  const body = JSON.stringify(data);
  for (const secret of [sha, token, ownerCode, env.HOSTNAME, env.TURN_SECRET, dir.replaceAll('\\', '\\\\'), 'buildowner']) assert(!body.includes(secret));
});
