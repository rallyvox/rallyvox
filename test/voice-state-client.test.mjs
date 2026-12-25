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
    $, AbortSignal, setInterval: noop, tr: key => key, notify: assert.fail,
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
  let micReady = 0;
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
    onMicReady: () => micReady++,
    preloadChain: noop, resumeAudio: noop, buildChain: async () => ({ track: track(), chain: null }),
  });
  run(section(dialogs, 'const startMicTest =', 'async function reacquireMic()'), 'public/app/dialogs.js');
  await run('renderMicPermission()');
  assert.equal($('#mic-permission span').textContent, 'app.mic.state.prompt');
  $('#mic-test-toggle').onclick();
  await assert.rejects(voice.micPending, { name: 'NotAllowedError' });
  await setImmediate();
  function assertDenied() {
    assert.equal(micReady, 0);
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
  assert.equal(micReady, 1);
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

test('SFU bitrate changes serialize, coalesce and suppress repeated failures', async () => {
  const { run } = page({ window: {} });
  const voice = run('new Voice(() => {}, () => {})');
  const calls = [];
  const errors = [];
  voice.report = (peer, error) => errors.push(error);
  voice.state = { sfu: 3, voice: { guildId: 'other', bitrate: 24000 } };
  const peer = voice.sfu = { pc: { connectionState: 'connected' }, requestedTrack: null, sender: {
    getParameters: () => ({ encodings: [{}] }),
    setParameters({ encodings }) {
      const call = Promise.withResolvers();
      calls.push({ ...call, rate: encodings[0].maxBitrate });
      return call.promise;
    },
  } };
  for (const bitrate of [24000, 32000, 40000]) {
    voice.state.voice.bitrate = bitrate;
    voice.routeSfu();
  }
  assert.equal(calls.length, 1);
  calls[0].resolve();
  await setImmediate();
  assert.equal(peer.bitrate, 24000);
  assert.equal(calls[1].rate, 40000);
  calls[1].reject(new Error('failed'));
  await setImmediate();
  assert.equal(errors.length, 1);
  assert.equal(peer.bitrate, 24000);
  for (let i = 0; i < 5; i++) voice.routeSfu();
  assert.equal(calls.length, 2);
  voice.state.voice.bitrate = 24000;
  voice.routeSfu();
  voice.state.voice.bitrate = 40000;
  voice.routeSfu();
  calls[2].resolve();
  await setImmediate();
  voice.routeSfu();
  voice.tuneSender(peer, 32000);
  voice.tuneSender(peer, 24000);
  peer.pc.connectionState = 'closed';
  calls[3].resolve();
  await setImmediate();
  assert.deepEqual(calls.map(call => call.rate), [24000, 40000, 40000, 32000]);
  assert.equal(peer.bitrate, 32000);
  const tuned = run("tuneOpus('a=rtpmap:111 opus/48000/2\\na=fmtp:111 stereo=0\\na=ptime:40')");
  assert.match(tuned, /maxaveragebitrate=40000\na=ptime:40$/);
});

test('reconnecting an SFU peer retries a previously rejected bitrate once', async () => {
  let attempts = 0;
  const sender = {
    getParameters: () => ({ encodings: [{}] }),
    async setParameters() {
      if (++attempts === 1) throw new Error('rejected');
    },
  };
  class Connection {
    addTransceiver() { return { sender }; }
    createOffer() { return { sdp: 'v=0' }; }
    setLocalDescription(offer) { this.localDescription = offer; }
    setRemoteDescription() {}
  }
  const { run } = page({ window: {}, RTCPeerConnection: Connection });
  const voice = run("new Voice(async () => ({ sdp: 'v=0', slots: [] }), () => {})");
  Object.assign(voice, { state: { voice: { bitrate: 24000 } }, report: noop, checkBlocked: noop, route: noop });
  await voice.joinSfu();
  const peer = voice.sfu;
  peer.requestedTrack = null;
  for (const connectionState of ['connected', 'disconnected', 'connected']) {
    peer.pc.connectionState = connectionState;
    peer.pc.onconnectionstatechange();
    await setImmediate();
    if (connectionState === 'connected' && attempts === 1) {
      assert.equal(peer.failedBitrate, 24000);
      voice.state.voice.guildId = 'other';
      voice.routeSfu();
      assert.equal(attempts, 1);
    }
  }
  assert.equal(attempts, 2);
  assert.equal(peer.bitrate, 24000);
});

function outputVoice(globals = {}) {
  const { run } = page({ window: {}, ...globals });
  const voice = run('new Voice(() => {}, () => {})');
  voice.route = noop;
  return voice;
}

test('switching output resumes playback once after the sink resolves', async () => {
  const voice = outputVoice();
  const pending = Promise.withResolvers();
  const calls = [];
  voice.testAudio = {
    setSinkId(id) { calls.push(id); return pending.promise; },
    async play() { calls.push('play'); },
  };
  voice.setOutput('chat-id');
  assert.deepEqual(calls, ['chat-id']);
  pending.resolve();
  await setImmediate();
  voice.setOutput('chat-id');
  await setImmediate();
  assert.deepEqual(calls, ['chat-id', 'play']);
});

test('a rejected output resets every sink once even if the default also fails', async () => {
  const voice = outputVoice();
  const sinks = Array.from({ length: 4 }, () => ({
    calls: [],
    async setSinkId(id) {
      this.calls.push(id);
      throw new Error('unavailable');
    },
  }));
  voice.slotAudios.push(sinks[0]);
  voice.peers.set('peer', { audio: sinks[1] });
  voice.testAudio = sinks[2];
  voice.audioContext = sinks[3];
  voice.setOutput('bad-id');
  await setImmediate();
  assert.equal(voice.outputId, '');
  for (const sink of sinks) assert.deepEqual(sink.calls, ['bad-id', '']);
});

test('a late output rejection cannot reset a newer selection', async () => {
  const voice = outputVoice();
  const pending = Promise.withResolvers();
  voice.testAudio = { setSinkId: id => id === 'old' ? pending.promise : Promise.resolve() };
  voice.setOutput('old');
  voice.setOutput('chat-id');
  pending.reject(new Error('disconnected'));
  await setImmediate();
  assert.equal(voice.outputId, 'chat-id');
});

test('removed playback elements cannot reset output or resume playback', async () => {
  const voice = outputVoice();
  const pending = Promise.withResolvers();
  let plays = 0;
  voice.slotAudios.push({ setSinkId: () => pending.promise });
  voice.testAudio = { setSinkId: async () => {}, async play() { plays++; } };
  voice.setOutput('chat-id');
  voice.slotAudios.pop();
  voice.testAudio = null;
  pending.reject(new Error('removed'));
  await setImmediate();
  assert.equal(voice.outputId, 'chat-id');
  assert.equal(plays, 0);
});

test('boost follows confirmed context switches including resets to default', async () => {
  const voice = outputVoice();
  const calls = [];
  let pending;
  voice.audioContext = {
    state: 'running',
    setSinkId(id) {
      calls.push(id);
      pending = Promise.withResolvers();
      return pending.promise;
    },
  };
  voice.masterVolume = 2;
  const audio = {};
  voice.boosts.set(audio, { target: 0, gain: { gain: { setTargetAtTime: noop } } });
  voice.route = () => voice.applyVolume(audio, 'speaker', false);
  voice.setOutput('chat-id');
  assert.equal(audio.muted, false);
  pending.reject(new Error('unsupported'));
  await setImmediate();
  assert.equal(voice.contextSink, '');
  assert.equal(audio.muted, false);
  assert.equal(audio.volume, 1);
  assert.equal(voice.outputId, 'chat-id');

  voice.setOutput('');
  voice.setOutput('chat-id');
  pending.resolve();
  await setImmediate();
  assert.equal(voice.contextSink, 'chat-id');
  assert.equal(audio.muted, true);
  voice.setOutput('');
  assert.equal(audio.muted, false);
  pending.reject(new Error('reset failed'));
  await setImmediate();
  assert.equal(voice.contextSink, 'chat-id');
  assert.equal(audio.muted, false);

  voice.setOutput('chat-id');
  voice.setOutput('');
  assert.equal(audio.muted, false);
  pending.resolve();
  await setImmediate();
  assert.equal(voice.contextSink, '');
  assert.equal(audio.muted, true);
  assert.deepEqual(calls, ['chat-id', 'chat-id', '', '']);
});

test('SFU slots are muted before sink selection and attachment', async () => {
  const attached = [];
  const voice = outputVoice({
    RTCPeerConnection: class {
      addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} } }; }
      createOffer() { return { sdp: 'v=0' }; }
      setLocalDescription(offer) { this.localDescription = offer; }
      setRemoteDescription() {}
    },
    MediaStream: class {},
    document: {
      createElement: () => ({ dataset: {} }),
      body: { append: audio => attached.push(audio.muted) },
    },
  });
  delete voice.route;
  voice.state = { sfu: 16, voice: { guildId: 'other' } };
  voice.send = async () => ({ sdp: 'v=0', slots: ['speaker'] });
  voice.applySink = audio => assert.equal(audio.muted, true);
  await voice.joinSfu();
  assert.deepEqual(attached, Array(16).fill(true));
  assert.equal(voice.slotAudios[0].muted, false);
  assert.ok(voice.slotAudios.slice(1).every(audio => audio.muted));
});

