// 共享规则单测(public/model.js,前后端共用的纯函数):马甲层级与管理权限、3 层频道树、自定义身份组防越权、
// 频道进入 / 可见 / 看人数三规则、语音听觉、频道录音与系统消息
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as model from '../public/model.js';

const {
  assignable, canChangeRole, canModerate, canMoveTo, canKickGuild, canPlaceRoom, holdsReception, underHidden, nameTaken, scopeFits,
  hasPerm, canOutrank, canAssignGroup, badgeGroupOf, canEnter, canSeeRoom, canPeekRoom, canHear, canRecordVoice, canDeleteMessage,
} = model;

// 频道树:大厅 / 指挥部(CA 起)/ 分队 → A 队、B 队 → A 队下的侦察(第 3 层);VP 级密室 → 密室下的二级;按组隐藏的暗哨;MA 级密室;
// 「看得见进不去」的公告厅(可见规则 member、进入 ma)
const rooms = [
  { id: 'lobby', name: 'Lobby' },
  { id: 'command', name: 'Command', minRole: 'ca' },
  { id: 'teams', name: 'Teams' },
  { id: 'team-a', name: 'Team A', parent: 'teams' },
  { id: 'team-b', name: 'Team B', parent: 'teams' },
  { id: 'scout', name: 'Scout', parent: 'team-a' },
  { id: 'vault', name: 'Vault', minRole: 'vp', hidden: true },
  { id: 'vault-sub', name: 'Vault Sub', parent: 'vault' },
  { id: 'post', name: 'Post', allowedGroups: ['spy'], hidden: true },
  { id: 'ma-room', name: 'MA Room', minRole: 'ma', hidden: true },
  { id: 'hall', name: 'Hall', minRole: 'ma', seeMinRole: 'member', hidden: true },
];
const room = id => rooms.find(item => item.id === id);
const guild = { reception: 'lobby' };
let seq = 0;
const who = (role, extra = {}) => ({ id: `u${++seq}`, role, groups: [], ...extra });

test('频道直达链接保留目标社区、对外端口与可选邀请码', () => {
  const origin = 'https://voice.example.org:8443';
  assert.equal(model.channelLink(origin, 'a', 'alpha', 'example.org', 1001), 'https://alpha.example.org:8443/#c=1001');
  assert.equal(model.channelLink(origin, 'a', 'alpha', '', 1001), `${origin}/g/alpha#c=1001`);
  assert.equal(model.channelLink(origin, 'a', '', 'example.org', 1001), `${origin}/?guild=a#c=1001`);
  assert.equal(model.channelLink(origin, 'b', '', '', 1001, 'code+1'), `${origin}/?guild=b#invite=code%2B1&c=1001`);
});

