import assert from 'node:assert/strict';
import { openStore } from '../store.mjs';
import child from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { after, afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ownerCode, password, tempDir, until } from './helpers.mjs';

const dir = tempDir();
delete process.env.DATA_FILE;
Object.assign(process.env, { DATA_DIR: dir, BACKUP_INTERVAL_HOURS: '0', OWNER_CODE: ownerCode, SFU_BIN: process.execPath, SFU_SLOTS: '3' });
const core = await import('../server/core.mjs');
const { routes: chat } = await import('../server/chat.mjs');
const sfu = await import('../server/sfu.mjs');
const { handleBot } = await import('../server/integrations.mjs');
const { routes } = await import('../server/rooms.mjs');
const { register } = await import('../server/auth.mjs');
const { guildData, guildIdsOf, isMemberOf, memberIn, userById, who, persist, persistMembership, persistUser, presence, streams, publicMember, notify, flushPendingNotify, openView, placeIn } = core;
Object.assign(core.voiceHooks, { route: sfu.routeVoice, drop: sfu.dropVoice, flushSlots: sfu.flushVoiceSlots });
const initial = core.data;
const guild = () => guildData('default');
const member = id => memberIn('default', id);
const enter = (id, room) => placeIn(id, guild().roomById.get(room));
const flush = () => { notify(); flushPendingNotify(); };
const room = (id, props = {}) => ({ id, guildId: 'default', name: id, mode: 'free', ...props });
const membership = (id, extra = {}) => ({ id: 'default:' + id, guildId: 'default', userId: id, role: 'member', joinedAt: 2, ...extra });
const response = () => ({
  req: { headers: { host: 'localhost' } }, appendHeader() {},
  writeHead(status) { this.status = status; }, end(body) { this.data = JSON.parse(body); },
});
function connect(id, guildId = 'default') {
  const frames = [];
  const stream = { frames, writableLength: 0, write(frame) { frames.push(frame); },
    events(name) { return frames.filter(frame => frame.startsWith('event: ' + name + '\n')).map(frame => JSON.parse(frame.split('\ndata: ')[1])); } };
  if (!streams.has(id)) streams.set(id, new Set());
  streams.get(id).add(stream);
  openView(stream, id, guildId);
  return stream;
}

beforeEach(() => {
  const members = [membership('a', { role: 'ma', groups: ['private'] }), membership('b'), membership('c'),
    membership('d', { role: 'ca', scope: 'lobby' }), membership('visitor', { role: 'guest', temp: { roomId: 'lobby', linkId: 'link', allowTalk: true } })];
  persist({ ...initial, guilds: [{ ...initial.guilds[0], peekMinRole: 'ma', groups: [{ id: 'private', name: '密组' }] }, { id: 'other', name: 'Other' }],
    rooms: [room('lobby'), room('side'), room('vault', { hidden: true, allowedGroups: ['private'] }), room('else', { guildId: 'other' })],
    users: members.map(({ userId: id }) => ({ id, name: id, sessions: [] })),
    memberships: [...members, membership('b', { id: 'other:b', guildId: 'other', joinedAt: 1 })] });
});
test('read receipts update one stored document without replacing collection or guild indexes', () => {
  const { users, memberships } = core.data;
  const g = guild();
  const other = memberIn('other', 'b');
  const stream = connect('b', 'other');
  const read = (room, at) => {
    const res = response();
    chat['/api/read']({ res, input: { room, at }, actor: member('b'), g });
    assert.deepEqual(res.data, { ok: true });
  };
  read('lobby', 20);
  read('lobby', 10);
  read('dm:a:b', 30);
  assert.deepEqual(stream.events('patch').at(-1).set.reads, { 'dm:a:b': 30 });
  assert.equal(core.data.users, users);
  assert.equal(core.data.memberships, memberships);
  assert.equal(guild().memberById, g.memberById);
  assert.deepEqual(member('b').reads, { lobby: 20, 'dm:a:b': 30 });
  assert.deepEqual(other.reads, { 'dm:a:b': 30 });
  const reopened = openStore(dir);
  const loaded = reopened.load();
  reopened.close();
  assert.deepEqual(loaded.users.find(item => item.id === 'b').dmRead, { 'dm:a:b': 30 });
  assert.deepEqual(loaded.memberships.find(item => item.id === 'default:b').read, { lobby: 20 });
  assert.equal(loaded.memberships.find(item => item.id === 'other:b').read, undefined);
});

