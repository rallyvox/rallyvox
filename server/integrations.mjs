// 外部集成:EVE 同步与 SSO 回调、外部管理 Bot API(/api/v1/*)、一次性激活、外部接口令牌
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as eve from '../plugins/eve.mjs';
import { t } from '../public/i18n.js';
import { isGlobal, roles } from '../public/model.js';
import { backupStatus, banned, body, closeRevokedStreams, data, demoteGuest, digest, escapeHtml, eveConfig, evictUnwelcome, finishKick, guildData, guildIdsOf, guildLang, guildView, kickMember, limitMember, memberIn, notice, notify, origin, overlays, persistGuild, pickGuild, presence, publicMember, recentErrors, registerLimiter, reject, reply, secure, sfuBin, startSession, streams, termParams, text, trustProxy, turnInfo, userById, withLog } from './core.mjs';
import { sfuLocalOnly, sfuStatus } from './sfu.mjs';
import { publishAlert } from './alerts.mjs';

// ===== EVE 集成(每个社区各自配置):角色归属刷新、规则同步、退团处置 =====
const eveStates = new Map();
const eveSyncAttempts = registerLimiter(new Map(), 60_000);
const eveSystem = { id: null, name: 'EVE Online' };
// 昵称全服唯一:重名时加 #2…#9 后缀;都被占用则返回 null
function uniqueName(base, selfId) {
  const taken = name => data.users.some(item => item.id !== selfId && item.name.toLowerCase() === name.toLowerCase());
  if (!taken(base)) return base;
  for (let i = 2; i < 10; i++) {
    const name = `${[...base].slice(0, 22).join('')}#${i}`;
    if (!taken(name)) return name;
  }
  return null;
}
const mainOf = member => (member.identities || []).find(item => item.provider === 'eve' && item.main);
// 账号还加入了别的社区(或是站长):单个社区的 Bot / EVE 同步只能改本社区的身份,不能改全局的昵称与外部身份
const sharedAccount = member => Boolean(member.superAdmin || guildIdsOf(member.id).length > 1);

// 按社区 g 的规则算出成员的新记录;返回 { next } 或 { kick: true }。外部接管模式只刷新归属,不动身份
function eveApply(g, member, cfg = eveConfig(g)) {
  if (cfg.authority !== 'builtin') return { next: member };
  const result = eve.nextRole(cfg, member, g.rooms);
  if (result.kick) return { kick: true };
  let next = result.role === member.role && result.scope === member.scope ? member : { ...member, role: result.role, scope: result.scope };
  const main = mainOf(next);
  if (cfg.syncNickname && main && next.role !== 'guest' && !sharedAccount(member)) {
    const name = uniqueName(eve.nickname(main), member.id);
    if (name && name !== next.name) next = { ...next, name };
  }
  return { next };
}