describe('马甲层级与管理权限', () => {
  test('assignable:OW 可发 OW 以外全部身份;VP / MA 只发 CA 及以下;CA 只发 CA2 及以下;CA2 与普通成员不能发;对同级或上级一律不行', () => {
    assert.deepEqual(assignable('owner', 'member'), ['vp', 'ma', 'ca', 'ca2', 'member', 'vip', 'guest']);
    assert.deepEqual(assignable('owner', 'owner'), []);
    for (const actor of ['vp', 'ma']) assert.deepEqual(assignable(actor, 'member'), ['ca', 'ca2', 'member', 'vip', 'guest'], actor);
    assert.deepEqual(assignable('vp', 'vp'), []);
    assert.deepEqual(assignable('ma', 'vp'), []);
    assert.deepEqual(assignable('ca', 'member'), ['ca2', 'member', 'vip', 'guest']);
    assert.deepEqual(assignable('ca', 'ca'), []);
    assert.deepEqual(assignable('ca2', 'guest'), []);
    assert.deepEqual(assignable('member', 'guest'), []);
  });

  test('canChangeRole:全局管理不看频道;CA 改普通成员看对方所在频道,改 CA2 看对方管辖频道', () => {
    const ca = who('ca', { scope: 'teams' });
    assert.equal(canChangeRole(who('ma'), who('member'), room('lobby'), null, rooms), true);
    assert.equal(canChangeRole(ca, who('member'), room('team-a'), null, rooms), true);
    assert.equal(canChangeRole(ca, who('member'), room('scout'), null, rooms), true, 'CA 管辖穿透到第 3 层');
    assert.equal(canChangeRole(ca, who('member'), room('lobby'), null, rooms), false);
    assert.equal(canChangeRole(ca, who('ca2', { scope: 'team-b' }), room('lobby'), room('team-b'), rooms), true);
    assert.equal(canChangeRole(ca, who('ca2', { scope: 'x' }), room('team-a'), room('command'), rooms), false);
    assert.equal(canChangeRole(who('ca2', { scope: 'team-a' }), who('member'), room('team-a'), null, rooms), false);
  });

  test('canModerate:须权力高于对方;全局管理或管辖对方所在频道,或持对应能力(mute 看禁言、move / kick-room 看移动)', () => {
    const ca = who('ca', { scope: 'teams' });
    assert.equal(canModerate(ca, who('member'), room('team-a'), [], 'mute', rooms), true);
    assert.equal(canModerate(ca, who('member'), room('lobby'), [], 'mute', rooms), false);
    assert.equal(canModerate(who('ma'), who('member'), room('lobby'), [], 'kick-room', rooms), true);
    assert.equal(canModerate(who('ma'), who('ma'), room('lobby'), [], 'mute', rooms), false, 'MA 之间互不能管');
    assert.equal(canModerate(who('member'), who('owner'), room('lobby'), [], 'mute', rooms), false);
    const groups = [{ id: 'mute', priority: 10, permissions: ['muteMembers'] }];
    const muter = who('member', { groups: ['mute'] });
    assert.equal(canModerate(muter, who('member'), room('lobby'), groups, 'mute', rooms), true);
    assert.equal(canModerate(muter, who('member'), room('lobby'), groups, 'move', rooms), false, '没有移动能力');
    assert.equal(canModerate(muter, who('member'), room('lobby'), groups, undefined, rooms), true, '不传 action 时任一能力即可');
    assert.equal(canModerate(muter, who('member', { groups: ['mute'] }), room('lobby'), groups, 'mute', rooms), false, '同权重不可互管');
    assert.equal(canModerate(muter, who('ca', { scope: 'teams' }), room('lobby'), groups, 'mute', rooms), false, '基础身份低者永远管不了高者');
  });

  test('canMoveTo:自己管理的频道,或对方本来进得去的频道;临时访客只能在绑定频道', () => {
    const ca = who('ca', { scope: 'teams' });
    const member = who('member');
    assert.equal(canMoveTo(ca, member, room('team-b'), guild, rooms), true);
    assert.equal(canMoveTo(ca, member, room('lobby'), guild, rooms), true, '公开频道对方进得去');
    assert.equal(canMoveTo(ca, member, room('command'), guild, rooms), false, '对方进不去、自己也不管');
    assert.equal(canMoveTo(who('owner'), member, room('command'), guild, rooms), true);
    const temp = who('guest', { temp: { roomId: 'team-a' } });
    assert.equal(canMoveTo(who('owner'), temp, room('team-a'), guild, rooms), true);
    assert.equal(canMoveTo(who('owner'), temp, room('lobby'), guild, rooms), false);
  });

  test('canKickGuild:MA 及以上或持「移出与拉黑」能力,且权力高于对方', () => {
    const groups = [{ id: 'kick', priority: 5, permissions: ['kickMembers'] }];
    assert.equal(canKickGuild(who('ma'), who('vip'), groups), true);
    assert.equal(canKickGuild(who('vp'), who('ma'), groups), true);
    assert.equal(canKickGuild(who('ma'), who('vp'), groups), false);
    assert.equal(canKickGuild(who('ca', { scope: 'teams' }), who('member'), groups), false, 'CA 没有拉黑能力');
    assert.equal(canKickGuild(who('member', { groups: ['kick'] }), who('member'), groups), true);
    assert.equal(canKickGuild(who('member', { groups: ['kick'] }), who('member', { groups: ['kick'] }), groups), false);
  });
});

