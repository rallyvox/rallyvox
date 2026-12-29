import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { en, zh } from '../public/i18n.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const app = read('public/app.js');
function section(start, end, source = app) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}
const noop = () => {};

test('published scripts match deploy byte for byte and changes run CI', () => {
  for (const file of ['install.sh', 'rallyvox.sh', 'install-turn.sh']) {
    const bytes = folder => readFileSync(new URL('../' + folder + '/' + file, import.meta.url));
    assert.deepEqual(bytes('site'), bytes('deploy'), file);
  }
  assert.ok(read('deploy/install-turn.sh').includes('turn:$PUBLIC_IP:3478?transport=udp,turn:$PUBLIC_IP:3478?transport=tcp'));
  assert.ok(read('Dockerfile').includes('3479-3486/tcp'));
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /(?:deploy|site)\/\*\*/);
});

test('nginx logs only path and safe metadata, retaining original proxy requests', () => {
  const config = read('deploy/nginx.conf');
  const format = section('log_format rallyvox_safe', ';', config);
  assert.match(format, /\$request_method \$uri \$server_protocol/);
  assert.doesNotMatch(format, /\$(request\b|request_uri|args|query_string|arg_|http_)/);
  assert.deepEqual(config.match(/access_log[^;]*;/g), ['access_log /var/log/nginx/rallyvox.access.log rallyvox_safe;']);
  assert.equal(config.match(/proxy_pass http:\/\/127\.0\.0\.1:7419;/g).length, 2);
});

test('voice labels register English and Simplified Chinese localization', () => {
  for (const key of ['stateLive', 'stateReady', 'stateMuted', 'stateDeafened', 'stateBlocked', 'selectTarget', 'targetRequired', 'deafenKeepsMic', 'fullDeafen']) {
    assert.ok(en['app.voice.' + key]?.trim());
    assert.ok(zh['app.voice.' + key]?.trim());
    assert.match(zh['app.voice.' + key], /[\u4e00-\u9fff]/);
  }
});

