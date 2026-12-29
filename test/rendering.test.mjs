import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as model from '../public/model.js';

const read = file => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const app = read('app.js');
const section = (start, end, source = app) => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
};

test('unread summaries reuse room scans and follow patches, reads, history and visibility cutoffs', () => {
  let now = 100;
  const item = { room: 'r', id: 'a', at: 10, author: 'other', mentions: ['me'] };
  const ctx = {
    state: { messages: [item], guild: { id: 'g' }, member: { id: 'me' } },
    older: new Map(), chatCleared: {}, historyExpanded: new Set(), chatWindow: 100, clockOffset: 0,
    rooms: () => [{ id: 'r' }], canEnter: member => member.role !== 'guest', Date: { now: () => now },
  };
  const { roomUnread, unreadLabel, unreadSummary, applyPatch } = runInNewContext(
    section('const messageOrder =', 'const pendingReads') + section('const mentionsMe =', '\n')
    + '\n' + section('function applyPatch(', '\n}') + '\n}\n({roomUnread, unreadLabel, unreadSummary, applyPatch})', ctx);
  const patch = (upsert, remove = []) => {
    ctx.state = applyPatch(ctx.state, { set: {}, lists: { messages: { upsert, remove } } });
  };
  function check(count, mention) {
    const result = unreadSummary();
    assert.deepEqual([result.count, result.mention], [count, mention]);
  }
  const first = roomUnread('r');
  now++;
  check(1, true);
  assert.equal(unreadLabel('r'), '1');
  assert.equal(roomUnread('r'), first);
  patch([{ ...item, mentions: [] }, { ...item, id: 'b', at: 20, everyone: true }]);
  check(2, true);
  patch([], ['b']);
  check(1, false);
  ctx.state.reads = { r: 10 };
  check(0, false);
  ctx.state = { ...ctx.state, reads: {}, messages: [item], guild: { id: 'next' } };
  check(1, true);
  ctx.state.member = { id: 'another' };
  check(1, false);
  ctx.state.member = { id: 'me', role: 'guest' };
  check(0, false);
  ctx.state.member = { id: 'me', role: 'member' };
  check(1, true);
  now = 110;
  check(0, false);
  ctx.historyExpanded.add('next:r');
  check(1, true);
  ctx.older.set('r', [{ ...item, at: 5, id: 'old' }]);
  check(2, true);
  ctx.historyExpanded.clear();
  ctx.chatCleared['next:r'] = 30;
  check(0, false);
  ctx.older.clear();
  ctx.state.messages = [];
  ctx.clockOffset = -10;
  delete ctx.chatCleared['next:r'];
  check(0, false);
});

test('member row management matches all non-DM menu branches', () => {
  const state = { members: [] };
  const room = { id: 'r' };
  const roomFor = id => id === room.id ? room : undefined;
  const { canManageMemberRow, menuItems } = runInNewContext(
    section('function canManageMemberRow(', 'function openMenu(') + '({canManageMemberRow, menuItems})',
    { ...model, state, tr: key => key, trh: key => key, rooms: () => [room], roomFor,
      roomOf: member => roomFor(member.room), groupDefs: () => state.groups || [], moveTarget: member => !member.temp });
  const actions = new Set();
  function compare(member) {
    const items = menuItems(member);
    for (const item of items) actions.add(item.action);
    assert.equal(canManageMemberRow(member), items.some(item => item.action !== 'dm'));
  }
  compare({ id: 'a' });
  for (const role of Object.keys(model.roles)) {
    state.member = { id: 'a', role, scope: 'r', groups: ['g'] };
    compare(state.member);
    for (const permission of [null, 'assignGroups', 'moveMembers', 'muteMembers', 'kickMembers']) {
      state.groups = permission ? [{ id: 'g', priority: 10, permissions: [permission] }] : [];
      for (const target of Object.keys(model.roles)) {
        for (const temp of [false, true]) {
          const member = { id: 'b', role: target, temp, scope: 'r', mutedIn: ['r'], muted: temp };
          compare(member);
          member.room = 'r';
          room.mode = 'free';
          compare(member);
          room.mode = 'queue';
          for (const list of [[], ['a', 'b', 'c']]) {
            room.queue = { list };
            compare(member);
          }
        }
      }
    }
  }
  state.member = { id: 'a', role: 'guest', temp: true };
  compare({ id: 'b', role: 'member' });
  state.members = null;
  compare({ id: 'b' });
  for (const action of ['dm', 'role', 'groups', 'mute', 'unmute', 'move', 'kick-room', 'kick-guild', 'ban',
    'reset-password', 'transfer-owner', 'q-add', 'q-up', 'q-down', 'q-remove']) assert.ok(actions.has(action), action);
});