describe('3 层频道树', () => {
  test('canPlaceRoom:不能挪到自己或子孙下面(防成环),挪完整棵子树不超过 3 层', () => {
    assert.equal(canPlaceRoom(room('teams'), room('teams'), rooms), false);
    assert.equal(canPlaceRoom(room('teams'), room('team-a'), rooms), false, '挪进自己的子孙');
    assert.equal(canPlaceRoom(room('teams'), room('lobby'), rooms), false, '带两层子的顶级往下挪会成 4 层');
    assert.equal(canPlaceRoom(room('team-a'), room('team-b'), rooms), false, '带子的二级挪到二级下');
    assert.equal(canPlaceRoom(room('scout'), null, rooms), true, '三级挪成顶级');
    assert.equal(canPlaceRoom(room('lobby'), room('team-a'), rooms), true, '叶子挪成第 3 层');
    assert.equal(canPlaceRoom(room('lobby'), room('scout'), rooms), false, '挪到第 3 层下面');
  });

  test('holdsReception / underHidden:接待频道及其祖先不可删不可藏;隐藏状态向下继承', () => {
    assert.equal(holdsReception(room('lobby'), room('lobby'), rooms), true);
    assert.equal(holdsReception(room('teams'), room('lobby'), rooms), false);
    for (const id of ['scout', 'team-a', 'teams']) assert.equal(holdsReception(room(id), room('scout'), rooms), true, id);
    assert.equal(holdsReception(room('team-b'), room('scout'), rooms), false);
    assert.equal(underHidden(room('vault-sub'), rooms), true);
    assert.equal(underHidden(room('vault'), rooms), true);
    assert.equal(underHidden(room('scout'), rooms), false);
  });

  test('nameTaken:同一上级下不分大小写不能重名(顶级之间也算同级),不同上级允许,改名不撞自己', () => {
    assert.equal(nameTaken(rooms, null, 'LOBBY'), true);
    assert.equal(nameTaken(rooms, 'teams', 'team a'), true);
    assert.equal(nameTaken(rooms, 'team-b', 'Scout'), false);
    assert.equal(nameTaken(rooms, 'team-a', 'scout', 'scout'), false);
  });

  test('scopeFits:CA 只绑顶级频道,CA2 只绑二级频道', () => {
    assert.equal(scopeFits('ca', room('teams'), rooms), true);
    assert.equal(scopeFits('ca', room('team-a'), rooms), false);
    assert.equal(scopeFits('ca2', room('team-a'), rooms), true);
    assert.equal(scopeFits('ca2', room('scout'), rooms), false);
    assert.equal(scopeFits('ca', undefined, rooms), false);
  });
});