function controls() {
  const store = new Map(), calls = [], notices = [], events = {}, identity = {};
  const ctx = {
    localStorage: { getItem: key => store.get(key), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
    state: { guild: { id: 'one' }, member: { id: 'me', room: 'home' } },
    settings: { mode: 'ptt', pttDelay: 1000 }, rooms: () => [], roomOf: () => ({}), groupDefs: () => [],
    allowed: ['alpha', 'beta'], shoutTargets: () => ctx.allowed,
    needMember: () => true, away: () => false, guestCanTalk: () => true, canSpeakIn: () => true,
    canShoutTo: () => true, isMutedIn: () => false, syncGate: noop, renderVoice: noop,
    eventsEpoch: 0, voiceEpoch: 0, talkSeq: 0, clientId: 'test', connected: true,
    talkRequests: Promise.resolve(), api: async (_, body) => calls.push(body.target),
    notify: text => notices.push(text), tr: String, micError: assert.fail,
    setTimeout, clearTimeout, AbortSignal, actionFor: () => 'current',
    $: selector => selector === '#identity' ? identity : null,
    window: { addEventListener: (key, fn) => { events[key] = fn; } },
  };
  const run = code => runInNewContext(code, ctx);
  run(read('public/voice.js').replace(/^import .*$/gm, '').replace(/^export /gm, '') + `
    const voice = Object.assign(Object.create(Voice.prototype), {
      mic: { readyState: 'live' }, peers: new Map(), update() {}, resumeAudio() {}, stopMicTest() {}, holdSend() {}
    });
    let target = '', targetGuild, held;
    ${section('function selectTarget(', 'function shoutTargets(')}
    ${section('let vadPausedUntil =', 'const copyText =')}
    ${section('const onAction =', "for (const id of ['#voice-card'")}
    ${section("$('#identity').onpointerdown", "$('#voice-card').onpointerdown")}
    ${section('function desktopPtt(', "document.addEventListener('visibilitychange'")}
    ${section('const talkButton =', 'function syncGate()')}
    ${section('function vadTick()', 'voice.onVad =')}
    voice.onVad = vadTick;
    syncTarget('one', allowed);
  `);
  return { ctx, run, calls, notices, identity, events, voice: run('voice') };
}

test('mic pointerdown is inert, native Enter and Space clicks toggle, dedicated talk is immediate', async () => {
  const { ctx, run, identity, events, voice, calls } = controls();
  const target = ctx.button = { closest: s => s.includes('data-action') ? { dataset: { action: 'mic' } } : null };
  identity.onpointerdown({ button: 0, target });
  assert.equal(run('held'), undefined);
  for (const code of ['Enter', 'Space']) {
    events.keydown({ code, target, preventDefault: assert.fail });
    await run('onAction({ target: button })');
    assert.equal(voice.micActive, code === 'Space');
  }
  assert.deepEqual(calls, []);
  assert.match(app, /data-action="mic" aria-pressed="\$\{micReady\}"/);
  identity.onpointerdown({ button: 0, pointerId: 7, target: { closest: () => ({ dataset: { talk: 'current' } }) } });
  assert.equal(voice.mic.enabled, true);
  await setImmediate();
  assert.deepEqual(calls, ['current']);
});

test('hidden meter ends desktop PTT on time even when the fallback timer is throttled', async () => {
  const { ctx, run, voice, calls } = controls();
  let now = 100, fallback;
  Object.assign(ctx, {
    document: { hidden: true }, Date: { now: () => now },
    setTimeout(fn) { fallback = fn; return 42; },
    clearTimeout() {},
  });
  run(section('voice.onMeter =', 'syncGate();'));
  run("settings.pttDelay = 300; desktopPtt({payload: {action:'current', down:true}})");
  await setImmediate();
  run("desktopPtt({payload: {action:'current', down:false}})");
  assert.equal(run('held.releaseAt'), 400);
  now = 399;
  voice.onMeter(0);
  assert.equal(voice.pressing, true);
  now = 401;
  voice.onMeter(0);
  assert.equal(voice.pressing, false);
  assert.equal(run('pttReleaseTimer'), null);
  fallback();
  await setImmediate();
  assert.deepEqual(calls, ['current', null]);
});

test('deafen cuts delayed release, blocks keyboard, desktop, VAD and routing until rearmed', async () => {
  const { events, run, voice, calls } = controls();
  const key = { code: 'F7', target: {}, preventDefault: noop };
  events.keydown(key);
  await setImmediate();
  events.keyup(key);
  assert.ok(run('pttReleaseTimer'));
  run('setDeafen(true)');
  assert.equal(run('pttReleaseTimer'), null);
  assert.equal(voice.micActive, false);
  events.keydown(key);
  run("desktopPtt({payload: {action:'current', down:true}}); settings.mode = 'vad'; voice.gateOpen = voice.gateSpeaking = true; vadTick()");
  assert.equal(run('held'), undefined);
  run('voice.suppressed = false; voice.pressing = true; voice.route()');
  assert.equal(voice.mic.enabled, false);
  run('voice.pressing = false; setDeafen(false); vadTick()');
  assert.equal(voice.micActive, true);
  assert.equal(voice.mic.enabled, false);
  await setImmediate();
  assert.deepEqual(calls, ['current', null]);
  run("setDeafen(true, true); speak('current', 'desktop')");
  assert.equal(voice.mic.enabled, true);
  run('setDeafen(true, false); setDeafen(false); voice.muteMic(); setDeafen(true); setDeafen(false)');
  assert.equal(voice.micActive, false);
});

test('shout selection survives guild switches, clears on permission loss and never redirects pending talk', async () => {
  const { ctx, run, calls, notices, voice } = controls();
  run("selectTarget('alpha'); syncTarget('two', allowed)");
  assert.equal(run('target'), '');
  run("selectTarget('beta'); syncTarget('one', allowed)");
  assert.equal(run('target'), 'alpha');
  run("syncTarget('one', ['beta']); syncTarget('one', allowed); speak('direct', 'F8')");
  assert.equal(run('target'), '');
  assert.deepEqual(notices, ['app.voice.targetRequired']);
  for (const change of ["selectTarget('beta')", "allowed = ['beta']", 'setDeafen(true)']) {
    const opening = Promise.withResolvers();
    voice.mic = null;
    voice.enableMic = () => opening.promise;
    ctx.allowed = ['alpha', 'beta'];
    run("selectTarget('alpha'); speak('direct', 'F8')");
    assert.equal(run('pendingTalk.destination'), 'alpha');
    run(change);
    voice.mic = { readyState: 'live' };
    opening.resolve();
    await setImmediate();
    assert.deepEqual(calls, []);
    assert.equal(run('pendingTalk'), null);
  }
});

test('collapsed counts include readable grandchildren and exclude inaccessible rooms', () => {
  const tree = { a: ['b', 'c'], b: ['d'] };
  const count = runInNewContext(section('function treeUnread(', 'const row = (room, depth)') + 'treeUnread', {
    kidsOf: room => (tree[room.id] || []).map(id => ({ id })), readableRoom: room => room.id !== 'c',
    roomUnread: id => ({ count: 2, mentions: id === 'd' ? 2 : 0 }),
  });
  assert.equal(count({ id: 'a' }, false).count, 2);
  assert.equal(count({ id: 'a' }, true).count, 6);
  assert.equal(count({ id: 'a' }, true).mentions, 2);
  assert.match(app, /treeUnread\(room, !open\)/);
});

test('local volume is available in both guest directions without privileged menu items', () => {
  for (const temp of [true, false]) {
    const open = runInNewContext(section('function openMenu(', 'function openRoomMenu(') + 'openMenu', {
      state: { member: { id: 'me', temp } }, members: () => [{ id: 'other', temp: !temp, room: 'home' }],
      selectedMembers: new Set(), menuItems: () => [], memberVolume: () => 'slider', esc: String, roleTitle: noop,
      showMenu: (_, title, entries) => assert.match(entries[0].html, /slider/),
    });
    assert.ok(open('other'));
  }
});

test('IME keys pass through, composition refreshes, focus cancels stale blur and changed ranges cannot insert', () => {
  const input = new EventTarget(), picker = new EventTarget();
  let timeout;
  picker.toggleAttribute = (_, hidden) => { picker.hidden = hidden; };
  input.focus = noop;
  const chat = { form: { elements: { text: input } }, draft: { mentions: new Set() } };
  runInNewContext(section('const mentionPicker =', 'function saveText(', read('public/app/composer.js')), {
    composers: { chat }, $: () => picker, ctx: { state: { member: { id: 'me' } } },
    members: () => ['Alice', 'Alex'].map(name => ({ name, id: name, online: true })), rooms: () => [],
    tr: String, manages: () => false, avatar: noop, nameHtml: noop, fullName: noop, esc: String, saveText: noop,
    setTimeout: fn => { timeout = fn; return fn; }, clearTimeout: fn => { if (fn === timeout) timeout = null; },
  });
  const key = (key, extra) => input.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, ...extra }));
  const type = value => {
    input.value = value;
    input.selectionStart = input.selectionEnd = value.length;
    input.dispatchEvent(new Event('compositionend'));
  };
  type('@');
  assert.equal(picker.hidden, false);
  for (const code of ['Enter', 'Tab', 'ArrowDown', 'ArrowUp']) {
    assert.ok(key(code, { isComposing: true }));
    assert.ok(key(code, { keyCode: 229 }));
  }
  key('ArrowDown');
  type('@a');
  input.dispatchEvent(new Event('blur'));
  input.dispatchEvent(new Event('focus'));
  assert.equal(timeout, null);
  key('Enter');
  assert.equal(input.value, '@Alex ');
  type('@a');
  input.value = '@z';
  assert.ok(key('Tab'));
  assert.equal(input.value, '@z');
  type('@');
  input.dispatchEvent(new Event('blur'));
  timeout();
  assert.equal(picker.hidden, true);
  assert.ok(key('Tab'));
});

