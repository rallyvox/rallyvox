// 认证、多社区与临时访客契约:开服向导、邀请码注册与登录登出、建社区限制、公开社区发现与加入、
// 跨社区浏览保语音、临时访客链接、社区所有权转让。整组共用一个临时数据目录 + 随机端口的真实服务端,按顺序推进
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { client, openEvents, ownerCode, password, startServer, tempDir, until } from './helpers.mjs';

describe('认证、多社区与临时访客', () => {
  const dir = tempDir();
  const streams = [];
  let server;
  let base;
  // 各会话与 id:admin 站长、bob 普通成员,随用例推进补充
  const s = {};
  const inGuild = id => ({ 'X-Guild-Id': id });
  async function join(invite, username) {
    const session = client(base);
    const res = await session.post('/api/register', { username, password, invite, name: username });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return { session, id: res.data.member.id };
  }
  before(async () => {
    server = await startServer(dir);
    base = server.base;
  });
  after(async () => {
    for (const stream of streams) stream.close();
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('开服向导:空库时体检回 needsSetup;密钥不对 403;成功后站长兼首个社区所有者并拿到邀请码;完成后体检不再透露配置、再提交 409', async () => {
    const anon = client(base);
    assert.equal((await anon.get('/api/setup/status')).data.needsSetup, true);
    const bad = await anon.post('/api/setup', { token: 'wrong-token', username: 'admin1', password, createGuild: true, guildName: 'Alpha' });
    assert.deepEqual([bad.status, bad.data.code], [403, 'err.setupToken']);
    const admin = client(base);
    const done = await admin.post('/api/setup', { token: ownerCode, username: 'admin1', password, createGuild: true, guildName: 'Alpha' });
    assert.equal(done.status, 201, JSON.stringify(done.data));
    const { state } = done.data;
    assert.deepEqual([state.member.role, state.superAdmin, state.guild.name], ['owner', true, 'Alpha']);
    assert.match(done.data.inviteCode, /^[\w-]{11}$/);
    assert.equal(typeof done.data.guildNumber, 'number');
    assert.deepEqual((await anon.get('/api/setup/status')).data, { needsSetup: false });
    const again = await anon.post('/api/setup', { token: ownerCode, username: 'admin2', password, createGuild: true, guildName: 'Again' });
    assert.deepEqual([again.status, again.data.code], [409, 'err.setupDone']);
    Object.assign(s, { admin, adminId: state.member.id, alpha: state.guild.id, alphaNumber: done.data.guildNumber, invite: done.data.inviteCode });
  });

  test('邀请码注册与登录登出:无效邀请 403;用户名占用 409;密码错 403;再次登录顶掉旧会话;登出后原会话作废', async () => {
    const anon = client(base);
    const bad = await anon.post('/api/register', { username: 'bob', password, invite: 'no-such-invite', name: 'Bob' });
    assert.deepEqual([bad.status, bad.data.code], [403, 'err.invite']);
    const bob = await join(s.invite, 'bob');
    assert.equal((await bob.session.get('/api/state')).data.member.role, 'member');
    const dup = await anon.post('/api/register', { username: 'bob', password, invite: s.invite, name: 'Bobby' });
    assert.deepEqual([dup.status, dup.data.code], [409, 'err.usernameTaken']);
    const wrong = await anon.post('/api/login', { username: 'bob', password: 'wrong-password' });
    assert.deepEqual([wrong.status, wrong.data.code], [403, 'err.credentials']);
    const other = client(base);
    assert.equal((await other.post('/api/login', { username: 'bob', password })).status, 200);
    assert.equal((await other.get('/api/state')).data.member.id, bob.id);
    assert.equal((await bob.session.get('/api/state')).data.member, null, '登录是单端会话:新登录作废注册时的旧会话');
    const cookie = other.cookie();
    assert.equal((await other.post('/api/logout')).status, 200);
    const stale = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
    assert.equal((await stale.json()).member, null, '登出后旧 Cookie 不再有效');
    // 重新登录一次作为后续用例的会话
    const session = client(base);
    assert.equal((await session.post('/api/login', { username: 'bob', password })).status, 200);
    Object.assign(s, { bob: session, bobId: bob.id });
  });

  test('建社区:默认只有站长能建;站长开启「普通用户可创建」后受每人上限约束;全服策略只有站长能改', async () => {
    const denied = await s.bob.post('/api/guilds', { name: 'Bob Guild' });
    assert.deepEqual([denied.status, denied.data.code], [403, 'err.createGuildDenied']);
    const beta = await s.admin.post('/api/guilds', { name: 'Beta' });
    assert.equal(beta.status, 200, JSON.stringify(beta.data));
    assert.deepEqual([beta.data.guild.name, beta.data.member.role], ['Beta', 'owner']);
    s.beta = beta.data.guild.id;
    const policy = await s.bob.post('/api/admin/system', { allowUserCreateGuild: true });
    assert.deepEqual([policy.status, policy.data.code], [403, 'err.superAdminOnly']);
    assert.equal((await s.admin.post('/api/admin/system', { allowUserCreateGuild: true, maxGuildsPerUser: 1 })).status, 200);
    const own = await s.bob.post('/api/guilds', { name: 'Bob Guild' });
    assert.equal(own.status, 200, JSON.stringify(own.data));
    assert.equal(own.data.member.role, 'owner');
    s.bobGuild = own.data.guild.id;
    const limit = await s.bob.post('/api/guilds', { name: 'Bob Guild 2' });
    assert.deepEqual([limit.status, limit.data.code], [409, 'err.guildLimit']);
    assert.equal((await s.admin.post('/api/admin/system', { allowUserCreateGuild: false })).status, 200);
  });

  test('首页和社区入口只允许精确匹配的内联首屏脚本和样式', async () => {
    assert.equal((await s.admin.post('/api/admin/guild-domain', { guild: s.beta, slug: 'beta-test' })).status, 200);
    for (const path of ['/', '/g/beta-test']) {
      const { status, data, headers } = await client(base).get(path);
      assert.equal(status, 200);
      const html = data.toString().replaceAll('\r\n', '\n');
      assert.ok(html.includes('正在连接…') && html.includes('Connecting…'));
      const csp = headers.get('content-security-policy').split('; ');
      for (const tag of ['script', 'style']) {
        const content = html.split(`<${tag}>`)[1].split(`</${tag}>`)[0];
        const hash = createHash('sha256').update(content).digest('base64');
        assert.ok(csp.includes(`${tag}-src 'self' 'sha256-${hash}'` + (tag === 'script' ? " 'wasm-unsafe-eval'" : '')));
      }
    }
  });

  test('公开社区发现与加入:只列开了凭频道号加入的社区(可按名称或频道号搜);凭频道号加入按游客;私密社区的频道号搜不到也进不去', async () => {
    assert.equal((await s.admin.post('/api/guild', { name: 'Beta', publicJoin: true }, inGuild(s.beta))).status, 200);
    const names = async query => (await s.bob.get(`/api/guilds/public${query}`)).data.guilds.map(item => item.name);
    assert.deepEqual(await names(''), ['Beta']);
    assert.deepEqual(await names('?q=bet'), ['Beta']);
    const listed = (await s.bob.get('/api/guilds/public')).data.guilds[0];
    assert.equal(listed.joined, false);
    assert.deepEqual(await names(`?q=%23${String(listed.number).slice(0, 4)}`), ['Beta']);
    assert.deepEqual(await names(`?q=${s.alphaNumber}`), [], '私密社区精确搜频道号也不出现');
    const closed = await client(base).post('/api/guilds/join', { number: s.alphaNumber });
    assert.equal(closed.status, 401, '未登录不能加入');
    const denied = await s.bob.post('/api/guilds/join', { number: s.alphaNumber + 1 });
    assert.deepEqual([denied.status, denied.data.code], [403, 'err.guildJoinDenied']);
    s.betaNumber = listed.number;
    const joined = await s.bob.post('/api/guilds/join', { number: listed.number });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    assert.deepEqual([joined.data.guild.id, joined.data.member.role], [s.beta, 'guest']);
    assert.equal((await s.bob.get('/api/guilds/public')).data.guilds[0].joined, true);
  });

  test('跨社区浏览保语音:人在 Alpha 语音里浏览 Beta,语音位置与 voice.canTalk / canRecord 仍按 Alpha;语音类接口作用于 Alpha', async () => {
    streams.push(await openEvents(base, s.bob, `?guild=${s.alpha}`));
    await until(async () => (await s.bob.get('/api/state', inGuild(s.alpha))).data.voice?.roomId === 'lobby', 'bob 进入 Alpha 接待频道');
    // 在 Beta 是游客(录音默认策略下游客不能录),在 Alpha 是会员
    const away = (await s.bob.get('/api/state', inGuild(s.beta))).data;
    assert.deepEqual([away.guild.id, away.member.role], [s.beta, 'guest']);
    assert.deepEqual([away.voice.guildId, away.voice.roomId, away.voice.canTalk, away.voice.canRecord], [s.alpha, 'lobby', true, true]);
    assert.ok(Array.isArray(away.voice.prioritySpeakers), '跨社区时另给语音所在社区的优先发言者');
    const deafen = await s.bob.post('/api/voice-state', { deafened: true }, inGuild(s.beta));
    assert.deepEqual([deafen.status, deafen.data], [200, { ok: true }]);
    const afterDeafen = (await s.bob.get('/api/state', inGuild(s.beta))).data;
    assert.deepEqual([afterDeafen.guild.id, afterDeafen.voice.deafened], [s.beta, true]);
    assert.equal((await s.bob.post('/api/guilds/leave', { guild: s.beta })).status, 200);
    const undeafen = await s.bob.post('/api/voice-state', { deafened: false }, inGuild(s.beta));
    assert.deepEqual([undeafen.status, undeafen.data], [200, { ok: true }]);
    const afterUndeafen = (await s.bob.get('/api/state')).data;
    assert.equal(afterUndeafen.guilds.some(guild => guild.id === s.beta), false);
    assert.deepEqual([afterUndeafen.voice.guildId, afterUndeafen.voice.deafened], [s.alpha, false]);
    assert.equal((await s.bob.post('/api/guilds/join', { number: s.betaNumber })).status, 200);
    assert.equal((await s.bob.get('/api/state', inGuild(s.beta))).data.voice.deafened, false);
    const talk = await s.bob.post('/api/talk', { target: 'current' }, inGuild(s.beta));
    assert.deepEqual([talk.status, talk.data], [200, { ok: true }]);
    const afterTalk = (await s.bob.get('/api/state', inGuild(s.beta))).data;
    assert.deepEqual([afterTalk.guild.id, afterTalk.voice.guildId, afterTalk.voice.talking], [s.beta, s.alpha, 'current']);
    assert.equal((await s.bob.post('/api/talk', { target: null }, inGuild(s.beta))).status, 200);
    const record = await s.bob.post('/api/recording', { enabled: true }, inGuild(s.beta));
    assert.deepEqual([record.status, record.data.voice.recording], [200, true]);
    assert.equal((await s.bob.post('/api/recording', { enabled: false }, inGuild(s.beta))).status, 200);
    // 切换浏览(不重连)同样不动语音;Alpha 收紧录音策略后,浏览 Beta 时 canRecord 跟着 Alpha 变
    assert.equal((await s.bob.post('/api/guilds/view', { guild: s.beta })).status, 200);
    assert.equal((await s.admin.post('/api/guild', { name: 'Alpha', recordPolicy: 'staffOnly' }, inGuild(s.alpha))).status, 200);
    const viewing = (await s.bob.get('/api/state')).data;
    assert.deepEqual([viewing.guild.id, viewing.voice.guildId, viewing.voice.roomId, viewing.voice.canRecord], [s.beta, s.alpha, 'lobby', false]);
  });

  test('临时访客链接:#temp= 落地页免注册加入;只看得到也只进得去绑定的 1 个频道;私聊、建社区与管理接口一律 403 err.tempDenied;一键清场后账号删除、链接作废', async () => {
    const inAlpha = inGuild(s.alpha);
    const denied = await s.bob.post('/api/temp-links', { roomId: 'team-a' }, inAlpha);
    assert.deepEqual([denied.status, denied.data.code], [403, 'err.tempPermission']);
    const created = await s.admin.post('/api/temp-links', { roomId: 'team-a', label: 'Allies', hours: 2 }, inAlpha);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const { link } = created.data;
    const guest = client(base);
    const landing = (await guest.get(`/api/state?temp=${link.code}`)).data.tempLink;
    const teamA = (await s.admin.get('/api/state', inAlpha)).data.rooms.find(item => item.id === 'team-a');
    assert.deepEqual([landing.roomName, landing.label, landing.allowTalk], [teamA.name, 'Allies', true]);
    const joined = await guest.post('/api/temp-join', { code: link.code, name: 'Ally' });
    assert.equal(joined.status, 201, JSON.stringify(joined.data));
    assert.equal(joined.data.account.temp, true);
    const events = await openEvents(base, guest);
    streams.push(events);
    await until(async () => (await guest.get('/api/state')).data.voice?.roomId === 'team-a', '临时访客直接进入绑定频道');
    assert.deepEqual((await guest.get('/api/state')).data.rooms.map(item => item.id), ['team-a']);
    const elsewhere = await guest.post('/api/room', { room: 'lobby' });
    assert.deepEqual([elsewhere.status, elsewhere.data.code], [404, 'err.roomMissing']);
    for (const [path, body] of [['/api/dm', { to: s.bobId, text: 'hi' }], ['/api/guilds', { name: 'Temp Guild' }], ['/api/invites', {}], ['/api/temp-links', { roomId: 'team-a' }], ['/api/profile', { name: 'Ally 2' }]]) {
      const res = await guest.post(path, body);
      assert.deepEqual([res.status, res.data.code], [403, 'err.tempDenied'], path);
    }
    const purge = await s.admin.post('/api/temp-links/purge', { linkId: link.id, revoke: true }, inAlpha);
    assert.deepEqual([purge.status, purge.data.purged, purge.data.revoked], [200, 1, 1]);
    await events.done;
    assert.equal((await guest.get('/api/state')).data.member, null, '清场后临时账号被删除');
    const again = await client(base).post('/api/temp-join', { code: link.code, name: 'Ally' });
    assert.deepEqual([again.status, again.data.code], [403, 'err.tempExpired']);
  });

  test('社区所有权转让:OW 可转,原 OW 降为 VP 且不受 3 人上限;非 OW 403;站长不是成员也能转;临时访客与现任 OW 不能接手', async () => {
    const inAlpha = inGuild(s.alpha);
    const users = {};
    for (const name of ['vp1', 'vp2', 'vp3', 'dave']) users[name] = await join(s.invite, name);
    for (const name of ['vp1', 'vp2', 'vp3']) assert.equal((await s.admin.post('/api/role', { member: users[name].id, role: 'vp' }, inAlpha)).status, 200);
    const cap = await s.admin.post('/api/role', { member: users.dave.id, role: 'vp' }, inAlpha);
    assert.deepEqual([cap.status, cap.data.code], [409, 'err.vpLimit']);
    const notOwner = await s.bob.post('/api/guilds/transfer', { guild: s.alpha, member: users.dave.id });
    assert.deepEqual([notOwner.status, notOwner.data.code], [403, 'err.transferOwner']);
    const self = await s.admin.post('/api/guilds/transfer', { guild: s.alpha, member: s.adminId });
    assert.deepEqual([self.status, self.data.code], [400, 'err.alreadyOwner']);
    const moved = await s.admin.post('/api/guilds/transfer', { guild: s.alpha, member: users.dave.id });
    assert.deepEqual([moved.status, moved.data.ownerId], [200, users.dave.id]);
    const roles = Object.fromEntries((await s.admin.get('/api/state', inAlpha)).data.members.map(item => [item.id, item.role]));
    assert.deepEqual([roles[users.dave.id], roles[s.adminId], Object.values(roles).filter(role => role === 'vp').length], ['owner', 'vp', 4]);
    // 站长不是 Bob Guild 的成员:照样能把它转给其中的成员
    const invite = (await s.bob.post('/api/invites', {}, inGuild(s.bobGuild))).data.code;
    const carol = await join(invite, 'carol');
    const byAdmin = await s.admin.post('/api/guilds/transfer', { guild: s.bobGuild, member: carol.id });
    assert.deepEqual([byAdmin.status, byAdmin.data.ownerId], [200, carol.id]);
    assert.equal((await s.bob.get('/api/state', inGuild(s.bobGuild))).data.member.role, 'vp');
    const link = (await s.admin.post('/api/temp-links', { roomId: 'lobby' }, inAlpha)).data.link;
    const temp = client(base);
    const tempId = (await temp.post('/api/temp-join', { code: link.code, name: 'Visitor' })).data.member.id;
    const toTemp = await users.dave.session.post('/api/guilds/transfer', { guild: s.alpha, member: tempId });
    assert.deepEqual([toTemp.status, toTemp.data.code], [400, 'err.transferTarget']);
  });

  test('站长改社区 8 位频道号:数字与字符串都认、写管理日志;公开搜索与凭号加入即时认新号不认旧号;格式与重号校验;非站长 403,频道所有者经社区设置改不了', async () => {
    const inBeta = inGuild(s.beta);
    const betaOf = view => view.guilds.find(item => item.id === s.beta);
    const setNumber = (number, extra) => s.admin.post('/api/admin/guild-domain', { guild: s.beta, number, ...extra });
    const old = (await s.admin.get('/api/state', inBeta)).data.guild.number;
    const numeric = await setNumber(77777777);
    assert.deepEqual([numeric.status, betaOf(numeric.data).number], [200, 77777777], JSON.stringify(numeric.data));
    const changed = await setNumber(' 88888888 ');
    assert.deepEqual([changed.status, betaOf(changed.data).number], [200, 88888888]);
    const state = (await s.admin.get('/api/state', inBeta)).data;
    assert.equal(state.guild.number, 88888888);
    assert.equal((await s.bob.get('/api/state', inBeta)).data.guild.number, 88888888, '其他成员的快照同步新号');
    const numberLogs = state.logs.flatMap(log => (log.details || []).filter(item => item.code === 'log.guildNumber').map(item => item.params.value));
    assert.deepEqual(numberLogs, [77777777, 88888888]);
    // 公开搜索与凭号加入:只认新号
    const names = async query => (await s.bob.get(`/api/guilds/public?q=${query}`)).data.guilds.map(item => item.name);
    assert.deepEqual([await names('88888888'), await names(old), await names('77777777')], [['Beta'], [], []]);
    const erin = await join(s.invite, 'erin');
    for (const number of [old, 77777777]) {
      const stale = await erin.session.post('/api/guilds/join', { number });
      assert.deepEqual([stale.status, stale.data.code], [403, 'err.guildJoinDenied'], `旧号 ${number} 不再认`);
    }
    const joined = await erin.session.post('/api/guilds/join', { number: 88888888 });
    assert.deepEqual([joined.status, joined.data.guild.id, joined.data.member.role], [200, s.beta, 'guest']);
    // 格式:8 位、不以 0 开头的整数或数字串;其余一律 400 且不改动
    for (const number of ['00008888', '8888888', '123456789', '8888888a', 88888888.5, '8888888.5', 8888888, '', true]) {
      const bad = await setNumber(number);
      assert.deepEqual([bad.status, bad.data.code], [400, 'err.guildNumberInvalid'], JSON.stringify(number));
    }
    // 重号:其他社区已占用 409(同请求里的域名前缀也不落库);提交自身当前频道号不误报、不记日志
    const slug = betaOf(changed.data).slug;
    const taken = await setNumber(String(s.alphaNumber), { slug: 'beta-new' });
    assert.deepEqual([taken.status, taken.data.code], [409, 'err.guildNumberTaken']);
    const same = await setNumber('88888888');
    assert.deepEqual([same.status, betaOf(same.data).number, betaOf(same.data).slug], [200, 88888888, slug]);
    assert.equal((await s.admin.get('/api/state', inBeta)).data.logs.length, state.logs.length, '没有变化不记日志');
    // 权限:非站长 403;频道所有者即使站长开了「允许自定义域名前缀」,经社区设置传 number 也不生效
    const denied = await s.bob.post('/api/admin/guild-domain', { guild: s.beta, number: 12345678 });
    assert.deepEqual([denied.status, denied.data.code], [403, 'err.superAdminOnly']);
    assert.equal((await s.admin.post('/api/admin/system', { allowGuildSlug: true })).status, 200);
    const carol = client(base);
    assert.equal((await carol.post('/api/login', { username: 'carol', password })).status, 200);
    const inBobGuild = inGuild(s.bobGuild);
    const before = (await carol.get('/api/state', inBobGuild)).data.guild;
    assert.notEqual(before.number, 12345678);
    const owned = await carol.post('/api/guild', { name: before.name, slug: 'carol-guild', number: 12345678 }, inBobGuild);
    assert.equal(owned.status, 200, JSON.stringify(owned.data));
    assert.deepEqual([owned.data.guild.slug, owned.data.guild.number], ['carol-guild', before.number], '前缀生效、频道号不变');
    assert.equal((await s.admin.post('/api/admin/system', { allowGuildSlug: false })).status, 200);
  });
});

test('a foreign session cookie before the local cookie allows API access, events and logout', async t => {
  const dir = tempDir();
  const { base, stop } = await startServer(dir);
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = client(base);
  const setup = await admin.post('/api/setup', { token: ownerCode, username: 'admin1', password, createGuild: true, guildName: 'Alpha' });
  assert.equal(setup.status, 201);
  const local = admin.cookie();
  const headers = { Cookie: `echo_session=foreign; ${local}` };
  assert.equal((await admin.get('/api/state', headers)).data.member.id, setup.data.state.member.id);
  assert.equal((await admin.get('/api/dms', headers)).status, 200);
  const stream = await openEvents(base, { cookie: () => headers.Cookie });
  try {
    assert.equal((await admin.post('/api/logout', {}, headers)).status, 200);
    assert.equal((await admin.get('/api/state', { Cookie: local })).data.member, null);
  } finally {
    stream.close();
  }
});

test('voice contracts, sequencing and quotas survive a missing SFU executable', async t => {
  const dir = tempDir();
  const server = await startServer(dir, { SFU_BIN: dir + '/missing' });
  t.after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { get, post, cookie } = client(server.base);
  const asset = await get('/app.js');
  const tag = asset.headers.get('etag');
  assert.ok(tag);
  for (const match of [tag, 'W/' + tag, '"other", W/' + tag, '*']) {
    assert.equal((await get('/app.js', { 'If-None-Match': match })).status, 304);
  }
  assert.equal((await post('/api/setup', { token: ownerCode, username: 'owner', password, createGuild: true, guildName: 'Alpha' })).status, 201);
  const stream = await openEvents(server.base, { cookie });
  try {
    const state = async () => (await get('/api/state')).data;
    await until(async () => (await state()).voice?.roomId === 'lobby', 'voice joined');
    assert.equal((await post('/api/message', { room: 'lobby', text: 'chat works' })).status, 200);
    const ack = async (route, body) => {
      const { status, data } = await post('/api/' + route, body);
      assert.deepEqual([status, data], [200, { ok: true }]);
    };
    const limited = async (route, body) => assert.equal((await post('/api/' + route, body)).status, 429, route);
    await ack('talk', { target: null, client: 'tab', seq: 2 });
    assert.equal((await post('/api/room', { room: 'team-a' })).data.voice.roomId, 'team-a');
    await ack('talk', { target: 'current', client: 'tab', seq: 1 });
    assert.equal((await state()).voice.talking, null);
    await ack('talk', { target: 'current', client: 'tab', seq: 3 });
    await until(() => stream.events.some(e => e.event === 'patch' && e.data.set.voice?.talking === 'current'), 'talk SSE');
    for (const [route, on, off, remaining] of [
      ['talk', { target: 'current' }, { target: null }, 59],
      ['priority', { enabled: true }, { enabled: false }, 30],
      ['listen', { enabled: true, room: 'lobby' }, { enabled: false }, 30],
    ]) {
      for (let i = 0; i < remaining; i++) {
        await ack(route, off);
        await ack(route, on);
      }
      await limited(route, on);
      await ack(route, off);
      await ack(route, off);
    }
    for (let i = 0; i < 30; i++) await ack('voice-state', { deafened: i % 2 === 0 });
    await ack('voice-state', { deafened: false });
    await limited('voice-state', { deafened: true });
    const room = 'team-a';
    assert.equal((await post('/api/room-settings', { room, mode: 'queue' })).status, 200);
    for (let i = 0; i < 30; i++) {
      assert.ok((await post('/api/queue', { room, action: 'leave' })).data.voice);
      assert.ok((await post('/api/queue', { room, action: 'grab' })).data.voice);
    }
    await limited('queue', { room, action: 'grab' });
    assert.ok((await post('/api/queue', { room, action: 'leave' })).data.voice);
    for (let i = 0; i < 14; i++) {
      assert.equal((await post('/api/room', { room: null })).data.voice, null);
      assert.ok((await post('/api/room', { room })).data.voice);
    }
    await limited('room', { room });
    assert.equal((await post('/api/room', { room: null })).data.voice, null);
  } finally {
    stream.close();
  }
});