// 刷新社区里全部已绑定角色的归属并执行规则;返回统计
async function eveSync(view, actor = eveSystem) {
  const ids = view.members.flatMap(member => (member.identities || []).filter(item => item.provider === 'eve').map(item => item.id));
  const counts = { checked: ids.length, updated: 0, demoted: 0, kicked: 0 };
  if (!ids.length) return counts;
  const found = await eve.affiliation(ids);
  const info = new Map();
  for (const [id, aff] of found) info.set(id, await eve.describe(aff));
  // 网络请求期间数据可能已变(社区可能已被删):按最新数据计算,全部结果合并成一次写入
  const g = guildData(view.id);
  if (!g) return counts;
  const cfg = eveConfig(g);
  let state = g;
  const members = [];
  const kicked = [];
  const demoted = [];
  const changed = [];
  for (const current of g.members) {
    if (!current.identities?.some(item => item.provider === 'eve')) {
      members.push(current);
      continue;
    }
    const identities = current.identities.map(item => (item.provider === 'eve' && info.has(item.id) ? { ...item, ...info.get(item.id), syncedAt: Date.now() } : item));
    const { next: applied, kick } = eveApply(g, { ...current, identities }, cfg);
    if (kick) {
      kicked.push(current);
      state = withLog(state, actor, 'log.eveKick', current, '', termParams(g.settings));
      continue;
    }
    // 还在别的社区的账号:刷新后的归属只用来判定本社区身份,不写回全局的外部身份
    const next = sharedAccount(current) ? { ...current, role: applied.role, scope: applied.scope } : applied;
    if (next.role === 'guest' && current.role !== 'guest') {
      demoted.push(current.id);
      state = withLog(state, actor, 'log.eveDemote', current);
    } else if (next.role !== current.role || next.scope !== current.scope || next.name !== current.name) counts.updated++;
    if (next.role !== current.role || next.scope !== current.scope) changed.push(current.id);
    members.push(next);
  }
  persistGuild(g, { ...state, members });
  for (const member of kicked) finishKick(g, member, actor);
  for (const id of demoted) demoteGuest(g, id);
  evictUnwelcome(g, changed);
  Object.assign(counts, { kicked: kicked.length, demoted: demoted.length });
  notify();
  return counts;
}
// SSO 回调:换令牌、验签、查归属,再按意图绑定 / 登录 / 加入 / 自动建号(都在发起授权时所在的社区);返回跳回首页时带的 hash
const eveFail = code => { throw Object.assign(new Error(code), { eve: code, status: 400 }); };
async function eveCallback(res, pending, code) {
  if (!guildData(pending.guildId)) eveFail('state');
  const cfg = eveConfig(guildData(pending.guildId));
  if (!cfg.enabled || !cfg.clientId) eveFail('disabled');
  const token = await eve.exchangeCode({ code, verifier: pending.verifier, clientId: cfg.clientId, clientSecret: cfg.clientSecret });
  const character = await eve.verifyToken(token, cfg.clientId);
  const aff = (await eve.affiliation([character.id])).get(character.id);
  if (!aff) eveFail('sso');
  const identity = { provider: 'eve', id: character.id, name: character.name, ...(await eve.describe(aff)), syncedAt: Date.now() };
  // 以下按网络请求之后的最新数据判断
  const g = guildData(pending.guildId);
  if (!g) eveFail('state');
  // 角色绑定在全局账号上:同一个 EVE 角色全服只属于一个账号
  const holderUser = data.users.find(item => item.identities?.some(entry => entry.provider === 'eve' && entry.id === character.id));
  const refresh = list => list.map(entry => (entry.provider === 'eve' && entry.id === character.id ? { ...identity, main: entry.main } : entry));
  // 本人走 SSO:全局外部身份照常刷新;身份只改本社区的
  const save = (before, next) => {
    persistGuild(g, { ...g, members: [...g.members.filter(item => item.id !== next.id), next] });
    if (next.role === 'guest' && before.role !== 'guest') demoteGuest(g, next.id);
    if (next.role !== before.role || next.scope !== before.scope) evictUnwelcome(g, [next.id]);
  };
  if (pending.intent === 'bind') {
    const self = g.members.find(item => item.id === pending.memberId);
    if (!self) eveFail('state');
    if (holderUser && holderUser.id !== self.id) eveFail('boundOther');
    const list = self.identities || [];
    const identities = holderUser ? refresh(list) : [...list, { ...identity, main: !list.some(entry => entry.provider === 'eve') }];
    const { next, kick } = eveApply(g, { ...self, identities }, cfg);
    if (kick) {
      kickMember(g, self, eveSystem);
      eveFail('left');
    }
    save(self, next);
    notify();
    return '#eve=bound';
  }
  if (banned(g, '', pending.device)) eveFail('banned');
  if (holderUser) {
    // 主号或任一已绑定小号登录,都进同一个账号;已是本社区成员按规则刷新身份,还不是则按规则加入(陌生人按策略拒绝或设为游客)
    const holder = g.members.find(item => item.id === holderUser.id);
    let next;
    if (holder) {
      const result = eveApply(g, { ...holder, identities: refresh(holder.identities) }, cfg);
      if (result.kick) {
        kickMember(g, holder, eveSystem);
        eveFail('left');
      }
      next = result.next;
    } else {
      if (cfg.authority !== 'builtin') eveFail('externalOnly');
      if (g.members.length >= 500) eveFail('memberLimit');
      if (banned(g, holderUser.name, pending.device, holderUser.id, holderUser.devices)) eveFail('banned');
      const hit = eve.evaluate(cfg, [identity], g.rooms);
      if (!hit && cfg.unmatched !== 'guest') eveFail('notAllowed');
      next = { ...holderUser, identities: refresh(holderUser.identities), role: hit?.role || 'guest', ...(hit?.scope && { scope: hit.scope }), joinedAt: Date.now() };
    }
    const account = startSession(res, { ...next, lastGuildId: g.id }, true, pending.device, true);
    save(holder || { role: null }, account);
    closeRevokedStreams(userById(account.id), notice('notice.replacedLogin'));
    notify();
    return '';
  }
  // 新账号:外部接管模式不自动建号;内置规则模式按规则给身份,陌生人按策略拒绝或设为游客
  if (cfg.authority !== 'builtin') eveFail('externalOnly');
  if (g.members.length >= 500) eveFail('memberLimit');
  const hit = eve.evaluate(cfg, [identity], g.rooms);
  if (!hit && cfg.unmatched !== 'guest') eveFail('notAllowed');
  const base = cfg.syncNickname ? eve.nickname(identity) : [...character.name].slice(0, 24).join('');
  const name = uniqueName(base) || `${[...base].slice(0, 19).join('')}#${randomBytes(2).toString('hex')}`;
  if (banned(g, name, pending.device)) eveFail('banned');
  const fresh = { id: randomUUID(), username: null, name, role: hit?.role || 'guest', ...(hit?.scope && { scope: hit.scope }), joinedAt: Date.now(), createdAt: Date.now(), lastGuildId: g.id, sessions: [], identities: [{ ...identity, main: true }] };
  persistGuild(g, { ...g, members: [...g.members, startSession(res, fresh, true, pending.device)] });
  notify();
  return '';
}

