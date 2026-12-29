import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import * as model from '../public/model.js';
import * as i18n from '../public/i18n.js';

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const voiceSource = read('voice.js').replace(/^import .*\n/gm, '').replace(/^export /gm, '');
const appSource = read('app.js');
const noop = () => {};
const answer = { sdp: 'v=0', slots: ['answer-slot'] };
const missing = { code: 'err.joinVoice' };
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const snapshot = (roomId = 'squad') => ({
  account: { id: 'member' }, member: { id: 'member', room: null },
  guild: { id: 'browsed' }, guilds: [{ id: 'browsed' }, { id: 'voice-home' }],
  voice: roomId ? { guildId: 'voice-home', roomId, canTalk: true } : null,
  rooms: [], members: [], sfu: 1,
});

// 将墙钟与定时器回调分开推进，模拟休眠期间页面没有执行回调。
function clock() {
  let now = 100_000;
  let id = 0;
  const timers = new Map();
  function schedule(callback, delay, repeat = false) {
    timers.set(++id, { callback, delay, repeat, at: now + delay });
    return id;
  }
  return {
    globals: {
      Date: class extends Date { static now() { return now; } },
      setTimeout: schedule, setInterval: (callback, delay) => schedule(callback, delay, true),
      clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    },
    sleep(ms) { now += ms; },
    async tick(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (!timers.has(id) || timer.at > now) continue;
        if (timer.repeat) timer.at = now + timer.delay;
        else timers.delete(id);
        timer.callback();
      }
      await setImmediate();
    },
  };
}

function browser() {
  const time = clock();
  const streams = [];
  const peers = [];
  class EventSource extends EventTarget {
    static CLOSED = 2;
    constructor(path) {
      super();
      this.url = new URL(path, 'http://localhost');
      streams.push(this);
    }
    close() { this.readyState = EventSource.CLOSED; }
    emit(type, data) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); }
    fail() {
      const event = new Event('error');
      this.dispatchEvent(event);
      this.onerror?.(event);
    }
  }
  class RTCPeerConnection {
    connectionState = 'new';
    constructor(config) { this.config = config; peers.push(this); }
    addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} } }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) { this.remoteDescription = description; }
    close() { this.connectionState = 'closed'; }
  }
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, body: { append: noop }, createElement: () => ({ dataset: {}, remove: noop }),
  });
  const context = createContext({
    ...model, ...i18n, ...time.globals, AbortController, AbortSignal, performance, URLSearchParams, crypto: { randomUUID },
    navigator: {}, localStorage: { getItem: () => null }, console: { warn: noop }, document, window,
    addEventListener: window.addEventListener.bind(window), EventSource, RTCPeerConnection,
    MediaStream: class {},
  });
  const run = (source, filename) => runInContext(source, context, { filename });
  run('Math.random = () => 0.5');
  run(voiceSource, 'public/voice.js');
  return { time, context, run, streams, peers, window, document };
}

// 执行实际连接和输入处理代码，替换无关的 DOM 初始化。
function section(start, end) {
  const from = appSource.indexOf(start);
  const to = appSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `找不到 app.js 片段 ${start}`);
  return appSource.slice(from, to);
}

function app(fetch) {
  const page = browser();
  page.window.RallyVoxMobile = {};
  page.banner = {};
  Object.assign(page.context, {
    fetch, snapshot, notify: noop, showAuth: noop,
    render: noop, renderVoice: noop, syncGate: noop, micError: error => { throw error; },
    $: selector => selector === '#reconnecting' ? page.banner : ({ close: noop, classList: { toggle: noop } }), settings: { voiceSounds: false },
  });
  page.run(`
    let state = snapshot();
    let selected;
    let micPressAt = 0;
    const lang = 'en';
    const tr = key => key;
    const withRoleNames = params => params;
    const rooms = () => state.rooms;
    const roomOf = member => rooms().find(room => room.id === member?.room);
    ${section('function accept(next,', '  // 已登录')}
      state = next;
      voice.sync(state);
    }
    ${section('const payloadText =', '\n')}
    ${section('let connected =', 'let renderedMessageRoom')}
    ${section('const guildHeader =', 'if (settings.audioOut)')}
    ${section('const awayFrom =', 'const copyText =')}
    ${section('async function enterRoom(', '// 根据权限生成成员菜单项')}
    ${section('const onAction =', '// ===== 状态栏音量滑块')}
    ${section('const keepOnBlur =', 'const talkButton =')}
    voice.resumeAudio = () => {};
  `, 'public/app.js');
  return { ...page, voice: page.run('voice'), state: () => page.run('state') };
}

function assertResumed(page, guild = 'browsed') {
  assert.equal(page.streams.length, 2);
  const [first, resumed] = page.streams;
  assert.equal(first.url.searchParams.get('resume'), null);
  assert.ok(first.url.searchParams.get('client'));
  assert.equal(resumed.url.searchParams.get('resume'), '1');
  assert.equal(resumed.url.searchParams.get('client'), first.url.searchParams.get('client'));
  assert.equal(resumed.url.searchParams.get('guild'), guild);
  return resumed;
}

test('旧 offer 的 409 不影响新连接，也不校准', async () => {
  const { run, peers, time } = browser();
  const oldOffer = Promise.withResolvers();
  const replacementOffer = Promise.withResolvers();
  const offers = [oldOffer, replacementOffer];
  let calibrations = 0;
  const voice = new (run('Voice'))(() => offers.shift().promise, noop, () => calibrations++);
  voice.sync(snapshot());
  await setImmediate();
  voice.leaveSfu();
  voice.sync(snapshot());
  await setImmediate();
  const replacement = voice.sfu;
  assert.equal(offers.length, 0);

  oldOffer.reject({ status: 409, ...missing });
  await setImmediate();
  assert.equal(voice.sfu, replacement);
  assert.equal(peers[0].connectionState, 'closed');
  assert.notEqual(peers[1].connectionState, 'closed');
  assert.equal(calibrations, 0);
  replacementOffer.resolve(answer);
  await time.tick(5000);
  assert.equal(peers[1].remoteDescription.sdp, answer.sdp);
  assert.equal(peers.length, 2);
});

for (const [status, code, calibrates] of [[409, missing.code, true], [503, missing.code, false], [409, 'err.other', false]]) {
  test(`当前 offer 的 ${status} ${code} ${calibrates ? '触发校准' : '延时 5 秒重试'}`, async () => {
    const { run, peers, time } = browser();
    let calibrations = 0;
    let calls = 0;
    const voice = new (run('Voice'))(async () => {
      if (++calls === 1) throw { status, code };
      return answer;
    }, noop, () => calibrations++);
    voice.sync(snapshot());
    await setImmediate();
    assert.equal(voice.sfu, null);
    assert.equal(peers[0].connectionState, 'closed');
    assert.equal(calibrations, Number(calibrates));
    await time.tick(4999);
    assert.equal(calls, 1);
    await time.tick(1);
    assert.equal(calls, calibrates ? 1 : 2);
  });
}