describe('自定义身份组与防越权', () => {
  const groups = [
    { id: 'hr', priority: 50, permissions: ['assignGroups', 'muteMembers'], showBadge: true },
    { id: 'low', priority: 10, permissions: ['muteMembers'], showBadge: true },
    { id: 'power', priority: 10, permissions: ['kickMembers'] },
    { id: 'peer', priority: 50, permissions: [] },
    { id: 'tag', priority: 10, showBadge: true },
    { id: 'spy', priority: 0 },
  ];

  test('hasPerm:OW / VP / MA 全有;其余看所属组;游客与临时访客持组也一项没有', () => {
    for (const role of ['owner', 'vp', 'ma']) assert.equal(hasPerm(who(role), 'record', groups), true, role);
    assert.equal(hasPerm(who('ca', { scope: 'teams' }), 'kickMembers', groups), false);
    assert.equal(hasPerm(who('member', { groups: ['power'] }), 'kickMembers', groups), true);
    assert.equal(hasPerm(who('member', { groups: ['power'] }), 'kickMembers'), false, '不传组定义时没有能力');
    assert.equal(hasPerm(who('guest', { groups: ['power'] }), 'kickMembers', groups), false);
    assert.equal(hasPerm(who('member', { groups: ['power'], temp: { roomId: 'lobby' } }), 'kickMembers', groups), false);
  });

  test('canOutrank:基础身份高者胜;同身份的 OW / VP / MA 互不能管,其余比最高组权重(严格大于);不能管自己', () => {
    assert.equal(canOutrank(who('vp'), who('ma'), groups), true);
    assert.equal(canOutrank(who('member', { groups: ['hr'] }), who('ca', { scope: 'teams' }), groups), false);
    assert.equal(canOutrank(who('vp'), who('vp'), groups), false);
    assert.equal(canOutrank(who('member', { groups: ['hr'] }), who('member', { groups: ['low'] }), groups), true);
    assert.equal(canOutrank(who('member', { groups: ['hr'] }), who('member', { groups: ['peer'] }), groups), false);
    const self = who('owner');
    assert.equal(canOutrank(self, self, groups), false);
  });

  test('canAssignGroup:OW 任意;VP 普通组 + 自己持有的密室组;MA 只动普通组;持分配能力者只动非私密、权重更低且能力是自己子集的组', () => {
    // 被隐藏频道规则引用的 spy 组是密室组
    assert.equal(canAssignGroup(who('owner'), 'spy', rooms, groups), true);
    assert.equal(canAssignGroup(who('vp'), 'spy', rooms, groups), false);
    assert.equal(canAssignGroup(who('vp', { groups: ['spy'] }), 'spy', rooms, groups), true);
    assert.equal(canAssignGroup(who('ma'), 'spy', rooms, groups), false);
    assert.equal(canAssignGroup(who('ma'), 'power', rooms, groups), true);
    const hr = who('member', { groups: ['hr'] });
    assert.equal(canAssignGroup(hr, 'low', rooms, groups), true);
    assert.equal(canAssignGroup(hr, 'peer', rooms, groups), false, '权重不低于自己,防自提权');
    assert.equal(canAssignGroup(hr, 'power', rooms, groups), false, '含自己没有的能力');
    assert.equal(canAssignGroup(hr, 'spy', rooms, groups), false, '密室组');
    assert.equal(canAssignGroup(who('member', { groups: ['low'] }), 'tag', rooms, groups), false, '没有分配能力');
  });

  test('badgeGroupOf:开了徽章、权重最高的 1 个组(同权重取定义靠前的);游客没有徽章', () => {
    assert.equal(badgeGroupOf(who('member', { groups: ['low', 'hr'] }), groups).id, 'hr');
    assert.equal(badgeGroupOf(who('member', { groups: ['tag', 'low'] }), groups).id, 'low');
    assert.equal(badgeGroupOf(who('member', { groups: ['power', 'spy'] }), groups), null);
    assert.equal(badgeGroupOf(who('guest', { groups: ['hr'] }), groups), null);
  });
});