// 后台每小时静默同步(各社区分别:仅启用且为内置规则模式)
setInterval(() => {
  for (const { id } of data.guilds) {
    const g = guildData(id);
    const cfg = eveConfig(g);
    if (cfg.enabled && cfg.authority === 'builtin') eveSync(g).catch(error => console.warn('EVE 定时同步失败', error.message));
  }
}, Number(process.env.EVE_SYNC_MS) || 3_600_000).unref();

// ===== 外部管理 Bot API(/api/v1/*):Bearer 令牌鉴权,供 Alliance Auth、SeAT、Neucore 等外部系统调用 =====
const botScopes = ['members:read', 'members:write', 'alerts:write', 'ops:read'];
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// Bot 只能授予这些身份;OW / VP / MA 既不能授予,也不能被 Bot 降级或移出
const botRoles = ['ca', 'ca2', 'member', 'vip', 'guest'];
const botProtected = role => ['owner', 'vp', 'ma'].includes(role);
const botAttempts = registerLimiter(new Map(), 60_000);
// 一次性免密激活链接:只存令牌摘要,内存保存 15 分钟,不落盘
const activateTokens = new Map();
function botMember(member) {
  const { id, name, role, scope, muted, online, room, joinedAt } = publicMember(member);
  return { id, name, role, scope, muted, online, room, joinedAt, identities: member.identities || [] };
}

// 只读运维诊断:只给计数、开关与告警,不含任何密钥、成员信息、聊天内容、地址与目录路径
function diagnostics(g) {
  const sfu = sfuStatus();
  const count = map => [...map.values()].reduce((total, connections) => total + connections.size, 0);
  const memory = process.memoryUsage();
  const checks = [
    sfuLocalOnly && { id: 'sfu_public_ip', level: 'warn', detail: 'SFU_PUBLIC_IP is unset or loopback while PUBLIC_ORIGIN is public; remote clients cannot reach voice' },
    sfuBin && !sfu.running && { id: 'sfu_down', level: 'error', detail: 'SFU_BIN is set but the forwarder process is not running' },
    origin.startsWith('https://') && !trustProxy && { id: 'trust_proxy', level: 'warn', detail: 'PUBLIC_ORIGIN is https but TRUST_PROXY is not 1; rate limits see the proxy address' },
    backupStatus.enabled && backupStatus.lastError && { id: 'backup_failed', level: 'warn', detail: 'the last scheduled backup failed' },
    turnInfo().partial && { id: 'turn_partial', level: 'warn', detail: 'only one of TURN_URLS and TURN_SECRET is set; relay is disabled' },
  ].filter(Boolean);
  return {
    version, node: process.version, uptimeSec: Math.floor(process.uptime()),
    memoryMb: { rss: Math.round(memory.rss / 1_048_576), heapUsed: Math.round(memory.heapUsed / 1_048_576) },
    counts: { guilds: data.guilds.length, members: g.members.length, online: streams.size, inVoice: presence.size, streams: count(streams), overlays: count(overlays), rooms: g.rooms.length },
    sfu, backup: backupStatus, checks, recentErrors,
  };
}

