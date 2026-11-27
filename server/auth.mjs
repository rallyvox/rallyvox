// 账号:密码派生与校验、登录防爆破、注册 / 登录 / 会长恢复 / 改密 / 重置密码、邀请链接、黑名单、叠加密钥
import { randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { canKickGuild, isGlobal } from '../public/model.js';
import { banned, closeRevokedStreams, cookieName, data, digest, invite, leaveRoom, matches, notice, notify, overlays, ownerCode, persist, registerLimiter, reject, reply, roomBans, secure, snapshot, startSession, store, streams, tell, termParams, text, trustProxy, who, withLog } from './core.mjs';

// ===== 账号:邀请注册、登录、退出、改密、会长恢复 =====
let scryptAsync = promisify(scrypt);
// 仅供测试:替换密码派生函数,用来在派生途中暂停、复现竞态
export const setScryptForTest = run => { scryptAsync = run; };
export const attempts = registerLimiter(new Map(), 60_000);
const usernamePattern = /^[a-z0-9_]{3,20}$/;
let passwordJobs = 0;

export async function derivePassword(password, salt) {
  if (passwordJobs >= 4) reject(429, 'err.attempts');
  passwordJobs++;
  try {
    return await scryptAsync(password, salt, 32);
  } finally {
    passwordJobs--;
  }
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derivePassword(password, salt);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
async function checkPassword(password, stored) {
  const [, salt, hash] = String(stored || '').split('$');
  if (!salt || !hash) return false;
  const actual = await derivePassword(password, Buffer.from(salt, 'base64'));
  return timingSafeEqual(actual, Buffer.from(hash, 'base64'));
}
function validPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) reject(400, 'err.passwordLength');
  return password;
}

// 先为在途请求占位，成功或非凭据错误时释放。最近一分钟最多保留 8 次失败。
export async function limit(req, key, run) {
  const ip = (trustProxy && req.headers['x-real-ip']) || req.socket.remoteAddress;
  const now = Date.now();
  const ids = [`ip:${ip}`, key && `user:${key}`].filter(Boolean);
  const buckets = ids.map(id => {
    const recent = (attempts.get(id) || []).filter(time => now - time < 60_000);
    if (recent.length >= 8) reject(429, 'err.attempts');
    return recent;
  });
  ids.forEach((id, index) => attempts.set(id, [...buckets[index], now]));
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = ['err.credentials', 'err.invite', 'err.recovery', 'err.oldPassword'].includes(error.code);
    if (failed) await delay(350);
    throw error;
  } finally {
    if (!failed) for (const id of ids) {
      const bucket = attempts.get(id);
      const index = bucket?.indexOf(now) ?? -1;
      if (index !== -1) bucket.splice(index, 1);
      if (!bucket?.length) attempts.delete(id);
    }
  }
}

// 邀请码:数据库中的邀请链接,或环境变量里的固定邀请码(可选)
function findInvite(code) {
  if (invite && matches(code, invite)) return { code: invite, role: 'member', static: true };
  const item = data.invites.find(entry => entry.code === code);
  if (!item || (item.expiresAt && item.expiresAt <= Date.now()) || (item.maxUses && item.uses >= item.maxUses)) return null;
  return item;
}

export async function register(res, input, username, device) {
  const code = text(input.invite, 128);
  const name = text(input.name, 24) || username;
  const password = validPassword(input.password);
  const isOwner = matches(code, ownerCode);
  function checkRegistration() {
    const entry = isOwner ? null : findInvite(code);
    if (!isOwner && !entry) reject(403, 'err.invite');
    if (isOwner && data.members.some(item => item.role === 'owner' && item.passwordHash)) reject(409, 'err.ownerExists');
    if (!usernamePattern.test(username)) reject(400, 'err.username');
    if (!isOwner && banned(name, device)) reject(403, 'err.banned', termParams());
    if (data.members.some(item => item.username === username)) reject(409, 'err.usernameTaken');
    // 旧版无密码的会长账号用恢复码接管，保留原昵称。
    const legacyOwner = isOwner && data.members.find(item => item.role === 'owner');
    if (!legacyOwner && data.members.some(item => item.name.toLowerCase() === name.toLowerCase())) reject(409, 'err.nicknameTaken');
    if (!legacyOwner && data.members.length >= 500) reject(409, 'err.memberLimit', termParams());
    return { entry, legacyOwner };
  }
  checkRegistration();
  const passwordHash = await hashPassword(password);
  const { entry, legacyOwner } = checkRegistration();
  const base = legacyOwner
    ? { ...legacyOwner, username, passwordHash, sessions: [] }
    : { id: randomUUID(), username, name, role: isOwner ? 'owner' : entry.role || 'member', passwordHash, joinedAt: Date.now(), sessions: [] };
  const account = startSession(res, base, input.remember, device);
  const members = legacyOwner ? data.members.map(item => item.id === account.id ? account : item) : [...data.members, account];
  const invites = entry && !entry.static ? data.invites.map(item => item.code === entry.code ? { ...item, uses: item.uses + 1 } : item) : data.invites;
  persist({ ...data, members, invites });
  if (legacyOwner) closeRevokedStreams(account);
  notify();
  reply(res, 201, snapshot(account.id));
}