const chat = [{ kind: 'audiooutput', deviceId: 'chat-id' }];

function outputDialog(mediaDevices, voice) {
  const settings = { audioOut: 'chat-id' };
  const { $, run } = page({
    settings, navigator: { mediaDevices }, scheduleMicRecovery: noop, voice,
    HTMLMediaElement: class { setSinkId() {} }, Option: class {},
  });
  const audioOut = { replaceChildren(...options) { this.options = options; } };
  $('#settings-form').elements = { audioIn: { replaceChildren: noop }, audioOut };
  run(section(dialogs, 'const canPickOutput =', '  let adminSection ='), 'public/app/dialogs.js');
  return { $, settings, audioOut, render: () => run('renderDevices()') };
}

test('redacted startup scans preserve the saved output until a real device is listed', async () => {
  for (const devices of [[], ...['', 'default', 'communications'].map(deviceId => [{ kind: 'audiooutput', deviceId }])]) {
    const media = new EventTarget();
    media.enumerateDevices = async () => devices;
    const outputs = [];
    outputDialog(media, { setOutput: id => outputs.push(id) });
    await setImmediate();
    assert.deepEqual(outputs, []);
    media.enumerateDevices = async () => [{ kind: 'audiooutput', deviceId: 'game-id' }];
    media.dispatchEvent(new Event('devicechange'));
    await setImmediate();
    assert.deepEqual(outputs, ['']);
  }
});