test('always-open VAD reopens after undeafen, including a replacement input', async () => {
  const { run, voice, calls } = controls();
  run("settings.mode = 'vad'; settings.threshold = 0; setDeafen(true)");
  voice.mic = { readyState: 'live', enabled: false };
  voice.gateOpen = true;
  run('setDeafen(false)');
  await setImmediate();
  assert.equal(voice.waitForSilence, false);
  assert.equal(voice.mic.enabled, true);
  assert.deepEqual(calls, ['current']);
});

test('a deferred auto mic join checks permission once on undeafen', async () => {
  const { ctx, voice, run } = controls();
  let requests = 0;
  ctx.navigator = { permissions: { query: async () => ({ state: 'granted' }) } };
  ctx.settings.autoMic = true;
  voice.mic = null;
  voice.enableMic = async () => { requests++; };
  run(section('async function autoMic()', 'const awayFrom ='));
  await run('setDeafen(true); autoMic()');
  assert.equal(requests, 0);
  run('setDeafen(false); setDeafen(false)');
  await setImmediate();
  assert.equal(requests, 1);
});

test('visiting the saved squad prevents a self-shout and preserves selection after leaving', () => {
  const { run } = controls();
  run("selectTarget('alpha'); state.member.room = 'alpha'; allowed = ['beta']; syncTarget('one', allowed)");
  assert.equal(run("validShout('alpha')"), false);
  assert.equal(run('target'), 'alpha');
  run("state.member.room = 'home'; allowed.push('alpha'); syncTarget('two', allowed); syncTarget('one', allowed)");
  assert.equal(run("validShout('alpha')"), true);
  assert.equal(run('target'), 'alpha');
});

test('F8 selection guidance is limited to eligible members in the current guild', () => {
  const { run, ctx, notices } = controls();
  ctx.needMember = () => false;
  run("speak('direct', 'F8')");
  ctx.needMember = () => true;
  ctx.away = () => true;
  run("speak('direct', 'F8')");
  ctx.away = () => false;
  ctx.allowed = [];
  run("speak('direct', 'F8')");
  assert.deepEqual(notices, []);
  ctx.allowed = ['alpha'];
  run("speak('direct', 'F8')");
  assert.deepEqual(notices, ['app.voice.targetRequired']);
});

test('touch target label omits keyboard hints and the obsolete mic tip is absent', () => {
  const source = section('const targetLabel =', "  setHtml($('#voice-card')") + 'shortcut + targetLabel';
  for (const coarse of [true, false]) {
    const value = runInNewContext(source, {
      coarse, target: 'alpha', targetName: () => 'Alpha Squadron', settings: { keys: { direct: 'F8' } }, keyName: String,
    });
    assert.equal(value, coarse ? 'Alpha Squadron' : 'F8 → Alpha Squadron');
  }
  assert.match(app, /data-action="target"[^>]+title="\$\{esc\(targetLabel\)\}"/);
  for (const dict of [en, zh]) assert.equal(Object.hasOwn(dict, 'app.voice.micTip'), false);
});