test('设置远端描述期间收到的新 SSE 槽位保留到旧 Answer 生效后', async () => {
  const { run, peers } = browser();
  const offer = Promise.withResolvers();
  const remote = Promise.withResolvers();
  const voice = new (run('Voice'))(() => offer.promise, noop);
  voice.sync(snapshot());
  peers[0].setRemoteDescription = description => {
    peers[0].remoteDescription = description;
    return remote.promise;
  };
  offer.resolve(answer);
  await setImmediate();
  assert.equal(peers[0].remoteDescription.sdp, answer.sdp);
  voice.setSlots(['new-sse-slot']);
  remote.resolve();
  await setImmediate();
  assert.deepEqual(voice.slots, ['new-sse-slot']);
});

test('SSE 心跳刷新看门狗时限，静默超时后续连', async () => {
  const page = app(async () => response(snapshot(null)));
  page.run('connectEvents()');
  const [first] = page.streams;
  await page.time.tick(30_000);
  first.emit('ping', {});
  await page.time.tick(44_999);
  assert.notEqual(first.readyState, 2);
  // 下一次 5 秒检查落在静默阈值之后。
  await page.time.tick(5000);
  assert.equal(first.readyState, 2);
  assert.equal(page.run('connected'), false);
  await page.time.tick(4200);
  assertResumed(page);
});

for (const event of ['online', 'pageshow', 'visibilitychange']) {
  test(`${event} 立即复检等待首帧超时的 SSE`, async () => {
    const page = app(async () => response(snapshot(null)));
    page.run('connectEvents()');
    page.time.sleep(45_000);
    const surface = event === 'visibilitychange' ? page.document : page.window;
    surface.dispatchEvent(new Event(event));
    assert.equal(page.streams[0].readyState, 2);
    await page.time.tick(4200);
    assertResumed(page);
  });
}

test('offer 409 只发起一次校准，续连 SSE 后按恢复快照重建语音', async () => {
  const calibration = Promise.withResolvers();
  let stateCalls = 0;
  let offers = 0;
  const page = app(async (path, options) => {
    if (path === '/api/voice/offer') return ++offers === 1 ? response(missing, 409) : response(answer);
    assert.equal(path, '/api/state');
    assert.equal(options.headers['X-Guild-Id'], 'browsed');
    return ++stateCalls === 1 ? calibration.promise : response(snapshot(null));
  });
  page.run('connectEvents()');
  const [old] = page.streams;
  old.emit('state', snapshot());
  await setImmediate();
  assert.equal(stateCalls, 1);
  assert.equal(page.voice.sfu, null);
  page.run('void onVoiceMissing()');
  assert.equal(stateCalls, 1);
  calibration.resolve(response(snapshot(null)));
  await setImmediate();
  assert.equal(old.readyState, 2);
  assert.equal(page.run('connected'), false);
  await page.time.tick(4200);
  const resumed = assertResumed(page);
  resumed.emit('state', snapshot());
  await setImmediate();
  assert.equal(page.run('connected'), true);
  assert.equal(page.state().voice.roomId, 'squad');
  assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
  assert.equal(offers, 2);
});

test('校准确认仍在频道时保留 SSE，语音延时重试', async () => {
  let offers = 0;
  const page = app(async path => {
    if (path === '/api/voice/offer') return ++offers === 1 ? response(missing, 409) : response(answer);
    assert.equal(path, '/api/state');
    return response(snapshot());
  });
  page.run('connectEvents()');
  page.streams[0].emit('state', snapshot());
  await setImmediate();
  await page.time.tick(4999);
  assert.equal(offers, 1);
  assert.equal(page.run('connected'), true);
  await page.time.tick(1);
  assert.equal(page.streams.length, 1);
  assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
  assert.equal(offers, 2);
});

test('续连使旧校准失效，新连接收到 409 时仍能校准', async () => {
  const old = Promise.withResolvers();
  const current = Promise.withResolvers();
  const requests = [];
  const page = app(async (path, options) => {
    if (path === '/api/voice/offer') return response(missing, 409);
    assert.equal(path, '/api/state');
    requests.push(options.signal);
    return requests.length === 1 ? old.promise : current.promise;
  });
  page.run('connectEvents()');
  page.streams[0].emit('state', snapshot());
  await setImmediate();
  assert.equal(requests.length, 1);

  page.run('connectEvents(true)');
  const resumed = assertResumed(page);
  assert.equal(requests[0].aborted, true);
  resumed.emit('state', snapshot());
  await setImmediate();
  assert.equal(requests.length, 2);

  old.resolve(response(snapshot(null)));
  await setImmediate();
  assert.equal(page.run('connected'), true);
  page.run('void onVoiceMissing()');
  assert.equal(requests.length, 2);
  current.resolve(response(snapshot(null)));
  await setImmediate();
  assert.equal(resumed.readyState, 2);
});

test('开口 HTTP 409 触发校准，随后停麦的 409 不触发', async () => {
  const targets = [];
  let stateCalls = 0;
  const page = app(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    if (path === '/api/state') {
      stateCalls++;
      return response(snapshot(null));
    }
    assert.equal(path, '/api/talk');
    targets.push(JSON.parse(options.body).target);
    return response(missing, 409);
  });
  page.run('connectEvents()');
  page.streams[0].emit('state', snapshot());
  await setImmediate();
  page.voice.mic = { readyState: 'live' };
  page.run("selected = 'other-chat'; speak('current', 'F7')");
  await setImmediate();
  assert.deepEqual(targets, ['current', null]);
  assert.equal(stateCalls, 1);
  assert.equal(page.streams[0].readyState, 2);
  await page.time.tick(4200);
  assertResumed(page);
});

const webHangup = `void onAction({ target: {
  closest: selector => selector === '[data-action]' ? { dataset: { action: 'leave' } } : null,
} })`;
for (const [entry, source] of [
  ['网页挂断', webHangup],
  ['Android 通知栏挂断', "window.__rallyvoxMobileAction('leave')"],
]) {
  test(`${entry}使在途语音校准失效`, async () => {
    const calibration = Promise.withResolvers();
    const leave = Promise.withResolvers();
    let stateCalls = 0;
    let leaveCalls = 0;
    const page = app(async (path, options) => {
      if (path === '/api/voice/offer') return response(missing, 409);
      if (path === '/api/state') {
        stateCalls++;
        return calibration.promise;
      }
      assert.equal(path, '/api/room');
      assert.deepEqual(JSON.parse(options.body), { room: null });
      leaveCalls++;
      return leave.promise;
    });
    page.run('connectEvents()');
    page.streams[0].emit('state', snapshot());
    await setImmediate();
    assert.equal(stateCalls, 1);

    page.run(source);
    assert.equal(page.state().voice, null);
    await setImmediate();
    assert.equal(leaveCalls, 1);
    calibration.resolve(response(snapshot(null)));
    await setImmediate();
    assert.notEqual(page.streams[0].readyState, 2);
    leave.resolve(response(snapshot(null)));
    await page.time.tick(4200);
    assert.equal(page.streams.length, 1);
    assert.equal(stateCalls, 1);
  });
}