test('mic grant retries a failed output once and device changes recover after unplug', async () => {
  const media = new EventTarget();
  let devices = [];
  media.enumerateDevices = async () => devices;
  const voice = outputVoice();
  const calls = [];
  voice.testAudio = {
    async setSinkId(id) {
      calls.push(id);
      if (calls.length === 1) throw new Error('permission required');
    },
  };
  const { render, settings } = outputDialog(media, voice);
  voice.setOutput(settings.audioOut);
  await setImmediate();
  devices = chat;
  await render();
  await render();
  assert.deepEqual(calls, ['chat-id', '']);
  voice.onMicReady();
  await setImmediate();
  assert.equal(voice.outputId, 'chat-id');
  devices = [];
  media.dispatchEvent(new Event('devicechange'));
  await setImmediate();
  assert.equal(voice.outputId, '');
  devices = chat;
  media.dispatchEvent(new Event('devicechange'));
  await setImmediate();
  assert.equal(settings.audioOut, 'chat-id');
  assert.deepEqual(calls, ['chat-id', '', 'chat-id', '', 'chat-id']);
});

test('open settings reuse the latest scan and ignore a stale startup result', async () => {
  const media = new EventTarget();
  const pending = Promise.withResolvers();
  let scans = 0;
  media.enumerateDevices = async () => ++scans === 1 ? pending.promise : chat;
  const outputs = [];
  const { $ } = outputDialog(media, { setOutput: id => outputs.push(id) });
  $('#settings-dialog').open = true;
  media.dispatchEvent(new Event('devicechange'));
  await setImmediate();
  pending.resolve([]);
  await setImmediate();
  assert.equal(scans, 2);
  assert.deepEqual(outputs, ['chat-id']);
});

test('settings render the default option when device enumeration is unavailable or fails', async () => {
  const media = new EventTarget();
  media.enumerateDevices = async () => { throw new Error('unavailable'); };
  for (const source of [undefined, media]) {
    const { render, audioOut } = outputDialog(source, { setOutput: assert.fail });
    await render();
    assert.equal(audioOut.options.length, 1);
    assert.equal(audioOut.value, '');
  }
});
