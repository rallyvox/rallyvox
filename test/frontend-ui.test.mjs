import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { en, zh, escapeHtml } from '../public/i18n.js';

const read = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const app = read('app.js');
const dialogs = read('app/dialogs.js');
const css = read('styles.css');
function section(start, end, source = app) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

function luminance(color) {
  const rgb = color.slice(1).match(/../g).map(hex => parseInt(hex, 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}
function contrast(a, b) {
  const [low, high] = [a, b].map(luminance).sort((x, y) => x - y);
  const ratio = (high + 0.05) / (low + 0.05);
  assert.ok(ratio >= 4.5, `${a} on ${b}: ${ratio}`);
  return ratio.toFixed(2);
}

test('AA contrast for primary buttons, guild faces and status tokens', t => {
  const foreground = runInNewContext(section('function onAccent(', '\ndocument.') + 'onAccent');
  const presets = section('const accents =', ';', dialogs).match(/#[a-f0-9]{6}/g);
  assert.equal(presets.length, 9);
  assert.match(css, /\.button\.primary \{[^}]*background: var\(--green\); color: var\(--on-accent/);
  assert.match(css, /\.gi-face \{[^}]*color: var\(--on-gc/);
  const pairs = presets.map(color => color + ' ' + contrast(foreground(color) === '#fff' ? '#ffffff' : '#000000', color));
  t.diagnostic(pairs.join(', '));
  for (let i = 0; i <= 255; i++) {
    const color = '#' + i.toString(16).padStart(2, '0').repeat(3);
    contrast(foreground(color) === '#fff' ? '#ffffff' : '#000000', color);
  }
  assert.match(section('.gi-voice {', '}', css), /background: var\(--speak\); color: var\(--panel\)/);
  const tokens = {};
  for (const theme of [':root {', "[data-theme='dark'] {"]) {
    for (const [, key, color] of section(theme, '}', css).matchAll(/--([\w-]+): (#[a-f0-9]{6});/g)) tokens[key] = color;
    for (const key of ['speak', 'shout', 'danger']) {
      const text = tokens[key] || tokens['danger-fill'];
      t.diagnostic([theme, key, ...['side', 'panel'].map(bg => contrast(text, tokens[bg]))].join(' '));
    }
    t.diagnostic('guild speaker icon ' + contrast(tokens.panel, tokens.speak));
    t.diagnostic('danger button ' + contrast('#ffffff', tokens['danger-fill']));
  }
});

test('destructive confirmation focuses Cancel, replaces pending dialogs and requires exact text', async () => {
  let focus;
  const button = name => ({ focus: () => { focus = name; }, classList: { toggle() {} } });
  const ok = button('ok');
  const field = { ...button('input'), removeAttribute() {} };
  const confirmDialog = {
    querySelector: selector => selector === 'input' ? field : button(selector),
    showModal() { assert.ok(!this.open); this.open = true; },
  };
  const confirm = runInNewContext(section('let pendingConfirm;', 'function bindForm') + 'confirmBox', {
    confirmDialog, $: id => id === '#confirm-ok' ? ok : {}, setText() {}, tr: key => key,
  });
  const first = confirm('Delete?', { danger: true });
  assert.equal(focus, '.dialog-actions .close');
  const next = confirm('Transfer?', { danger: true, confirmText: ' New   owner  ' });
  assert.equal(await first, false);
  assert.equal(focus, '.dialog-actions .close');
  assert.equal(field.hidden, false);
  assert.equal(ok.disabled, true);
  for (const [value, disabled] of [['New Owner', true], [' New   owner ', false], ['', true], ['New owner', false]]) {
    field.value = value;
    field.oninput();
    assert.equal(ok.disabled, disabled);
  }
  confirmDialog.open = false;
  confirmDialog.returnValue = 'ok';
  confirmDialog.onclose();
  assert.equal(await next, true);
  const normal = confirm('Join?');
  assert.equal(focus, 'ok');
  assert.equal(field.hidden, true);
  confirmDialog.open = false;
  confirmDialog.onclose();
  assert.equal(await normal, false);
});

test('corrupt storage and non-JSON proxy responses recover cleanly', async () => {
  for (const raw of ['{', 'null', '[]', '"x"']) {
    const stored = runInNewContext(section('function storedObject', 'let chatCleared') + 'storedObject', {
      localStorage: { getItem: () => raw },
    });
    assert.deepEqual(Object.keys(stored('echo-settings')), []);
    assert.deepEqual(Object.keys(stored('echo-chat-cleared')), []);
  }
  for (const type of ['text/html', 'application/json']) {
    const api = runInNewContext(section('async function api(', '\n}') + '\n}\napi', {
      guildHeader: () => ({}), tr: key => key,
      fetch: async () => new Response('<html>', { status: 502, headers: { 'Content-Type': type } }),
    });
    await assert.rejects(api('/'), { message: 'app.request.failed (502)', status: 502 });
  }
});

test('role tooltip escapes custom names exactly once', () => {
  const icon = runInNewContext(['const roleText =', 'const roleTitle =', 'const roleIcon =']
    .map(start => section(start, '\n')).join('\n') + '\nroleIcon', {
    esc: escapeHtml, state: { guild: { roleNames: { admin: 'A & B' } } }, roles: { admin: {} }, roleMark: () => '',
  });
  assert.match(icon({ role: 'admin' }), /title="A &amp; B" aria-label="A &amp; B"/);
});

test('hidden updates merge without timers and flush once on visibility changes', () => {
  const renders = [];
  const context = {
    document: { hidden: true },
    render: fields => renders.push([...fields]),
  };
  const { scheduleRender, flushRender } = runInNewContext('let renderFrame;\n' +
    section('const dirtyFields =', 'function render(dirty)') + '({ scheduleRender, flushRender })', context);
  scheduleRender({}, { rooms: [] });
  scheduleRender({}, { messages: [] });
  flushRender();
  assert.equal(renders.length, 0);
  scheduleRender({}, { members: [] });
  context.document.hidden = false;
  flushRender();
  assert.deepEqual(renders, [['rooms', 'messages', 'members']]);
  assert.match(app, /visibilitychange', \(\) => \{\s+if \(document.hidden\) return;[^]*?else flushRender\(\)/);
});

test('key capture rejects navigation keys, Escape cancels and regular keys work', () => {
  const notices = [], assigned = [];
  let handle;
  runInNewContext(section("window.addEventListener('keydown', event => {", '}, true);', dialogs) + '}, true);', {
    window: { addEventListener: (_, fn) => { handle = fn; } }, capturing: 'current',
    tr: key => key, notify: key => notices.push(key), assignKey: (_, code) => assigned.push(code), renderSettings() {},
  });
  for (const code of ['Tab', 'Space', 'Enter', 'F7', 'Escape', 'F8']) handle({ code, preventDefault() {}, stopImmediatePropagation() {} });
  assert.deepEqual(notices, Array(3).fill('app.key.reserved'));
  assert.deepEqual(assigned, ['F7']);
});

test('scale shortcuts clamp, reset and update the settings control', () => {
  const handlers = {}, settings = {}, control = {};
  const context = { held: null,
    window: { addEventListener: (type, fn) => { handlers[type] = fn; } },
    document: { documentElement: { style: { setProperty() {} } } }, $: () => control, settings, saveSettings() {},
  };
  runInNewContext(section('function setScale(', 'const volumeMax'), context);
  assert.equal(control.value, 100);
  const event = { ctrlKey: true, preventDefault() {} };
  for (let i = 0; i < 8; i++) handlers.keydown({ ...event, key: '+' });
  assert.equal(settings.interfaceScale, 150);
  handlers.keydown({ ...event, key: '0' });
  assert.equal(settings.interfaceScale, 100);
  const wheel = (deltaY, deltaMode = 0) => handlers.wheel({ ...event, deltaY, deltaMode });
  for (let i = 0; i < 9; i++) wheel(10);
  assert.equal(control.value, 100);
  wheel(-90);
  assert.equal(control.value, 100);
  wheel(-10);
  assert.equal(control.value, 110);
  context.held = { mode: 'current' };
  wheel(-120);
  assert.equal(control.value, 110);
  context.held = null;
  wheel(6, 1);
  assert.equal(control.value, 110);
  wheel(1, 1);
  assert.equal(control.value, 100);
  wheel(-1, 2);
  assert.equal(control.value, 110);
  handlers.keydown({ ...event, ctrlKey: false, metaKey: true, key: '0' });
  assert.equal(control.value, 100);
  handlers.keydown({ ...event, key: '-' });
  assert.equal(control.value, 90);
});

test('new UI strings have matching dictionary keys and interpolation', () => {
  for (const key of ['app.confirm.type', 'app.key.reserved', 'ui.interfaceScale']) {
    assert.ok(en[key] && zh[key]);
    assert.deepEqual(en[key].match(/\{\w+\}/g), zh[key].match(/\{\w+\}/g));
  }
});

test('chat selection keeps a live press and Enter joins the selected room', () => {
  let keydown, joined;
  const channels = { addEventListener: (_, fn) => { keydown = fn; } };
  const context = {
    $: selector => selector === '#channels' ? channels : { focus() {} },
    selected: 'voice', held: { mode: 'current' }, isMobile: () => false, render() {},
    selectRoom(id) { context.selected = id; }, enterRoom(id) { joined = id; },
    stopTalk() { assert.fail('chat selection stopped PTT'); },
  };
  runInNewContext(section("$('#channels').addEventListener('keydown'", '\n};') + '\n};', context);
  const target = { closest: selector => selector === '[data-room]' ? { dataset: { room: 'chat' } } : null };
  channels.onclick({ target, detail: 1 });
  assert.equal(context.selected, 'chat');
  keydown({ target, key: 'Enter', preventDefault() {} });
  assert.equal(joined, 'chat');
  assert.match(app, /class="sb-room"[^\n]+roomName\(self.room\)/);
});

test('touch message actions toggle, ignore controls and clear on outside taps', () => {
  let active, click;
  const row = { classList: { toggle: () => { active = active ? null : row; }, remove: () => { active = null; } } };
  const start = "document.addEventListener('click', event => {\n  if (!matchMedia('(hover: none)')";
  runInNewContext(section(start, '}, true);') + '}, true);', {
    document: { addEventListener: (_, fn) => { click = fn; }, querySelector: () => active },
    matchMedia: () => ({ matches: true }),
  });
  const tap = (message, interactive) => click({ target: { closest: selector => selector === '.message' ? message : interactive } });
  tap(row);
  assert.equal(active, row);
  tap(row, true);
  assert.equal(active, row);
  tap(row);
  assert.equal(active, null);
  tap(row);
  tap(null);
  assert.equal(active, null);
});

test('connection banner and voice controls recover together', () => {
  const banner = {};
  let offline;
  const context = { state: { account: {}, guilds: [{}] }, connected: false, streamSettled: false, waitingForSeat: false,
    $: id => id === '#reconnecting' ? banner : { classList: { toggle: (_, value) => { offline = value; } } },
  };
  const update = runInNewContext(section('function renderConnection()', 'function closeEvents') + 'renderConnection', context);
  update();
  assert.equal(banner.hidden, true);
  context.streamSettled = true;
  context.state.guilds = [];
  update();
  assert.equal(banner.hidden, true);
  context.state.guilds = [{}];
  context.waitingForSeat = true;
  update();
  assert.equal(banner.hidden, true);
  context.waitingForSeat = false;
  update();
  assert.equal(banner.hidden, false);
  assert.equal(offline, true);
  context.connected = true;
  update();
  assert.equal(banner.hidden, true);
  assert.equal(offline, false);
});

test('context menu roves, wraps and restores focus', () => {
  let keydown;
  const document = {};
  const button = () => ({ focus() { document.activeElement = this; }, matches: () => false });
  const buttons = [button(), button(), button()];
  const menu = { addEventListener: (_, fn) => { keydown = fn; }, querySelectorAll: () => buttons };
  const menuInvoker = { ...button(), isConnected: true };
  const replacement = button();
  const [close, restore] = runInNewContext(section('function focusMenuItem(', 'function renderDmMenu') +
    'focusMenuItem(buttons, 0); [closeMenu, () => { menuInvoker = saved; closeMenu(); }]', { document, menuInvoker, saved: menuInvoker, buttons, CSS: { escape: String }, $: selector => selector === 'button[data-room="room"]' ? replacement : menu });
  for (const [key, index] of [['ArrowUp', 2], ['ArrowDown', 0], ['End', 2], ['Home', 0]]) {
    keydown({ key, target: document.activeElement, currentTarget: menu, preventDefault() {} });
    assert.equal(document.activeElement, buttons[index]);
    assert.equal(buttons.filter(item => item.tabIndex === 0).length, 1);
  }
  close();
  assert.equal(document.activeElement, menuInvoker);
  menu.hidden = false;
  Object.assign(menuInvoker, { isConnected: false, localName: 'button', hasAttribute: key => key === 'data-room', getAttribute: () => 'room' });
  document.activeElement = buttons[0];
  restore();
  assert.equal(document.activeElement, replacement);
});

function stopsCurrentTalk(state, next, pendingJoin = null) {
  let stopped = false;
  const position = section('const voicePosition =', ';', read('voice.js'));
  const move = section('const previousMember = state.member?.id;', '  if (accountChanged)');
  runInNewContext(position + ';\n' + move, {
    state, next, selected: 'b', pendingJoin, held: { mode: 'current' },
    stopTalk() { stopped = true; }, selectRoom() { assert.fail('unnecessary selection'); },
  });
  return stopped;
}

test('a forced move stops current PTT even in the viewed room or during a pending join', () => {
  const state = { member: { id: 'me', room: 'a' } };
  const next = { member: { id: 'me', room: 'b' } };
  for (const pendingJoin of [null, 'other']) assert.ok(stopsCurrentTalk(state, next, pendingJoin));
});

const browsing = roomId => ({
  guild: { id: 'other' }, member: { id: 'me', room: null }, voice: { guildId: 'home', roomId },
});

test('returning to the voice guild keeps current PTT in the same room', () => {
  const home = { guild: { id: 'home' }, member: { id: 'me', room: 'b' } };
  assert.equal(stopsCurrentTalk(browsing('b'), home), false);
});

test('a voice move while browsing another guild stops current PTT', () => {
  assert.equal(stopsCurrentTalk(browsing('a'), browsing('b')), true);
});

test('hidden voice sync and overlay run before the scheduled page render', () => {
  const order = [];
  runInNewContext(section('  voice.sync(next);', '\n}') , {
    next: {}, previous: {}, incremental: true, document: { hidden: true }, enteredRoom: false,
    accountChanged: false, guildChanged: false, saveHub() {},
    voice: { sync: () => order.push('sync') }, renderPip: () => order.push('overlay'),
    scheduleRender: () => order.push('schedule'),
  });
  assert.deepEqual(order, ['sync', 'overlay', 'schedule']);
});

test('focus tooltips preserve visible names, existing labels and descriptions', () => {
  const events = {};
  const body = {};
  const tooltip = { id: 'tooltip', style: {}, parentElement: body };
  let timer;
  runInNewContext(section('const tipLabels =', 'function setTip') +
    section("const tooltip = $('#tooltip')", "window.addEventListener('mousedown', hideTooltip"), {
    $: () => tooltip, document: { body, addEventListener: (type, fn) => { events[type] = fn; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(fn, delay) { assert.equal(delay, 400); timer = fn; },
    clearTimeout() { timer = null; }, innerWidth: 500, innerHeight: 500,
  });
  for (const [textContent, existing, label] of [
    ['Delete', {}, undefined], ['', {}, 'More info'], ['', { 'aria-label': 'Settings' }, 'Settings'],
    ['', { 'aria-labelledby': 'name', 'aria-describedby': 'other' }, undefined],
  ]) {
    const attrs = { title: 'More info', ...existing };
    const target = {
      textContent, dataset: {}, isConnected: true, matches: () => false,
      closest: selector => selector === 'dialog' ? null : target, contains: () => false,
      hasAttribute: key => key in attrs, getAttribute: key => attrs[key] ?? null,
      setAttribute(key, value) { attrs[key] = value; }, removeAttribute(key) { delete attrs[key]; },
      getBoundingClientRect: () => ({ left: 0, width: 10, bottom: 10 }),
    };
    events.focusin({ target });
    assert.ok(!timer);
    assert.equal(attrs.title, 'More info');
    target.matches = selector => selector === ':focus-visible';
    events.focusin({ target });
    timer();
    assert.equal(attrs['aria-label'], label);
    assert.equal(attrs['aria-labelledby'], existing['aria-labelledby']);
    if (label !== 'More info') assert.equal(attrs['aria-describedby'], existing['aria-describedby'] ? 'other tooltip' : 'tooltip');
    events.focusout({ relatedTarget: null });
    assert.equal(attrs['aria-describedby'], existing['aria-describedby']);
    assert.equal(tooltip.hidden, true);
  }
});

test('mention badges, accent surfaces and tinted danger controls retain AA contrast', t => {
  const mobile = read('mobile.css');
  const rule = (selector, source = css) => section(selector + ' {', '}', source);
  for (const selector of ['.talk-button.active', '.chip.primary', '.unread-count', '.alert-banner']) {
    assert.match(rule(selector), /color: var\(--on-accent/);
  }
  for (const selector of ['.statusbar .tap-talk', '.tab-badge']) assert.match(rule(selector, mobile), /color: var\(--on-accent/);
  assert.match(rule('.admin-face'), /color: var\(--on-gc/);
  for (const badge of [rule('.unread-count.mention'), rule('.tab-badge.mention', mobile)]) {
    assert.match(badge, /background: var\(--danger-fill\); color: #fff;/);
  }
  const fill = css.match(/--danger-fill: (#[a-f0-9]{6})/)[1];
  t.diagnostic('dark mention badge ' + contrast('#ffffff', fill));
  const light = section(':root {', '}', css);
  for (const selector of ['.statusbar .panel-btn.hang { width: 40px', '.mode-tag.voice-blocked']) {
    const style = section(selector, '}', css);
    const alpha = Number(style.match(/var\(--danger\) (\d+)%/)[1]) / 100;
    assert.match(style, /color: var\(--danger\)/);
    for (const token of ['side', 'panel']) {
      const base = light.split('--' + token + ': #')[1].slice(0, 6).match(/../g);
      const mixed = fill.slice(1).match(/../g).map((byte, i) =>
        Math.round(parseInt(byte, 16) * alpha + parseInt(base[i], 16) * (1 - alpha)).toString(16).padStart(2, '0'));
      t.diagnostic(selector + ' on ' + token + ' ' + contrast(fill, '#' + mixed.join('')));
    }
  }
});

test('light chat links, received alerts and nested mention tags meet AA', t => {
  const tokens = Object.fromEntries([...section(':root {', '}', css).matchAll(/--([\w-]+): (#[a-f0-9]{6});/g)].map(([, key, value]) => [key, value]));
  function check(selector, surface) {
    const rule = section(selector + ' {', '}', css);
    const ink = tokens[rule.match(/\bcolor: var\(--([\w-]+)\)/)[1]];
    const tint = rule.match(/color-mix\(in srgb, var\(--green\) (\d+)%/);
    const base = tokens[surface];
    const weight = Number(tint?.[1] || 0) / 100;
    const background = '#' + [1, 3, 5].map(i => {
      const component = hex => parseInt(hex.slice(i, i + 2), 16);
      return Math.round(component(base) * (1 - weight) + component(tokens.green) * weight).toString(16).padStart(2, '0');
    }).join('');
    t.diagnostic(selector + ' on ' + surface + ' ' + contrast(ink, background));
  }
  check('.msg-link', 'main');
  check('.ac-stats .stat.ack', 'green-soft');
  check('.mention-tag', 'main');
  check('.mention-tag', 'green-soft');
  assert.match(section('.message.mention {', '}', css), /background: var\(--green-soft\)/);
  check('.mention-tag.me', 'green-soft');
});

test('custom accent ink meets AA on chat, stats and nested self mentions in both themes', () => {
  const mix = (a, b, weight) => '#' + [1, 3, 5].map(i => {
    const channel = hex => parseInt(hex.slice(i, i + 2), 16);
    return Math.round(channel(a) * weight + channel(b) * (1 - weight)).toString(16).padStart(2, '0');
  }).join('');
  for (const dark of [false, true]) {
    const selector = dark ? "[data-theme='dark']" : ':root';
    const rule = section(selector + '[style*="--accent"] {', '}', css);
    const [, weight, base] = rule.match(/--accent-ink: color-mix\(in srgb, var\(--accent\) (\d+)%, (#000|#fff)\)/);
    const tokens = section(selector + ' {', '}', css);
    const side = tokens.match(/--side: (#[a-f0-9]{6})/)[1];
    const main = tokens.match(/--main: (#[a-f0-9]{6})/)[1];
    for (const accent of ['#000000', '#ffffff', '#ffcc00', '#00ffff', '#26c589', '#8054ff', '#e7465a']) {
      const ink = mix(accent, base === '#000' ? '#000000' : '#ffffff', weight / 100);
      const soft = dark ? mix(accent, side, 0.18) : mix(accent, '#ffffff', 0.12);
      for (const bg of [main, soft, mix(accent, main, 0.14), mix(accent, soft, 0.18)]) contrast(ink, bg);
    }
  }
});

test('legacy shells keep a viewport height with and without the desktop update bar', () => {
  const launcher = read('../desktop/ui/index.html');
  for (const shell of [section('.app {', 'height: 100dvh;', css), section('body {', 'height: 100dvh;', launcher)]) {
    assert.match(shell, /height: 100vh;\s*$/);
  }
  assert.match(css, /--viewport-height: 100vh;[^@]*@supports \(height: 100dvh\)\s*\{\s*:root \{ --viewport-height: 100dvh;/);
  assert.match(css, /#desktop-update:not\(\[hidden\]\) ~ \.app \{ height: calc\(var\(--app-height, var\(--viewport-height\)\) - var\(--update-height\)\);/);
  assert.match(read('mobile.css'), /height: var\(--app-height, var\(--viewport-height\)\);/);
  const html = read('index.html');
  assert.match(html, /id="desktop-update"[^]*class="app"/);
});

test('desktop chat reserves message space and bounds crowded panels at short heights', () => {
  const desktop = css.slice(css.lastIndexOf('@media', css.indexOf('.main > .chat {')));
  assert.match(desktop, /@media \(min-width: 681px\)\s*\{\s*\.main > \.chat \{ flex: 1 0 auto;/);
  assert.match(desktop, /\.chat > \.messages \{ contain: size; min-height: 88px;/);
  assert.match(desktop, /:is\(\.stage, \.room-notice, \.alert-banner\) \{ flex-shrink: 1; overflow-y: auto;/);
  const [, compact, short] = desktop.split(/@media \(min-width: 681px\) and \(max-height: (?:899|640)px\)/);
  for (const selector of ['.room-notice', '.stage .queue-list', '.alert-banner.big', '.composer textarea[name=text]']) {
    const limit = rules => Number(section(selector + ' {', '}', rules).match(/max-height: (\d+)px/)[1]);
    assert.ok(limit(short) > 0 && limit(short) < limit(compact), selector);
  }
});

test('drawer changes preserve both visible and hidden docked roster preferences', () => {
  const rosterDocked = { matches: true };
  const rosterWide = { matches: true };
  const classes = new Set();
  const storage = new Map();
  let pressed;
  const { setRoster, restoreRoster } = runInNewContext(
    section('let dockedRosterShown', 'rosterWide.addEventListener') + '({ setRoster, restoreRoster })', {
      rosterDocked, rosterWide, rosterOpen: {}, fitPaneWidths() {}, renderRoster() {},
      paneApp: { classList: { toggle: (key, on) => on ? classes.add(key) : classes.delete(key) } },
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      document: { querySelectorAll: () => [{ setAttribute: (_, value) => { pressed = value; } }] },
    });
  function resize(width, shown) {
    rosterDocked.matches = width >= 816;
    rosterWide.matches = width >= 1081;
    restoreRoster();
    assert.equal(pressed, String(shown));
    assert.equal(classes.has('no-roster'), rosterDocked.matches && !shown);
    assert.equal(classes.has('show-roster'), false);
  }
  resize(1200, true);
  resize(760, false);
  resize(960, true);
  setRoster(false, true);
  resize(760, false);
  setRoster(true, true);
  assert.ok(classes.has('show-roster'));
  resize(960, false);
  resize(1200, true);
  setRoster(false, true);
  resize(760, false);
  resize(960, false);
  assert.equal(storage.get('echo-roster'), 'hidden');
});