test('主动挂断后只接纳晚于挂断回执的语音快照', async () => {
  const leave = Promise.withResolvers();
  let offers = 0;
  const page = app(async path => {
    if (path === '/api/voice/offer') {
      offers++;
      return response(answer);
    }
    assert.equal(path, '/api/room');
    return leave.promise;
  });
  page.run('connectEvents()');
  const [stream] = page.streams;
  stream.emit('state', { ...snapshot(), now: 1000 });
  await setImmediate();

  page.run(webHangup);
  stream.emit('state', { ...snapshot(), now: 1005 });
  assert.equal(page.state().voice, null);
  leave.resolve(response({ ...snapshot(null), now: 1020 }));
  await setImmediate();
  stream.emit('patch', { set: { voice: snapshot().voice }, lists: {}, now: 1010 });
  assert.equal(page.state().voice, null);
  assert.equal(offers, 1);

  stream.emit('state', { ...snapshot(), now: 1030 });
  await setImmediate();
  assert.equal(page.state().voice.roomId, 'squad');
  assert.equal(offers, 2);
});

for (const [entry, source] of [
  ['频道菜单', "enterRoom('squad')"],
  ['加入按钮', `selected = 'squad'; onAction({ target: {
    closest: selector => selector === '[data-action]' ? { dataset: { action: 'connect' } } : null,
  } })`],
]) {
  for (const leavePending of [true, false]) {
    test(`${entry}在${leavePending ? '挂断请求在途' : '挂断回执同一毫秒'}时重新入房`, async () => {
      const leave = Promise.withResolvers();
      const roomCalls = [];
      const initial = snapshot();
      const member = { ...initial.member, room: 'squad' };
      const voice = { ...initial.voice, guildId: 'browsed' };
      const joined = { ...initial, member, voice, rooms: [{ id: 'squad' }] };
      const page = app(async (path, options) => {
        if (path === '/api/voice/offer') return response(answer);
        assert.equal(path, '/api/room');
        const { room } = JSON.parse(options.body);
        roomCalls.push(room);
        return room === null ? leave.promise : response(joined);
      });
      page.run('connectEvents()');
      const [stream] = page.streams;
      stream.emit('state', { ...joined, now: 1000 });
      await setImmediate();

      const left = page.run('leaveVoice()');
      const leaveReply = () => leave.resolve(response({ ...snapshot(null), now: 1020 }));
      if (!leavePending) {
        leaveReply();
        await left;
      }
      await page.run(source);
      assert.deepEqual(roomCalls, [null, 'squad']);
      if (leavePending) {
        leaveReply();
        await left;
      }
      stream.emit('patch', { set: { member, voice }, lists: {}, now: leavePending ? 1019 : 1020 });
      await setImmediate();
      assert.equal(page.state().member.room, 'squad');
      assert.equal(page.state().voice?.roomId, 'squad');
      assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
    });
  }
}

test('跨社区语音位置跨多次断线保留，新流快照确认离房后清除', async () => {
  const next = { ...snapshot(null), guild: { id: 'available' }, guilds: [{ id: 'available' }, { id: 'voice-home' }] };
  const page = app(async path => response(path === '/api/voice/offer' ? answer : next));
  page.run('connectEvents()');
  const [first] = page.streams;
  first.emit('state', snapshot());
  await setImmediate();
  first.fail();
  await page.time.tick(4200);

  const resumed = assertResumed(page, 'available');
  assert.equal(page.state().voice, null);
  assert.equal(resumed.url.searchParams.get('vg'), 'voice-home');
  assert.equal(resumed.url.searchParams.get('vr'), 'squad');
  resumed.fail();
  await page.time.tick(6200);
  assert.equal(page.streams.length, 3);
  const replacement = page.streams[2];
  assert.equal(replacement.url.searchParams.get('vg'), 'voice-home');
  assert.equal(replacement.url.searchParams.get('vr'), 'squad');

  replacement.emit('state', next);
  replacement.fail();
  await page.time.tick(4200);
  assert.equal(page.streams.length, 4);
  assert.equal(page.streams[3].url.searchParams.has('vg'), false);
  assert.equal(page.streams[3].url.searchParams.has('vr'), false);
});

test('断线重试期间主动挂断会清除语音位置', async () => {
  const page = app(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    if (path === '/api/room') assert.deepEqual(JSON.parse(options.body), { room: null });
    return response({ ...snapshot(null), now: 1020 });
  });
  page.run('connectEvents()');
  const [first] = page.streams;
  first.emit('state', snapshot());
  await setImmediate();
  first.fail();
  await page.run('leaveVoice()');
  await page.time.tick(4200);
  const resumed = assertResumed(page);
  assert.equal(resumed.url.searchParams.has('vg'), false);
  assert.equal(resumed.url.searchParams.has('vr'), false);
});

test('重试发现账号变化时清除原账号的语音位置', async () => {
  const next = { ...snapshot(null), account: { id: 'other' }, member: { id: 'other', room: null } };
  const page = app(async path => response(path === '/api/voice/offer' ? answer : next));
  page.run('connectEvents()');
  const [first] = page.streams;
  first.emit('state', snapshot());
  await setImmediate();
  first.fail();
  await page.time.tick(4200);
  const resumed = assertResumed(page);
  assert.equal(page.state().account.id, 'other');
  assert.equal(resumed.url.searchParams.has('vg'), false);
  assert.equal(resumed.url.searchParams.has('vr'), false);
});

test('EventSource 出错后关闭旧流，转到仍有权限的社区续连', async () => {
  const next = { ...snapshot(null), guild: { id: 'available' }, guilds: [{ id: 'available' }] };
  const page = app(async () => response(next));
  page.run('connectEvents()');
  page.streams[0].fail();
  assert.equal(page.streams[0].readyState, 2);
  await page.time.tick(4200);
  assert.equal(page.state().guild.id, 'available');
  assertResumed(page, 'available');
});

test('首次满员复用退避，只在空位出现后续连，且不带语音位置', async () => {
  let calls = 0;
  const page = app(async path => {
    assert.equal(path, '/api/state');
    return response({ ...snapshot(null), onlineFull: ++calls <= 4 });
  });
  page.run('state = snapshot(null); connectEvents()');
  page.streams[0].fail();
  for (const [i, interval] of [2000, 4000, 8000, 15000, 15000].entries()) {
    await page.time.tick(interval - 1);
    assert.equal(calls, i);
    assert.equal(page.streams.length, 1);
    await page.time.tick(2001);
    assert.equal(calls, i + 1);
  }
  const resumed = assertResumed(page);
  assert.equal(resumed.url.searchParams.has('vr'), false);
  resumed.emit('state', snapshot(null));
  assert.equal(page.run('connected'), true);
  assert.equal(page.state().member.room, null);
});

test('重试发现已无社区时，满员字段不能阻止退出重试', async () => {
  let calls = 0;
  const page = app(async () => {
    calls++;
    return response({ account: { id: 'member' }, member: null, guilds: [], onlineFull: true });
  });
  page.run('connectEvents()');
  page.streams[0].fail();
  await page.time.tick(4200);
  await page.time.tick(20000);
  assert.equal(calls, 1);
  assert.equal(page.streams.length, 1);
  assert.equal(page.state().guilds.length, 0);
});