describe('频道进入 / 可见 / 看人数三规则', () => {
  test('canSeeRoom:VP 级密室严格按身份(MA 也看不到);上级看不到下级也看不到;按组隐藏只有 OW 兜底;可见规则与进入规则互相独立', () => {
    const see = (member, id) => canSeeRoom(member, room(id), guild, rooms);
    assert.deepEqual(['owner', 'vp', 'ma', 'member'].map(role => see(who(role), 'vault')), [true, true, false, false]);
    assert.equal(see(who('member'), 'vault-sub'), false);
    assert.equal(see(who('vp'), 'vault-sub'), true);
    assert.equal(see(who('owner'), 'post'), true);
    assert.equal(see(who('vp'), 'post'), false, 'VP 不持组也看不到按组隐藏的频道');
    assert.equal(see(who('member', { groups: ['spy'] }), 'post'), true);
    assert.equal(see(who('ma'), 'ma-room'), true);
    assert.equal(see(who('ca', { scope: 'teams' }), 'ma-room'), false);
    assert.equal(see(who('member'), 'hall'), true, '可见规则放行会员');
    assert.equal(see(who('guest'), 'hall'), false);
    assert.equal(see(who('member'), 'lobby'), true);
  });

  test('canEnter:看得到且满足进入规则;管理者不受最低身份限制;只许游客进接待频道;临时访客只进绑定频道', () => {
    const enter = (member, id, g = guild) => canEnter(member, room(id), g, rooms);
    assert.equal(enter(who('member'), 'command'), false);
    assert.equal(enter(who('ca', { scope: 'command' }), 'command'), true);
    assert.equal(enter(who('member'), 'hall'), false, '看得见进不去');
    assert.equal(enter(who('ma'), 'hall'), true);
    assert.equal(enter(who('member', { groups: ['spy'] }), 'post'), true);
    const strict = { ...guild, guestsReceptionOnly: true };
    assert.equal(enter(who('guest'), 'teams', strict), false);
    assert.equal(enter(who('guest'), 'lobby', strict), true);
    assert.equal(enter(who('guest'), 'teams'), true);
    const temp = who('guest', { temp: { roomId: 'team-a' } });
    assert.equal(enter(temp, 'team-a'), true);
    assert.equal(enter(temp, 'lobby'), false);
    assert.equal(canSeeRoom(temp, room('teams'), guild, rooms), false, '临时访客连上级频道也看不到');
  });

  test('canPeekRoom:自己所在频道总看得到;频道看人数规则优先;社区 peekMinRole 为 owner / vp 时 MA 不走管辖后门', () => {
    const peek = (member, id, g) => canPeekRoom(member, room(id), g, rooms);
    const byMa = { ...guild, peekMinRole: 'ma' };
    assert.equal(peek(who('member', { room: 'lobby' }), 'lobby', byMa), true);
    assert.equal(peek(who('member', { room: 'lobby' }), 'team-a', byMa), false);
    assert.equal(peek(who('ma'), 'team-a', byMa), true);
    assert.equal(peek(who('ca', { scope: 'teams' }), 'team-a', byMa), true, 'CA 看得到自己管辖的非隐藏频道');
    assert.equal(peek(who('ca', { scope: 'teams' }), 'lobby', byMa), false);
    const byVp = { ...guild, peekMinRole: 'vp' };
    assert.equal(peek(who('ma'), 'team-a', byVp), false);
    assert.equal(peek(who('vp'), 'team-a', byVp), true);
    assert.equal(peek(who('member'), 'team-a', guild), true, '没设 peekMinRole 不限');
    const ruled = [...rooms, { id: 'brief', name: 'Brief', peekMinRole: 'vp' }];
    assert.equal(canPeekRoom(who('ma'), ruled.at(-1), guild, ruled), false);
    assert.equal(canPeekRoom(who('owner'), ruled.at(-1), guild, ruled), true);
    assert.equal(peek(who('member'), 'vault', guild), false, '看不到的频道更看不到人');
  });
});

