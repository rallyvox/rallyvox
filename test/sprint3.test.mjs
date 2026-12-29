import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Voice } from '../public/voice.js';
import { storage } from '../public/i18n.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const app = read('public/app.js');
function section(start, end) {
  const a = app.indexOf(start);
  const b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return app.slice(a, b);
}

test('storage survives denied access and shadows stale values after quota failures', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); } });
    assert.equal(storage.getItem('theme'), null);
    storage.setItem('theme', 'dark');
    assert.equal(storage.getItem('theme'), 'dark');
    const fail = () => { throw new DOMException('Full', 'QuotaExceededError'); };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'stale', setItem: fail, removeItem: fail } });
    storage.setItem('theme', 2);
    assert.equal(storage.getItem('theme'), '2');
    storage.removeItem('theme');
    assert.equal(storage.getItem('theme'), null);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});

test('inline CSP matches and emergency handlers precede denied storage reads', () => {
  const html = read('public/index.html');
  const server = read('server.mjs');
  for (const [, tag, body] of html.matchAll(/<(style|script)>([^]*?)<\/\1>/g)) {
    const hash = createHash('sha256').update(body).digest('base64');
    assert.ok(server.includes(tag + "-src 'self' 'sha256-" + hash + "'"));
  }
  const events = {}, nodes = {};
  let reads = 0;
  const context = {
    window: {}, location: { host: 'example.org' }, navigator: { language: 'en' },
    document: { documentElement: { dataset: {} }, getElementById: id => nodes[id] ??= {} },
    matchMedia: () => ({}), addEventListener: (key, fn) => { events[key] = fn; },
    get localStorage() {
      if (events.error && events.unhandledrejection) reads++;
      throw new DOMException('Denied', 'SecurityError');
    },
  };
  runInNewContext(html.split('<script>')[1].split('</script>')[0], context);
  assert.ok(reads > 0);
  assert.equal(context.document.documentElement.dataset.theme, 'light');
  assert.match(nodes['boot-script-error'].textContent, /WebView2/);
  assert.equal(nodes['boot-retry'].hidden, false);
});

test('local launcher stays readable when bridge injection fails', () => {
  const html = read('desktop/ui/index.html');
  assert.match(html, /id="launch-status" role="status">Starting RallyVox/);
  const nodes = { picker: {}, splash: {}, 'launch-status': {} };
  const window = { addEventListener() {} };
  for (const [, script] of html.matchAll(/<script>([^]*?)<\/script>/g)) {
    runInNewContext(script, { window, document: { documentElement: { dataset: {} }, getElementById: id => nodes[id] } });
  }
  assert.equal(nodes['launch-status'].hidden, false);
  assert.match(nodes['launch-status'].textContent, /Reload Window.*Exit/);
});

test('hidden overlay does no work and each reopen or ready sends a minimal snapshot', () => {
  const events = {}, sent = [];
  let scans = 0, serializations = 0;
  const ctx = {
    desktop: { emit: (_, data) => sent.push(data), listen: (name, fn) => { events[name] = fn; } },
    JSON: { stringify(data) { serializations++; return JSON.stringify(data); } },
    state: { member: { room: 'a' } }, lang: 'en', settings: {}, compareSpeakers: () => 0,
    members() { scans++; return [{ room: 'a', name: 'Sam', secret: true, gameIdentity: { name: 'Pilot', id: 2 } }]; },
    roomName: () => 'Home', canSeeCounts: () => true, $: () => ({ dataset: {} }), tr: () => '',
  };
  const render = runInNewContext(section('let pip;', "$('#overlay-toggle').onchange") +
    section("desktop.listen('desktop-overlay-ready'", "desktop.listen('desktop-overlay-mode'") + 'renderPip', ctx);
  const show = visible => events['desktop-overlay-state']({ payload: { visible } });
  render();
  events['desktop-overlay-ready']();
  assert.deepEqual([scans, serializations, sent.length], [0, 0, 0]);
  show(true);
  render();
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].members)), [{ name: 'Sam', gameIdentity: { name: 'Pilot' } }]);
  show(false);
  render();
  assert.deepEqual([scans, serializations, sent.length], [2, 2, 1]);
  show(true);
  events['desktop-overlay-ready']();
  assert.equal(sent.length, 3);
});

