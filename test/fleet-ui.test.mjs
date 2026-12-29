import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { canHear, canSeeCounts, compareSpeakers, speakerRank } from '../public/model.js';
import { overlayCapacity, overlayHtml } from '../public/overlay-view.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const app = read('public/app.js');
const css = read('public/styles.css');
const mobile = read('public/mobile.css');
function section(start, end, source = app) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}
const noop = () => {};
const fleet = [
  { id: 'me', name: 'Idle', room: 'home', role: 'member' },
  { id: 'a', name: 'Alpha', room: 'home', talking: 'current' },
  { id: 'b', name: 'Bravo', room: 'home', talking: 'current' },
  { id: 'p', name: 'Priority', room: 'home', talking: 'current', priority: true },
  { id: 'c', name: 'Command', room: 'away', talking: 'all' },
  { id: 'd', name: 'Relay', room: 'away', talking: 'current' },
  { id: 'x', name: 'Other', room: 'away' },
];

test('OBS and local overlays promote commanders without mutating the original roster or disclosing restricted counts', () => {
  const shared = { members: fleet, groups: [] };
  const lookup = { publicById: new Map([['me', fleet[0]]]), shared };
  const guild = { countMinRole: 'ma' };
  const state = { member: fleet[0], guild };
  const ctx = {
    state, canSeeCounts, compareSpeakers, members: () => fleet, roomName: () => 'Home', lang: 'en', settings: { overlay: 'all' },
    presence: new Map([['me', { room: 'home', guildId: 'one' }]]),
    guildData: () => ({ settings: guild, roomById: new Map([['home', { id: 'home', name: 'Home' }]]) }),
    privacyView: () => shared, lookup,
  };
  const web = runInNewContext(section('function overlayData()', 'let desktopOverlay') + 'overlayData()', ctx);
  const obs = runInNewContext(section('function overlayState(', 'const dayKey', read('server/core.mjs')) + "overlayState('me', lookup)", ctx);
  for (const data of [web, obs]) {
    assert.equal(data.members.map(m => m.name).join(), 'Priority,Command,Relay,Alpha,Bravo,Idle');
    assert.equal(data.showCounts, false);
    const small = overlayHtml(data, 'en', 3);
    assert.match(small, /Priority.*Command.*ov-more">…/s);
    assert.doesNotMatch(small, /Idle|Other|\+4/);
    assert.match(overlayHtml({ ...data, showCounts: true }, 'en', 1), /\+5 more.*Priority/s);
    const visible = overlayHtml({ ...data, showCounts: true }, 'en', 3);
    assert.match(visible, /\+4 more/);
    assert.match(overlayHtml({ ...data, mode: 'speaking', showCounts: true }, 'en', 3), /\+3 more/);
  }
  assert.equal(fleet[0].name, 'Idle');
  assert.ok(overlayCapacity(300, 1, 13) > overlayCapacity(300, 1.5, 13));
  assert.ok(overlayCapacity(300, 1, 13) > overlayCapacity(300, 1, 20));
});

test('speaker strip holds stopped speakers for 600 ms, keeps commanders first and reports ducking', () => {
  const people = fleet.map(member => ({ ...member }));
  people[0].listening = ['away'];
  people.push({ id: 'outside', name: 'Outbound', room: 'home', priority: true, talking: 'other' });
  const nodes = { '#speaking-strip': { clientWidth: 700 }, '#speaking-list': { clientWidth: 260 }, '#ducking-indicator': {} };
  const ctx = {
    compareSpeakers, speakerRank, $: id => nodes[id], voicePosition: () => 'one:home', isMobile: () => false,
    away: () => false, members: () => people, state: { member: people[0], guild: {} }, voice: { ducked: true },
    canSeeCounts, canHear, rooms: () => [], performance: { now: () => 0 },
    setTimeout: noop, clearTimeout: noop, esc: String, fullName: m => m.name, tr: String, setText: noop,
    setHtml: (node, html) => { node.html = html; },
  };
  const code = section('const speakerMemory =', "$('#ducking-indicator').onclick");
  const { renderSpeakers, recentSpeakers } = runInNewContext(code + '({renderSpeakers, recentSpeakers})', ctx);
  renderSpeakers();
  assert.match(nodes['#speaking-list'].html, /commander.*Priority.*Command.*\+3/s);
  assert.equal(nodes['#ducking-indicator'].hidden, false);
  nodes['#speaking-list'].clientWidth = 1200;
  people[0].talking = 'other';
  renderSpeakers();
  assert.doesNotMatch(nodes['#speaking-list'].html, /Outbound/);
  assert.match(nodes['#speaking-list'].html, /Idle/);
  people[3].talking = null;
  const hasPriority = now => recentSpeakers(people, now).some(entry => entry.member.id === 'p');
  assert.ok(hasPriority(100));
  assert.ok(hasPriority(699));
  assert.equal(hasPriority(700), false);
  ctx.voice.ducked = false;
  renderSpeakers();
  assert.equal(nodes['#ducking-indicator'].hidden, true);
  assert.match(css, /#speaking-strip \{\s*height: 38px; flex: none/);
});

test('blocked and degraded connections keep one trigger and copy only sanitized measurements', () => {
  const secret = '192.0.2.33?key=private';
  let copied;
  const info = { connected: 1, total: 1, loss: 0.05, rtt: 50, jitter: 12, inKbps: 18, outKbps: 21, candidate: secret };
  const ctx = {
    voice: { voiceBlocked: false, raw: { label: secret }, connectionSummary: () => info },
    state: { member: { name: secret }, sfu: true }, connected: true, tr: String, netPop: {}, navigator: {},
    guestCanTalk: () => true, canSpeakIn: () => true, isMutedIn: () => false, away: () => false,
    roomOf: () => ({}), rooms: () => [], copyText: text => { copied = text; },
  };
  const status = runInNewContext(section('function connectionStatus(', 'function renderNet()') + 'connectionStatus', ctx);
  assert.equal(status(info), 'app.net.degraded');
  info.loss = 0;
  assert.equal(status(info), 'app.net.connected');
  info.stalled = true;
  assert.equal(status(info), 'app.net.degraded');
  info.stalled = false;
  info.protocol = 'tcp';
  ctx.netPop.onclick({ target: { closest: () => ({ dataset: { net: 'copy' } }) } });
  assert.match(copied, /app.voice.direct \(TCP\)/);
  info.protocol = secret;
  info.connected = 0;
  assert.equal(status(info), 'app.net.connecting');
  ctx.voice.voiceBlocked = true;
  assert.equal(status(info), 'app.voice.stateBlocked');
  ctx.connected = false;
  assert.equal(status(info), 'app.status.reconnecting');
  ctx.netPop.onclick({ target: { closest: () => ({ dataset: { net: 'copy' } }) } });
  assert.match(copied, /50 ms/);
  assert.doesNotMatch(copied, /192\.0|key=|private/);
  const controls = section('const network =', '  renderNet();');
  assert.match(controls, /data-action="voice-net"/);
  assert.match(controls, /key: 'network'/);
  assert.doesNotMatch(controls, /closeNet|blockedTag/);
  assert.match(controls, /key: 'state', html: badge/);
  assert.doesNotMatch(section('const roomLabel =', 'const network ='), /\$\{badge\}/);
  assert.match(mobile, /\.voice-state \{ grid-area: badge/);
});

test('queue stages cap joined rooms and the console keeps stable grid and button markup across speech transitions', () => {
  assert.match(mobile, /\.stage:has\(\.queue-panel\) \{[^}]*max-height: min\(34dvh, 256px\)/);
  assert.match(mobile, /\.queue-list \{[^}]*overflow-y: auto/);
  assert.match(mobile, /\.queue-list li.head \{ position: sticky/);
  assert.match(mobile, /\.ab-close \{[^}]*width: var\(--touch\); height: var\(--touch\)/);
  assert.match(mobile, /\.titlebar button \{ min-width: var\(--touch\); min-height: var\(--touch\)/);
  assert.match(mobile, /\.room-join \{ opacity: 1; \}/);
  const source = section('const consoleBox =', 'ctx.patchRows(consoleBox, rows);', read('public/app/mobile.js'));
  const grid = { scrollTop: 520 };
  const people = Array.from({ length: 300 }, (_, id) => ({ id: String(id), name: 'Pilot ' + id, room: 'home' }));
  const draw = () => runInNewContext(source + 'rows[0]', {
    $: () => grid, open: true, inVoice: true, members: () => people, room: { id: 'home' }, modeSwitch: noop,
    ctx: { mutedMark: noop, voiceStateMark: noop, renderQueue: noop }, esc: String, nameHtml: noop,
    fullName: m => m.name, avatar: m => '<span>' + m.talking + '</span>',
  });
  const a = draw();
  people[140].talking = 'current';
  const b = draw();
  assert.equal(a.key, b.key);
  assert.equal(a.html, b.html);
  assert.equal(a.children[140].html, b.children[140].html);
  assert.equal(a.children[140].key, b.children[140].key);
  assert.notEqual(a.children[140].children[0].html, b.children[140].children[0].html);
});

test('arrow navigation roves between visible channels and expands and collapses parents', () => {
  const links = ['root', 'child', 'next'].map(room => ({ dataset: { room } }));
  const tree = { querySelectorAll: () => links };
  let focused, open = true;
  const ctx = { $: () => tree, selected: 'root', roomFor: id => ({ parent: id === 'child' ? 'root' : null }), toggleBranch: () => { open = !open; } };
  const { syncTreeFocus, navigateTree } = runInNewContext(section('let treeFocus;', 'function renderTree()') +
    section('function navigateTree(', "$('#channels').addEventListener('keydown'") + '({syncTreeFocus, navigateTree})', ctx);
  for (const link of links) {
    link.focus = () => { focused = link; syncTreeFocus(link.dataset.room); };
    link.getAttribute = () => link === links[0] ? String(open) : null;
  }
  const key = key => navigateTree({ key, target: { closest: () => focused }, currentTarget: tree, preventDefault: noop });
  links[0].focus();
  key('ArrowRight');
  assert.deepEqual(links.map(l => l.tabIndex), [-1, 0, -1]);
  key('ArrowDown');
  assert.equal(focused, links[2]);
  key('ArrowUp');
  key('ArrowLeft');
  assert.equal(focused, links[0]);
  key('ArrowLeft');
  assert.equal(open, false);
  key('ArrowRight');
  assert.equal(open, true);
  assert.match(app, /collapsible \? .aria-expanded=/);
  assert.match(app, /canEdit \? .* : .<button class="\$\{cls\}"/);
});

test('Escape dismisses one layer per key and respects native modal cancellation', () => {
  const closed = [];
  let modal = true;
  const picker = {}, menu = {}, profile = {}, netPop = {}, memberSearch = { value: 'pilot' };
  const close = (node, name) => () => { node.hidden = true; closed.push(name); };
  const ctx = {
    $: key => ({ 'dialog:modal': modal, '#chat-form .mention-picker': picker, '#context-menu': menu, '#profile-card': profile })[key],
    document: { activeElement: 'dm-input' },
    dmDialog: { open: true, contains: el => el === 'dm-input', close() { this.open = false; closed.push('dm'); } },
    ctx: { closeMentions: close(picker, 'picker'), closeProfile: close(profile, 'profile') },
    closeMenu: close(menu, 'menu'), netPop, closeNet: close(netPop, 'net'), memberSearch,
    clearSearch: { click() { memberSearch.value = ''; closed.push('search'); } },
    selectedMembers: new Set(['one']), clearBulk: () => closed.push('bulk'), render: noop,
  };
  const dismiss = runInNewContext(section('function dismissLayer(', "document.addEventListener('keydown', dismissLayer)") + 'dismissLayer', ctx);
  const escape = () => dismiss({ key: 'Escape', preventDefault: noop, stopPropagation: noop, target: { closest: noop } });
  escape();
  assert.equal(closed.length, 0);
  modal = false;
  for (const name of ['picker', 'menu', 'profile', 'net', 'dm', 'search', 'bulk']) {
    const before = closed.length;
    escape();
    assert.equal(closed.length, before + 1);
    assert.equal(closed.at(-1), name);
    if (name === 'dm') {
      ctx.dmDialog.open = true;
      ctx.document.activeElement = 'search';
    }
  }
  assert.equal(ctx.dmDialog.open, true);
});

test('queue replacements retain the scroll offset within each room in both mobile views', () => {
  const rowHtml = new WeakMap();
  const container = { children: [], insertBefore(node) { this.children = [node]; } };
  const rowTemplate = {
    set innerHTML(html) {
      const list = { scrollTop: 0 };
      this.content = { firstElementChild: {
        dataset: {}, nextElementSibling: null, contains: () => false, remove: noop,
        querySelector: selector => selector === '.queue-list' ? list : null,
        replaceWith: node => { container.children = [node]; },
      } };
    },
  };
  const patch = runInNewContext(section('function patchRows(', 'function renderBulk()') + 'patchRows',
    { rowTemplate, rowHtml, document: {}, tipTarget: null });
  for (const source of [app, read('public/app/mobile.js')]) {
    const row = source.match(/\{ key: 'queue:'[^}]+\}/)[0];
    const draw = (id, queue) => {
      patch(container, [runInNewContext('(' + row + ')', { room: { id }, selectedRoom: { id }, queue })]);
      return container.children[0].querySelector('.queue-list');
    };
    draw('home', 'initial').scrollTop = 320;
    assert.equal(draw('home', 'updated').scrollTop, 320);
    assert.equal(draw('other', 'different').scrollTop, 0);
  }
});

test('network hints distinguish incoming silence and respect active compatibility mode', () => {
  const voice = { iceFailures: 0 };
  const hint = runInNewContext(section('function networkHint(', 'function diagnosticRows(') + 'networkHint', { connected: true, voice });
  const incoming = { connected: 1, stalled: true, receiveOnlyStall: true };
  const outgoing = { connected: 1, stalled: true, receiveOnlyStall: false };
  assert.equal(hint(incoming), 'app.net.receiveHint');
  assert.equal(hint(outgoing), 'app.net.udpHint');
  voice.networkCompatibility = true;
  assert.equal(hint(incoming), 'app.net.receiveHint');
  assert.equal(hint(outgoing), 'app.net.compatHint');
  voice.iceFailures = 2;
  assert.equal(hint(null), 'app.net.compatHint');
  voice.compatUnavailable = true;
  assert.equal(hint(null), '');
});