// 仅认 Authorization: Bearer;按令牌限流;最近使用时间距上次记录超过 5 分钟才写库
function botAuth(req) {
  const raw = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
  const hash = raw && Buffer.from(digest(raw));
  let g;
  let token;
  for (const guild of hash ? data.guilds : []) {
    token = (guild.botTokens || []).find(item => timingSafeEqual(Buffer.from(item.hash), hash));
    if (token) {
      g = guildData(guild.id);
      break;
    }
  }
  if (!token) reject(401, 'err.botToken');
  limitMember(botAttempts, token.id, 60_000, 60, 'err.botRate');
  const now = Date.now();
  if (now - (token.lastUsedAt || 0) > 300_000) {
    persistGuild(g, { ...g, settings: { ...g.settings, botTokens: g.settings.botTokens.map(item => item.id === token.id ? { ...item, lastUsedAt: now } : item) } });
    notify();
  }
  return { token, g };
}

// 外部传入的身份列表:最多 20 条,字段截断,重复的 (provider, id) 只留一条;主角色只保留第一条,都没有则首条为主角色
function botIdentities(value) {
  if (!Array.isArray(value) || value.length > 20) reject(400, 'err.params');
  const now = Date.now();
  const list = value.map(item => {
    if (!item || typeof item !== 'object' || !/^[a-z0-9_-]{2,20}$/.test(item.provider || '')) reject(400, 'err.params');
    const field = (key, max) => text(String(item[key] ?? ''), max);
    const id = field('id', 64);
    if (!id) reject(400, 'err.params');
    return { provider: item.provider, id, name: field('name', 37) || id, corpId: field('corpId', 20), corpName: field('corpName', 64), corpTicker: field('corpTicker', 8),
      allianceId: field('allianceId', 20), allianceName: field('allianceName', 64), allianceTicker: field('allianceTicker', 8), main: item.main === true, syncedAt: now };
  }).filter((item, index, all) => all.findIndex(other => other.provider === item.provider && other.id === item.id) === index);
  const first = Math.max(0, list.findIndex(item => item.main));
  return list.map((item, index) => ({ ...item, main: index === first }));
}