test('停止重试使在途状态查询失效，迟到回包不再建流', async () => {
  const pending = Promise.withResolvers();
  let stateCalls = 0;
  const page = app(() => { stateCalls++; return pending.promise; });
  page.run('connectEvents()');
  page.streams[0].fail();
  await page.time.tick(4200);
  assert.equal(stateCalls, 1);
  page.run('stopRetry()');
  pending.resolve(response(snapshot(null)));
  await page.time.tick(100_000);
  assert.equal(page.streams.length, 1);
  assert.equal(stateCalls, 1);
});

test('旧 SSE 迟到的 replaced 不能退出新流的登录态', async () => {
  const page = app(async () => response(answer));
  page.run('connectEvents()');
  page.run('connectEvents(true)');
  const resumed = assertResumed(page);
  resumed.emit('state', snapshot());
  await setImmediate();
  page.streams[0].emit('replaced', { code: 'notice.replacedLogin' });
  assert.equal(page.run('connected'), true);
  assert.equal(page.state().account.id, 'member');
  assert.notEqual(resumed.readyState, 2);
  assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
  resumed.emit('replaced', { code: 'notice.replacedLogin' });
  assert.equal(page.run('connected'), false);
  assert.equal(page.state().account, undefined);
  assert.equal(resumed.readyState, 2);
});

// 分别放行首次 offer 和校准，控制它们与换房 patch 的到达顺序。
async function movingVoice(rejectSecond = false) {
  const first = Promise.withResolvers();
  const check = Promise.withResolvers();
  const offers = [];
  const checks = [];
  const page = app(async (path, options) => {
    if (path === '/api/voice/offer') {
      const { guildId, roomId } = page.state().voice;
      offers.push(`${guildId}:${roomId}`);
      if (offers.length === 1) return first.promise;
      if (rejectSecond && offers.length === 2) return response(missing, 409);
      return response(answer);
    }
    if (path === '/api/room') {
      assert.deepEqual(JSON.parse(options.body), { room: null });
      return response(snapshot(null));
    }
    assert.equal(path, '/api/state');
    checks.push(options.signal);
    return checks.length === 1 ? check.promise : response(page.state());
  });
  page.run('connectEvents()');
  const [stream] = page.streams;
  stream.emit('state', snapshot());
  await setImmediate();
  assert.deepEqual(offers, ['voice-home:squad']);
  const move = ({ voice, member }) => stream.emit('patch', { set: { voice, member }, lists: {} });
  return { page, first, check, offers, checks, move };
}

const crossGuild = snapshot();
crossGuild.voice.guildId = crossGuild.guild.id;
crossGuild.member.room = crossGuild.voice.roomId;
for (const [name, moves, target] of [
  ['同社区换房', [snapshot('team-a')], 'voice-home:team-a'],
  ['跨社区切换到同 ID 频道', [crossGuild], 'browsed:squad'],
  ['连续换房只连接最后一房', [snapshot('team-a'), snapshot('team-b')], 'voice-home:team-b'],
]) {
  test(`${name}的 patch 先于旧 offer 409，校准后立即重发一次`, async () => {
    const { page, first, check, offers, checks, move } = await movingVoice();
    moves.forEach(move);
    first.resolve(response(missing, 409));
    await setImmediate();
    assert.equal(checks.length, 1);
    assert.equal(page.peers.length, 1);
    assert.equal(page.peers[0].connectionState, 'closed');
    check.resolve(response(moves.at(-1)));
    await setImmediate();
    assert.deepEqual(offers, ['voice-home:squad', target]);
    assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
    assert.equal(page.voice.retryTimer, null);
    await page.time.tick(5000);
    assert.equal(offers.length, 2);
    assert.equal(page.peers.length, 2);
    assert.equal(page.voice.sfu.pc, page.peers[1]);
  });
}

test('旧 offer 409 先于换房 patch，迟到的校准不重复建连', async () => {
  const { page, first, check, offers, checks, move } = await movingVoice();
  first.resolve(response(missing, 409));
  await setImmediate();
  assert.equal(page.peers[0].connectionState, 'closed');
  move(snapshot('team-a'));
  assert.equal(checks[0].aborted, true);
  check.resolve(response(snapshot()));
  await setImmediate();
  assert.deepEqual(offers, ['voice-home:squad', 'voice-home:team-a']);
  assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
  await page.time.tick(5000);
  assert.equal(page.state().voice.roomId, 'team-a');
  assert.equal(offers.length, 2);
  assert.equal(page.peers.length, 2);
});

test('换房 409 校准在途时挂断，迟到的新房快照不再发 offer', async () => {
  const { page, first, check, offers, checks, move } = await movingVoice();
  const next = snapshot('team-a');
  move(next);
  first.resolve(response(missing, 409));
  await setImmediate();
  await page.run('leaveVoice()');
  assert.equal(checks[0].aborted, true);
  check.resolve(response(next));
  await setImmediate();
  await page.time.tick(5000);
  assert.equal(page.state().voice, null);
  assert.equal(offers.length, 1);
  assert.equal(page.peers.length, 1);
  assert.equal(page.peers[0].connectionState, 'closed');
});

for (const [status, code] of [[409, missing.code], [429, 'err.signalRate'], [503, 'err.voiceServer']]) {
  const repeated = status === 409;
  test(`换房后${repeated ? '立即重发又收到' : '旧 offer 收到'} ${status}，保留 5 秒退避`, async () => {
    const { page, first, check, offers, checks, move } = await movingVoice(repeated);
    const next = snapshot('team-a');
    move(next);
    first.resolve(response({ code }, status));
    check.resolve(response(next));
    await setImmediate();
    const failed = repeated ? 2 : 1;
    assert.equal(checks.length, repeated ? 2 : 0);
    assert.equal(page.peers.length, failed);
    assert.ok(page.peers.every(pc => pc.connectionState === 'closed'));
    await page.time.tick(4999);
    assert.equal(offers.length, failed);
    await page.time.tick(1);
    assert.equal(offers.length, failed + 1);
    assert.equal(offers.at(-1), 'voice-home:team-a');
    assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
  });
}

test('reconnect banner follows stream loss, recovery and session shutdown', () => {
  const page = app(async () => response(snapshot(null)));
  page.run('state = snapshot(null); connectEvents()');
  assert.equal(page.banner.hidden, true);
  page.streams[0].emit('state', snapshot(null));
  page.streams[0].fail();
  assert.equal(page.banner.hidden, false);
  page.run('connectEvents(true)');
  assert.equal(page.banner.hidden, false);
  page.streams[1].emit('state', snapshot(null));
  assert.equal(page.banner.hidden, true);
  page.run('stopRetry()');
  assert.equal(page.banner.hidden, true);
});

