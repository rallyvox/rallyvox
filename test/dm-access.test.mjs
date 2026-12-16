import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { client, ownerCode, password, startServer, tempDir } from './helpers.mjs';

test('跨社区私聊：列表与历史只返回发送权限、粗粒度原因和共同成员昵称，发送和输入实时校验', async t => {
  const dir = tempDir();
  const server = await startServer(dir);
  t.after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = client(server.base), alice = client(server.base), bob = client(server.base);
  async function post(who, path, body, headers) {
    const { status, data } = await who.post(path, body, headers);
    assert.ok([200, 201].includes(status), JSON.stringify(data));
    return data;
  }
  const setup = await post(owner, '/api/setup', { token: ownerCode, username: 'owner1', password, createGuild: true, guildName: 'Alpha' });
  const alpha = { 'X-Guild-Id': setup.state.guild.id };
  const register = async (who, username) => (await post(who, '/api/register', { username, password, invite: setup.inviteCode, name: username })).member.id;
  const me = await register(alice, 'alice');
  const peer = await register(bob, 'bobby');
  const { message } = await post(bob, '/api/dm', { to: me, text: 'hello' });
  const beta = { 'X-Guild-Id': (await post(owner, '/api/guilds', { name: 'Beta' })).guild.id };
  const { code } = await post(owner, '/api/invites', { role: 'member' }, beta);
  await post(alice, '/api/guilds/join', { code });
  await post(bob, '/api/profile', { name: 'NewName' });

  async function check(reason) {
    const meta = { canSend: !reason, reason, ...(reason !== 'dmStranger' && { peerName: 'NewName' }) };
    const history = await alice.get(`/api/dm?peer=${peer}`, beta);
    const list = await alice.get('/api/dms', beta);
    assert.deepEqual([history.status, list.status], [200, 200]);
    assert.deepEqual(history.data, { messages: [message], more: false, ...meta });
    assert.deepEqual(list.data, { conversations: [{ peer, last: message, ...meta }] });
    const older = await alice.get(`/api/dm?peer=${peer}&before=${message.id}`, beta);
    assert.deepEqual(older.data, { messages: [], more: false, ...meta });
    if (!reason) return;
    for (const [path, body] of [['/api/dm', { to: peer, text: 'no' }], ['/api/typing', { room: message.room }]]) {
      const denied = await alice.post(path, body, beta);
      assert.deepEqual([denied.status, denied.data.code], [403, `err.${reason}`]);
    }
  }
  await check(null);
  await post(owner, '/api/guild', { name: 'Alpha', dmPolicy: 'staffOnly' }, alpha);
  await check('dmRestricted');
  await post(bob, '/api/guilds/join', { code });
  await check(null);
  await post(owner, '/api/moderate', { action: 'mute', member: me }, alpha);
  await check('muted');
  await post(bob, '/api/guilds/leave', { guild: beta['X-Guild-Id'] });
  await check('muted');
  await post(owner, '/api/moderate', { action: 'unmute', member: me }, alpha);
  await check('dmRestricted');
  await post(bob, '/api/guilds/leave', { guild: alpha['X-Guild-Id'] });
  await check('dmStranger');
  const { link } = await post(owner, '/api/temp-links', { roomId: 'team-a' }, alpha);
  const guest = client(server.base);
  const visitor = await post(guest, '/api/temp-join', { code: link.code, name: 'visitor' });
  assert.equal((await guest.get(`/api/dm?peer=${me}`)).status, 403);
  assert.equal((await guest.post('/api/dm', { to: me, text: 'no' })).status, 403);
  assert.equal((await alice.post('/api/dm', { to: visitor.member.id, text: 'no' })).status, 403);
});
