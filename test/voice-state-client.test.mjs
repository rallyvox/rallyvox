import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import { isGlobal } from '../public/model.js';

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const app = read('app.js');
const dialogs = read('app/dialogs.js');
const voiceSource = read('voice.js').replace(/^import .*\n/gm, '').replace(/^export /gm, '');
const noop = () => {};

function section(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source section starting at ${start}`);
  return source.slice(from, to);
}

function page(globals) {
  const elements = new Map();
  const storage = new Map();
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, {});
    return elements.get(selector);
  };
  const context = createContext({
    $, setInterval: noop, tr: key => key, notify: assert.fail,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    ...globals,
  });
  const run = (source, filename) => runInContext(source, context, { filename });
  run(voiceSource, 'public/voice.js');
  return { $, storage, run };
}

function roster() {
  const requests = [];
  const { $, run } = page({
    isGlobal, stopTalk: noop, voice: { stopRecording: async () => {}, releaseMic: noop },
    state: { account: { id: 'me' }, member: { id: 'me', role: 'member', room: 'one' } },
    roomName: id => id, esc: text => text,
    setText: (element, text) => { element.textContent = text; },
    patchRows: (list, rows) => { list.rows = rows; },
    api(path) {
      const request = Promise.withResolvers();
      requests.push({ path, resolve: request.resolve });
      return request.promise;
    },
  });
  // Keep the roster portion of accept, omitting unrelated UI and transport updates.
  run(`
    ${section(app, 'let rosterLogRun =', 'function selectRosterTab(')}
    ${section(app, 'const messageOrder =', '\n')}
    ${section(app, 'let voiceEpoch =', 'function checkState(')}
    ${section(app, 'function cancelVoiceCheck()', 'function clearLeaveVoice()')}
    ${section(app, 'async function leaveVoice()', 'function needMember()')}
    function accept(next, reopenedStream = false) {
      const previousMember = state.member?.id;
      ${section(app, 'const previous = state;', '  if (enteredRoom)')}
    }
  `, 'public/app.js');
  return { $, run, requests };
}

function logs(roomId, id, at, more = true) {
  return { scope: 'room', roomId, more, items: [{ id, at, kind: 'voice', action: 'join', userName: id }] };
}

for (const older of [false, true]) {
  test(`member hangup clears roster logs and discards late ${older ? 'pagination' : 'initial'} results`, async () => {
    const { $, run, requests } = roster();
    const list = $('#roster-logs');
    const more = $('#roster-logs-more');
    if (older) {
      const first = run('loadRosterLogs()');
      requests.shift().resolve(logs('one', 'visible', 20));
      await first;
      assert.match(list.rows[0].html, /visible/);
      assert.equal(more.hidden, false);
    }
    const pending = run(`loadRosterLogs(${older})`);
    const late = requests.shift();
    assert.equal(late.path, older ? '/api/roster-logs?before=20%3Avisible' : '/api/roster-logs');
    const leaving = run('leaveVoice()');
    const leave = requests.shift();
    assert.equal(leave.path, '/api/room');
    function assertCleared() {
      assert.equal(run('rosterFeed.scope'), 'none');
      assert.equal(run('rosterFeed.items.length'), 0);
      assert.equal(list.rows.length, 1);
      assert.match(list.rows[0].html, /joinForLogs/);
      assert.equal($('#roster-logs-scope').hidden, true);
      assert.equal(more.hidden, true);
      assert.equal(more.disabled, false);
    }
    assertCleared();
    leave.resolve({ now: 30 });
    await leaving;
    const clearedRows = list.rows;
    late.resolve(logs('one', 'stale', 10));
    await pending;
    assertCleared();
    assert.equal(list.rows, clearedRows);
    assert.equal(requests.length, 0);

    run("accept({ ...state, member: { ...state.member, room: 'two' } })");
    const fresh = requests.shift();
    assert.equal(fresh.path, '/api/roster-logs');
    fresh.resolve(logs('two', 'fresh', 40));
    await setImmediate();
    assert.equal(list.rows.length, 1);
    assert.match(list.rows[0].html, /fresh/);
    assert.equal(more.hidden, false);
    const next = run('loadRosterLogs(true)');
    const cursor = requests.shift();
    assert.equal(cursor.path, '/api/roster-logs?before=40%3Afresh');
    cursor.resolve(logs('two', 'older', 35, false));
    await next;
    assert.deepEqual(Array.from(list.rows, row => row.key), ['fresh', 'older']);
    assert.equal(more.hidden, true);
  });
}

test('first mic test denial shows recovery help and retry succeeds after permission is granted', async () => {
  const permission = { state: 'prompt' };
  const tracks = [];
  let attempts = 0;
  function track() {
    const item = Object.assign(new EventTarget(), {
      readyState: 'live', clone: track,
      stop() { this.readyState = 'ended'; },
    });
    tracks.push(item);
    return item;
  }
  const { $, storage, run } = page({
    window: {}, desktop: false, settings: { noise: { rnnoise: false }, audioIn: 'input' },
    navigator: {
      permissions: { query: async ({ name }) => name === 'microphone' ? permission : null },
      mediaDevices: {
        async getUserMedia() {
          attempts++;
          if (permission.state !== 'granted') {
            permission.state = 'denied';
            throw new DOMException('Microphone blocked', 'NotAllowedError');
          }
          const raw = track();
          return { getAudioTracks: () => [raw] };
        },
      },
    },
    document: { body: { append: noop }, createElement: () => ({ dataset: {}, remove: noop }) },
    MediaStream: class {},
    setHtml: (element, html) => { element.innerHTML = html; },
  });
  const dialog = Object.assign($('#mic-dialog'), {
    showModal() { this.open = true; },
    close() { this.open = false; },
  });
  const row = $('#mic-permission');
  row.classList = { toggle(key, enabled) { row[key] = enabled; } };
  const voice = run('const voice = new Voice(() => {}, () => {}); voice');
  Object.assign(voice, {
    preloadChain: noop, resumeAudio: noop, buildChain: async () => ({ track: track(), chain: null }),
  });
  run(section(dialogs, 'const startMicTest =', 'async function reacquireMic()'), 'public/app/dialogs.js');
  await run('renderMicPermission()');
  assert.equal($('#mic-permission span').textContent, 'app.mic.state.prompt');
  $('#mic-test-toggle').onclick();
  await assert.rejects(voice.micPending, { name: 'NotAllowedError' });
  await setImmediate();
  function assertDenied() {
    assert.equal(dialog.open, true);
    assert.match($('#mic-steps').innerHTML, /app.mic.browser1/);
    assert.match($('#mic-steps').innerHTML, /app.mic.retryStep/);
    assert.equal(storage.has('rv-mic-granted'), false);
    assert.equal(voice.micOpening, false);
    assert.equal(voice.micTesting, false);
    assert.equal(voice.micTestOwned, false);
    assert.ok(!voice.raw && !voice.mic && !voice.testTrack && !voice.testAudio);
    assert.equal(tracks.length, 0);
  }
  assert.equal(attempts, 1);
  assertDenied();
  assert.equal($('#mic-retry-failed').hidden, true);
  assert.equal(row.denied, true);
  assert.equal($('#mic-permission span').textContent, 'app.mic.state.denied');
  assert.equal($('#mic-permission-fix').hidden, false);
  await $('#mic-retry').onclick();
  assert.equal(attempts, 2);
  assertDenied();
  assert.equal($('#mic-retry-failed').hidden, false);

  permission.state = 'granted';
  await $('#mic-retry').onclick();
  await setImmediate();
  assert.equal(attempts, 3);
  assert.equal(dialog.open, false);
  assert.equal(row.denied, false);
  assert.equal($('#mic-permission span').textContent, 'app.mic.state.granted');
  assert.equal($('#mic-permission-fix').hidden, true);
  assert.equal(storage.get('rv-mic-granted'), '1');
  assert.equal(voice.micOpening, false);
  assert.equal(voice.micTesting, true);
  assert.equal(voice.micTestOwned, true);
  assert.equal(voice.raw.readyState, 'live');
  assert.equal(voice.mic.enabled, false);
  assert.equal(voice.testTrack.enabled, true);
  $('#mic-test-toggle').onclick();
  assert.equal(voice.micTesting, false);
  assert.equal(voice.micTestOwned, false);
  assert.equal(voice.testAudio, null);
  assert.ok(tracks.every(item => item.readyState === 'ended'));
});

test('an ended session closes open dialogs and stops the settings mic test before login', () => {
  let stops = 0;
  const open = [];
  const { $, run } = page({
    document: { querySelectorAll: selector => selector === 'dialog[open]' ? open : [] },
    voice: { sync: noop, releaseMic: noop, stopMicTest: () => stops++ },
    state: {}, stopRetry: noop, stopTalk: noop, withoutVoice: noop, accept: noop,
  });
  for (const selector of ['#settings-dialog', '#confirm-dialog']) {
    const events = new EventTarget();
    open.push(Object.assign($(selector), {
      open: true, addEventListener: events.addEventListener.bind(events),
      close() {
        this.open = false;
        events.dispatchEvent(new Event('close'));
      },
    }));
  }
  $('#auth').hidden = true;
  $('#login-form').elements = { username: {} };
  $('[data-auth-panel="login"] input').focus = () => assert.ok(open.every(dialog => !dialog.open));
  run(`
    let resumeVoice, capturing = 'talk';
    ${section(dialogs, "$('#settings-dialog').addEventListener('close'", '  const startMicTest =')}
    ${section(app, 'function showAuth(tab)', 'fillUsername();')}
    ${section(app, 'function acceptEndedSession(next)', 'function retryEvents(')}
    acceptEndedSession({ member: null });
  `, 'public/app.js');
  assert.equal($('#auth').hidden, false);
  assert.ok(open.every(dialog => !dialog.open));
  assert.equal(run('capturing'), null);
  assert.equal(stops, 1);
});