test('hidden panels and meters skip DOM work, preserve VAD and repaint together', () => {
  let visible, renders = 0, ticks = 0;
  const ctx = {
    document: { hidden: true, addEventListener: (_, fn) => { visible = fn; } },
    held: undefined, render: () => renders++, flushRender() {}, syncReads() {}, voice: {}, vadTick: () => ticks++,
  };
  runInNewContext(section('let deferredPanels', 'let renderFrame;') +
    section("document.addEventListener('visibilitychange'", '\n});') + '\n});\n' +
    section('voice.onMeter =', 'syncGate();'), ctx);
  for (const name of ['renderTree', 'renderRoster', 'renderMessages']) {
    const start = app.indexOf('function ' + name + '(');
    runInNewContext(app.slice(start, app.indexOf('\n}', start) + 2) + '\n' + name + '()', ctx);
  }
  ctx.voice.onMeter(1);
  assert.equal(ticks, 1);
  visible();
  assert.equal(renders, 0);
  ctx.document.hidden = false;
  visible();
  visible();
  assert.equal(renders, 1);
});

test('measure serializes stats requests and clears the guard after failure', async () => {
  let calls = 0, finish;
  const voice = Object.assign(Object.create(Voice.prototype), {
    sfu: { pc: { connectionState: 'connected', getStats() { calls++; return new Promise(resolve => { finish = resolve; }); } } },
  });
  const first = voice.measure();
  await voice.measure();
  assert.equal(calls, 1);
  finish(null);
  await first;
  voice.collectStats = () => { throw Error('stats'); };
  await assert.rejects(voice.measure(), /stats/);
  assert.equal(voice.measuring, false);
});

test('release suspends noise processing and playback cannot wake it until capture resumes', () => {
  let suspends = 0, resumes = 0;
  const noop = () => {};
  const voice = Object.assign(Object.create(Voice.prototype), {
    noiseContext: { async suspend() { suspends++; }, async resume() { resumes++; } },
    audioContext: { async resume() {} }, peers: new Map(), slotAudios: [],
    dropMicTest: noop, dropChain: noop, gateClosed: noop, route: noop, update: noop,
    mic: { stop: noop }, raw: { stop: noop }, chain: {},
  });
  voice.releaseMic();
  voice.resumeAudio();
  assert.deepEqual([suspends, resumes], [1, 0]);
  voice.micOpening = true;
  voice.resumeAudio();
  assert.equal(resumes, 1);
});

test('working splash removes startup handlers and handles rejected commands locally', async () => {
  const nodes = {}, listeners = new Map();
  const node = selector => nodes[selector] ??= { hidden: true };
  const oldHandler = () => {};
  const window = {
    onerror: oldHandler,
    addEventListener: (key, fn) => listeners.set(key, fn),
    removeEventListener(key, fn) { if (listeners.get(key) === fn) listeners.delete(key); },
    desktop: { view: 'splash', lang: 'en', host: 'example.org' },
    desktopTranslations: { en: { recovery: 'Retry' } },
    __TAURI__: {
      window: { getCurrentWindow: () => ({}) },
      event: { async listen() {}, async emit() {} },
      core: { async invoke() { throw Error('Unavailable'); } },
    },
  };
  const document = { documentElement: { dataset: {} }, getElementById: node, querySelector: node, querySelectorAll: () => [] };
  for (const [, script] of read('desktop/ui/index.html').matchAll(/<script>([^]*?)<\/script>/g)) {
    runInNewContext(script, { window, document });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(window.onerror, oldHandler);
  assert.equal(listeners.size, 0);
  assert.equal(nodes['launch-status'].hidden, true);
  assert.equal(nodes['#splash'].hidden, false);
  assert.equal(nodes['#status'].textContent, 'Retry');
  assert.equal(nodes['#actions'].hidden, false);
});

test('clipboard hints tolerate blocked reads and older URL implementations', async () => {
  const html = read('desktop/ui/index.html');
  const code = html.slice(html.indexOf('function parseUrl('), html.indexOf("window.addEventListener('focus', checkClipboard)"));
  const clip = { querySelector: () => ({}), setAttribute() {} };
  const clipboard = { async readText() { throw Error('Blocked'); } };
  class LegacyURL extends URL { static canParse = undefined; }
  const check = runInNewContext(code + 'checkClipboard', {
    clip, input: { value: '' }, navigator: { clipboard }, URL: LegacyURL, URLSearchParams, words: {},
  });
  await check();
  assert.equal(clip.hidden, true);
  clipboard.readText = async () => 'https://[';
  await check();
  assert.equal(clip.hidden, true);
  clipboard.readText = async () => 'https://example.org';
  await check();
  assert.equal(clip.hidden, false);
});