test('empty and restored slots mute and resume playback and recording on the same connection', async () => {
  const { run, peers } = browser();
  let offers = 0;
  const voice = new (run('Voice'))(async () => { offers++; return answer; }, noop);
  voice.sync(snapshot());
  await setImmediate();
  const audio = voice.slotAudios[0];
  let gain;
  voice.recordSource = (source, value) => { assert.equal(source, audio); gain = value; };
  for (const [deafened, slot, muted] of [
    [false, 'a', false], [true, 'a', true], [true, null, true], [false, null, true], [false, 'a', false],
  ]) {
    voice.deafened = deafened;
    voice.setSlots([slot]);
    assert.equal(audio.muted, muted);
    assert.equal(gain, muted ? 0 : 1);
  }
  assert.equal(offers, 1);
  assert.equal(peers.length, 1);
  assert.equal(voice.sfu.pc, peers[0]);
});

test('rapid deafen updates are ordered and a failed undeafen is retried', async () => {
  const first = Promise.withResolvers();
  const updates = [];
  const page = app(async (path, options) => {
    assert.equal(path, '/api/voice-state');
    updates.push(JSON.parse(options.body).deafened);
    if (updates.length === 1) return first.promise;
    if (updates.length === 2) throw new Error('offline');
    return response({});
  });
  page.run(section('let reportedVoiceState =', 'const netPop ='));
  page.run('connected = true; voice.deafened = true; syncVoiceState(); voice.deafened = false; syncVoiceState();');
  assert.deepEqual(updates, [true]);
  first.resolve(response({}));
  await setImmediate();
  assert.deepEqual(updates, [true, false]);
  await page.time.tick(1000);
  assert.deepEqual(updates, [true, false, false]);
  await page.time.tick(1000);
  assert.equal(updates.length, 3);
});

test('undeafen retries 403 and 429 with capped backoff until the voice snapshot matches', async () => {
  const calls = [];
  const page = app(async (path, options) => {
    calls.push(JSON.parse(options.body).deafened);
    if (calls.length === 1) return response({}, 403);
    if (calls.length < 8) return response({}, 429);
    return response({});
  });
  page.run(section('let reportedVoiceState =', 'const netPop ='));
  page.run('connected = true; state.voice.deafened = true; syncVoiceState();');
  await setImmediate();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = calls.length;
    page.run('syncVoiceState(); syncVoiceState();');
    await page.time.tick(delay - 1);
    assert.equal(calls.length, count);
    await page.time.tick(1);
    assert.equal(calls.length, count + 1);
  }
  page.run('state.voice.deafened = false; syncVoiceState();');
  await page.time.tick(60000);
  assert.deepEqual(calls, Array(8).fill(false));
});

test('a late server deafen triggers one corrective update and stops on convergence or leave', async () => {
  const calls = [];
  const page = app(async (path, options) => {
    calls.push(JSON.parse(options.body).deafened);
    return response({});
  });
  page.run(section('let reportedVoiceState =', 'const netPop ='));
  page.run('connected = true; state.voice.deafened = false; syncVoiceState();');
  await setImmediate();
  page.run('state.voice.deafened = true; syncVoiceState(); syncVoiceState();');
  await page.time.tick(999);
  assert.deepEqual(calls, [false]);
  await page.time.tick(1);
  assert.deepEqual(calls, [false, false]);
  page.run('state.voice.deafened = false; syncVoiceState();');
  await page.time.tick(60000);
  page.run('state.voice.deafened = true; syncVoiceState(); state.voice = null; syncVoiceState();');
  await page.time.tick(60000);
  assert.deepEqual(calls, [false, false]);
});

test('failed mic-only updates survive repeated sync until a successful retry', async () => {
  const calls = [];
  const page = app(async (path, options) => {
    assert.equal(path, '/api/voice-state');
    calls.push(JSON.parse(options.body));
    return response({}, calls.length === 1 ? 429 : 200);
  });
  page.run(section('let reportedVoiceState =', 'const netPop ='));
  page.run('connected = true; state.voice.deafened = false; voice.mic = { readyState: "live" }; voice.micMuted = false; syncVoiceState();');
  await setImmediate();
  await page.time.tick(500);
  page.run('syncVoiceState(); syncVoiceState();');
  await page.time.tick(500);
  assert.deepEqual(calls, Array(2).fill({ selfMuted: false, deafened: false }));
  await page.time.tick(60000);
  assert.equal(calls.length, 2);
});

function timedPage(fetch) {
  const page = app(fetch);
  page.context.AbortSignal = {
    timeout(ms) {
      const controller = new AbortController();
      page.time.globals.setTimeout(() => controller.abort(new DOMException('expired', 'TimeoutError')), ms);
      return controller.signal;
    },
  };
  page.run('connectEvents()');
  page.streams[0].emit('state', snapshot());
  return page;
}
const hung = signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

test('hung press times out, translates the error and releases before another press', async () => {
  const calls = [];
  const notices = [];
  const page = timedPage(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    calls.push(JSON.parse(options.body));
    return calls.length === 1 ? hung(options.signal) : response({ ok: true });
  });
  page.context.notify = message => notices.push(message);
  await setImmediate();
  page.voice.mic = { readyState: 'live' };
  page.run("speak('current', 'F7')");
  await setImmediate();
  await page.time.tick(4999);
  assert.equal(calls.length, 1);
  await page.time.tick(1);
  assert.deepEqual(notices, ['err.timeout']);
  page.run("speak('current', 'F7')");
  await setImmediate();
  assert.deepEqual(calls.map(x => [x.target, x.seq]), [['current', 1], [null, 2], ['current', 3]]);
  assert.ok(calls.every(x => x.client && x.client === calls[0].client));
});

test('release mutes immediately and retries a timeout, network failure and 503', async () => {
  const releases = [];
  const page = timedPage(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    const input = JSON.parse(options.body);
    if (input.target === null) {
      releases.push(input.seq);
      if (releases.length === 1) return hung(options.signal);
      if (releases.length === 2) throw new TypeError('offline');
      if (releases.length === 3) return response({}, 503);
    }
    return response({ ok: true });
  });
  await setImmediate();
  page.voice.mic = { readyState: 'live' };
  page.run("speak('current', 'F7')");
  await setImmediate();
  page.run('stopTalk()');
  assert.equal(page.voice.suppressed, true);
  await setImmediate();
  for (const ms of [5000, 250, 500, 1000, 4000]) await page.time.tick(ms);
  assert.deepEqual(releases, [2, 2, 2, 2]);
});

test('hung SFU offer expires at eight seconds and retries after jitter', async () => {
  let attempts = 0;
  const page = timedPage(async (path, options) => ++attempts === 1 ? hung(options.signal) : response(answer));
  await setImmediate();
  await page.time.tick(7999);
  assert.ok(page.voice.sfu);
  await page.time.tick(1);
  assert.equal(page.voice.sfu, null);
  await page.time.tick(5000);
  assert.equal(attempts, 2);
  assert.equal(page.voice.sfu.pc.remoteDescription.sdp, answer.sdp);
});