export async function login(res, input, username, device) {
  if (banned('', device)) reject(403, 'err.banned', termParams());
  const account = data.members.find(item => item.username === username);
  if (!account || !(await checkPassword(String(input.password || ''), account.passwordHash))) reject(403, 'err.credentials');
  const current = data.members.find(item => item.id === account.id);
  if (!current || current.passwordHash !== account.passwordHash || current.username !== username) reject(403, 'err.credentials');
  if (banned('', device)) reject(403, 'err.banned', termParams());
  const next = startSession(res, current, input.remember, device, true);
  persist({ ...data, members: data.members.map(item => item.id === next.id ? next : item) });
  closeRevokedStreams(next, notice('notice.replacedLogin'));
  reply(res, 200, snapshot(next.id));
}

// 会长恢复:用 OWNER_CODE 重置频道所有者的密码
export async function recover(res, input, device) {
  if (!matches(text(input.code, 256), ownerCode)) reject(403, 'err.recovery');
  const owner = data.members.find(item => item.role === 'owner');
  if (!owner) reject(404, 'err.noOwner');
  const passwordHash = await hashPassword(validPassword(input.password));
  const current = data.members.find(item => item.id === owner.id && item.role === 'owner');
  if (!current || current.passwordHash !== owner.passwordHash) reject(403, 'err.recovery');
  const next = startSession(res, { ...current, passwordHash, sessions: [] }, input.remember, device);
  persist({ ...data, members: data.members.map(item => item.id === next.id ? next : item) });
  closeRevokedStreams(next);
  reply(res, 200, snapshot(next.id));
}

export async function changeAccount(actor, input, username, key) {
  if (!usernamePattern.test(username || '')) reject(400, 'err.username');
  if (data.members.some(item => item.username === username && item.id !== actor.id)) reject(409, 'err.usernameTaken');
  if (actor.passwordHash && !(await checkPassword(String(input.oldPassword || ''), actor.passwordHash))) reject(403, 'err.oldPassword');
  const passwordHash = await hashPassword(validPassword(input.password));
  const current = who(key);
  if (!current || current.id !== actor.id) reject(401, 'err.join', termParams());
  if (current.passwordHash !== actor.passwordHash) reject(403, 'err.oldPassword');
  if (data.members.some(item => item.username === username && item.id !== current.id)) reject(409, 'err.usernameTaken');
  const next = { ...current, username, passwordHash, sessions: current.sessions.filter(session => session.hash === key) };
  persist({ ...data, members: data.members.map(item => item.id === current.id ? next : item) });
  closeRevokedStreams(next);
}

// 无需登录的接口:注册、登录、会长恢复(都经 limit() 防爆破)
export const open = {
  '/api/register': ({ req, res, input, device }) => {
    const username = text(input.username, 20).toLowerCase();
    return limit(req, username, () => register(res, input, username, device));
  },
  '/api/login': ({ req, res, input, device }) => {
    const username = text(input.username, 20).toLowerCase();
    return limit(req, username, () => login(res, input, username, device));
  },
  '/api/recover': ({ req, res, input, device }) => limit(req, null, () => recover(res, input, device)),
};

