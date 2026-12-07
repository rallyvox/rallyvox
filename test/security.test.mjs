// 安全加固行为回归(任务 45a):外部接口令牌与 EVE 配置仅限频道所有者 / 站长、激活链接仅限已绑外部身份的成员、
// 备份在工作线程里跑且并发互斥、诊断接口按社区隔离、登录不暴露用户名是否存在、管理员重置密码的收口;
// 任务 45b:登录限流只按来源 IP,不能换着 IP 把指定账号锁在门外。
// 每组用例在临时数据目录 + 随机端口起一个真实服务端,跑完关服并删除目录
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { bot, client, openEvents, ownerCode, password, startServer, tempDir, until } from './helpers.mjs';

// 开服(站长兼首个社区的频道所有者)并按邀请码注册若干成员;返回各会话与成员 id
async function bootstrap(base, names) {
  const owner = client(base);
  const setup = await owner.post('/api/setup', { token: ownerCode, username: 'owner1', password, createGuild: true, guildName: 'Alpha' });
  assert.equal(setup.status, 201, JSON.stringify(setup.data));
  const users = { owner: { session: owner, id: setup.data.state.member.id, guildId: setup.data.state.guild.id } };
  for (const name of names) {
    const session = client(base);
    const reg = await session.post('/api/register', { username: name, password, invite: setup.data.inviteCode, name });
    assert.equal(reg.status, 201, JSON.stringify(reg.data));
    users[name] = { session, id: reg.data.member.id };
  }
  return users;
}
const allScopes = ['members:read', 'members:write', 'alerts:write', 'ops:read', 'audit:read'];
const eveConfig = { enabled: false, clientId: '', authority: 'builtin', scopeMode: 'corp', primary: null, rules: [], allowSameAlliance: false, sameAllianceRole: 'member', unmatched: 'deny', onLeave: 'kick', syncNickname: false, protectAdmins: true };