test('mesh timeouts release the peer queue and only descriptions retry once', async () => {
  const calls = [];
  const page = timedPage(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    calls.push(JSON.parse(options.body).signal.description?.type || 'ice');
    return hung(options.signal);
  });
  const peer = { outgoing: Promise.resolve(), pc: {} };
  for (const type of ['offer', 'answer']) page.voice.signalOut('peer', peer, { description: { type, sdp: 'v=0' } });
  page.voice.signalOut('peer', peer, { candidate: {} });
  await setImmediate();
  for (let i = 0; i < 5; i++) await page.time.tick(5000);
  await peer.outgoing;
  assert.deepEqual(calls, ['offer', 'offer', 'answer', 'answer', 'ice']);
});

test('corrupt volume storage is ignored and finite gains are clamped', () => {
  const page = browser();
  for (const raw of ['{', 'null', '[]', '[1]', '"string"', '{"low":-1,"high":5,"wrong":"1","bad":1e999}']) {
    page.context.localStorage.getItem = key => key === 'echo-volumes' ? raw : null;
    const volumes = page.run('new Voice().volumes');
    assert.deepEqual([...volumes].map(pair => [...pair]), raw.includes('low') ? [['low', 0], ['high', 3]] : []);
  }
});

test('release overtakes a hung press and a new press cancels its retry', async () => {
  const calls = [];
  const page = timedPage(async (path, options) => {
    if (path === '/api/voice/offer') return response(answer);
    const { seq } = JSON.parse(options.body);
    calls.push(seq);
    if (seq === 1) return hung(options.signal);
    return response({}, seq === 2 ? 503 : 200);
  });
  await setImmediate();
  page.voice.mic = { readyState: 'live' };
  page.run("speak('current', 'F7')");
  await setImmediate();
  page.run('stopTalk()');
  await setImmediate();
  assert.deepEqual(calls, [1, 2]);
  page.run("speak('current', 'F7')");
  await page.time.tick(250);
  await page.time.tick(4750);
  assert.deepEqual(calls, [1, 2, 3]);
});

for (const cancel of ['409', 'voiceEpoch', 'eventsEpoch']) {
  test('release retry stops on ' + cancel, async () => {
    const targets = [];
    const page = timedPage(async (path, options) => {
      if (path === '/api/voice/offer') return response(answer);
      const { target } = JSON.parse(options.body);
      targets.push(target);
      return response({}, target ? 200 : cancel === '409' ? 409 : 503);
    });
    await setImmediate();
    page.voice.mic = { readyState: 'live' };
    page.run("speak('current', 'F7')");
    await setImmediate();
    page.run('stopTalk()');
    await setImmediate();
    if (cancel !== '409') page.run(cancel + '++');
    await page.time.tick(500);
    assert.deepEqual(targets, ['current', null]);
  });
}

test('startup timeout keeps its translated message and selects the offline retry path', async () => {
  const page = app(async () => { throw new DOMException('expired', 'TimeoutError'); });
  const status = {};
  const retry = {};
  let failure;
  page.document.documentElement = { dataset: {} };
  Object.assign(page.context, {
    pageGuild: '', pageSlug: '',
    $: selector => selector === '#boot-status' ? status : retry,
    setText: (element, value) => { element.textContent = value; },
    finishBoot: noop,
    console: { error: error => { failure = error; } },
  });
  page.run(section('async function entryState(', 'const stateOf =') + section('async function startApp()', "$('#boot-retry').onclick") + 'retryBoot();');
  await setImmediate();
  assert.equal(failure.name, 'TimeoutError');
  assert.equal(failure.message, 'err.timeout');
  assert.equal(status.textContent, 'app.boot.offline');
  assert.equal(retry.hidden, false);
});

test('session resets ignore stale events and back off until connected', async () => {
  const { run, time, peers } = browser();
  let session = 0;
  const voice = new (run('Voice'))(async () => ({ ...answer, session: ++session }), noop);
  voice.sync(snapshot());
  await setImmediate();
  for (const delay of [625, 10000, 20000, 30000, 30000]) {
    const active = voice.sfu;
    assert.equal(active.session, session);
    voice.resetSfu({ session: session - 1 });
    assert.equal(voice.sfu, active);
    voice.resetSfu({ session });
    voice.resetSfu({ session });
    assert.equal(active.pc.connectionState, 'closed');
    await time.tick(delay - 1);
    assert.equal(voice.sfu, null);
    await time.tick(1);
  }
  const pc = peers.at(-1);
  voice.tuneSender = noop;
  pc.connectionState = 'connected';
  pc.onconnectionstatechange();
  assert.equal(voice.sfuFailures, 0);
  voice.sync(snapshot(null));
  voice.resetSfu({ session });
  voice.resetSfu({});
  await time.tick(60000);
  assert.equal(peers.length, 6);
  assert.equal(voice.retryTimer, null);
});

test('desktop blur transfers a confirmed hold only and browser blur stops immediately', async () => {
  const page = browser();
  const { context, run, time } = page;
  Object.assign(context, {
    desktop: {}, settings: { keys: { current: 'F7' } }, pendingTalk: null,
    speak: () => assert.fail('unexpected new press'),
    stopTalk: trigger => { if (!trigger || context.held?.trigger === trigger) context.held = null; },
  });
  run(section('const keepOnBlur =', "document.addEventListener('visibilitychange'"));
  const blur = () => run('if (!keepOnBlur()) stopTalk()');
  const press = () => context.held = { mode: 'current', trigger: 'F7' };
  const takeover = () => run("desktopPtt({ payload: { action: 'current', down: true } }, true)");
  press();
  blur();
  takeover();
  await time.tick(250);
  assert.equal(context.held.trigger, 'desktop');
  run("desktopPtt({ payload: { action: 'current', down: false } })");
  assert.equal(context.held, null);
  press();
  blur();
  await time.tick(250);
  assert.equal(context.held, null);
  press().releasing = true;
  blur();
  takeover();
  assert.equal(context.held, null);
  context.desktop = undefined;
  press();
  blur();
  assert.equal(context.held, null);
});

test('desktop hotkey acknowledgements retry only the latest change once and restore active keys', async () => {
  const { run, context, time } = browser();
  const sent = [], notices = [];
  const keys = current => ({ current, direct: 'F8', all: 'F9' });
  Object.assign(context, {
    defaultKeys: keys('F7'), settings: {}, state: {}, saveSettings: noop, $: () => ({}),
    desktop: { emit: (_, bindings) => sent.push(bindings.current) }, notify: key => notices.push(key), tr: key => key,
  });
  run(section('let requestedKeys,', 'function setScale('));
  const ack = (reason, current = 'F7') => context.acknowledgeKeys({ payload: { ok: !reason, bindings: keys(current), reason, retryAfterMs: 100 } });
  context.requestKeys(keys('F1'));
  ack('rate_limited');
  context.requestKeys(keys('F2'));
  ack('rate_limited');
  await time.tick(99);
  assert.deepEqual(sent, ['F1', 'F2']);
  await time.tick(1);
  ack('rate_limited');
  await time.tick(200);
  assert.deepEqual(sent, ['F1', 'F2', 'F2']);
  for (const reason of ['unsupported', 'duplicate', 'invalid', 'unfocused']) {
    context.requestKeys(keys('F3'));
    ack(reason);
    assert.equal(context.settings.keys.current, 'F7');
    assert.equal(notices.at(-1), 'app.key.' + reason);
  }
  context.requestKeys(keys('F4'));
  ack(null, 'F4');
  assert.equal(context.settings.keys.current, 'F4');
});

