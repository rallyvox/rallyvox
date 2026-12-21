import assert from 'node:assert/strict';
import { scrypt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { password, tempDir } from './helpers.mjs';

const dir = tempDir();
delete process.env.DATA_FILE;
process.env.DATA_DIR = dir;
process.env.BACKUP_INTERVAL_HOURS = '0';
const { hashPassword, login, setScryptForTest } = await import('../server/auth.mjs');
const core = await import('../server/core.mjs');
const derive = promisify(scrypt);
after(() => {
  core.store.close();
  rmSync(dir, { recursive: true, force: true });
});

function response() {
  return {
    req: { headers: { host: 'localhost' } },
    cookies: [],
    appendHeader(name, value) { this.cookies.push(value); },
    writeHead(status) { this.status = status; },
    end(body) { this.account = JSON.parse(body).account; },
  };
}

for (const change of ['password reset', 'rename', 'deletion']) {
  test(`login rejects a stale verification after account ${change}`, async () => {
    const id = 'race-user';
    const username = 'original';
    const user = { id, username, name: 'Original', createdAt: Date.now(), passwordHash: await hashPassword(password), sessions: [] };
    core.persist({ ...core.data, users: [user] });
    const nextPassword = change === 'password reset' ? 'replacement-password' : password;
    const nextName = change === 'rename' ? 'renamed' : username;
    const passwordHash = change === 'password reset' ? await hashPassword(nextPassword) : user.passwordHash;

    // Only hold the first derivation. The new login must be able to finish first.
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stale = response();
    setScryptForTest(async (...args) => {
      setScryptForTest(derive);
      started.resolve();
      const result = await derive(...args);
      await release.promise;
      return result;
    });
    const pending = login(stale, { password }, username, '');
    const fresh = response();
    try {
      await started.promise;
      if (change === 'deletion') core.persist({ ...core.data, users: [] });
      else {
        core.persistUser(id, { passwordHash, username: nextName });
        await login(fresh, { password: nextPassword }, nextName, '');
        assert.equal(fresh.status, 200);
        assert.equal(fresh.account.id, id);
      }
    } finally {
      setScryptForTest(derive);
      release.resolve();
      await assert.rejects(pending, { status: 403, code: 'err.credentials' });
    }
    assert.deepEqual(stale.cookies, []);
    if (change === 'deletion') return assert.equal(core.userById(id), undefined);
    const sessions = core.userById(id).sessions;
    assert.equal(sessions.length, 1);
    const key = fresh.cookies.at(-1).split(';')[0].split('=')[1];
    assert.equal(sessions[0].hash, core.digest(key));
  });
}

test('session cookies prefer active sessions and preserve expired session cleanup', () => {
  const { digest, sessionKey, who } = core;
  const key = cookie => sessionKey({ headers: { cookie } });
  const sessions = [
    { hash: digest('expired'), expiresAt: 1 },
    { hash: digest('active'), expiresAt: Date.now() + 60000 },
  ];
  core.persist({ ...core.data, users: [{ id: 'local', username: 'local', name: 'Local', sessions }] });
  assert.equal(key(), undefined);
  assert.equal(key('echo_session='), undefined);
  assert.equal(key('echo_session=active'), digest('active'));
  assert.equal(key('echo_session=; echo_session=active'), digest('active'));
  assert.equal(key('echo_session=expired; echo_session=active'), digest('active'));
  assert.equal(key('echo_session=foreign; echo_session=unknown'), digest('foreign'));
  const expired = key('echo_session=foreign; echo_session=expired');
  assert.equal(expired, digest('expired'));
  assert.equal(who(expired), undefined);
  assert.deepEqual(core.data.users[0].sessions, [sessions[1]]);
});