test('hidden roster updates counters only and patches immediately on panel, tab and mobile changes', () => {
  let patches = 0;
  let shown = false;
  const panel = { getClientRects: () => shown ? [1] : [], visibility: 'visible' };
  const count = { dataset: {} };
  const nodes = { '#members': panel, '#member-count': count, '#roster-logs': { replaceChildren() {} } };
  const ctx = {
    $: key => nodes[key] || {}, state: {}, members: () => [{ online: true, name: 'a' }], canSeeTotal: () => true,
    setText: (node, value) => { node.text = value; }, tr: key => key, getComputedStyle: node => node,
    memberSearch: { value: 'missing' }, fullName: member => member.name, clearSearch: {}, roles: {},
    patchRows: node => { assert.equal(node, panel); patches++; },
    document: { querySelectorAll: key => key.startsWith('#members') ? [panel] : [] },
    rosterWide: {}, rosterDocked: { matches: true }, rosterOpen: {}, fitPaneWidths() {},
    paneApp: { classList: { toggle(key, hide) { if (key === 'no-roster') shown = !hide; } } },
    rosterFeed: {}, rosterLogRun: 0,
  };
  const { renderRoster, selectRosterTab, setRoster } = runInNewContext(
    section('let deferredPanels', 'let renderFrame;') + section('function renderRoster()', 'let rosterLogRun') + section('function selectRosterTab(', 'const rosterTabs')
    + section('function setRoster(', 'const restoreRoster') + '({renderRoster, selectRosterTab, setRoster})', ctx);
  renderRoster();
  assert.equal(count.text, '1/1');
  assert.equal(patches, 0);
  setRoster(true);
  assert.equal(patches, 1);
  panel.hidden = true;
  renderRoster();
  assert.equal(patches, 1);
  selectRosterTab({ dataset: { rosterTab: 'members' } });
  assert.equal(patches, 2);
  panel.visibility = 'hidden';
  renderRoster();
  assert.equal(patches, 2);
  const mobile = read('app/mobile.js');
  const setTab = runInNewContext(section('  function setTab(', '  tabbar.onclick', mobile) + 'setTab', {
    ctx: { renderRoster }, app: { dataset: { set tab(value) { panel.visibility = value === 'members' ? 'visible' : 'hidden'; } } },
    tabbar: { querySelectorAll: () => [] }, setConsole() {},
  });
  setTab('members');
  assert.equal(patches, 3);
  let resize;
  runInNewContext(section("  narrow.addEventListener('change'", '\n  place();', mobile), {
    narrow: { addEventListener(type, handler) { resize = handler; } },
    ctx: { renderRoster, renderVoice() {} }, place() {},
  });
  panel.visibility = 'hidden';
  resize();
  assert.equal(patches, 3);
  panel.visibility = 'visible';
  resize();
  assert.equal(patches, 4);
});

test('public portal renders the roster after boot and before the join prompt', async () => {
  const events = [];
  const dataset = { boot: 'loading' };
  const enterPortal = runInNewContext(section('async function enterPortal(', 'async function signedIn(') + 'enterPortal', {
    pageGuild: 'g', linkInvite: null, document: { documentElement: { dataset } }, tr: key => key,
    accept() { events.push('accept'); },
    finishBoot(kind) { delete dataset.boot; events.push(kind); },
    renderRoster() { if (!dataset.boot) events.push('roster'); },
    confirmBox() { events.push('prompt'); return false; },
  });
  await enterPortal({ account: { id: 'me' }, guild: { id: 'g', publicJoin: true }, member: null });
  assert.deepEqual(events, ['accept', 'ready', 'roster', 'prompt']);
});