test('global SFU ready replaces exponential backoff with one spread reconnect', async () => {
  const { run, time, peers } = browser();
  let session = 0;
  const voice = new (run('Voice'))(async () => ({ ...answer, session: ++session }), noop);
  voice.sync(snapshot());
  await setImmediate();
  voice.sfuFailures = 5;
  voice.resetSfu({ session });
  await time.tick(2000);
  assert.equal(peers.length, 1);
  run('Math.random = () => 0.9');
  voice.resetSfu({});
  assert.equal(voice.sfuFailures, 0);
  await time.tick(1349);
  assert.equal(peers.length, 1);
  await time.tick(1);
  assert.equal(peers.length, 2);
  assert.equal(voice.retryTimer, null);
  await time.tick(40000);
  assert.equal(peers.length, 2);
});

function desktopKeys(keys) {
  const { run, context, time } = browser();
  const sent = [], notices = [], saved = [];
  const defaultKeys = { current: 'F7', direct: 'F8', all: 'F9' };
  Object.assign(context, {
    defaultKeys, settings: { keys: keys || defaultKeys }, state: {}, $: () => ({}),
    saveSettings: () => saved.push({ ...context.settings.keys }),
    desktop: { emit: (_, bindings) => sent.push({ ...bindings }) }, notify: key => notices.push(key), tr: key => key,
  });
  run(section('let requestedKeys,', 'function setScale('));
  context.requestKeys(context.settings.keys);
  return { context, time, sent, saved, notices };
}

test('legacy desktop silently persists edits after boot timeout and applies later edits immediately', async () => {
  const { context, time, sent, saved, notices } = desktopKeys();
  await time.tick(5000);
  assert.deepEqual(notices, []);
  assert.deepEqual(saved, []);
  for (const current of ['F1', 'F2']) {
    const keys = { ...context.defaultKeys, current };
    context.requestKeys(keys);
    assert.deepEqual(saved.at(-1), keys);
    assert.deepEqual(sent.at(-1), keys);
  }
  await time.tick(5000);
  assert.deepEqual(notices, []);
  assert.equal(saved.length, 2);
});

test('legacy startup flushes the latest queued edit without another timeout', async () => {
  const { context, time, sent, saved, notices } = desktopKeys();
  const keys = { ...context.defaultKeys, all: 'F3' };
  context.requestKeys(keys);
  await time.tick(5000);
  assert.deepEqual(sent, [context.defaultKeys, keys]);
  assert.deepEqual(saved, [keys]);
  assert.deepEqual(notices, []);
});

test('malformed desktop acknowledgement warns without switching to legacy mode', () => {
  const { context, saved, notices } = desktopKeys();
  context.acknowledgeKeys({ payload: null });
  context.requestKeys({ ...context.defaultKeys, current: 'F2' });
  assert.deepEqual(notices, ['app.key.invalid']);
  assert.deepEqual(saved, []);
});

test('startup repairs only unsupported slots without clobbering valid custom keys', () => {
  const keys = { current: 'F8', direct: 'Unsupported', all: 'KeyQ' };
  const { context, sent, saved, notices } = desktopKeys(keys);
  context.acknowledgeKeys({ payload: { ok: false, reason: 'unsupported', unsupported: ['direct'], bindings: context.defaultKeys } });
  const repaired = { ...keys, direct: 'F7' };
  assert.deepEqual(sent, [keys, repaired]);
  assert.deepEqual(saved, []);
  context.acknowledgeKeys({ payload: { ok: true, bindings: repaired } });
  assert.deepEqual(saved, [repaired]);
  assert.deepEqual(notices, ['app.key.unsupported']);
});

const udpHost = 'a=candidate:1 1 UDP 2130706175 192.0.2.1 3479 typ host';
const tcpHost = 'a=candidate:2 1 tcp 1526725887 192.0.2.1 3479 typ host tcptype passive';
const dualAnswer = { sdp: ['v=0', udpHost, tcpHost, 'a=end-of-candidates', ''].join('\r\n'), slots: [] };

function compatibilityClient() {
  const page = browser();
  const saved = new Map();
  page.context.localStorage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const makeVoice = () => new (page.run('Voice'))(async () => dualAnswer, noop);
  const voice = makeVoice();
  voice.resumeAudio = noop;
  return { ...page, voice, makeVoice, saved };
}

test('device preference reconnects immediately and filters only the native SFU answer', async () => {
  const { voice, makeVoice, peers, saved } = compatibilityClient();
  voice.sync(snapshot());
  await setImmediate();
  assert.equal(peers[0].remoteDescription.sdp, dualAnswer.sdp);
  voice.setNetworkCompatibility(true);
  await setImmediate();
  assert.equal(saved.get('rv_voice_tcp_compat'), '1');
  assert.equal(makeVoice().networkCompatibility, true);
  assert.equal(peers[0].connectionState, 'closed');
  assert.equal(peers[1].config.iceTransportPolicy, 'all');
  assert.equal(peers[1].remoteDescription.sdp, dualAnswer.sdp.replace(udpHost + '\r\n', ''));
  voice.setNetworkCompatibility(false);
  await setImmediate();
  assert.equal(makeVoice().networkCompatibility, false);
  assert.equal(peers[2].remoteDescription.sdp, dualAnswer.sdp);
});

test('TCP and TLS TURN preserve credentials and UDP destination candidates for relay', async () => {
  const { voice, peers } = compatibilityClient();
  const tcp = 'turn:relay.example:3478?transport=tcp';
  const tls = 'turns:secure.example:5349';
  const iceServers = [
    { urls: 'stun:relay.example:3478' },
    { urls: ['turn:relay.example:3478?transport=udp', tcp], username: 'test', credential: 'temporary' },
    { urls: tls, username: 'secure', credential: 'secret' },
  ];
  voice.setNetworkCompatibility(true);
  voice.sync({ ...snapshot(), iceServers });
  await setImmediate();
  const { config, remoteDescription } = peers[0];
  assert.equal(config.iceTransportPolicy, 'relay');
  assert.deepEqual(JSON.parse(JSON.stringify(config.iceServers)), [
    { ...iceServers[1], urls: [tcp] }, { ...iceServers[2], urls: [tls] },
  ]);
  assert.equal(iceServers[1].urls.length, 2);
  assert.equal(remoteDescription.sdp, dualAnswer.sdp);
});

test('UDP-only TURN cannot bypass a server relay requirement in compatibility mode', async () => {
  const { voice, peers } = compatibilityClient();
  voice.setNetworkCompatibility(true);
  voice.sync({ ...snapshot(), iceRelayOnly: true, iceServers: [{ urls: 'turn:relay.example:3478' }] });
  await setImmediate();
  assert.equal(voice.compatUnavailable, true);
  assert.equal(peers[0].config.iceTransportPolicy, 'relay');
  assert.equal(peers[0].remoteDescription.sdp, dualAnswer.sdp);
});