describe('语音听觉 canHear', () => {
  const at = (where, extra = {}) => who('member', { room: where, ...extra });
  test('本频道说话:同频道听得到;别的频道听不到,除非收听者频道监听着它(单向)或本人正在旁听', () => {
    const speaker = at('team-a', { talking: 'current' });
    assert.equal(canHear(speaker, at('team-a'), rooms), true);
    assert.equal(canHear(speaker, at('lobby'), rooms), false);
    const listened = rooms.map(item => (item.id === 'lobby' ? { ...item, listenFrom: ['team-a'] } : item));
    assert.equal(canHear(speaker, at('lobby'), listened), true);
    assert.equal(canHear(at('lobby', { talking: 'current' }), at('team-a'), listened), false, '监听是单向的');
    assert.equal(canHear(speaker, at('lobby', { listening: ['team-a'] }), rooms), true);
    assert.equal(canHear(speaker, speaker, rooms), false, '自己听不到自己');
    assert.equal(canHear(at('team-a'), at('team-a'), rooms), false, '没在说话');
    assert.equal(canHear(speaker, who('member'), rooms), false, '收听者不在语音');
  });

  test('喊话:全员广播人人听得到;单频道喊话只到目标频道;分层喊话到该顶级频道及全部子孙;组内喊话只到持组的人', () => {
    assert.equal(canHear(at('lobby', { talking: 'all' }), at('scout'), rooms), true);
    assert.equal(canHear(at('lobby', { talking: 'team-b' }), at('team-b'), rooms), true);
    assert.equal(canHear(at('lobby', { talking: 'team-b' }), at('team-a'), rooms), false);
    const branch = at('lobby', { talking: 'branch:teams' });
    for (const id of ['teams', 'team-a', 'scout']) assert.equal(canHear(branch, at(id), rooms), true, id);
    assert.equal(canHear(branch, at('command'), rooms), false);
    const group = at('lobby', { talking: 'group:spy' });
    assert.equal(canHear(group, at('command', { groups: ['spy'] }), rooms), true);
    assert.equal(canHear(group, at('lobby'), rooms), false);
  });
});

describe('频道录音与系统消息', () => {
  test('canRecordVoice:4 档策略 × 身份;持 record 组放行;游客的组不生效;临时访客与 off 一律不行', () => {
    const groups = [{ id: 'rec', permissions: ['record'] }];
    const list = ['owner', 'vp', 'ma', 'ca', 'member', 'vip', 'guest'];
    const matrix = recordPolicy => list.map(role => canRecordVoice(who(role), { recordPolicy }, groups));
    assert.deepEqual(matrix(undefined), [true, true, true, true, true, true, false], '缺省 member:游客不行');
    assert.deepEqual(matrix('off'), list.map(() => false));
    assert.deepEqual(matrix('all'), list.map(() => true));
    assert.deepEqual(matrix('staffOnly'), [true, true, true, false, false, false, false]);
    assert.equal(canRecordVoice(who('member', { groups: ['rec'] }), { recordPolicy: 'staffOnly' }, groups), true);
    assert.equal(canRecordVoice(who('guest', { groups: ['rec'] }), { recordPolicy: 'member' }, groups), false);
    assert.equal(canRecordVoice(who('owner', { temp: { roomId: 'lobby' } }), { recordPolicy: 'all' }, groups), false);
    assert.equal(canRecordVoice(null, { recordPolicy: 'all' }), false);
  });

  test('canDeleteMessage:系统消息任何人都不能删或撤回;普通消息本人可撤回,管理者可删权力更低者的', () => {
    const owner = who('owner');
    const member = who('member');
    const system = { id: 's', author: owner.id, room: 'lobby', system: 'recordStart' };
    assert.equal(canDeleteMessage(owner, system, room('lobby'), owner, [], rooms), false);
    assert.equal(canDeleteMessage(owner, { ...system, author: member.id }, room('lobby'), member, [], rooms), false);
    const plain = { id: 'm', author: member.id, room: 'lobby' };
    assert.equal(canDeleteMessage(member, plain, room('lobby'), member, [], rooms), true);
    assert.equal(canDeleteMessage(who('ma'), plain, room('lobby'), member, [], rooms), true);
    assert.equal(canDeleteMessage(who('member'), plain, room('lobby'), member, [], rooms), false);
    assert.equal(canDeleteMessage(who('ca', { scope: 'teams' }), plain, room('lobby'), member, [], rooms), false, 'CA 管不到大厅');
  });
});
