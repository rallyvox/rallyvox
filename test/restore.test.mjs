import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tempDir } from './helpers.mjs';

const script = readFileSync(new URL('../deploy/rallyvox.sh', import.meta.url), 'utf8');
const restore = script.match(/restore_backup\(\) \{[\s\S]*?\n\}/)[0];
function database(file, value) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE docs(kind, id, body)');
  db.prepare('INSERT INTO docs VALUES (1, 2, ?)').run(value);
  db.close();
}
function rows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT body FROM docs ORDER BY rowid').all().map(row => row.body);
  } finally {
    db.close();
  }
}

for (const scenario of ['wal', 'rename', 'invalid', 'disk-full', 'not-ready', 'missing', 'corrupt', 'decline', 'noninteractive']) {
  test('restore with ' + scenario, { skip: process.platform === 'win32' }, t => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const data = join(dir, 'data');
    const live = join(data, 'guild.db');
    const backups = join(data, 'backups');
    const source = join(dir, 'backups', 'incoming.db');
    mkdirSync(data);
    mkdirSync(join(dir, 'backups'));
    if (scenario === 'invalid') writeFileSync(source, 'bad');
    else database(source, 'new');
    if (['wal', 'rename', 'invalid', 'disk-full', 'not-ready'].includes(scenario)) {
      const original = join(dir, 'original');
      database(original, 'old');
      const db = new DatabaseSync(original);
      db.exec("PRAGMA journal_mode=WAL; INSERT INTO docs VALUES (1, 3, 'wal')");
      for (const suffix of ['', '-shm', '-wal']) copyFileSync(original + suffix, live + suffix);
      db.close();
    } else if (scenario !== 'missing') {
      for (const suffix of ['', '-shm', '-wal']) writeFileSync(live + suffix, 'bad' + suffix);
    }
    // Run the actual volume script locally, replacing only Compose and prompts.
    const parts = () => ['', '-wal', '-shm'].map(suffix => readFileSync(live + suffix));
    const original = scenario === 'disk-full' && parts();
    let volumeScript = restore;
    if (scenario === 'rename') volumeScript = restore.replace('mv guild.db.restore guild.db', 'exit 1');
    if (scenario === 'disk-full') {
      volumeScript = restore.replace('cd /app/data', `cd /app/data
        cp() {
          if [ "$1" = guild.db-wal ]; then
            echo "No space left on device" >&2
            return 1
          fi
          command cp "$@"
        }`);
    }
    const result = spawnSync('sh', ['-c', `
      set -eu
      DIR=$PWD
      SERVICE=rallyvox
      TTY=${scenario === 'noninteractive' ? '' : 'interactive'}
      say() { echo "$2"; }
      warn() { say "$@" >&2; }
      input() { ANSWER=1; }
      confirm() { case "$2" in Safety*) [ "${scenario}" = corrupt ] ;; *) return 0 ;; esac; }
      wait_ready() { [ "${scenario}" != not-ready ]; }
      stamp() { echo test; }
      dc() {
        case "$1" in
          ps) echo rallyvox ;;
          exec) return 0 ;;
          stop|up) echo "$1" >> service ;;
          run) shift 7; sh "$@" ;;
        esac
      }
      ${volumeScript.replaceAll('/app/data', data).replace('/app/server/backup.mjs', resolve(import.meta.dirname, '../server/backup.mjs'))}
      restore_backup
    `], { cwd: dir, encoding: 'utf8' });
    assert.equal(readFileSync(join(dir, 'service'), 'utf8'), 'stop\nup\n');
    const abort = ['rename', 'invalid', 'disk-full', 'decline', 'noninteractive'].includes(scenario);
    assert.equal(result.status, abort || scenario === 'not-ready' ? 1 : 0, result.stderr);
    if (abort) assert.match(result.stderr, /aborted before replacing the live database/);
    if (scenario === 'disk-full') {
      assert.match(result.stderr, /No space left on device/);
      assert.deepEqual(parts(), original);
    }
    if (scenario === 'not-ready') {
      assert.match(result.stderr, /Database replaced, but the service is not ready/);
      assert.ok(result.stderr.includes(join(backups, 'before-restore-test.db')));
      assert.doesNotMatch(result.stderr, /aborted/);
    }
    assert.ok(!readdirSync(data).some(file => file.includes('.restore')));
    if (!abort) {
      assert.deepEqual(readdirSync(data).sort(), ['backups', 'guild.db']);
      assert.deepEqual(rows(live), ['new']);
    }
    if (['wal', 'rename', 'not-ready'].includes(scenario)) {
      assert.deepEqual(rows(join(backups, 'before-restore-test.db')), ['old', 'wal']);
      if (abort) assert.deepEqual(rows(live), ['old', 'wal']);
    } else if (scenario === 'corrupt') {
      assert.deepEqual(readdirSync(backups), ['before-restore-test.raw']);
      for (const suffix of ['', '-shm', '-wal']) {
        assert.equal(readFileSync(join(backups, 'before-restore-test.raw', 'guild.db' + suffix), 'utf8'), 'bad' + suffix);
      }
    } else {
      assert.deepEqual(readdirSync(backups), []);
      if (scenario === 'invalid' || scenario === 'disk-full') assert.deepEqual(rows(live), ['old', 'wal']);
      else if (abort) assert.equal(readFileSync(live, 'utf8'), 'bad');
    }
  });
}
