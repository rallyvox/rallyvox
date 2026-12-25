// 频道调度、隐私隔离与录音审计:3 级频道与移动排序、单人 / 批量调动、privacyView 防泄露(人数与窥视门槛、隐藏频道、
// 私密组、跨频道说话态、管理日志)、频道录音全链路。整组共用一个真实服务端,全员开着实时连接(连上即进接待频道)
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { sortRooms } from '../public/model.js';
import { client, openEvents, ownerCode, password, startServer, tempDir, until } from './helpers.mjs';

describe('频道调度、隐私隔离与录音审计', () => {
  const dir = tempDir();
  let server;
  // u[名字] = { session, id, events }
  const u = {};
  const post = (who, path, body) => u[who].session.post(path, body);
  const state = async who => (await u[who].session.get('/api/state')).data;
  const memberIn = (view, who) => view.members.find(item => item.id === u[who].id);
  const fails = async (res, status, code) => assert.deepEqual([res.status, res.data.code], [status, code], JSON.stringify(res.data));
  const ok = res => assert.equal(res.status, 200, JSON.stringify(res.data));
  const roomOf = async who => memberIn(await state('owner'), who).room;
  // 建频道,返回新频道 id
  async function create(body) {
    const res = await post('owner', '/api/channels', body);
    ok(res);
    return res.data.rooms.find(room => room.name === body.name && (room.parent || null) === (body.parent || null)).id;
  }

  before(async () => {
    server = await startServer(dir);
    const owner = client(server.base);
    const setup = await owner.post('/api/setup', { token: ownerCode, username: 'owner1', password, createGuild: true, guildName: 'Alpha' });
    assert.equal(setup.status, 201, JSON.stringify(setup.data));
    u.owner = { session: owner, id: setup.data.state.member.id };
    const guestInvite = (await owner.post('/api/invites', { role: 'guest' })).data.code;
    for (const name of ['vp', 'ma', 'ca', 'm1', 'm2', 'm3', 'guest']) {
      const session = client(server.base);
      const res = await session.post('/api/register', { username: `${name}user`, password, invite: name === 'guest' ? guestInvite : setup.data.inviteCode, name: `${name}-name` });
      assert.equal(res.status, 201, JSON.stringify(res.data));
      u[name] = { session, id: res.data.member.id };
    }
    for (const [name, role, scope] of [['vp', 'vp'], ['ma', 'ma'], ['ca', 'ca', 'teams']]) ok(await post('owner', '/api/role', { member: u[name].id, role, scope }));
    for (const name of Object.keys(u)) u[name].events = await openEvents(server.base, u[name].session);
    await until(async () => (await state('owner')).members.filter(item => item.room === 'lobby').length === 8, '全员进入接待频道');
  });
  after(async () => {
    for (const item of Object.values(u)) item.events?.close();
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('3 级频道:建到第 3 层可以,第 4 层 400;同级不分大小写重名 409;普通成员建频道 403', async () => {
    u.scout = await create({ name: 'Scout', parent: 'team-a' });
    await fails(await post('owner', '/api/channels', { name: 'Post', parent: u.scout }), 400, 'err.roomDepth');
    await fails(await post('owner', '/api/channels', { name: 'SCOUT', parent: 'team-a' }), 409, 'err.roomDuplicate');
    ok(await post('owner', '/api/channels', { name: 'Scout', parent: 'team-b' }));
    await fails(await post('m1', '/api/channels', { name: 'Mine' }), 403, 'err.createRoom');
  });

  test('移动与排序:插到 before 前 / 不给 before 排到末尾并重算连续 order;跨父移动;防成环与超深 400;无管理能力 403', async () => {
    const alpha = await create({ name: 'Ops' });
    const tops = async () => sortRooms((await state('owner')).rooms.filter(room => !room.parent)).map(room => room.id);
    ok(await post('owner', '/api/room-move', { room: alpha, parent: null, before: 'lobby' }));
    assert.equal((await tops())[0], alpha);
    ok(await post('owner', '/api/room-move', { room: alpha, parent: null }));
    assert.equal((await tops()).at(-1), alpha);
    const orders = (await state('owner')).rooms.filter(room => !room.parent).map(room => room.order).sort((a, b) => a - b);
    assert.deepEqual(orders, orders.map((_, index) => index), '同级 order 连续');
    ok(await post('owner', '/api/room-move', { room: u.scout, parent: 'command' }));
    assert.equal((await state('owner')).rooms.find(room => room.id === u.scout).parent, 'command');
    ok(await post('owner', '/api/room-move', { room: u.scout, parent: 'team-a' }));
    await fails(await post('owner', '/api/room-move', { room: 'teams', parent: 'team-a' }), 400, 'err.roomDepth');
    await fails(await post('owner', '/api/room-move', { room: 'teams', parent: 'lobby' }), 400, 'err.roomDepth');
    await fails(await post('owner', '/api/room-move', { room: 'nope', parent: null }), 404, 'err.roomMissing');
    await fails(await post('m1', '/api/room-move', { room: alpha, parent: null }), 403, 'err.manageRoom');
    ok(await post('owner', '/api/channels', { delete: alpha }));
  });

  test('单人调动:管辖频道里的人 CA 可调,接待频道里的人 CA 调不动;目标频道对方进不去且自己不管 403', async () => {
    ok(await post('owner', '/api/moderate', { member: u.m1.id, action: 'move', room: 'team-a' }));
    assert.equal(await roomOf('m1'), 'team-a');
    ok(await post('ca', '/api/moderate', { member: u.m1.id, action: 'move', room: 'team-b' }));
    assert.equal(await roomOf('m1'), 'team-b');
    await fails(await post('ca', '/api/moderate', { member: u.m2.id, action: 'move', room: 'team-a' }), 403, 'err.moderate');
    await fails(await post('ca', '/api/moderate', { member: u.m1.id, action: 'move', room: 'command' }), 403, 'err.moderate');
    ok(await post('owner', '/api/moderate', { member: u.m1.id, action: 'move', room: 'lobby' }));
  });

  test('批量调动:members 与 fromRoom 两种模式;逐人按权限过滤、跳过的计入 skipped;一个人都无权时 403;只记 1 条汇总日志', async () => {
    const batch = (who, body) => post(who, '/api/move-batch', body);
    const moved = await batch('owner', { members: [u.m1.id, u.m2.id], room: 'team-a' });
    assert.deepEqual([moved.status, moved.data], [200, { moved: 2, skipped: 0 }]);
    const logs = (await state('owner')).logs.filter(log => log.actionCode === 'log.moveBatch');
    assert.equal(logs.length, 1);
    // CA 管 teams:管辖频道里的两人可调;MA 权力更高、OW 不在管辖频道,都跳过
    const partial = await batch('ca', { members: [u.m1.id, u.m2.id, u.ma.id, u.owner.id], room: 'team-b' });
    assert.deepEqual(partial.data, { moved: 2, skipped: 2 });
    assert.deepEqual([await roomOf('m1'), await roomOf('m2'), await roomOf('ma')], ['team-b', 'team-b', 'lobby']);
    const all = await batch('owner', { fromRoom: 'team-b', room: 'lobby' });
    assert.deepEqual(all.data, { moved: 2, skipped: 0 });
    await fails(await batch('owner', { fromRoom: 'lobby', room: 'lobby' }), 400, 'err.sameRoom');
    await fails(await batch('owner', { members: [], room: 'lobby' }), 400, 'err.params');
    await fails(await batch('m1', { members: [u.m2.id], room: 'team-a' }), 403, 'err.moderate');
    const self = await batch('m1', { members: [u.m1.id, u.m2.id], room: 'team-a' });
    assert.deepEqual(self.data, { moved: 1, skipped: 1 }, '本人进得去的频道照常算本人');
    ok(await post('m1', '/api/room', { room: 'lobby' }));
  });

  test('人数与窥视门槛:countMinRole / peekMinRole 只有 OW / VP 能改;peekMinRole 下够不着的人看不到别的频道里坐着谁(自己所在频道照常)', async () => {
    const setGuild = (who, change) => post(who, '/api/guild', { name: 'Alpha', ...change });
    await fails(await setGuild('ma', { countMinRole: 'ma' }), 403, 'err.privacyPermission');
    await fails(await setGuild('vp', { countMinRole: 'guest' }), 400, 'err.params');
    ok(await setGuild('vp', { countMinRole: 'ma' }));
    assert.equal((await state('m1')).guild.countMinRole, 'ma');
    ok(await setGuild('vp', { countMinRole: '' }));
    ok(await post('m2', '/api/room', { room: 'team-a' }));
    ok(await setGuild('owner', { peekMinRole: 'ma' }));
    const m1 = await state('m1');
    assert.equal(memberIn(m1, 'm2').room, null, '会员看不到 team-a 里的人');
    assert.equal(memberIn(m1, 'owner').room, 'lobby', '自己所在频道照常');
    assert.equal(memberIn(await state('ma'), 'm2').room, 'team-a');
    assert.equal(memberIn(await state('ca'), 'm2').room, 'team-a', 'CA 看得到自己管辖的频道');
    ok(await setGuild('owner', { peekMinRole: '' }));
    assert.equal(memberIn(await state('m1'), 'm2').room, 'team-a');
  });

  test('隐藏频道与私密组:VP 级密室对 MA 与会员整个不存在(强闯 404);按组隐藏的频道只有持组者与 OW 看得到,组定义与成员身上的组 id 对无权者一并剔除', async () => {
    u.vault = await create({ name: 'Vault', minRole: 'vp', hidden: true });
    ok(await post('vp', '/api/room', { room: u.vault }));
    for (const who of ['ma', 'm1']) {
      const view = await state(who);
      assert.equal(view.rooms.some(room => room.id === u.vault), false, who);
      assert.equal(memberIn(view, 'vp').room, null, `${who} 看不到 VP 在密室`);
      await fails(await post(who, '/api/room', { room: u.vault }), 404, 'err.roomMissing');
    }
    assert.equal(memberIn(await state('owner'), 'vp').room, u.vault);
    ok(await post('owner', '/api/guild-groups', { name: 'Spies' }));
    const spies = (await state('owner')).groups.find(group => group.name === 'Spies').id;
    // 还是普通组时照常推送;被隐藏频道引用成为私密组之后,会员的推送里不能再出现它
    const has = item => JSON.stringify(item.data).includes(spies);
    await until(() => u.m1.events.events.some(has), '普通组照常推送给会员');
    const mark = u.m1.events.events.length;
    const post2 = await create({ name: 'Post', allowedGroups: [spies], hidden: true });
    ok(await post('owner', '/api/member-groups', { member: u.m3.id, groups: [spies] }));
    assert.ok((await state('m3')).rooms.some(room => room.id === post2));
    for (const who of ['vp', 'ma', 'm1']) {
      const view = await state(who);
      assert.equal(view.rooms.some(room => room.id === post2), false, who);
      assert.equal(JSON.stringify(view).includes(spies), false, `${who} 的快照里没有私密组 id`);
    }
    await until(() => u.m1.events.events.length > mark, '会员收到之后的推送');
    assert.equal(u.m1.events.events.slice(mark).some(has), false, '成为私密组之后,会员的实时推送里也没有它的 id');
    ok(await post('vp', '/api/room', { room: 'lobby' }));
  });

  test('跨频道说话态裁剪:听不到即看不到 talking(本人与同频道照常);全员广播人人看得到', async () => {
    ok(await post('ca', '/api/room', { room: 'team-a' }));
    ok(await post('m2', '/api/talk', { target: 'current' }));
    assert.equal(memberIn(await state('m2'), 'm2').talking, 'current');
    assert.equal(memberIn(await state('ca'), 'm2').talking, 'current', '同频道听得到');
    for (const who of ['m1', 'owner']) assert.equal(memberIn(await state(who), 'm2').talking, null, `${who} 在别的频道听不到`);
    ok(await post('m2', '/api/talk', { target: null }));
    ok(await post('ma', '/api/talk', { target: 'all' }));
    for (const who of ['m1', 'ca']) assert.equal(memberIn(await state(who), 'ma').talking, 'all', who);
    ok(await post('ma', '/api/talk', { target: null }));
    ok(await post('ca', '/api/room', { room: 'lobby' }));
    ok(await post('m2', '/api/room', { room: 'lobby' }));
  });

  test('管理日志按视角过滤:涉及隐藏频道的日志对 MA 不可见,删掉密室之后照样不泄露;OW 看全量', async () => {
    const mentions = async who => JSON.stringify((await state(who)).logs).includes('Vault');
    assert.equal(await mentions('ma'), false);
    assert.equal(await mentions('owner'), true);
    ok(await post('owner', '/api/channels', { delete: u.vault }));
    assert.equal(await mentions('ma'), false, '删除后无从判断可见性,带 secret 的日志只给 OW 与站长');
    assert.equal(await mentions('vp'), false);
    assert.equal(await mentions('owner'), true);
  });

  const voiceLogs = async () => (await u.owner.session.get('/api/audit/voice?limit=100')).data.items;
  const systemIn = async (room, kind) => (await state('owner')).messages.filter(item => item.room === room && item.system && (!kind || item.system === kind));

  test('频道录音开关:参数 400、游客 403、不在语音 409;开启幂等,只写 1 条公屏系统事件与 1 条 record_start;同频道看得到录音标志;系统事件禁删、禁回复、禁回应', async () => {
    await fails(await post('m1', '/api/recording', { enabled: 'yes' }), 400, 'err.params');
    await fails(await post('guest', '/api/recording', { enabled: true }), 403, 'err.recordDenied');
    ok(await post('m3', '/api/room', { room: null }));
    await fails(await post('m3', '/api/recording', { enabled: true }), 409, 'err.joinVoice');
    ok(await post('m3', '/api/room', { room: 'lobby' }));
    const on = await post('m1', '/api/recording', { enabled: true });
    assert.deepEqual([on.status, on.data.voice.recording, memberIn(on.data, 'm1').recording], [200, true, true]);
    ok(await post('m1', '/api/recording', { enabled: true }));
    const starts = await systemIn('lobby', 'recordStart');
    assert.equal(starts.length, 1, '重复开启不重复写公屏');
    assert.deepEqual([starts[0].author, starts[0].text], [u.m1.id, '']);
    assert.equal((await voiceLogs()).filter(item => item.action === 'record_start').length, 1);
    assert.equal(memberIn(await state('m2'), 'm1').recording, true);
    for (const who of ['m1', 'owner']) await fails(await post(who, '/api/message-delete', { message: starts[0].id }), 403, 'err.deleteMessage');
    await fails(await post('m2', '/api/message', { room: 'lobby', text: 'ok', replyTo: starts[0].id }), 400, 'err.replyMissing');
    await fails(await post('m2', '/api/react', { message: starts[0].id, emoji: '👍' }), 400, 'err.params');
    const off = await post('m1', '/api/recording', { enabled: false });
    assert.equal(off.data.voice.recording, false);
    assert.equal('recording' in memberIn(off.data, 'm1'), false, '没在录时成员视图不带 recording');
    assert.equal((await systemIn('lobby', 'recordStop')).length, 1);
    assert.equal((await voiceLogs()).filter(item => item.action === 'record_stop').length, 1);
  });

  test('自动停录:换频道、掉线、策略收紧都当场停录并补写 record_stop 与原频道 recordStop;收紧时本人收到 recording-stop', async () => {
    const stops = async () => (await voiceLogs()).filter(item => item.action === 'record_stop').length;
    let count = await stops();
    ok(await post('m1', '/api/recording', { enabled: true }));
    const moved = await post('m1', '/api/room', { room: 'team-a' });
    assert.equal(moved.data.voice.recording, false, '新频道不继承录音');
    assert.equal(await stops(), ++count);
    assert.equal((await systemIn('lobby', 'recordStop')).at(-1).author, u.m1.id);
    assert.deepEqual(await systemIn('team-a'), [], '新频道不写系统事件');
    ok(await post('m1', '/api/room', { room: 'lobby' }));
    ok(await post('m2', '/api/recording', { enabled: true }));
    u.m2.events.close();
    await until(async () => (await stops()) === count + 1, '掉线后补写 record_stop');
    count++;
    assert.equal((await systemIn('lobby', 'recordStop')).at(-1).author, u.m2.id);
    ok(await post('ma', '/api/recording', { enabled: true }));
    await fails(await post('ma', '/api/guild', { name: 'Alpha', recordPolicy: 'nope' }), 400, 'err.params');
    ok(await post('owner', '/api/guild', { name: 'Alpha', recordPolicy: 'off' }));
    await until(() => u.ma.events.events.some(item => item.event === 'recording-stop' && item.data.reason === 'permission'), 'MA 收到 recording-stop');
    assert.equal((await state('ma')).voice.recording, false);
    assert.equal(await stops(), count + 1);
    await fails(await post('owner', '/api/recording', { enabled: true }), 403, 'err.recordDenied');
    ok(await post('owner', '/api/guild', { name: 'Alpha', recordPolicy: 'member' }));
  });

  test('录音的隐私、限流与清屏:隐藏频道里的录音标志与系统事件对看不到的人剥离;同一人 10 秒内第 7 次 429;全员清屏清掉系统事件,语音日志保留', async () => {
    const vault = await create({ name: 'Vault 2', minRole: 'vp', hidden: true });
    ok(await post('owner', '/api/room', { room: vault }));
    ok(await post('owner', '/api/recording', { enabled: true }));
    for (const who of ['ma', 'm1']) {
      const view = await state(who);
      assert.equal(memberIn(view, 'owner').room, null, who);
      assert.equal('recording' in memberIn(view, 'owner'), false, `${who} 看不到密室里的录音标志`);
      assert.equal(view.messages.some(item => item.room === vault), false, `${who} 收不到密室的系统事件`);
    }
    assert.equal(memberIn(await state('vp'), 'owner').recording, true);
    ok(await post('owner', '/api/recording', { enabled: false }));
    ok(await post('owner', '/api/room', { room: 'lobby' }));
    for (let i = 0; i < 12; i++) ok(await post('vp', '/api/recording', { enabled: i % 2 === 0 }));
    await fails(await post('vp', '/api/recording', { enabled: true }), 429, 'err.recordRate');
    assert.ok((await systemIn('lobby')).length > 0);
    ok(await post('owner', '/api/room-clear', { room: 'lobby' }));
    assert.deepEqual(await systemIn('lobby'), []);
    const logs = await voiceLogs();
    assert.ok(logs.some(item => item.action === 'record_start') && logs.some(item => item.action === 'record_stop'), '永久审计仍在语音日志');
  });
});