async function botRoute(req, res, path, searchParams, { token, g }) {
  const need = scope => token.scopes.includes(scope) || reject(403, 'err.botScope');
  const actor = { id: null, name: token.name, botId: token.id };
  const base = origin || `http://${req.headers.host}`;
  const find = (provider, id) => g.members.find(member => member.identities?.some(item => item.provider === provider && item.id === id));
  if (req.method === 'GET' && path === '/api/v1/diagnostics') {
    need('ops:read');
    return reply(res, 200, diagnostics(g));
  }
  if (req.method === 'GET' && path === '/api/v1/meta') {
    need('members:read');
    const guild = guildView(g);
    return reply(res, 200, {
      guild: { name: guild.name, number: guild.number, reception: guild.reception, lang: guild.lang, timeZone: guild.timeZone },
      rooms: g.rooms.map(room => ({ id: room.id, num: room.num, name: room.name, parent: room.parent || null, mode: room.mode, minRole: room.minRole || null })),
      roles: botRoles.map(id => ({ id, name: t('zh-CN', roles[id].name), nameEn: t('en', roles[id].name) })),
    });
  }
  if (req.method === 'GET' && path === '/api/v1/members') {
    need('members:read');
    const provider = searchParams.get('provider');
    const externalId = searchParams.get('externalId');
    if ((provider === null) !== (externalId === null)) reject(400, 'err.params');
    const list = provider === null ? g.members : [find(provider, externalId)].filter(Boolean);
    return reply(res, 200, { members: list.map(botMember) });
  }
  if (req.method === 'DELETE' && path.startsWith('/api/v1/members/')) {
    need('members:write');
    let id;
    try {
      id = decodeURIComponent(path.slice('/api/v1/members/'.length));
    } catch {
      reject(400, 'err.params');
    }
    const subject = g.members.find(item => item.id === id);
    if (!subject) reject(404, 'err.memberMissing');
    if (botProtected(subject.role)) reject(403, 'err.botProtectedRole');
    kickMember(g, subject, actor, 'log.botKick');
    notify();
    return reply(res, 200, { ok: true });
  }
  if (req.method !== 'POST') reject(404, 'err.notFound');
  const input = await body(req);
  switch (path) {
    case '/api/v1/members/sync': {
      need('members:write');
      const provider = /^[a-z0-9_-]{2,20}$/.test(input.provider || '') ? input.provider : reject(400, 'err.params');
      const externalId = text(String(input.externalId ?? ''), 64) || reject(400, 'err.params');
      if (!botRoles.includes(input.role)) reject(400, 'err.params');
      let scope;
      if (roles[input.role].scoped) {
        const room = g.rooms.find(item => item.id === input.scope);
        if (!room || (input.role === 'ca') !== !room.parent) reject(400, input.role === 'ca' ? 'err.caScope' : 'err.ca2Scope');
        scope = room.id;
      }
      const given = input.identities === undefined ? null : botIdentities(input.identities);
      // 外部 ID 与身份列表里的角色只能属于同一个成员
      const owners = new Set([find(provider, externalId), ...(given || []).map(item => find(item.provider, item.id))].filter(Boolean));
      if (owners.size > 1) reject(409, 'err.eveBoundOther');
      // 外部身份全服只属于一个账号:已绑在不是本社区成员的账号上就拒绝,不能借 Bot 把别人拉进来或抢走身份
      const anyHolder = (p, id) => data.users.find(user => user.identities?.some(item => item.provider === p && item.id === id));
      const holders = [anyHolder(provider, externalId), ...(given || []).map(item => anyHolder(item.provider, item.id))].filter(Boolean);
      if (holders.some(user => !owners.has(g.members.find(member => member.id === user.id)))) reject(409, 'err.eveBoundOther');
      const [existing] = owners;
      const nick = text(input.name, 24);
      if (!existing) {
        if (g.members.length >= 500) reject(409, 'err.memberLimit', termParams(g.settings));
        const baseName = nick || [...externalId].slice(0, 24).join('');
        const name = uniqueName(baseName) || `${[...baseName].slice(0, 19).join('')}#${randomBytes(2).toString('hex')}`;
        const identities = given || [{ provider, id: externalId, name: text(input.name, 37) || externalId, main: true, syncedAt: Date.now() }];
        const fresh = { id: randomUUID(), username: null, name, role: input.role, ...(scope && { scope }), joinedAt: Date.now(), sessions: [], identities };
        persistGuild(g, withLog({ ...g, members: [...g.members, fresh] }, actor, 'log.botSync', fresh));
        notify();
        return reply(res, 201, { member: botMember(fresh), created: true });
      }
      // OW / VP / MA 受保护:保留原身份与管辖频道,只刷新昵称与身份列表
      const guarded = botProtected(existing.role);
      let next = guarded ? { ...existing } : { ...existing, role: input.role, scope };
      // 还加入了别的社区(或是站长)的账号:只改本社区的身份,不动全局的昵称与外部身份
      const shared = sharedAccount(existing);
      if (!shared && nick && nick !== existing.name) next.name = uniqueName(nick, existing.id) || existing.name;
      if (!shared && given) next.identities = given;
      const roleChanged = next.role !== existing.role || next.scope !== existing.scope;
      if (roleChanged || next.name !== existing.name || JSON.stringify(next.identities) !== JSON.stringify(existing.identities)) {
        const members = g.members.map(item => item.id === existing.id ? next : item);
        persistGuild(g, roleChanged ? withLog({ ...g, members }, actor, 'log.botSync', next) : { ...g, members });
      } else next = existing;
      if (next.role === 'guest' && existing.role !== 'guest') demoteGuest(g, existing.id);
      // 只清本社区的说话态:对方语音在别的社区时不受本社区身份变化影响
      else if (roleChanged && presence.get(existing.id)?.guildId === g.id) presence.get(existing.id).talking = null;
      if (roleChanged) evictUnwelcome(g, [existing.id]);
      if (next !== existing) notify();
      return reply(res, 200, { member: botMember(next), created: false, protected: guarded, ...(shared && { sharedAccount: true }) });
    }
    case '/api/v1/members/activate': {
      need('members:write');
      const subject = input.memberId !== undefined ? g.members.find(item => item.id === input.memberId) : find(input.provider, text(String(input.externalId ?? ''), 64));
      if (!subject) reject(404, 'err.memberMissing');
      if (botProtected(subject.role)) reject(403, 'err.botProtectedRole');
      if (sharedAccount(subject)) reject(403, 'err.botCrossGuild');
      const now = Date.now();
      for (const [key, item] of activateTokens) if (item.expiresAt < now) activateTokens.delete(key);
      if (activateTokens.size >= 1000) reject(429, 'err.botRate');
      const raw = randomBytes(32).toString('base64url');
      const expiresAt = now + 15 * 60_000;
      activateTokens.set(digest(raw), { memberId: subject.id, guildId: g.id, expiresAt });
      // 签发即记管理日志(与重置密码对齐):谁的令牌、给谁签发
      persistGuild(g, withLog(g, actor, 'log.botActivate', subject));
      notify();
      return reply(res, 200, { url: `${base}/api/auth/activate?token=${raw}`, expiresAt });
    }
    case '/api/v1/alerts': {
      need('alerts:write');
      const alert = publishAlert(g, actor, { ...input, scope: input.scope ?? { type: 'all' } }, true, base);
      return reply(res, 201, { alert: alert.id });
    }
    default:
      reject(404, 'err.notFound');
  }
}

