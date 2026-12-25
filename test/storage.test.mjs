import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { availableBytes, runOnlineBackup } from '../server/backup.mjs';
import { bot, client, ownerCode, password, startServer, tempDir } from './helpers.mjs';

async function fixture(t, env) {
  const dir = tempDir();
  const { base, stop } = await startServer(dir, env);
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const admin = client(base);
  assert.equal((await admin.post('/api/setup', { token: ownerCode, username: 'owner', password, createGuild: true, guildName: 'Test' })).status, 201);
  return { admin, dir, base };
}

test('chat quota protects staged and referenced files and recovers on delete and clear', async t => {
  const { admin } = await fixture(t, { MAX_IMAGE_STORAGE_MB: '0.5' });
  const bytes = Buffer.alloc(512 * 1024);
  bytes.write('GIF89a');
  const upload = () => admin.post('/api/upload', { purpose: 'chat', data: bytes.toString('base64') });
  const full = async () => {
    const result = await upload();
    assert.deepEqual([result.status, result.data.code], [507, 'err.imageStorageFull']);
  };
  const room = 'lobby';
  for (const action of ['message-delete', 'room-clear']) {
    const { data: { file } } = await upload();
    assert.ok(file);
    await full();
    assert.equal((await admin.post('/api/message', { room, image: file })).status, 200);
    await full();
    const message = (await admin.get('/api/state')).data.messages.find(item => item.image === file);
    assert.deepEqual((await admin.get('/files/' + file)).data, bytes);
    assert.equal((await admin.post('/api/' + action, { room, message: message.id })).status, 200);
  }
  assert.equal((await upload()).status, 200);
});

test('backup checks the WAL and margin before creating or rotating files', async t => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'guild.db');
  const old = join(dir, 'guild-20260101-000000.db');
  writeFileSync(db, 'db');
  writeFileSync(db + '-wal', 'wal');
  writeFileSync(old, 'history');
  const before = readdirSync(dir);
  let checked;
  await assert.rejects(runOnlineBackup(db, dir, 1, path => {
    checked = path;
    return { blocks: 67108864, bavail: 32 * 1024 ** 2 + 4, bsize: 1 };
  }), { code: 'ENOSPC' });
  assert.equal(checked, dir);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(readFileSync(old, 'utf8'), 'history');
  assert.equal(availableBytes(dir, () => { throw new Error('unsupported'); }), Infinity);
});

test('ops diagnostics reports low storage once without paths', async t => {
  const { admin, base, dir } = await fixture(t, { DISK_LOW_MB: '1e15', BACKUP_INTERVAL_HOURS: '24' });
  assert.equal((await admin.post('/api/admin/backup-now')).status, 200);
  const { token } = (await admin.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data;
  const { data } = await bot(base, token, 'GET', '/api/v1/diagnostics');
  const warnings = data.checks.filter(item => item.id === 'disk_low');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, 'warn');
  assert.ok(!JSON.stringify(data).includes(dir));
});

test('manual backup reports insufficient space in the API, backup status and error log', async t => {
  const mock = "import fs from 'node:fs'; fs.statfsSync = () => ({ blocks: 1024, bavail: 0, bsize: 4096 });";
  const { admin, base, dir } = await fixture(t, { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(mock), DISK_LOW_MB: '0' });
  const result = await admin.post('/api/admin/backup-now');
  assert.deepEqual([result.status, result.data.code], [507, 'err.backupSpace']);
  assert.deepEqual(readdirSync(join(dir, 'backups')), []);
  const { token } = (await admin.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data;
  const { data } = await bot(base, token, 'GET', '/api/v1/diagnostics');
  assert.ok(!data.checks.some(item => item.id === 'disk_low'));
  assert.match(data.backup.lastError, /Insufficient disk space/);
  assert.ok(data.recentErrors.some(entry => entry.source === 'backup' && entry.message === data.backup.lastError));
  assert.ok(!JSON.stringify(data).includes(dir));
});

test('unknown filesystem capacity allows backup without a low disk warning', async t => {
  const mock = "import fs from 'node:fs'; fs.statfsSync = () => ({ blocks: 0, bavail: 0, bsize: 512 });";
  const { admin, base } = await fixture(t, { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(mock), BACKUP_INTERVAL_HOURS: '24' });
  assert.equal((await admin.post('/api/admin/backup-now')).status, 200);
  const { token } = (await admin.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data;
  const { data } = await bot(base, token, 'GET', '/api/v1/diagnostics');
  assert.ok(!data.checks.some(item => item.id === 'disk_low'));
});
