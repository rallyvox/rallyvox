import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.mjs';

test('pull selects stable releases, retries failures and deploys each version once', { skip: process.platform === 'win32' }, t => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, REPO: join(dir, 'repo'), CACHE: join(dir, 'cache'), STATE: join(dir, 'state/version'),
    DEPLOY_BIN: join(dir, 'deploy'), TMPDIR: dir, CALLS: join(dir, 'calls') };
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--bare', env.REPO);
  const repo = (...args) => git('-C', env.REPO, ...args);
  const blob = repo('hash-object', '-w', env.REPO + '/HEAD');
  for (const name of ['server.mjs', 'store.mjs', 'package.json', 'LICENSE', 'server', 'public', 'plugins']) {
    repo('update-index', '--add', '--cacheinfo', '100644', blob, name);
  }
  const tree = repo('write-tree');
  const release = (name, object = tree) => repo('update-ref', 'refs/tags/' + name, object);
  writeFileSync(env.DEPLOY_BIN, '#!/bin/sh\nset -e\ntar tzf - >/dev/null\necho run >> "$CALLS"\nexit "$FAIL"\n', { mode: 0o755 });
  function pull(fail = 0, expectedLog) {
    const result = spawnSync('sh', ['deploy/rallyvox-pull.sh'], { env: { ...env, FAIL: String(fail) }, encoding: 'utf8' });
    assert.equal(readdirSync(dir).some(name => name.startsWith('tmp.')), false);
    if (expectedLog) assert.match(result.stdout, expectedLog);
    return result.status;
  }
  release('v2.0.0-rc.1');
  release('v3.0.0-beta.1');
  release('v1.2');
  assert.equal(pull(), 0);
  assert.ok(!existsSync(env.STATE) && !existsSync(env.CALLS));
  release('v1.2.0');
  const failed = env.STATE + '.failed';
  for (let count = 1; count <= 3; count++) {
    assert.equal(pull(7), 7);
    assert.ok(!existsSync(env.STATE));
    assert.equal(readFileSync(failed, 'utf8'), 'v1.2.0 ' + count + '\n');
  }
  assert.equal(pull(7, /Skipping v1\.2\.0 after 3 failed attempts/), 0);
  assert.equal(readFileSync(env.CALLS, 'utf8'), 'run\n'.repeat(3));
  assert.ok(!existsSync(env.STATE));
  release('v1.9.0');
  release('v1.10.0');
  assert.equal(pull(), 0);
  assert.ok(!existsSync(failed));
  assert.equal(readFileSync(env.STATE, 'utf8'), 'v1.10.0\n');
  release('v1.10.1');
  assert.equal(pull(7), 7);
  assert.equal(readFileSync(failed, 'utf8'), 'v1.10.1 1\n');
  assert.equal(readFileSync(env.STATE, 'utf8'), 'v1.10.0\n');
  assert.equal(pull(), 0);
  assert.ok(!existsSync(failed));
  assert.equal(pull(), 0);
  assert.equal(readFileSync(env.STATE, 'utf8'), 'v1.10.1\n');
  release('v1.10.2', blob);
  assert.notEqual(pull(), 0);
  assert.equal(readFileSync(env.STATE, 'utf8'), 'v1.10.1\n');
  assert.equal(readFileSync(env.CALLS, 'utf8'), 'run\n'.repeat(6));
  for (const [tag, contents] of [['v1.10.3', ''], ['v1.10.4', 'v1.10.4 1']]) {
    release(tag);
    writeFileSync(failed, contents);
    assert.equal(pull(), 0);
    assert.equal(readFileSync(env.STATE, 'utf8'), tag + '\n');
    assert.ok(!existsSync(failed));
  }
  assert.equal(readFileSync(env.CALLS, 'utf8'), 'run\n'.repeat(8));
});
