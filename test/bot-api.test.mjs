// Bot API v1 契约回归:鉴权与作用域、跨社区账号、meta / members、身份组增改删、成员同步(新建 / 更新 / 不变 / 受保护身份 /
// 孤儿账号接回 / 黑名单防回流)、黑名单、临时访客链接、作战通知、语音日志(含录音开停)、管理日志与同设备多号。
// 整组共用一个真实服务端;每个令牌每分钟限 60 次,按用途分开几个令牌
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { bot, client, openEvents, ownerCode, password, startServer, tempDir, until } from './helpers.mjs';

describe('Bot API v1', () => {
  const dir = tempDir();
  const streams = [];
  let server;
  let owner;
  const ids = {};
  const tokens = {};
  const call = (token, method, path, body) => bot(server.base, tokens[token], method, path, body);
  const fails = (res, status, code) => assert.deepEqual([res.status, res.data.code], [status, code], JSON.stringify(res.data));
  const pilot = (externalId, extra = {}) => ({ provider: 'eve', externalId, role: 'member', ...extra });

  before(async () => {
    server = await startServer(dir);
    owner = client(server.base);
    const setup = await owner.post('/api/setup', { token: ownerCode, username: 'owner1', password, createGuild: true, guildName: 'Alpha' });
    assert.equal(setup.status, 201, JSON.stringify(setup.data));
    ids.owner = setup.data.state.member.id;
    ids.invite = setup.data.inviteCode;
    const local = client(server.base);
    const reg = await local.post('/api/register', { username: 'local1', password, invite: ids.invite, name: 'Local One' });
    assert.equal(reg.status, 201, JSON.stringify(reg.data));
    ids.local = reg.data.member.id;
    ids.localSession = local;
    streams.push(await openEvents(server.base, local));
    const create = async (name, scopes) => {
      const res = await owner.post('/api/bot-tokens', { name, scopes });
      assert.equal(res.status, 201, JSON.stringify(res.data));
      return res.data.token;
    };
    const all = ['members:read', 'members:write', 'alerts:write', 'audit:read', 'ops:read'];
    Object.assign(tokens, { sync: await create('sync', all), misc: await create('misc', all), read: await create('read', ['members:read']), ops: await create('ops', ['ops:read']) });
  });
  after(async () => {
    for (const stream of streams) stream.close();
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('鉴权与作用域:没有或无效的令牌 401 err.botToken;缺作用域 403 err.botScope;非频道所有者不能建令牌', async () => {
    const none = await fetch(`${server.base}/api/v1/meta`);
    assert.deepEqual([none.status, (await none.json()).code], [401, 'err.botToken']);
    fails(await bot(server.base, 'rvx_bot_invalid', 'GET', '/api/v1/meta'), 401, 'err.botToken');
    fails(await call('ops', 'GET', '/api/v1/members'), 403, 'err.botScope');
    fails(await call('read', 'POST', '/api/v1/members/sync', pilot('1')), 403, 'err.botScope');
    fails(await call('read', 'GET', '/api/v1/logs'), 403, 'err.botScope');
    fails(await call('read', 'GET', '/api/v1/voice-logs'), 403, 'err.botScope');
    fails(await call('ops', 'GET', '/api/v1/alerts'), 403, 'err.botScope');
    const denied = await ids.localSession.post('/api/bot-tokens', { name: 'mine', scopes: ['members:read'] });
    fails(denied, 403, 'err.ownerOrAdmin');
  });

  test('GET /api/v1/meta 与 /api/v1/members:频道带访问规则字段;成员可按外部身份查,可叠加 online / room 过滤', async () => {
    const meta = (await call('read', 'GET', '/api/v1/meta')).data;
    assert.equal(meta.guild.name, 'Alpha');
    const lobby = meta.rooms.find(room => room.id === 'lobby');
    assert.deepEqual([lobby.parent, lobby.hidden, lobby.allowedGroups, meta.guild.reception], [null, false, [], 'lobby']);
    assert.deepEqual(meta.roles.map(role => role.id), ['ca', 'ca2', 'member', 'vip', 'guest']);
    assert.deepEqual(meta.groups, []);
    const all = (await call('read', 'GET', '/api/v1/members')).data.members;
    assert.deepEqual(all.map(item => item.id).sort(), [ids.owner, ids.local].sort());
    const local = all.find(item => item.id === ids.local);
    for (const key of ['identities', 'groups', 'voiceSeconds', 'weekVoiceSeconds', 'active', 'level']) assert.ok(key in local, key);
    await until(async () => (await call('read', 'GET', '/api/v1/members?online=1&room=lobby')).data.members.length === 1, '在线且在大厅的只有本地成员');
    assert.equal((await call('read', 'GET', '/api/v1/members?online=1')).data.members[0].id, ids.local);
    assert.deepEqual((await call('read', 'GET', '/api/v1/members?room=nope')).data.members, []);
    fails(await call('read', 'GET', '/api/v1/members?provider=eve'), 400, 'err.params');
  });

  test('身份组:POST /api/v1/groups 按名称建(同名幂等)与按 id 改名;重名 409、不存在 404;DELETE 仍被频道引用的 409,未引用的可删', async () => {
    const created = await call('misc', 'POST', '/api/v1/groups', { groups: [{ name: 'Fleet' }, { name: 'Scouts' }] });
    assert.deepEqual([created.status, created.data.created, created.data.renamed], [200, 2, 0]);
    const [fleet, scouts] = created.data.groups.map(group => group.id);
    assert.equal((await call('misc', 'POST', '/api/v1/groups', { groups: [{ name: 'fleet' }] })).data.created, 0, '同名不分大小写视为已存在');
    const renamed = await call('misc', 'POST', '/api/v1/groups', { groups: [{ id: fleet, name: 'Fleet Ops' }] });
    assert.deepEqual([renamed.data.renamed, renamed.data.groups[0].name], [1, 'Fleet Ops']);
    fails(await call('misc', 'POST', '/api/v1/groups', { groups: [{ id: fleet, name: 'SCOUTS' }] }), 409, 'err.groupDuplicate');
    fails(await call('misc', 'POST', '/api/v1/groups', { groups: [{ id: 'nope', name: 'X' }] }), 404, 'err.groupMissing');
    assert.equal((await owner.post('/api/channels', { name: 'Fleet Room', allowedGroups: [fleet] })).status, 200);
    fails(await call('misc', 'DELETE', `/api/v1/groups/${fleet}`), 409, 'err.groupInUse');
    assert.equal((await call('misc', 'DELETE', `/api/v1/groups/${scouts}`)).status, 200);
    fails(await call('misc', 'DELETE', `/api/v1/groups/${scouts}`), 404, 'err.groupMissing');
    assert.deepEqual((await call('read', 'GET', '/api/v1/meta')).data.groups.map(group => group.name), ['Fleet Ops']);
    ids.fleet = fleet;
  });

  test('成员同步:新建 201、原样再同步 200;sync-batch 逐条汇总新建 / 更新 / 不变 / 失败且单条失败不中断;受保护身份只刷新组、不改身份', async () => {
    const sync = body => call('sync', 'POST', '/api/v1/members/sync', body);
    const first = await sync(pilot('1001', { name: 'Pilot A', groups: [ids.fleet] }));
    assert.deepEqual([first.status, first.data.created, first.data.member.groups, first.data.member.identities[0].id], [201, true, [ids.fleet], '1001']);
    ids.a = first.data.member.id;
    const same = await sync(pilot('1001', { name: 'Pilot A', groups: [ids.fleet] }));
    assert.deepEqual([same.status, same.data.created, same.data.protected], [200, false, false]);
    fails(await sync(pilot('1001', { groups: ['no-such'] })), 400, 'err.params');
    fails(await sync(pilot('1001', { role: 'owner' })), 400, 'err.params');
    const batch = await call('sync', 'POST', '/api/v1/members/sync-batch', { members: [
      pilot('1001', { name: 'Pilot A', groups: [ids.fleet] }), pilot('1002', { name: 'Pilot B' }), pilot('1002', { role: 'vip' }), pilot('1003', { role: 'owner' }),
    ] });
    assert.equal(batch.status, 200, JSON.stringify(batch.data));
    assert.deepEqual(batch.data.summary, { total: 4, created: 1, updated: 1, unchanged: 1, failed: 1 });
    assert.deepEqual([batch.data.results[3].ok, batch.data.results[3].status, batch.data.results[3].code], [false, 400, 'err.params']);
    assert.equal(batch.data.results[2].member.role, 'vip', '同批后一条看得到前一条刚建的成员');
    ids.b = batch.data.results[1].member.id;
    assert.equal((await owner.post('/api/role', { member: ids.a, role: 'ma' })).status, 200);
    const guarded = await sync(pilot('1001', { role: 'member', groups: [] }));
    assert.deepEqual([guarded.data.protected, guarded.data.member.role, guarded.data.member.groups], [true, 'ma', []]);
    fails(await call('sync', 'POST', '/api/v1/members/activate', { memberId: ids.a }), 403, 'err.botProtectedRole');
  });

  test('移出与防回流:只移出时账号成为孤儿,再同步原样接回(reattached);?ban=1 移出并拉黑后再同步 403;频道所有者不可移出', async () => {
    assert.equal((await call('sync', 'DELETE', `/api/v1/members/${ids.b}`)).status, 200);
    assert.equal((await call('read', 'GET', '/api/v1/members')).data.members.some(item => item.id === ids.b), false);
    const back = await call('sync', 'POST', '/api/v1/members/sync', pilot('1002', { name: 'Pilot B' }));
    assert.deepEqual([back.status, back.data.reattached, back.data.member.id], [200, true, ids.b]);
    const banned = await call('sync', 'DELETE', `/api/v1/members/${ids.b}?ban=1&reason=spy`);
    assert.equal(banned.status, 200, JSON.stringify(banned.data));
    assert.deepEqual([banned.data.ban.externalIds, banned.data.ban.reason], [['eve:1002'], 'spy']);
    fails(await call('sync', 'POST', '/api/v1/members/sync', pilot('1002', { name: 'Pilot B' })), 403, 'err.banned');
    fails(await call('sync', 'DELETE', `/api/v1/members/${ids.owner}`), 403, 'err.botProtectedRole');
    fails(await call('sync', 'DELETE', '/api/v1/members/nope'), 404, 'err.memberMissing');
  });

  test('黑名单:按外部身份预拉黑(重复幂等 200 created:false),预拉黑的角色同步进不来;列表不含设备指纹;解除后可同步;受保护身份不能拉黑', async () => {
    const pre = await call('misc', 'POST', '/api/v1/bans', { provider: 'eve', externalId: '2001', name: 'Spy', reason: 'alt' });
    assert.deepEqual([pre.status, pre.data.created, pre.data.ban.userId, pre.data.ban.name], [201, true, null, 'Spy']);
    const again = await call('misc', 'POST', '/api/v1/bans', { provider: 'eve', externalId: '2001' });
    assert.deepEqual([again.status, again.data.created, again.data.ban.id], [200, false, pre.data.ban.id]);
    fails(await call('misc', 'POST', '/api/v1/members/sync', pilot('2001')), 403, 'err.banned');
    const { bans } = (await call('read', 'GET', '/api/v1/bans')).data;
    assert.equal(bans.length, 2);
    assert.ok(bans.every(ban => !('devices' in ban)), '不含设备指纹');
    assert.equal((await call('misc', 'DELETE', `/api/v1/bans/${pre.data.ban.id}`)).status, 200);
    fails(await call('misc', 'DELETE', `/api/v1/bans/${pre.data.ban.id}`), 404, 'err.banMissing');
    assert.equal((await call('misc', 'POST', '/api/v1/members/sync', pilot('2001', { name: 'Pilot C' }))).status, 201);
    fails(await call('misc', 'POST', '/api/v1/bans', { memberId: ids.a }), 403, 'err.botProtectedRole');
  });

  test('跨社区账号:同时属于两个社区的成员不能经外部接口签发免密激活链接(403 err.botCrossGuild);只属于本社区且绑了外部身份的可以', async () => {
    const alpha = (await owner.get('/api/state')).data.guild.id;
    const beta = (await owner.post('/api/guilds', { name: 'Beta' })).data.guild.id;
    const code = (await owner.post('/api/invites', {}, { 'X-Guild-Id': beta })).data.code;
    assert.equal((await ids.localSession.post('/api/guilds/join', { code })).status, 200);
    assert.equal((await owner.post('/api/guilds/view', { guild: alpha })).status, 200);
    fails(await call('misc', 'POST', '/api/v1/members/activate', { memberId: ids.local }), 403, 'err.botCrossGuild');
    const link = await call('misc', 'POST', '/api/v1/members/activate', { provider: 'eve', externalId: '2001' });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    assert.match(link.data.url, /\/api\/auth\/activate\?token=[\w-]{43}$/);
  });

  test('临时访客链接:POST 返回链接与 #temp= 完整地址;参数越界 400、频道不存在 404;GET 列出未过期的;DELETE 吊销', async () => {
    const made = await call('misc', 'POST', '/api/v1/temp-links', { roomId: 'lobby', label: 'Allies', hours: 3, maxUses: 5 });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const { link, url } = made.data;
    assert.deepEqual([link.roomId, link.label, link.maxUses, link.allowTalk, link.online], ['lobby', 'Allies', 5, true, 0]);
    assert.ok(url.endsWith(`/#temp=${link.code}`), url);
    fails(await call('misc', 'POST', '/api/v1/temp-links', { roomId: 'lobby', hours: 25 }), 400, 'err.params');
    fails(await call('misc', 'POST', '/api/v1/temp-links', { roomId: 'nope' }), 404, 'err.roomMissing');
    assert.deepEqual((await call('read', 'GET', '/api/v1/temp-links')).data.links.map(item => item.id), [link.id]);
    const revoked = await call('misc', 'DELETE', `/api/v1/temp-links/${link.id}`);
    assert.deepEqual([revoked.status, revoked.data.purged], [200, 0]);
    assert.deepEqual((await call('read', 'GET', '/api/v1/temp-links')).data.links, []);
    fails(await call('misc', 'DELETE', `/api/v1/temp-links/${link.id}`), 404, 'err.tempLinkMissing');
  });

  test('作战通知:须 alerts:write 才能发;标题为空 400;GET 最新在前,since 增量从旧到新,active 只要进行中的,只给统计数字', async () => {
    fails(await call('read', 'POST', '/api/v1/alerts', { title: 'Nope', room: 'lobby' }), 403, 'err.botScope');
    fails(await call('misc', 'POST', '/api/v1/alerts', { title: '', room: 'lobby' }), 400, 'err.alertTitle');
    for (const title of ['Form up', 'Second wave']) assert.equal((await call('misc', 'POST', '/api/v1/alerts', { title, room: 'lobby' })).status, 201);
    const { alerts } = (await call('read', 'GET', '/api/v1/alerts')).data;
    assert.deepEqual(alerts.map(item => item.title), ['Second wave', 'Form up']);
    assert.deepEqual([alerts[0].byName, alerts[0].scope, typeof alerts[0].counts], ['misc', { type: 'all' }, 'object']);
    const since = (await call('read', 'GET', `/api/v1/alerts?since=${alerts[1].at - 1}`)).data.alerts;
    assert.deepEqual(since.map(item => item.title), ['Form up', 'Second wave']);
    assert.equal((await call('read', 'GET', '/api/v1/alerts?active=1')).data.alerts.length, 2);
    fails(await call('read', 'GET', '/api/v1/alerts?limit=abc'), 400, 'err.params');
  });

  test('语音日志:按 seq 从旧到新,after 游标增量、limit 截断;频道录音开停记 record_start / record_stop;参数非法 400', async () => {
    for (const enabled of [true, false]) assert.equal((await ids.localSession.post('/api/recording', { enabled })).status, 200);
    const { logs } = (await call('misc', 'GET', '/api/v1/voice-logs')).data;
    assert.ok(logs.every((item, index) => index === 0 || item.seq > logs[index - 1].seq), 'seq 递增');
    const mine = logs.filter(item => item.userId === ids.local).map(item => item.action);
    assert.deepEqual(mine.slice(-2), ['record_start', 'record_stop']);
    assert.ok(mine.includes('join'));
    assert.deepEqual((await call('misc', 'GET', `/api/v1/voice-logs?after=${logs.at(-1).seq}`)).data.logs, []);
    assert.equal((await call('misc', 'GET', '/api/v1/voice-logs?limit=1')).data.logs.length, 1);
    fails(await call('misc', 'GET', '/api/v1/voice-logs?after=-1'), 400, 'err.params');
  });

  test('管理日志与同设备多号(audit:read):logs 默认最新在前、limit 截断、since 从旧到新;alts 按设备连通分组,只给成员资料不含设备指纹', async () => {
    const latest = (await call('misc', 'GET', '/api/v1/logs?limit=2')).data.logs;
    assert.equal(latest.length, 2);
    assert.ok(latest[0].at >= latest[1].at);
    assert.ok(latest.every(item => item.actionCode && !('roomIds' in item) && !('secret' in item)));
    const ascending = (await call('misc', 'GET', '/api/v1/logs?since=0&limit=3')).data.logs;
    assert.ok(ascending.length === 3 && ascending[0].at <= ascending[2].at);
    fails(await call('misc', 'GET', '/api/v1/logs?limit=abc'), 400, 'err.params');
    // 同一浏览器(同一设备 Cookie)先后注册两个账号
    const shared = client(server.base);
    const twins = [];
    for (const username of ['twin1', 'twin2']) twins.push((await shared.post('/api/register', { username, password, invite: ids.invite, name: username })).data.member.id);
    const { groups } = (await call('misc', 'GET', '/api/v1/alts')).data;
    assert.deepEqual(groups.map(list => list.map(item => item.id)), [twins]);
    assert.deepEqual(Object.keys(groups[0][0]).sort(), ['id', 'identities', 'joinedAt', 'name', 'role']);
  });
});
