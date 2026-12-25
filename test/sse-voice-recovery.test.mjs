import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { client, openEvents, ownerCode, password, startServer, tempDir, until } from './helpers.mjs';

// 本地代理只掐断到源站的 TCP 连接，下游 SSE 仍保持打开。
const halfOpen = async (t, base, session, query) => {
  let upstream;
  let stream;
  const proxy = createServer((req, res) => {
    upstream = request(`${base}${req.url}`, { headers: { Cookie: req.headers.cookie } }, source => {
      res.writeHead(source.statusCode, source.headers);
      source.on('error', () => {});
      source.pipe(res, { end: false });
    });
    upstream.on('error', error => res.destroy(error));
    res.on('close', () => upstream.destroy());
    upstream.end();
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    stream?.close();
    const closed = once(proxy, 'close');
    proxy.close();
    proxy.closeAllConnections();
    await closed;
    await stream?.done;
  });
  await once(proxy, 'listening');
  stream = await openEvents(`http://127.0.0.1:${proxy.address().port}`, session, query);
  return { ...stream, cut: () => upstream.destroy() };
};

describe('SSE 语音恢复', () => {
  const dir = tempDir();
  const traceFile = join(dir, 'sfu-trace');
  const releaseFile = join(dir, 'sfu-release');
  let server;
  let owner;
  let alpha;
  let beta;
  let invite;
  let betaInvite;
  const inGuild = guild => ({ 'X-Guild-Id': guild });
  const state = async (session, guild = alpha) => (await session.get('/api/state', inGuild(guild))).data;
  const ok = (res, status = 200) => {
    assert.equal(res.status, status, JSON.stringify(res.data));
    return res.data;
  };
  const register = async (name, both = false) => {
    const session = client(server.base);
    const { member } = ok(await session.post('/api/register', { username: name, name, password, invite }), 201);
    if (both) ok(await session.post('/api/guilds/join', { code: betaInvite }));
    return { session, id: member.id };
  };
  const query = (client, guild, resume, hint) => `?${new URLSearchParams({ guild, ...(client && { client }), ...(resume && { resume: '1', ...hint }) })}`;
  const initial = async stream => {
    await until(() => stream.events.some(item => item.event === 'state'), 'SSE 首帧 state');
    return stream.events.find(item => item.event === 'state').data;
  };
  const open = async (t, session, page, guild = alpha, resume = false, hint) => {
    const stream = await openEvents(server.base, session, query(page, guild, resume, hint));
    t.after(async () => { stream.close(); await stream.done; });
    return stream;
  };
  const offline = (session, guild = alpha) => until(async () => !(await state(session, guild)).member.online, '源站收到 SSE 断开');
  const enter = async (session, room = 'team-a') => ok(await session.post('/api/room', { room }, inGuild(alpha)));
  const offer = (session, sdp = 'v=0') => session.post('/api/voice/offer', { sdp }, inGuild(alpha));
  const assertJoinVoice = res => assert.deepEqual([res.status, res.data.code], [409, 'err.joinVoice']);
  const assertOnlineWithoutVoice = view => assert.deepEqual([view.member.online, view.voice], [true, null]);

  before(async () => {
    // 用 Node 子进程实现 SFU 的 JSON 行协议，CI 无需 Rust 构建产物，也能控制 Answer 的返回时机。
    const sfuStub = `
      const { appendFileSync, existsSync } = await import('node:fs');
      const { createInterface } = await import('node:readline');
      const { setTimeout: delay } = await import('node:timers/promises');
      const send = message => console.log(JSON.stringify(message));
      send({ op: 'ready', workers: 1, port: 0 });
      const input = createInterface({ input: process.stdin });
      input.once('close', () => process.exit(0));
      for await (const line of input) {
        const message = JSON.parse(line);
        if (message.op === 'offer' || message.op === 'drop') appendFileSync(${JSON.stringify(traceFile)}, line + '\\n');
        if (message.op !== 'offer') continue;
        if (message.sdp === 'v=0 held') {
          while (!existsSync(${JSON.stringify(releaseFile)})) await delay(20);
        }
        send({ op: 'answer', req: message.req, sdp: 'v=0 answer' });
      }`;
    const preload = `
      if (process.argv[1]?.endsWith('server.mjs')) {
        const { default: child, spawn } = await import('node:child_process');
        const { syncBuiltinESMExports } = await import('node:module');
        child.spawn = (file, args, options) => spawn(file,
          file === process.env.SFU_BIN ? ['--input-type=module', '--eval', ${JSON.stringify(sfuStub)}] : args, options);
        syncBuiltinESMExports();
      }`;
    server = await startServer(dir, { SFU_BIN: process.execPath, NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}` });
    owner = client(server.base);
    const setup = ok(await owner.post('/api/setup', { token: ownerCode, username: 'owner1', password, createGuild: true, guildName: 'Alpha' }), 201);
    alpha = setup.state.guild.id;
    invite = setup.inviteCode;
    beta = ok(await owner.post('/api/guilds', { name: 'Beta' })).guild.id;
    betaInvite = ok(await owner.post('/api/invites', { role: 'member' }, inGuild(beta)), 201).code;
  });

  after(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('talk sequence survives SSE reconnect and releases outside voice', async t => {
    const { session } = await register('talkresume');
    const talk = (seq, target) => session.post('/api/talk', { client: 'page', seq, target }, inGuild(alpha));
    const stream = await open(t, session, 'page');
    await initial(stream);
    ok(await talk(2, null));
    stream.close();
    await offline(session);
    const resumed = await open(t, session, 'page', alpha, true);
    assert.ok((await initial(resumed)).voice);
    ok(await talk(1, 'current'));
    assert.equal((await state(session)).voice.talking, null);
    await enter(session, null);
    assertJoinVoice(await talk(4, null));
    await enter(session, 'lobby');
    ok(await talk(3, 'current'));
    assert.equal((await state(session)).voice.talking, null);
    ok(await talk(5, 'current'));
    assert.equal((await state(session)).voice.talking, 'current');
  });

  test('旧客户端建流照常，收到具名 ping 后仍能接收状态更新', async t => {
    const { session } = await register('heartbeat');
    const stream = await open(t, session);
    assert.equal((await initial(stream)).voice.roomId, 'lobby');
    await until(() => stream.events.some(item => item.event === 'ping'), '15 秒 SSE 心跳', 22_000);
    assert.deepEqual(stream.events.find(item => item.event === 'ping').data, {});
    await enter(session);
    await until(() => stream.events.some(item => item.event === 'patch' && item.data.set.voice?.roomId === 'team-a'), '心跳后的语音状态');
  });

  test('半开导致 offer 409，同页续连恢复原房并能重新获取 Answer', async t => {
    const { session } = await register('halfopen');
    const old = await halfOpen(t, server.base, session, query('page', alpha));
    await initial(old);
    await enter(session);
    assert.equal(ok(await offer(session)).sdp, 'v=0 answer');
    old.cut();
    await offline(session);
    let closed = false;
    old.done.then(() => { closed = true; });
    assertJoinVoice(await offer(session));
    assert.equal(closed, false, '客户端没有收到源站断流');

    const resumed = await open(t, session, 'page', alpha, true, { vg: alpha, vr: 'team-b' });
    assert.equal((await initial(resumed)).voice.roomId, 'team-a');
    assert.equal(ok(await offer(session)).sdp, 'v=0 answer');
    await enter(session, null);
    resumed.close();
    await offline(session);
    assertOnlineWithoutVoice(await initial(await open(t, session, 'page', alpha, true)));
  });

  test('浏览 Beta 时半开，续连保留 Beta 视图和 Alpha 原语音', async t => {
    const { session } = await register('crossguild', true);
    const old = await halfOpen(t, server.base, session, query('page', alpha));
    await initial(old);
    await enter(session);
    const viewing = ok(await session.post('/api/guilds/view', { guild: beta }));
    assert.deepEqual([viewing.guild.id, viewing.voice.guildId, viewing.voice.roomId], [beta, alpha, 'team-a']);
    old.cut();
    await offline(session, beta);
    const view = await initial(await open(t, session, 'page', beta, true));
    assert.deepEqual([view.guild.id, view.voice.guildId, view.voice.roomId], [beta, alpha, 'team-a']);
  });

  for (const [name, action, cutFirst, both] of [
    ['hangup', '主动挂断', false],
    ['offlinehangup', '断流后主动挂断', true],
    ['kickroom', '管理员移出频道', false],
    ['kickguild', '管理员移出社区', true, true],
    ['leaveguild', '主动退出社区', true, true],
    ['deletedroom', '删除原频道', true],
    ['roompermission', '收回原频道权限', true],
  ]) {
    test(`${action}后续连只恢复在线`, async t => {
      const { session, id } = await register(name, both);
      const old = await open(t, session, 'page');
      await initial(old);
      const room = ['deletedroom', 'roompermission'].includes(name)
        ? ok(await owner.post('/api/channels', { name }, inGuild(alpha))).rooms.find(item => item.name === name).id : 'team-a';
      await enter(session, room);
      if (cutFirst) { old.close(); await offline(session); }
      if (name === 'hangup' || name === 'offlinehangup') {
        ok(await session.post('/api/room', { room: null }, inGuild(cutFirst ? 'missing-guild' : alpha)));
      }
      if (name === 'kickroom' || name === 'kickguild') {
        ok(await owner.post('/api/moderate', { member: id, action: name === 'kickroom' ? 'kick-room' : 'kick-guild' }, inGuild(alpha)));
      }
      if (name === 'leaveguild') ok(await session.post('/api/guilds/leave', { guild: alpha }));
      if (name === 'deletedroom') ok(await owner.post('/api/channels', { delete: room }, inGuild(alpha)));
      if (name === 'roompermission') ok(await owner.post('/api/room-settings', { room, minRole: 'vp', hidden: true }, inGuild(alpha)));
      if (!cutFirst) { old.close(); await offline(session); }
      const resumed = await open(t, session, 'page', both ? beta : alpha, true, { vg: alpha, vr: room });
      assertOnlineWithoutVoice(await initial(resumed));
      if (name === 'roompermission') {
        ok(await owner.post('/api/room-settings', { room, minRole: '', hidden: false }, inGuild(alpha)));
        resumed.close();
        await offline(session);
        assertOnlineWithoutVoice(await initial(await open(t, session, 'page', alpha, true)));
      }
    });
  }

  test('同 Cookie 的旧页面续连收到 replaced 并结束，新页面语音不受影响', { timeout: 10_000 }, async t => {
    const { session } = await register('twotabs');
    const old = await open(t, session, 'old');
    await initial(old);
    await enter(session);
    const current = await open(t, session, 'new');
    const view = await initial(current);
    assert.equal(view.voice.roomId, 'team-a');
    await old.done;
    assert.equal(old.events.at(-1).event, 'replaced');
    const stale = await open(t, session, 'old', alpha, true);
    await stale.done;
    assert.deepEqual(stale.events.map(({ event, data }) => [event, data.code]), [['replaced', 'notice.replacedLogin']]);
    await enter(session, 'team-b');
    await until(() => current.events.some(item => item.event === 'patch' && item.data.set.voice?.roomId === 'team-b'), '新页面仍在线并接收语音状态');
    current.close();
    await offline(session);
    const staleWhileOffline = await open(t, session, 'old', alpha, true);
    await staleWhileOffline.done;
    assert.equal(staleWhileOffline.events[0].event, 'replaced');
    assert.equal((await initial(await open(t, session, 'new', alpha, true))).voice.roomId, 'team-b');
  });

  test('断流后登出或被新会话撤销，旧页面记录随会话清理', async t => {
    for (const [name, logout] of [['afterlogout', true], ['afterrevoke', false]]) {
      const { session } = await register(name);
      const old = await open(t, session, 'old');
      await initial(old);
      await enter(session);
      old.close();
      await offline(session);
      const oldCookie = session.cookie();
      if (logout) ok(await session.post('/api/logout'));
      const next = client(server.base);
      ok(await next.post('/api/login', { username: name, password }));
      const unauthorized = await fetch(`${server.base}/events${query('old', alpha, true)}`, { headers: { Cookie: oldCookie } });
      assert.equal(unauthorized.status, 401);
      assertOnlineWithoutVoice(await initial(await open(t, next, 'new', alpha, true)));
    }
  });

  test('等待 SFU Answer 期间换房，旧 offer 返回 409 且不 drop 当前语音', async t => {
    const { session, id } = await register('staleoffer');
    await initial(await open(t, session, 'page'));
    const messages = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const pending = offer(session, 'v=0 held');
    await until(() => messages().some(item => item.peer === id && item.sdp === 'v=0 held'), 'SFU 收到延迟 offer');
    await enter(session, 'team-b');
    writeFileSync(releaseFile, '');
    assertJoinVoice(await pending);
    assert.equal(ok(await offer(session)).sdp, 'v=0 answer');
    assert.equal(messages().some(item => item.peer === id && item.op === 'drop'), false);
  });

  test('重启后只恢复通过校验的语音提示，并保留所浏览的社区', async t => {
    const { session: speaking } = await register('restartvoice', true);
    const { session: outside } = await register('restartoutside');
    const { session: denied } = await register('restartdenied');
    const { session: foreign } = await register('restartforeign');
    ok(await owner.post('/api/room-settings', { room: 'command', minRole: 'vp', hidden: true }, inGuild(alpha)));
    const betaReception = (await state(owner, beta)).guild.reception;
    assert.ok(betaReception);
    for (const session of [speaking, outside, denied, foreign]) {
      const stream = await openEvents(server.base, session, query('page', alpha));
      // 进程退出会关闭这些仍在线的旧流，Windows 下可能以连接错误结束。
      const ended = Promise.allSettled([stream.done]);
      t.after(async () => { stream.close(); await ended; });
      await initial(stream);
    }
    await enter(speaking);
    const viewing = ok(await speaking.post('/api/guilds/view', { guild: beta }));
    assert.deepEqual([viewing.guild.id, viewing.voice.guildId, viewing.voice.roomId], [beta, alpha, 'team-a']);
    await enter(outside, 'team-b');
    assertOnlineWithoutVoice(await enter(outside, null));

    await server.stop();
    server = null;
    server = await startServer(dir);

    const view = await initial(await open(t, speaking, 'page', beta, true, { vg: alpha, vr: 'team-a' }));
    assert.deepEqual([view.guild.id, view.voice.guildId, view.voice.roomId], [beta, alpha, 'team-a']);
    assertOnlineWithoutVoice(await initial(await open(t, outside, 'page', alpha, true)));
    assertOnlineWithoutVoice(await initial(await open(t, denied, 'page', alpha, true, { vg: alpha, vr: 'command' })));
    assertOnlineWithoutVoice(await initial(await open(t, foreign, 'page', alpha, true, { vg: beta, vr: betaReception })));
  });
});