test('failed room and DM cursor writes leave owners, views and streams unchanged', t => {
  const actor = member('b');
  const other = memberIn('other', 'b');
  const stream = connect('b');
  const before = structuredClone(core.data);
  const reads = actor.reads;
  t.mock.method(core.store, 'saveRead', () => { throw new Error('write failed'); });
  for (const room of ['lobby', 'dm:a:b']) {
    assert.throws(() => chat['/api/read']({ res: response(), input: { room, at: 10 }, actor, g: guild() }), /write failed/);
  }
  assert.deepEqual(core.data, before);
  assert.equal(actor.reads, reads);
  assert.deepEqual(actor.reads, {});
  assert.deepEqual(other.reads, {});
  assert.deepEqual(stream.events('patch'), []);
});

afterEach(() => {
  streams.clear();
  presence.clear();
  core.sent.clear();
  core.queues.clear();
  flushPendingNotify();
  sfu.voiceSlots.clear();
  sfu.voiceRouteKeys.clear();
});
after(() => {
  core.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('注册、会话过期和撤销、改名、调级、换房、退群与踢人即时更新索引', async () => {
  assert.deepEqual(guildIdsOf('b'), ['other', 'default']);
  assert.equal(who('expired'), undefined);
  const res = response();
  await register(res, { invite: ownerCode, password }, 'newuser', 'device');
  assert.equal(res.status, 201);
  const id = res.data.member.id;
  const hash = userById(id).sessions[0].hash;
  assert.equal(who(hash), userById(id));
  persistUser(id, { name: '改名', sessions: [...userById(id).sessions, { hash: 'expired', expiresAt: 1 }] });
  assert.equal(who('expired'), undefined);
  assert.equal(who(hash), userById(id));
  assert.equal(who(hash).sessions.length, 1);
  assert.equal(member(id).name, '改名');
  persistUser(id, { sessions: [] });
  assert.equal(who(hash), undefined);
  persistMembership('default', 'b', { role: 'ma' });
  assert.equal(member('b').role, 'ma');
  enter('b', 'lobby');
  connect('b');
  routes['/api/room']({ actor: member('b'), g: guild(), input: { room: 'side' } });
  assert.equal(member('b').lastRoomId, 'side');
  assert.equal(core.voiceOf('b').roomId, 'side');
  routes['/api/guilds/leave']({ user: userById('b'), input: { guild: 'other' } });
  assert.equal(memberIn('other', 'b'), undefined);
  assert.equal(isMemberOf('other', 'b'), false);
  assert.deepEqual(guildIdsOf('b'), ['default']);
  streams.delete('b');
  core.kickMember(guild(), member('b'), member(id));
  assert.equal(member('b'), undefined);
  assert.equal(isMemberOf('default', 'b'), false);
  assert.deepEqual(guildIdsOf('b'), []);
  assert.ok(userById('b'));
  persist({ ...core.data, users: core.data.users.filter(user => user.id !== 'b') });
  assert.equal(userById('b'), undefined);
  persist({ ...core.data, rooms: core.data.rooms.filter(item => item.id !== 'side') });
  assert.equal(guild().roomById.has('side'), false);
});

test('公开成员仅在本人引用、在线、公开语音状态或近七天日期变化时失效', t => {
  const view = id => publicMember(member(id));
  const other = view('b');
  const a = () => view('a');
  let last = a();
  const change = (apply, key, expected) => {
    apply();
    assert.notEqual(a(), last);
    last = a();
    assert.deepEqual(last[key], expected);
    assert.equal(a(), last);
    assert.equal(view('b'), other);
  };
  change(() => streams.set('a', new Set()), 'online', true);
  change(() => enter('a', 'lobby'), 'room', 'lobby');
  for (const [key, value] of [['talking', 'current'], ['talking', null], ['priority', true], ['selfMuted', false],
    ['deafened', true], ['listening', ['side']], ['recording', true], ['recording', false]]) {
    change(() => { presence.get('a')[key] = value; }, key, key === 'recording' && !value ? undefined : value);
  }
  change(() => enter('a', 'side'), 'room', 'side');
  change(() => persistUser('a', { name: '新昵称' }), 'name', '新昵称');
  change(() => streams.delete('a'), 'online', false);
  const day = Date.UTC(2026, 0, 7);
  const clock = t.mock.method(Date, 'now', () => day);
  persistUser('a', { voiceDays: { '2026-01-01': 10800 } });
  assert.equal(a().active, true);
  clock.mock.mockImplementation(() => day + 86400000);
  assert.equal(a().active, false);
});

function startTestSfu(t) {
  // 记录父进程每次 write 的边界，子进程仍按 JSON 行协议答复。
  const writes = [];
  const spawn = child.spawn;
  let proc;
  child.spawn = (file, args, options) => {
    proc = spawn(file, ['-e', `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.op === 'offer') console.log(JSON.stringify({ op: 'answer', req: msg.req, sdp: 'answer' }));
        if (msg.op === 'ready' || msg.op === 'stats') console.log(line);
      });`], options);
    const write = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = batch => { writes.push(batch.trim().split('\n').map(JSON.parse)); return write(batch); };
    return proc;
  };
  syncBuiltinESMExports();
  try { sfu.startSfu(); } finally { child.spawn = spawn; syncBuiltinESMExports(); }
  t.after(async () => {
    const exited = once(proc, 'close');
    sfu.stopSfu();
    await exited;
  });
  return writes;
}

test('每轮立即写一批 route，槽位只发最终值，offer 即读，独立冲刷及 drop 生效', async t => {
  const writes = startTestSfu(t);
  for (const id of ['a', 'b', 'c']) enter(id, 'lobby');
  const listener = connect('b');
  const slots = () => listener.events('voice-slots').map(event => event.slots);
  flush();
  listener.frames.length = writes.length = 0;
  for (const [index, target] of ['current', null, 'current', null, 'all'].entries()) {
    if (index === 3) enter('a', 'side');
    presence.get('a').talking = target;
    notify();
    assert.equal(writes.length, index + 1);
    const expected = ['b', 'c'].map(peer => ({ op: 'route', peer, slots: [target ? 'a' : null, null, null], pinned: target ? ['a'] : [], room: 'lobby' }));
    // a 自己的收听槽位始终为空,换房也要立即刷新路由,留在原房时仍去重。
    if (index === 3) expected.unshift({ op: 'route', peer: 'a', slots: [null, null, null], pinned: [], room: 'side' });
    assert.deepEqual(writes.at(-1), expected);
    assert.deepEqual(slots(), []);
  }
  flushPendingNotify();
  assert.deepEqual(slots(), [['a', null, null]]);
  const res = response();
  await routes['/api/voice/offer']({ req: res.req, res, input: { sdp: 'v=0' }, actor: member('b'), current: presence.get('b') });
  assert.deepEqual(res.data, { sdp: 'answer', slots: ['a', null, null] });
  assert.equal(slots().length, 1);
  await delay(30);
  assert.equal(slots().length, 2);
  presence.get('a').talking = null;
  sfu.routeVoice();
  sfu.dropVoice('b');
  flushPendingNotify();
  assert.equal(slots().length, 2);
  assert.equal(sfu.voiceSlots.has('b'), false);
});

test('诊断接口按线程最新帧汇总保护档，兼容旧版转发服务', async t => {
  startTestSfu(t);
  const token = { id: 'ops', hash: core.digest('test-ops'), scopes: ['ops:read'], lastUsedAt: Date.now() };
  persist({ ...core.data, guilds: [{ ...core.data.guilds[0], botTokens: [token] }] });
  const check = async expected => {
    const res = response();
    await handleBot({ method: 'GET', headers: { host: 'localhost', authorization: 'Bearer test-ops' } }, res, '/api/v1/diagnostics');
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.sfu, sfu.sfuStatus());
    assert.deepEqual(res.data.sfu.stats, expected);
  };
  await check(null);
  const frame = { op: 'stats', worker: 0, peers: 2, inPps: 4, outPps: 6, udpIn: 8, droppedMedia: 1 };
  sfu.sfuSend({ op: 'ready', workers: 2, port: 3479, fleetProtect: 1 });
  sfu.sfuSend({ ...frame, protectLevel: 5, protectRooms: 1, protectDrops: 3, cmdIngressSaved: 4 });
  sfu.sfuSend({ ...frame, worker: 1, protectLevel: 2, protectRooms: 2, protectDrops: 5, cmdIngressSaved: 6 });
  await until(() => sfu.sfuStatus().stats?.peers === 4, '两个线程均已上报');
  const totals = { peers: 4, inPps: 8, outPps: 12, udpIn: 16, droppedMedia: 2, fleetProtect: true };
  await check({ ...totals, updatedAt: sfu.sfuStatus().stats.updatedAt, protectLevel: 2, protectRooms: 3, protectDrops: 8, cmdIngressSaved: 10 });
  sfu.sfuSend({ ...frame, worker: 1, peers: 1 });
  await until(() => sfu.sfuStatus().stats.peers === 3, '旧版统计替换上一帧');
  await check({ ...totals, peers: 3, updatedAt: sfu.sfuStatus().stats.updatedAt, protectLevel: null, protectRooms: 1, protectDrops: 3, cmdIngressSaved: 4 });
});

test('同桶两人共享一次序列化，粘滞独立到期后自动清空槽位', async t => {
  for (const id of ['a', 'b', 'c']) enter(id, 'lobby');
  const b = connect('b');
  const c = connect('c');
  flush();
  const stringify = t.mock.method(JSON, 'stringify');
  const spot = presence.get('a');
  spot.talking = 'current';
  flush();
  const payloads = stringify.mock.calls.map(call => call.arguments[0]);
  assert.equal(payloads.filter(item => item?.lists?.members).length, 1);
  assert.equal(payloads.filter(item => item?.slots && !item.op).length, 1);
  stringify.mock.restore();
  Object.assign(spot, { talking: null, slotHoldUntil: Date.now() + 100, slotHoldRoom: 'lobby' });
  flush();
  for (const stream of [b, c]) assert.equal(stream.events('voice-slots').at(-1).slots[0], 'a');
  await until(() => b.events('voice-slots').at(-1).slots[0] === null, '粘滞到期后独立推送');
  assert.deepEqual(c.events('voice-slots').at(-1).slots, [null, null, null]);
});

test('隐私桶隔离隐藏频道、看人权限、旁听、组内喊话与临时访客，个人字段撤销发 null', () => {
  for (const id of ['a', 'b', 'c', 'visitor']) enter(id, 'lobby');
  enter('d', 'side');
  presence.get('d').listening = ['lobby'];
  const [admin, b, c, listener, guest] = ['a', 'b', 'c', 'd', 'visitor'].map(id => connect(id));
  flush();
  for (const stream of [admin, b, c, listener, guest]) stream.frames.length = 1;
  const changes = (stream, id) => stream.events('patch').flatMap(p => p.lists.members?.upsert || []).filter(item => item.id === id);
  presence.get('a').talking = 'current';
  flush();
  assert.equal(admin.events('patch')[0].set.voice.talking, 'current');
  for (const stream of [b, c, listener, guest]) {
    assert.equal(changes(stream, 'a').at(-1).talking, 'current');
    assert.deepEqual(stream.events('patch')[0].set, {});
  }
  assert.equal(b.frames.at(-1), c.frames.at(-1));
  assert.equal(guest.events('state')[0].rooms.length, 1);
  enter('a', 'vault');
  presence.get('a').talking = 'current';
  flush();
  assert.equal(admin.events('patch').at(-1).set.voice.roomId, 'vault');
  assert.equal(changes(b, 'a').at(-1).room, null);
  assert.deepEqual(guest.events('patch').at(-1).lists.members.remove, ['a']);
  enter('a', 'lobby');
  persistMembership('default', 'c', { groups: ['private'] });
  presence.get('a').talking = 'group:private';
  flush();
  assert.equal(changes(c, 'a').at(-1).talking, 'group:private');
  assert.deepEqual(c.events('patch').at(-1).set.member.groups, ['private']);
  assert.equal(changes(b, 'a').at(-1).talking, null);
  assert.equal(sfu.voiceSlots.get('c')[0], 'a');
  for (const stream of [b, listener, guest]) assert.doesNotMatch(stream.frames.join(''), /private|vault|密组/);
  assert.equal(changes(b, 'd').length, 0);
  assert.equal(b.events('state')[0].members.find(item => item.id === 'd').room, null);
  persistMembership('default', 'a', { role: 'member' });
  flush();
  const { set } = admin.events('patch').at(-1);
  for (const key of ['webhooks', 'externalPolicy', 'logs', 'bans', 'invites']) assert.equal(set[key], null);
  assert.equal(set.member.role, 'member');
});

test('同桶不同旧快照分别计算差异，个人列表和账号不共用帧，麦序原地变化同步', () => {
  for (const id of ['a', 'b', 'c']) enter(id, 'lobby');
  const b = connect('b');
  const c = connect('c');
  flush();
  persistUser('a', { name: '新版' });
  openView(c, 'c', 'default');
  presence.get('b').selfMuted = false;
  const late = connect('b');
  presence.get('a').talking = 'current';
  flush();
  const diff = stream => stream.events('patch').at(-1).lists.members.upsert.map(item => item.id);
  assert.deepEqual(diff(b), ['a', 'b']);
  assert.deepEqual(diff(c), ['a', 'b']);
  assert.deepEqual(diff(late), ['a']);
  persistUser('c', { email: 'mine@example.org' });
  persist({ ...core.data, alerts: [{ id: 'alert', guildId: 'default', at: Date.now(), by: 'a', targets: ['c'], responses: {}, title: '仅限本人' }] });
  presence.get('a').talking = null;
  flush();
  const patch = c.events('patch').at(-1);
  assert.equal(patch.lists.alerts.upsert[0].title, '仅限本人');
  assert.equal(patch.set.account.email, 'mine@example.org');
  for (const stream of [b, late]) assert.doesNotMatch(stream.frames.join(''), /仅限本人|mine@example/);
  persist({ ...core.data, rooms: core.data.rooms.map(item => item.id === 'lobby' ? { ...item, mode: 'queue' } : item) });
  flush();
  assert.equal(b.events('patch').at(-1).set.voice.canTalk, false);
  core.queueOf('lobby').list.push('b');
  flush();
  assert.equal(b.events('patch').at(-1).set.voice.canTalk, true);
  core.queueOf('lobby').locked = true;
  flush();
  assert.equal(b.events('patch').at(-1).set.voice.canTalk, false);
});

test('进出隐藏频道按视角推送日志，跨边界移动降级，异社区连接无日志', () => {
  enter('b', 'lobby');
  enter('c', 'lobby');
  const admin = connect('a');
  const b = connect('b');
  const other = connect('b', 'other');
  const c = connect('c');
  enter('a', 'vault');
  core.leaveRoom('a');
  enter('a', 'lobby');
  enter('a', 'vault');
  enter('a', 'lobby');
  const actions = stream => stream.events('roster-log').map(({ item }) => item.action);
  assert.deepEqual(actions(admin), ['join', 'leave', 'join', 'move', 'move']);
  assert.deepEqual(actions(b), ['join', 'leave', 'join']);
  assert.deepEqual(b.events('roster-log'), c.events('roster-log'));
  assert.deepEqual(actions(other), []);
  assert.doesNotMatch(b.frames.join(''), /vault/);
  for (const { item } of b.events('roster-log').slice(1)) {
    assert.equal(item.roomId, 'lobby');
    assert.equal('fromRoomName' in item, false);
    assert.equal('fromRoomId' in item, false);
  }
});

test('跨社区浏览保留原语音，重新建流重置指纹，其他社区听不到广播', () => {
  enter('a', 'lobby');
  enter('b', 'lobby');
  const stream = connect('b', 'other');
  presence.get('a').talking = 'all';
  flush();
  const patch = stream.events('patch').at(-1);
  assert.deepEqual(patch.set.voice.prioritySpeakers, ['a']);
  assert.equal(patch.lists.members, undefined);
  assert.equal(sfu.voiceSlots.get('b')[0], 'a');
  const resumed = connect('b', 'other');
  assert.equal(resumed.events('state')[0].voice.guildId, 'default');
  presence.get('a').talking = null;
  flush();
  assert.deepEqual(resumed.events('patch').at(-1).set.voice.prioritySpeakers, []);
  placeIn('b', guildData('other').roomById.get('else'));
  presence.get('a').talking = 'all';
  flush();
  assert.equal(resumed.events('patch').at(-1).set.voice.roomId, 'else');
  assert.deepEqual(sfu.voiceSlots.get('b'), [null, null, null]);
});

test('原始帧和普通事件共用会话过期与背压阈值', () => {
  for (const send of [core.eventRaw, core.event]) {
    const result = [];
    const stream = { end: () => result.push('end'), destroy: () => result.push('destroy'), write: () => result.push('write') };
    stream.writableLength = 256 * 1024;
    send(stream, 'signal', 'frame');
    send(stream, 'patch', 'frame');
    stream.writableLength = 4 * 1024 * 1024;
    send(stream, 'patch', 'frame');
    stream.session = { expiresAt: 1 };
    send(stream, 'ping', 'frame');
    assert.deepEqual(result, ['write', 'destroy', 'end']);
  }
});

test('deafen and undeafen push receive routes without changing speech or renegotiating', t => {
  const writes = startTestSfu(t);
  for (const id of ['a', 'b']) enter(id, 'lobby');
  const listener = connect('b');
  const current = presence.get('b');
  Object.assign(current, { talking: 'current', recording: true });
  persistMembership('default', 'b', { groups: ['private'] });
  for (const talking of ['current', 'lobby', 'branch:lobby', 'group:private', 'all']) {
    presence.get('a').talking = talking;
    flush();
    assert.equal(sfu.voiceSlots.get('b')[0], 'a');
    for (const deafened of [true, false]) {
      writes.length = listener.frames.length = 0;
      routes['/api/voice-state']({ current, input: { deafened } });
      notify();
      const slots = [deafened ? null : 'a', null, null];
      assert.deepEqual(writes, [[{ op: 'route', peer: 'b', slots, pinned: deafened ? [] : ['a'], room: 'lobby' }]]);
      assert.equal(sfu.voiceSlots.get('a')[0], 'b');
      assert.equal(current.recording, true);
      flushPendingNotify();
      assert.deepEqual(listener.events('voice-slots'), [{ slots }]);
    }
  }
});