// Bot API 的错误统一为 { error, code },按社区默认语言输出
export async function handleBot(req, res, path, searchParams) {
  let auth;
  try {
    auth = botAuth(req);
    await botRoute(req, res, path, searchParams, auth);
  } catch (error) {
    if (!error.status) throw error;
    reply(res, error.status, { error: t(guildLang(auth?.g || guildData(pickGuild())), error.code, error.params), code: error.code });
  }
}

// 请求体解析之前分发的接口(键为「方法 路径」):EVE 授权跳转与回调、成员外部身份、一次性激活
export const early = {
  'GET /api/auth/eve/start': ({ req, res, member, self, g, searchParams, device }) => {
    const cfg = eveConfig(g);
    if (!cfg.enabled || !cfg.clientId) reject(404, 'err.eveDisabled');
    const intent = searchParams.get('intent') === 'bind' ? 'bind' : 'login';
    if (intent === 'bind' && !self) reject(401, 'err.join', termParams(g.settings));
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const { verifier, challenge } = eve.pkce();
    const now = Date.now();
    for (const [key, item] of eveStates) if (item.expiresAt < now) eveStates.delete(key);
    if (eveStates.size >= 1000) reject(429, 'err.attempts');
    eveStates.set(state, { intent, guildId: g.id, memberId: member?.id, verifier, nonce: digest(nonce), device, expiresAt: now + 600_000 });
    // 与 state 配对的一次性 Cookie,防止登录 CSRF;CCP 跳回是顶级跨站导航,须用 Lax
    res.appendHeader('Set-Cookie', `echo_oauth=${nonce}; Path=/api/auth/eve; HttpOnly; SameSite=Lax; Max-Age=600${secure()}`);
    const redirectUri = `${origin || `http://${req.headers.host}`}/api/auth/eve/callback`;
    res.writeHead(302, { Location: eve.authorizeUrl({ clientId: cfg.clientId, redirectUri, state, challenge }), 'Cache-Control': 'no-store' }).end();
    return;
  },
  'GET /api/auth/eve/callback': async ({ req, res, searchParams }) => {
    res.appendHeader('Set-Cookie', `echo_oauth=; Path=/api/auth/eve; HttpOnly; SameSite=Lax; Max-Age=0${secure()}`);
    const back = hash => res.writeHead(302, { Location: `/${hash}`, 'Cache-Control': 'no-store' }).end();
    const pending = eveStates.get(searchParams.get('state') || '');
    eveStates.delete(searchParams.get('state') || '');
    const nonce = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('echo_oauth='))?.slice(11);
    if (!pending || pending.expiresAt < Date.now() || !nonce || digest(nonce) !== pending.nonce) return back('#eve_err=state');
    // 玩家在 CCP 页面取消授权等情况下没有 code
    if (!searchParams.get('code')) return back('#eve_err=sso');
    try {
      back(await eveCallback(res, pending, searchParams.get('code') || ''));
    } catch (error) {
      // 只有业务上预期的失败(eveFail)不记日志;CCP / ESI 返回 4xx、5xx 与其他异常都要留下痕迹
      if (!error.eve) console.warn('EVE 登录失败', error.message);
      back(`#eve_err=${error.eve || 'sso'}`);
    }
    return;
  },
  'GET /api/member-identities': ({ res, member, self, g, searchParams }) => {
    if (!member) reject(401, 'err.join', termParams(g.settings));
    if (!isGlobal(self?.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    const subject = g.members.find(item => item.id === searchParams.get('member'));
    if (!subject) reject(404, 'err.memberMissing');
    return reply(res, 200, { identities: subject.identities || [] });
  },
  'GET /api/auth/activate': ({ res, searchParams, device }) => {
    // 一次性免密激活的确认页:只展示按钮,不消费令牌(聊天软件的链接预览会先抓一次链接)
    const token = searchParams.get('token') || '';
    if (!token) return res.writeHead(302, { Location: '/#eve_err=state', 'Cache-Control': 'no-store' }).end();
    const owner = guildData(activateTokens.get(digest(token))?.guildId) || guildData(pickGuild());
    const lang = guildLang(owner);
    const name = escapeHtml(guildView(owner).name);
    // 表单提交要带真实 Origin 供同源校验,本页的 Referrer-Policy 不能是 no-referrer
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src-attr 'unsafe-inline'" });
    res.end(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${name}</title></head>`
      + `<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif"><form method="post" action="/api/auth/activate" style="max-width:320px;padding:24px;text-align:center">`
      + `<h1 style="margin:0 0 8px;font-size:20px">${name}</h1><p style="margin:0 0 20px;font-size:14px;opacity:.75">${escapeHtml(t(lang, 'activate.hint'))}</p>`
      + `<input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="height:36px;padding:0 24px;border:0;border-radius:6px;background:#16a34a;color:#fff;font-size:14px;cursor:pointer">${escapeHtml(t(lang, 'activate.button'))}</button></form></body></html>`);
    return;
  },
  'POST /api/auth/activate': async ({ req, res, device }) => {
    // 确认页提交:同源校验后立即消费令牌,签发会话(单端顶号)并回到首页
    if (req.headers.origin !== (origin || `http://${req.headers.host}`)) reject(403, 'err.origin');
    let form = '';
    for await (const chunk of req) {
      form += chunk;
      if (form.length > 4096) reject(413, 'err.tooLarge');
    }
    const back = hash => res.writeHead(302, { Location: `/${hash}`, 'Cache-Control': 'no-store' }).end();
    const tokenKey = digest(new URLSearchParams(form).get('token') || '');
    const entry = activateTokens.get(tokenKey);
    activateTokens.delete(tokenKey);
    const g = entry && guildData(entry.guildId);
    const subject = g && entry.expiresAt > Date.now() && g.members.find(item => item.id === entry.memberId);
    if (!subject) return back('#eve_err=state');
    // 签发后的 15 分钟内对方可能已升为受保护身份或加入了别的社区:消费时按最新数据再核一遍(与签发时同一条规则)
    if (botProtected(subject.role) || sharedAccount(subject)) return back('#eve_err=state');
    if (banned(g, subject.name, device, subject.id, subject.devices)) return back('#eve_err=banned');
    const account = startSession(res, { ...subject, lastGuildId: g.id }, true, device, true);
    persistGuild(g, { ...g, members: g.members.map(item => item.id === account.id ? account : item) });
    closeRevokedStreams(userById(account.id), notice('notice.replacedLogin'));
    notify();
    return back('');
  },
};

export const routes = {
  '/api/bot-tokens': ({ res, input, actor, g }) => {
    // 外部接口令牌:MA 及以上创建 / 吊销;明文只在创建时返回一次,库里只存摘要
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    const list = g.settings.botTokens || [];
    const save = (botTokens, code, name) => persistGuild(g, withLog({ ...g, settings: { ...g.settings, botTokens } }, actor, code, null, name));
    if (input.revoke !== undefined) {
      const entry = list.find(item => item.id === input.revoke);
      if (!entry) reject(404, 'err.botTokenMissing');
      save(list.filter(item => item !== entry), 'log.botTokenRevoke', entry.name);
      notify();
      return reply(res, 200, { ok: true });
    }
    const name = text(input.name, 32);
    const scopes = Array.isArray(input.scopes) ? [...new Set(input.scopes)] : [];
    if (!name || !scopes.length || scopes.some(scope => !botScopes.includes(scope))) reject(400, 'err.params');
    if (list.length >= 10) reject(409, 'err.botTokenLimit');
    const token = `rvx_bot_${randomBytes(32).toString('base64url')}`;
    const { hash, ...entry } = { id: randomUUID(), name, prefix: token.slice(0, 12), hash: digest(token), scopes, by: actor.name, createdAt: Date.now(), lastUsedAt: null };
    save([...list, { ...entry, hash }], 'log.botTokenCreate', name);
    notify();
    return reply(res, 201, { token, entry });
  },
  '/api/account/eve': ({ input, actor, g }) => {
    // 本人管理已绑定的 EVE 角色:设为主角色 / 解绑
    const list = actor.identities || [];
    const target = list.find(item => item.provider === 'eve' && item.id === String(input.id));
    if (!target) reject(404, 'err.eveCharacter');
    let identities;
    if (input.action === 'set-main') identities = list.map(item => (item.provider === 'eve' ? { ...item, main: item === target } : item));
    else if (input.action === 'unbind') {
      // 没有本地密码时至少保留一个外部身份,否则无法再登录
      if (!actor.passwordHash && list.length === 1) reject(400, 'err.eveLastLogin');
      identities = list.filter(item => item !== target);
      const rest = identities.filter(item => item.provider === 'eve');
      if (target.main && rest.length) identities = identities.map(item => (item === rest[0] ? { ...item, main: true } : item));
    } else reject(400, 'err.params');
    let next = { ...actor, identities };
    // 解绑掉全部 EVE 角色时,内置规则已启用就照样判定(没有命中即按退团策略),防止设密码后解绑来绕过;会长豁免
    const cfg = eveConfig(g);
    if (identities.some(item => item.provider === 'eve') || (cfg.enabled && cfg.authority === 'builtin')) {
      const result = eveApply(g, next, cfg);
      if (result.kick) reject(409, 'err.eveUnbindLeave', termParams(g.settings));
      next = result.next;
    }
    persistGuild(g, { ...g, members: g.members.map(item => item.id === actor.id ? next : item) });
    if (next.role === 'guest' && actor.role !== 'guest') demoteGuest(g, actor.id);
    if (next.role !== actor.role || next.scope !== actor.scope) evictUnwelcome(g, [actor.id]);
  },
  '/api/plugins/eve': ({ input, actor, g }) => {
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    const current = eveConfig(g);
    const pick = (value, list) => (list.includes(value) ? value : reject(400, 'err.params'));
    const digits = value => (/^\d{1,12}$/.test(String(value ?? '')) ? String(value) : reject(400, 'err.params'));
    // 规则条目:类型、ID、名称、缩写、身份;CA 须指定顶级子频道
    const entry = item => {
      if (!item || typeof item !== 'object') reject(400, 'err.params');
      const role = pick(item.role, ['member', 'vip', 'guest', 'ca']);
      const scope = role === 'ca' ? item.scope : undefined;
      if (role === 'ca' && !g.rooms.some(room => room.id === scope && !room.parent)) reject(400, 'err.eveScope');
      return { type: pick(item.type, ['corp', 'alliance']), id: digits(item.id), name: text(item.name, 64), ticker: text(item.ticker, 8), role, ...(scope && { scope }) };
    };
    const scopeMode = pick(input.scopeMode, ['corp', 'alliance']);
    const primary = input.primary ? entry(input.primary) : null;
    if (primary && (primary.type !== scopeMode || primary.role === 'ca')) reject(400, 'err.params');
    if (!Array.isArray(input.rules) || input.rules.length > 50) reject(400, 'err.params');
    const cfg = {
      enabled: Boolean(input.enabled), clientId: text(input.clientId, 64),
      clientSecret: input.clearSecret ? '' : text(input.clientSecret, 128) || current.clientSecret,
      authority: pick(input.authority, ['builtin', 'external']), scopeMode, primary,
      allowSameAlliance: Boolean(input.allowSameAlliance), sameAllianceRole: pick(input.sameAllianceRole, ['member', 'vip', 'guest']),
      primaryAllianceId: primary?.type === 'corp' && input.primaryAllianceId ? digits(input.primaryAllianceId) : null,
      primaryAllianceName: primary?.type === 'corp' ? text(input.primaryAllianceName, 64) : '',
      rules: input.rules.map(entry), unmatched: pick(input.unmatched, ['deny', 'guest']), onLeave: pick(input.onLeave, ['guest', 'kick']),
      syncNickname: Boolean(input.syncNickname), protectAdmins: Boolean(input.protectAdmins),
    };
    if (cfg.enabled && !cfg.clientId) reject(400, 'err.eveClientId');
    persistGuild(g, withLog({ ...g, settings: { ...g.settings, plugins: { ...g.settings.plugins, eve: cfg } } }, actor, 'log.eveConfig'));
  },
  '/api/plugins/eve/resolve': async ({ res, input, actor, g }) => {
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    const type = ['corp', 'alliance'].includes(input.type) ? input.type : reject(400, 'err.params');
    const query = text(input.query, 64);
    if (!query) reject(400, 'err.params');
    limitMember(eveSyncAttempts, `resolve:${actor.id}`, 60_000, 20, 'err.eveRate');
    let found;
    try {
      found = await eve.resolve(type, query);
    } catch (error) {
      console.warn('EVE 解析失败', error.message);
      reject(502, 'err.eveUpstream');
    }
    if (!found) reject(404, 'err.eveNotFound');
    return reply(res, 200, found);
  },
  '/api/plugins/eve/sync': async ({ res, actor, g }) => {
    if (!isGlobal(actor.role)) reject(403, 'err.manageGuild', termParams(g.settings));
    limitMember(eveSyncAttempts, actor.id, 60_000, 3, 'err.eveRate');
    try {
      return reply(res, 200, await eveSync(g, actor));
    } catch (error) {
      if (error.code) throw error;
      console.warn('EVE 同步失败', error.message);
      reject(502, 'err.eveUpstream');
    }
  },
};