export const routes = {
  '/api/logout': ({ res, actor, key }) => {
    const next = { ...actor, sessions: actor.sessions.filter(session => session.hash !== key) };
    persist({ ...data, members: data.members.map(item => item.id === actor.id ? next : item) });
    res.appendHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}`);
    for (const stream of streams.get(actor.id) || []) stream.end();
    return reply(res, 200, { ok: true });
  },
  '/api/account': async ({ req, input, actor, key }) => {
    // 设置或修改用户名与密码;已有密码时需验证原密码
    const username = text(input.username, 20).toLowerCase() || actor.username;
    await limit(req, actor.username || username, () => changeAccount(actor, input, username, key));
  },
  '/api/invites': ({ res, input, actor }) => {
    // 邀请链接:MA 及以上可创建,可设有效天数、次数和默认身份
    if (!isGlobal(actor.role)) reject(403, 'err.createInvite');
    if (input.revoke) {
      const entry = data.invites.find(item => item.code === input.revoke);
      if (entry) persist(withLog({ ...data, invites: data.invites.filter(item => item.code !== entry.code) }, actor, 'log.revokeInvite', null, entry.code));
      return;
    }
    const role = ['member', 'vip', 'guest'].includes(input.role) ? input.role : 'member';
    const days = Math.min(30, Math.max(0, Number(input.days) || 0));
    const maxUses = Math.min(1000, Math.max(0, Number(input.maxUses) || 0));
    const entry = { id: randomUUID(), code: randomBytes(8).toString('base64url'), role, uses: 0, maxUses, expiresAt: days ? Date.now() + days * 86_400_000 : null, by: actor.name, at: Date.now() };
    if (data.invites.length >= 100) reject(409, 'err.inviteLimit');
    persist(withLog({ ...data, invites: [...data.invites, entry] }, actor, 'log.createInvite', null, entry.code));
    notify();
    return reply(res, 201, { code: entry.code });
  },
  '/api/ban': ({ input, actor }) => {
    const subject = data.members.find(item => item.id === input.member);
    if (!subject || !canKickGuild(actor, subject)) reject(403, 'err.banMember');
    const ban = { id: randomUUID(), name: subject.name, devices: subject.devices || [], reason: text(input.reason, 80), by: actor.name, at: Date.now() };
    persist(withLog({ ...data, bans: [...data.bans, ban], members: data.members.filter(item => item.id !== subject.id) }, actor, 'log.ban', subject, ban.reason), next => store.dropUnusedFiles(next, [subject.avatar]));
    leaveRoom(subject.id);
    roomBans.delete(subject.id);
    tell(subject.id, 'kicked', notice('notice.banned', { name: actor.name }));
    for (const stream of [...(streams.get(subject.id) || []), ...(overlays.get(subject.id) || [])]) stream.end();
    streams.delete(subject.id);
    overlays.delete(subject.id);
  },
  '/api/unban': ({ input, actor }) => {
    if (!isGlobal(actor.role)) reject(403, 'err.manageBans');
    const ban = data.bans.find(item => item.id === input.ban);
    if (!ban) reject(404, 'err.banMissing');
    persist(withLog({ ...data, bans: data.bans.filter(item => item !== ban) }, actor, 'log.unban', { name: ban.name }));
  },
  '/api/overlay-key': ({ res, actor }) => {
    // 每次生成都会作废旧链接
    const key = randomBytes(18).toString('hex');
    persist({ ...data, members: data.members.map(item => item.id === actor.id ? { ...item, overlayKey: digest(key) } : item) });
    for (const stream of overlays.get(actor.id) || []) stream.end();
    overlays.delete(actor.id);
    return reply(res, 200, { key });
  },
  '/api/reset-password': async ({ res, input, actor }) => {
    // 仅频道所有者可重置他人密码(已绑定外部身份的成员走外部登录,不可重置):作废对方全部会话,明文临时密码只在本次回复里出现
    const subject = data.members.find(item => item.id === input.member);
    if (!subject || actor.role !== 'owner' || subject.id === actor.id || subject.identities?.length) reject(403, 'err.resetPassword');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const password = Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const passwordHash = await hashPassword(password);
    // 派生期间对方可能已被踢出或改了密码:以最新数据为准
    const current = data.members.find(item => item.id === subject.id);
    const operator = data.members.find(item => item.id === actor.id);
    if (!current || current.passwordHash !== subject.passwordHash || !operator || operator.role !== 'owner' || current.identities?.length) reject(409, 'err.resetPassword');
    const next = { ...current, passwordHash, sessions: [] };
    persist(withLog({ ...data, members: data.members.map(item => item.id === next.id ? next : item) }, operator, 'log.resetPassword', next));
    closeRevokedStreams(next);
    notify();
    return reply(res, 200, { username: next.username || null, password });
  },
};