test('an ICE failure and a connection timeout switch only the current session to TCP', async () => {
  const { voice, time, peers, saved, makeVoice } = compatibilityClient();
  voice.sync(snapshot());
  await setImmediate();
  const first = peers[0];
  first.iceConnectionState = 'failed';
  first.oniceconnectionstatechange();
  first.onconnectionstatechange();
  assert.equal(voice.iceFailures, 1);
  assert.equal(voice.networkCompatibility, false);
  await time.tick(625);
  assert.equal(peers[1].remoteDescription.sdp, dualAnswer.sdp);
  await time.tick(10000);
  assert.equal(voice.autoCompat, true);
  await time.tick(625);
  assert.ok(!peers[2].remoteDescription.sdp.includes(udpHost));
  assert.equal(saved.size, 0);
  assert.equal(makeVoice().networkCompatibility, false);
  voice.sync(snapshot(null), { preserveSession: true });
  voice.sync(snapshot());
  assert.equal(voice.autoCompat, true);
  voice.sync(snapshot(null));
  assert.equal(voice.autoCompat, false);
  voice.sync(snapshot());
  await setImmediate();
  assert.equal(peers.at(-1).remoteDescription.sdp, dualAnswer.sdp);
});

test('successful media clears the failure streak and explicit off cancels automatic mode', async () => {
  const { voice, time, peers } = compatibilityClient();
  voice.sync(snapshot());
  await setImmediate();
  voice.iceFailures = 1;
  voice.readStats(voice.sfu, new Map([['audio', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 200 }]]));
  peers[0].connectionState = 'failed';
  peers[0].onconnectionstatechange();
  assert.equal(voice.iceFailures, 0);
  await time.tick(625);
  voice.autoCompat = true;
  voice.setNetworkCompatibility(false);
  assert.equal(voice.networkCompatibility, false);
  await setImmediate();
  assert.equal(peers.at(-1).remoteDescription.sdp, dualAnswer.sdp);
});

function changeConnection(pc, state) {
  pc.connectionState = state;
  pc.onconnectionstatechange();
}

for (const failure of ['blocked TCP', 'TCP timeout', 'missing TCP', 'failed relay', 'rejected answer']) {
  test(`automatic fallback recovers from ${failure} once per voice session`, async () => {
    const { voice, time, peers, saved } = compatibilityClient();
    const state = snapshot();
    if (failure === 'missing TCP') voice.send = async () => ({ ...answer, sdp: udpHost });
    if (failure === 'failed relay') state.iceServers = [{ urls: 'turn:relay.example:3478?transport=tcp' }];
    if (failure === 'rejected answer') {
      voice.send = async () => {
        if (voice.autoCompat) throw new Error('answer unavailable');
        return dualAnswer;
      };
    }
    voice.tuneSender = noop;
    voice.sync(state);
    await setImmediate();
    changeConnection(peers[0], 'failed');
    await time.tick(625);
    changeConnection(peers[1], 'failed');
    assert.equal(voice.autoCompat, true);
    assert.equal(voice.autoCompatTried, true);
    await time.tick(625);
    const trial = peers[2];
    if (failure === 'missing TCP') {
      assert.equal(trial.remoteDescription, undefined);
      assert.equal(voice.nativeMissing, true);
      assert.equal(voice.compatUnavailable, true);
    } else if (failure === 'failed relay') {
      assert.equal(trial.config.iceTransportPolicy, 'relay');
      changeConnection(trial, 'failed');
    } else if (failure !== 'rejected answer') {
      assert.ok(!trial.remoteDescription.sdp.includes(udpHost));
      if (failure === 'TCP timeout') await time.tick(10000);
      else changeConnection(trial, 'failed');
    }
    assert.equal(voice.autoCompat, false);
    assert.equal(trial.connectionState, 'closed');
    assert.equal(voice.sfu, null);
    await time.tick(9999);
    assert.equal(peers.length, 3, 'keep retry backoff');
    await time.tick(1);
    const recovered = peers[3];
    assert.equal(recovered.config.iceTransportPolicy, 'all');
    assert.ok(recovered.remoteDescription.sdp.includes(udpHost));
    assert.equal(voice.compatUnavailable, failure === 'missing TCP');
    changeConnection(recovered, 'connected');
    assert.equal(voice.nativeMissing, false);
    assert.equal(voice.iceFailures, 0);
    assert.equal(voice.autoCompatTried, true);
    changeConnection(recovered, 'failed');
    for (let i = 0; i < 2; i++) {
      await time.tick(30000);
      assert.ok(peers.at(-1).remoteDescription.sdp.includes(udpHost));
      changeConnection(peers.at(-1), 'failed');
    }
    assert.equal(voice.iceFailures, 2);
    assert.equal(voice.autoCompat, false);
    assert.equal(saved.size, 0);
    voice.sync(snapshot(null), { preserveSession: true });
    assert.equal(voice.autoCompatTried, true);
    voice.sync(snapshot(null));
    assert.equal(voice.autoCompatTried, false);
  });
}

test('manual TCP stays strict and retains the unavailable notice across retries', async () => {
  const { voice, peers, time, saved } = compatibilityClient();
  voice.send = async () => ({ ...answer, sdp: udpHost });
  voice.setNetworkCompatibility(true);
  voice.sync(snapshot());
  await setImmediate();
  await time.tick(625);
  assert.equal(voice.compatUnavailable, true);
  assert.equal(voice.networkCompatibility, true);
  assert.equal(voice.autoCompatTried, false);
  assert.equal(saved.get('rv_voice_tcp_compat'), '1');
  assert.ok(peers.every(pc => pc.connectionState === 'closed' && !pc.remoteDescription));
  voice.setNetworkCompatibility(false);
  await setImmediate();
  assert.equal(voice.nativeMissing, false);
  assert.equal(peers.at(-1).remoteDescription.sdp, udpHost);
});

test('quiet connected sessions break the failure streak without an RTP sample', async () => {
  const { voice, time, peers } = compatibilityClient();
  voice.tuneSender = noop;
  voice.sync(snapshot());
  await setImmediate();
  changeConnection(peers[0], 'failed');
  assert.equal(voice.iceFailures, 1);
  await time.tick(625);
  const listener = peers[1];
  listener.getStats = async () => new Map();
  changeConnection(listener, 'connected');
  assert.equal(voice.sfu.mediaEstablished, true);
  assert.equal(voice.iceFailures, 0);
  await time.tick(3600000);
  assert.equal(voice.sfu.pc, listener);
  changeConnection(listener, 'failed');
  assert.equal(voice.iceFailures, 0, 'a dropped established session is not a failed connection attempt');
  await time.tick(625);
  changeConnection(peers[2], 'failed');
  assert.equal(voice.iceFailures, 1);
  assert.equal(voice.autoCompat, false);
  assert.equal(voice.autoCompatTried, false);
});