describe('主实例:令牌 / EVE 权限、激活链接、异步备份、登录', () => {
  const dir = tempDir();
  let server;
  let users;
  before(async () => {
    // 预先在库里塞 64 MB 无关数据,让 VACUUM INTO 跑得够久,好观察备份期间的并发与响应
    const seed = new DatabaseSync(join(dir, 'guild.db'));
    seed.exec('CREATE TABLE pad (data BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64) INSERT INTO pad SELECT randomblob(1048576) FROM n;');
    seed.close();
    server = await startServer(dir, { BACKUP_DIR: join(dir, 'backups') });
    users = await bootstrap(server.base, ['mauser', 'vpuser', 'plain']);
    for (const [name, role] of [['mauser', 'ma'], ['vpuser', 'vp']]) {
      const res = await users.owner.session.post('/api/role', { member: users[name].id, role });
      assert.equal(res.status, 200, JSON.stringify(res.data));
    }
  });
  after(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('H1:MA / VP 不能创建或吊销外部接口令牌,快照里也没有令牌列表;OW 创建的令牌记下 byId', async () => {
    const owner = users.owner.session;
    const created = await owner.post('/api/bot-tokens', { name: 'seat', scopes: allScopes });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.entry.byId, users.owner.id);
    assert.equal(created.data.entry.by, 'owner1');
    assert.equal((await owner.get('/api/state')).data.botTokens.length, 1);
    for (const name of ['mauser', 'vpuser']) {
      const session = users[name].session;
      const denied = await session.post('/api/bot-tokens', { name: 'mine', scopes: allScopes });
      assert.deepEqual([denied.status, denied.data.code], [403, 'err.ownerOrAdmin'], name);
      const revoke = await session.post('/api/bot-tokens', { revoke: created.data.entry.id });
      assert.deepEqual([revoke.status, revoke.data.code], [403, 'err.ownerOrAdmin'], name);
      const state = (await session.get('/api/state')).data;
      assert.equal(state.member.role, name === 'mauser' ? 'ma' : 'vp');
      assert(!('botTokens' in state), `${name} 的快照不含 botTokens`);
    }
  });

  test('M1:MA / VP 不能改 EVE 配置、解析或立即同步,快照里没有 plugins;OW 可以保存', async () => {
    for (const name of ['mauser', 'vpuser']) {
      const session = users[name].session;
      for (const [path, body] of [['/api/plugins/eve', eveConfig], ['/api/plugins/eve/resolve', { type: 'corp', query: 'Test Corp' }], ['/api/plugins/eve/sync', {}]]) {
        const res = await session.post(path, body);
        assert.deepEqual([res.status, res.data.code], [403, 'err.ownerOrAdmin'], `${name} ${path}`);
      }
      assert(!('plugins' in (await session.get('/api/state')).data), `${name} 的快照不含 plugins`);
    }
    const saved = await users.owner.session.post('/api/plugins/eve', eveConfig);
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual([saved.data.plugins.eve.onLeave, saved.data.plugins.eve.protectAdmins], ['kick', true]);
  });

  test('H1:站长即使不是频道所有者(已移交、降为 VP)也能管理令牌', async () => {
    const owner = users.owner.session;
    const moved = await owner.post('/api/guilds/transfer', { guild: users.owner.guildId, member: users.vpuser.id });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    const state = (await owner.get('/api/state')).data;
    assert.deepEqual([state.member.role, state.superAdmin, Array.isArray(state.botTokens), Boolean(state.plugins)], ['vp', true, true, true]);
    const created = await owner.post('/api/bot-tokens', { name: 'admin', scopes: ['members:read'] });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    // 新的频道所有者同样看得到令牌与 EVE 配置
    const heir = (await users.vpuser.session.get('/api/state')).data;
    assert.deepEqual([heir.member.role, heir.botTokens.length, Boolean(heir.plugins)], ['owner', 2, true]);
  });

  test('H1:外部接口只给已绑外部身份的成员签发激活链接,消费时再核一遍', async () => {
    const token = (await users.owner.session.post('/api/bot-tokens', { name: 'aa', scopes: ['members:write'] })).data.token;
    const local = await bot(server.base, token, 'POST', '/api/v1/members/activate', { memberId: users.plain.id });
    assert.deepEqual([local.status, local.data.code], [403, 'err.botNoIdentity']);
    const synced = await bot(server.base, token, 'POST', '/api/v1/members/sync', { provider: 'eve', externalId: '90000001', role: 'member', name: 'Pilot One' });
    assert.equal(synced.status, 201, JSON.stringify(synced.data));
    const issue = () => bot(server.base, token, 'POST', '/api/v1/members/activate', { provider: 'eve', externalId: '90000001' });
    const consume = async url => {
      const res = await fetch(`${server.base}/api/auth/activate`, {
        method: 'POST', redirect: 'manual', headers: { Origin: server.base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${new URL(url).searchParams.get('token')}`,
      });
      return [res.status, res.headers.get('location')];
    };
    const first = await issue();
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.deepEqual(await consume(first.data.url), [302, '/']);
    // 签发后外部身份被清空(外部系统解绑):链接作废
    const second = await issue();
    assert.equal(second.status, 200);
    const cleared = await bot(server.base, token, 'POST', '/api/v1/members/sync', { provider: 'eve', externalId: '90000001', role: 'member', identities: [] });
    assert.deepEqual([cleared.status, cleared.data.member.identities], [200, []]);
    assert.deepEqual(await consume(second.data.url), [302, '/#eve_err=state']);
  });

  test('M3:备份在工作线程里跑,期间照常响应;并发的第二次回 409;导出的是完整的 SQLite 库', async () => {
    const owner = users.owner.session;
    let finished = false;
    const running = owner.post('/api/admin/backup-now').then(res => {
      finished = true;
      return res;
    });
    const state = await owner.get('/api/state');
    assert.equal(state.status, 200);
    const busy = await owner.get('/api/admin/backup-download');
    assert(!finished, '备份还没导完时 /api/state 与第二次请求已经返回');
    assert.deepEqual([busy.status, busy.data.code], [409, 'err.backupBusy']);
    const done = await running;
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.match(done.data.file, /^guild-\d{8}-\d{6}\.db$/);
    const copy = new DatabaseSync(join(dir, 'backups', done.data.file), { readOnly: true });
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM pad').get().n, 64);
    assert(copy.prepare("SELECT COUNT(*) AS n FROM docs WHERE kind = 'user'").get().n >= 4);
    copy.close();
    // 上一份导完后锁已释放:下载快照照常成功
    const download = await owner.get('/api/admin/backup-download');
    assert.equal(download.status, 200);
    assert.equal(download.data.subarray(0, 16).toString('latin1'), 'SQLite format 3\0');
  });

  test('L2:用户名不存在与密码错误同样回 403 err.credentials', async () => {
    for (const username of ['nobody', 'owner1']) {
      const res = await client(server.base).post('/api/login', { username, password: 'wrong-password' });
      assert.deepEqual([res.status, res.data.code], [403, 'err.credentials'], username);
    }
  });
});

describe('反代后的实例(TRUST_PROXY=1):登录限流只按来源 IP', () => {
  const dir = tempDir();
  let server;
  before(async () => {
    server = await startServer(dir, { TRUST_PROXY: '1' });
  });
  after(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('L3:IP-A 连续试错 owner1 被 429 后,IP-B 用正确密码照常登录', async () => {
    await bootstrap(server.base, []);
    const from = ip => ({ 'X-Real-IP': ip });
    const attacker = client(server.base);
    for (let i = 1; i <= 8; i++) {
      const res = await attacker.post('/api/login', { username: 'owner1', password: 'wrong-password' }, from('192.0.2.1'));
      assert.deepEqual([res.status, res.data.code], [403, 'err.credentials'], `第 ${i} 次`);
    }
    const locked = await attacker.post('/api/login', { username: 'owner1', password }, from('192.0.2.1'));
    assert.deepEqual([locked.status, locked.data.code], [429, 'err.attempts']);
    const owner = client(server.base);
    const res = await owner.post('/api/login', { username: 'owner1', password }, from('198.51.100.7'));
    assert.equal(res.status, 200, JSON.stringify(res.data));
  });
});

describe('多社区实例:ops:read 诊断只看本社区', () => {
  const dir = tempDir();
  let server;
  const streams = [];
  before(async () => {
    // 备份目录指向一个已存在的文件:立即备份必然失败,留下一条最近运行错误
    writeFileSync(join(dir, 'not-a-dir'), 'x');
    server = await startServer(dir, { BACKUP_DIR: join(dir, 'not-a-dir') });
  });
  after(async () => {
    for (const stream of streams) stream.close();
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('L1:计数不含 guilds、只算本社区的在线 / 语音 / 连接;多社区时 recentErrors 为空', async () => {
    const { owner } = await bootstrap(server.base, []);
    const session = owner.session;
    assert.deepEqual((await session.post('/api/admin/backup-now')).data.code, 'err.backupFailed');
    const tokenA = (await session.post('/api/bot-tokens', { name: 'ops', scopes: ['ops:read'] })).data.token;
    const diag = async token => (await bot(server.base, token, 'GET', '/api/v1/diagnostics')).data;
    // 单社区:照旧给最近运行错误
    const single = await diag(tokenA);
    assert(single.recentErrors.some(item => item.source === 'backup'), JSON.stringify(single.recentErrors));
    assert(!('guilds' in single.counts));
    // 站长再建社区 B,B 里有一名只属于 B 的成员在线
    const created = await session.post('/api/guilds', { name: 'Beta' });
    assert.equal(created.data.guild.name, 'Beta');
    const guildB = created.data.guild.id;
    const inB = { 'X-Guild-Id': guildB };
    const invite = (await session.post('/api/invites', {}, inB)).data.code;
    const outsider = client(server.base);
    assert.equal((await outsider.post('/api/register', { username: 'outsider', password, invite, name: 'outsider' })).status, 201);
    streams.push(await openEvents(server.base, outsider));
    const tokenB = (await session.post('/api/bot-tokens', { name: 'ops-b', scopes: ['ops:read'] }, inB)).data.token;
    await until(async () => (await diag(tokenB)).counts.inVoice === 1, 'B 社区有 1 人在语音里');
    const onlyB = await diag(tokenA);
    assert.deepEqual(onlyB.counts, { members: 1, online: 0, inVoice: 0, streams: 0, overlays: 0, rooms: onlyB.counts.rooms });
    assert.deepEqual(onlyB.recentErrors, []);
    // 站长(两边都是成员)进入 A 的语音:A 只多他一人,B 的在线里也算他(语音仍只有 B 的那一人)
    streams.push(await openEvents(server.base, session, `?guild=${owner.guildId}`));
    await until(async () => (await diag(tokenA)).counts.inVoice === 1, 'A 社区有 1 人在语音里');
    assert.deepEqual((await diag(tokenA)).counts, { members: 1, online: 1, inVoice: 1, streams: 1, overlays: 0, rooms: onlyB.counts.rooms });
    const both = await diag(tokenB);
    assert.deepEqual([both.counts.members, both.counts.online, both.counts.inVoice, both.counts.streams, both.recentErrors], [2, 2, 1, 2, []]);
  });
});

describe('开启邮箱验证的实例:管理员重置密码的收口', () => {
  const dir = tempDir();
  let server;
  const smtp = { SMTP_HOST: '127.0.0.1', SMTP_PORT: '2525', SMTP_FROM: 'noreply@example.test' };
  after(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('L5:已绑邮箱的成员回 403 err.resetPasswordUseEmail;未绑邮箱的照常重置,在线的本人收到 notice.passwordReset', async () => {
    // 先在未开验证时注册两名成员,停服后给其中一人写入已绑定的邮箱,再开着邮箱验证重启
    server = await startServer(dir, smtp);
    const ids = await bootstrap(server.base, ['mailuser', 'plainuser']);
    await server.stop();
    const db = new DatabaseSync(join(dir, 'guild.db'));
    assert.equal(db.prepare("UPDATE docs SET body = json_set(body, '$.email', 'mail@example.test') WHERE kind = 'user' AND json_extract(body, '$.username') = 'mailuser'").run().changes, 1);
    db.close();
    server = await startServer(dir, { ...smtp, SMTP_REQUIRE_VERIFY: '1' });
    const login = async username => {
      const session = client(server.base);
      const res = await session.post('/api/login', { username, password });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return session;
    };
    const owner = await login('owner1');
    assert.equal((await owner.get('/api/state')).data.emailVerify, true);
    const blocked = await owner.post('/api/reset-password', { member: ids.mailuser.id });
    assert.deepEqual([blocked.status, blocked.data.code], [403, 'err.resetPasswordUseEmail']);
    const victim = await login('plainuser');
    const events = await openEvents(server.base, victim);
    const reset = await owner.post('/api/reset-password', { member: ids.plainuser.id });
    assert.equal(reset.status, 200, JSON.stringify(reset.data));
    assert.equal(reset.data.username, 'plainuser');
    await until(() => events.events.some(item => item.event === 'replaced'), '被重置的在线会话收到通知');
    const notice = events.events.find(item => item.event === 'replaced').data;
    assert.deepEqual([notice.code, notice.params], ['notice.passwordReset', { name: 'owner1' }]);
    await events.done;
    assert.equal((await client(server.base).post('/api/login', { username: 'plainuser', password: reset.data.password })).status, 200);
  });
});
