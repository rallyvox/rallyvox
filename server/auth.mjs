// 账号:密码派生与校验、登录防爆破、注册(含可选的邮箱验证码)/ 登录 / 会长恢复 / 改密 / 重置密码、邀请链接、黑名单、叠加密钥
import { randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { canBanMembers, canEnter, canKickGuild, canManageInvites, canSeeRoom } from '../public/model.js';
import { t } from '../public/i18n.js';
import { backupStatus, banned, closeRevokedStreams, cookieName, data, defaultGuildId, digest, emailVerifyRequired, finishKick, guildData, guildIdsOf, guildLang, guildView, invite, limitMember, matches, memberMax, needsSetup, notice, notify, origin, overlays, ownerCode, persist, persistGuild, persistUser, pickGuild, purgeTemps, logMeta, registerLimiter, reject, reply, rootCookieDomain, secure, sendSystemMail, setupToken, snapshot, startSession, streams, termParams, text, trustProxy, userById, who, withLog } from './core.mjs';
import { sfuStatus, sfuLocalOnly, voiceProbe } from './sfu.mjs';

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

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derivePassword(password, salt);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
// 登录时用户名不存在(或账号没设密码)就拿这份格式相同的假哈希照样跑一次 scrypt,响应耗时不暴露用户名是否存在
const dummyHash = `scrypt$${randomBytes(16).toString('base64')}$${randomBytes(32).toString('base64')}`;
async function checkPassword(password, stored) {
  const [, salt, hash] = String(stored || '').split('$');
  if (!salt || !hash) return false;
  const actual = await derivePassword(password, Buffer.from(salt, 'base64'));
  return timingSafeEqual(actual, Buffer.from(hash, 'base64'));
}
export function validPassword(password) {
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
    failed = ['err.credentials', 'err.invite', 'err.recovery', 'err.oldPassword', 'err.emailCode', 'err.emailCodeInvalid', 'err.setupToken'].includes(error.code);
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

// 邀请码:数据库中的邀请链接(属于某个社区),或环境变量里的固定邀请码(可选,只作用于默认社区)
export function findInvite(code) {
  if (invite && matches(code, invite)) return { code: invite, role: 'member', static: true, guildId: defaultGuildId() };
  // 临时访客链接(kind: 'temp')不能拿来注册或加入社区
  const item = data.invites.find(entry => entry.code === code && entry.kind !== 'temp');
  if (!item || (item.expiresAt && item.expiresAt <= Date.now()) || (item.maxUses && item.uses >= item.maxUses) || !guildData(item.guildId)) return null;
  return item;
}
// ===== 注册邮箱验证(可选,开关见 core 的 emailVerifyRequired):验证码只存内存,10 分钟有效,最多试错 5 次 =====
// email → { hash, expiresAt, attempts, sentAt };同一邮箱 60 秒内不重发,同一 IP 每小时最多发 10 次
const emailCodes = new Map();
const emailSends = registerLimiter(new Map(), 3_600_000);
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// 改密补绑邮箱(键 `${账号 id}:${邮箱}`)与忘记密码找回(键为邮箱,另记 userId)的验证码各用独立的表,不与注册验证码混用;
// 同一邮箱 60 秒冷却单独记(找回时没有这个邮箱也照记,免得借冷却与否探测邮箱是否注册过)
const bindEmailCodes = new Map();
const resetEmailCodes = new Map();
// 更换已绑定邮箱(键 `${账号 id}:${新邮箱}`),验证码发到新邮箱
const changeEmailCodes = new Map();
const mailCooldowns = registerLimiter(new Map(), 60_000);
const bindSends = registerLimiter(new Map(), 60_000);
setInterval(() => {
  const now = Date.now();
  for (const codes of [emailCodes, bindEmailCodes, resetEmailCodes, changeEmailCodes]) for (const [key, entry] of codes) if (entry.expiresAt <= now) codes.delete(key);
}, 600_000).unref();
const ipOf = req => (trustProxy && req.headers['x-real-ip']) || req.socket.remoteAddress;
// 去首尾空白、转小写后存;最长 120 字符
export function validEmail(value) {
  const email = text(value, 121).toLowerCase();
  if (email.length > 120 || !emailPattern.test(email)) reject(400, 'err.emailInvalid');
  return email;
}
// 校验面板发信配置(站长面板保存与开服向导共用):主机、端口(缺省 465)、加密方式、账号、密码(留空沿用 saved 里已存的,clearPass 清空)、发件人(缺省取账号)
export function smtpConfig(input, saved) {
  const host = text(input.host, 120);
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) reject(400, 'err.smtpHost');
  const port = input.port ?? 465;
  if (!Number.isInteger(port) || port < 1 || port > 65535) reject(400, 'err.params');
  if (!['1', 'starttls', '0'].includes(input.secure)) reject(400, 'err.params');
  const user = text(input.user, 120);
  if (/[\r\n]/.test(user) || (input.pass !== undefined && typeof input.pass !== 'string')) reject(400, 'err.params');
  const pass = input.clearPass === true ? '' : input.pass || saved?.pass || '';
  if (pass.length > 256 || /[\r\n]/.test(pass)) reject(400, 'err.params');
  const from = validEmail(text(input.from, 120) || user);
  return { host, port, secure: input.secure, user, pass, from };
}
const liveCode = email => {
  const entry = emailCodes.get(email);
  return entry && entry.expiresAt > Date.now() ? entry : null;
};
// 核对验证码:错一次记一次,满 5 次这条作废(记录留到过期,60 秒冷却照旧生效)
function checkEmailCode(email, value) {
  const entry = liveCode(email);
  if (!entry || entry.attempts >= 5) reject(403, 'err.emailCode');
  if (typeof value === 'string' && /^\d{6}$/.test(value) && timingSafeEqual(Buffer.from(digest(value)), Buffer.from(entry.hash))) return;
  emailCodes.set(email, { ...entry, attempts: entry.attempts + 1 });
  reject(403, 'err.emailCode');
}
// 发验证码:先认邀请码(会长恢复码注册免验证,不能拿来触发发信),再认邮箱、查重、冷却与 IP 限额,最后才发信
async function sendEmailCode(req, res, input) {
  if (!emailVerifyRequired()) reject(400, 'err.emailVerifyDisabled');
  const entry = findInvite(text(input.invite, 128));
  if (!entry) reject(403, 'err.invite');
  const email = validEmail(input.email);
  if (data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  const now = Date.now();
  const previous = liveCode(email);
  if (previous && now - previous.sentAt < 60_000) reject(429, 'err.emailCooldown');
  limitMember(emailSends, (trustProxy && req.headers['x-real-ip']) || req.socket.remoteAddress, 3_600_000, 10, 'err.attempts');
  const code = String(randomInt(100000, 1_000_000));
  const record = { hash: digest(code), expiresAt: now + 600_000, attempts: 0, sentAt: now };
  emailCodes.set(email, record);
  const g = guildData(entry.guildId);
  const lang = ['zh-CN', 'en'].includes(input.lang) ? input.lang : guildLang(g);
  try {
    await sendSystemMail({ to: email, subject: t(lang, 'mail.codeSubject', { product: t(lang, 'product.name') }), text: t(lang, 'mail.codeText', { guild: guildView(g).name, code }) });
  } catch (error) {
    // 发信失败:撤回这次的验证码与冷却(IP 限额照算),原因只记日志
    if (emailCodes.get(email) === record) {
      if (previous) emailCodes.set(email, previous);
      else emailCodes.delete(email);
    }
    console.warn('验证码邮件发送失败', error.message);
    reject(502, 'err.emailSendFailed');
  }
  return reply(res, 200, { ok: true, cooldown: 60 });
}

// ===== 改密补绑邮箱与忘记密码找回的验证码(只在邮箱验证开启时可用):10 分钟有效,错满 5 次立即作废 =====
const mailLang = input => (['zh-CN', 'en'].includes(input.lang) ? input.lang : 'zh-CN');
// 生成 6 位码存进 codes 并发信(kind:bind 补绑 / reset 找回);发信失败撤回这条码,原因只记日志
async function mailCode(codes, key, { email, userId, name, lang, kind }) {
  const code = String(randomInt(100000, 1_000_000));
  const now = Date.now();
  const record = { hash: digest(code), userId, expiresAt: now + 600_000, attempts: 0, sentAt: now };
  codes.set(key, record);
  try {
    await sendSystemMail({ to: email, subject: t(lang, `mail.${kind}Subject`, { product: t(lang, 'product.name') }), text: t(lang, `mail.${kind}Text`, { name, code }) });
  } catch (error) {
    if (codes.get(key) === record) codes.delete(key);
    console.warn('验证码邮件发送失败', error.message);
    reject(502, 'err.emailSendFailed');
  }
}
// 核对验证码:不存在、过期或不匹配统一 400 err.emailCodeInvalid(不暴露邮箱是否存在);不匹配记一次,满 5 次立即删掉
function checkCode(codes, key, value) {
  const entry = codes.get(key);
  if (!entry || entry.expiresAt <= Date.now()) reject(400, 'err.emailCodeInvalid');
  if (typeof value === 'string' && /^\d{6}$/.test(value) && timingSafeEqual(Buffer.from(digest(value)), Buffer.from(entry.hash))) return entry;
  if (entry.attempts + 1 >= 5) codes.delete(key);
  else codes.set(key, { ...entry, attempts: entry.attempts + 1 });
  reject(400, 'err.emailCodeInvalid');
}
// 改密补绑:已登录、还没绑邮箱的账号获取绑定验证码。每账号每分钟 3 次、同邮箱 60 秒冷却、每 IP 每小时 10 次(与注册发码共用 IP 额度)
async function sendBindCode(req, res, input, user) {
  if (!emailVerifyRequired()) reject(400, 'err.emailVerifyOff');
  if (user.email) reject(409, 'err.emailAlreadyBound');
  const email = validEmail(input.email);
  if (data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  limitMember(bindSends, user.id, 60_000, 3, 'err.attempts');
  limitMember(mailCooldowns, `bind:${email}`, 60_000, 1, 'err.emailCooldown');
  limitMember(emailSends, ipOf(req), 3_600_000, 10, 'err.attempts');
  await mailCode(bindEmailCodes, `${user.id}:${email}`, { email, userId: user.id, name: user.username || user.name, lang: mailLang(input), kind: 'bind' });
  return reply(res, 200, { ok: true, cooldown: 60 });
}
// 更换已绑定邮箱:邮箱验证开启且已绑邮箱时,向新邮箱发验证码(新邮箱须格式正确、与当前不同、没被占用);冷却与限额同补绑
function changeTarget(input, user) {
  if (!emailVerifyRequired()) reject(400, 'err.emailVerifyOff');
  if (!user.email) reject(409, 'err.emailNotBound');
  const email = validEmail(input.email);
  if (email === user.email) reject(400, 'err.emailSame');
  if (data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  return email;
}
async function sendChangeCode(req, res, input, user) {
  const email = changeTarget(input, user);
  limitMember(bindSends, user.id, 60_000, 3, 'err.attempts');
  limitMember(mailCooldowns, `change:${email}`, 60_000, 1, 'err.emailCooldown');
  limitMember(emailSends, ipOf(req), 3_600_000, 10, 'err.attempts');
  await mailCode(changeEmailCodes, `${user.id}:${email}`, { email, userId: user.id, name: user.username || user.name, lang: mailLang(input), kind: 'change' });
  return reply(res, 200, { ok: true, cooldown: 60 });
}
// 凭当前密码(已设密码的账号必填)+ 新邮箱验证码换绑
async function changeEmail(input, user, key) {
  const email = changeTarget(input, user);
  if (user.passwordHash && !(await checkPassword(String(input.password || ''), user.passwordHash))) reject(403, 'err.oldPassword');
  const codeKey = `${user.id}:${email}`;
  const entry = checkCode(changeEmailCodes, codeKey, input.code);
  // 派生期间:账号改了密码或邮箱、新邮箱被别人抢先占用,或这条码已被并发的另一次请求用掉
  const current = who(key);
  if (!current || current.id !== user.id || current.passwordHash !== user.passwordHash || current.email !== user.email || changeEmailCodes.get(codeKey)?.hash !== entry.hash) reject(400, 'err.emailCodeInvalid');
  if (data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  changeEmailCodes.delete(codeKey);
  persistUser(user.id, { email });
}
// 忘记密码:不论邮箱是否注册过都记冷却、都回同样的 200;注册过才真的发信(发信失败 502)
async function sendResetCode(req, res, input) {
  if (!emailVerifyRequired()) reject(400, 'err.emailVerifyOff');
  const email = validEmail(input.email);
  limitMember(mailCooldowns, `reset:${email}`, 60_000, 1, 'err.emailCooldown');
  limitMember(emailSends, ipOf(req), 3_600_000, 10, 'err.attempts');
  const account = data.users.find(item => item.email === email);
  if (account) await mailCode(resetEmailCodes, email, { email, userId: account.id, name: account.username || account.name, lang: mailLang(input), kind: 'reset' });
  return reply(res, 200, { ok: true, cooldown: 60 });
}
// 凭邮箱 + 重置码重设密码:作废全部旧会话(踢掉旧设备),签发新会话并登录
async function resetPassword(res, input, device) {
  if (!emailVerifyRequired()) reject(400, 'err.emailVerifyOff');
  const email = validEmail(input.email);
  const password = validPassword(input.password);
  const entry = checkCode(resetEmailCodes, email, input.code);
  const passwordHash = await hashPassword(password);
  // 派生期间账号可能换了邮箱、被删,或这条码已被并发的另一次请求用掉
  const current = userById(entry.userId);
  if (!current || current.email !== email || resetEmailCodes.get(email)?.hash !== entry.hash) reject(400, 'err.emailCodeInvalid');
  const next = startSession(res, { ...current, passwordHash, sessions: [] }, input.remember, device, true);
  persist({ ...data, users: data.users.map(item => item.id === next.id ? next : item) });
  resetEmailCodes.delete(email);
  closeRevokedStreams(next);
  reply(res, 200, snapshot(next.id, guildData(pickGuild(next))));
}

// 邀请用掉一次(固定邀请码不计次)
export const useInvite = (invites, entry) => (entry && !entry.static ? invites.map(item => item.code === entry.code ? { ...item, uses: item.uses + 1 } : item) : invites);
// 加入社区的成员关系(新成员的默认身份由邀请决定)
export const newMembership = (guildId, userId, role) => ({ id: `${guildId}:${userId}`, guildId, userId, role, joinedAt: Date.now() });

export async function register(res, input, username, device) {
  const code = text(input.invite, 128);
  const name = text(input.name, 128) || username;
  const password = validPassword(input.password);
  const isOwner = matches(code, ownerCode);
  // 邮箱验证开启时,邀请注册须带邮箱与验证码;会长恢复码注册免验证(服主不会被自己锁在门外)
  const email = !isOwner && emailVerifyRequired() ? validEmail(input.email) : null;
  // 会长恢复码只作用于默认社区:默认社区还没有(设了密码的)频道所有者时,注册者成为其所有者兼站长
  function checkRegistration() {
    const entry = isOwner ? null : findInvite(code);
    if (!isOwner && !entry) reject(403, 'err.invite');
    const guildId = isOwner ? defaultGuildId() : entry.guildId;
    const g = guildData(guildId);
    if (isOwner && g.members.some(item => item.role === 'owner' && item.passwordHash)) reject(409, 'err.ownerExists');
    if (!usernamePattern.test(username)) reject(400, 'err.username');
    if (!isOwner && banned(g, name, device)) reject(403, 'err.banned', termParams(g.settings));
    if (data.users.some(item => item.username === username)) reject(409, 'err.usernameTaken');
    // 一个邮箱只能注册一个账号(派生密码前后都查,并发注册同一邮箱时后到的被拒)
    if (email && data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
    // 旧版无密码的会长账号用恢复码接管，保留原昵称。
    const legacyOwner = isOwner && g.members.find(item => item.role === 'owner');
    if (!legacyOwner && data.users.some(item => item.name.toLowerCase() === name.toLowerCase())) reject(409, 'err.nicknameTaken');
    if (!legacyOwner && g.members.filter(item => !item.temp).length >= memberMax) reject(409, 'err.memberLimit', termParams(g.settings));
    return { entry, legacyOwner, guildId };
  }
  checkRegistration();
  if (email) checkEmailCode(email, input.emailCode);
  const passwordHash = await hashPassword(password);
  const { entry, legacyOwner, guildId } = checkRegistration();
  const now = Date.now();
  const base = legacyOwner
    ? { ...userById(legacyOwner.id), username, passwordHash, sessions: [], superAdmin: true }
    : { id: randomUUID(), username, name, passwordHash, createdAt: now, sessions: [], ...(isOwner && { superAdmin: true }), ...(email && { email }), lastGuildId: guildId };
  const account = startSession(res, base, input.remember, device);
  const users = legacyOwner ? data.users.map(item => item.id === account.id ? account : item) : [...data.users, account];
  const memberships = legacyOwner ? data.memberships : [...data.memberships, newMembership(guildId, account.id, isOwner ? 'owner' : entry.role || 'member')];
  const guilds = isOwner ? data.guilds.map(item => item.id === guildId ? { ...item, ownerId: account.id } : item) : data.guilds;
  persist({ ...data, users, memberships, guilds, invites: useInvite(data.invites, entry) });
  if (email) emailCodes.delete(email);
  if (legacyOwner) closeRevokedStreams(account);
  notify();
  reply(res, 201, snapshot(account.id, guildData(guildId)));
}

export async function login(res, input, username, device) {
  // 黑名单按社区隔离,只挡进入 / 重新加入对应社区,不挡登录本身
  const account = data.users.find(item => item.username === username);
  const valid = await checkPassword(String(input.password || ''), account?.passwordHash || dummyHash);
  if (!account || !valid) reject(403, 'err.credentials');
  const current = data.users.find(item => item.id === account.id);
  if (!current || current.passwordHash !== account.passwordHash || current.username !== username) reject(403, 'err.credentials');
  const next = startSession(res, current, input.remember, device, true);
  persist({ ...data, users: data.users.map(item => item.id === next.id ? next : item) });
  closeRevokedStreams(next, notice('notice.replacedLogin'));
  reply(res, 200, snapshot(next.id, guildData(pickGuild(next))));
}

// 站长恢复:用 OWNER_CODE 重置站长的密码(站长不一定是任何社区的频道所有者);老库没有站长时才回落默认社区的频道所有者
export async function recover(res, input, device) {
  if (!matches(text(input.code, 256), ownerCode)) reject(403, 'err.recovery');
  const ownerOf = () => data.users.find(item => item.superAdmin) || guildData(defaultGuildId()).members.find(item => item.role === 'owner');
  const owner = ownerOf();
  if (!owner) reject(404, 'err.noOwner');
  const passwordHash = await hashPassword(validPassword(input.password));
  const current = ownerOf();
  if (!current || current.id !== owner.id || current.passwordHash !== owner.passwordHash) reject(403, 'err.recovery');
  const next = startSession(res, { ...userById(current.id), passwordHash, sessions: [] }, input.remember, device);
  persist({ ...data, users: data.users.map(item => item.id === next.id ? next : item) });
  closeRevokedStreams(next);
  reply(res, 200, snapshot(next.id, guildData(pickGuild(next))));
}

// ===== 首次开服向导:全新空库时凭一次性密钥(setupToken)或 OWNER_CODE 创建第一位站长,可选同时把默认社区交给他 =====
const setupKey = value => matches(value, setupToken) || matches(value, ownerCode);
const hostOf = req => (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
// 环境体检:初始化完成后只回 { needsSetup: false },不再透露任何配置
function setupStatus(req, res) {
  if (!needsSetup()) return reply(res, 200, { needsSetup: false });
  const https = req.headers['x-forwarded-proto'] === 'https' || origin.startsWith('https://') || ['localhost', '127.0.0.1', '[::1]'].includes(hostOf(req));
  const sfu = sfuStatus();
  return reply(res, 200, { needsSetup: true, https, origin: origin || `http://${req.headers.host}`,
    sfu: { enabled: sfu.enabled, running: sfu.running, workers: sfu.workers, port: sfu.port, localOnly: sfuLocalOnly },
    backup: { enabled: backupStatus.enabled, intervalHours: backupStatus.intervalHours, keep: backupStatus.keep },
    defaultGuildName: guildView(guildData(defaultGuildId())).name });
}
async function setup(res, input, device) {
  if (!needsSetup()) reject(409, 'err.setupDone');
  if (!setupKey(text(input.token, 256))) reject(403, 'err.setupToken');
  const username = text(input.username, 20).toLowerCase();
  if (!usernamePattern.test(username)) reject(400, 'err.username');
  const name = text(input.name, 128) || username;
  const password = validPassword(input.password);
  const email = text(input.email, 121) ? validEmail(input.email) : null;
  const siteName = text(input.siteName, 28);
  const createGuild = input.createGuild !== false;
  const guild = {};
  if (createGuild) {
    guild.name = text(input.guildName, 28);
    const term = text(input.term, 4);
    const termEn = text(input.termEn, 24);
    // 称呼与新建社区同一套规则;留空不改(沿用默认称呼)
    if (term && !/^[\p{Script=Han}A-Za-z0-9]{1,4}$/u.test(term)) reject(400, 'err.term');
    if (termEn && !/^[A-Za-z0-9 ]{1,24}$/.test(termEn)) reject(400, 'err.termEn');
    if (input.accent !== undefined && input.accent !== '' && !/^#[0-9a-f]{6}$/i.test(input.accent)) reject(400, 'err.params');
    if (term) guild.term = term;
    if (termEn) guild.termEn = termEn;
    guild.accent = (input.accent || '').toLowerCase();
    guild.publicJoin = input.publicJoin === true;
  }
  const smtp = input.smtp?.host ? smtpConfig(input.smtp, null) : null;
  const passwordHash = await hashPassword(password);
  // 派生期间另一次提交可能已完成初始化
  if (!needsSetup()) reject(409, 'err.setupDone');
  if (data.users.some(item => item.username === username)) reject(409, 'err.usernameTaken');
  const guildId = defaultGuildId();
  const now = Date.now();
  const base = { id: randomUUID(), username, name, passwordHash, createdAt: now, sessions: [], superAdmin: true, ...(email && { email }), ...(createGuild && { lastGuildId: guildId }) };
  const account = startSession(res, base, true, device, true);
  const system = { ...data.system, siteName, ...(smtp && { smtp }), ...(!createGuild && { allowUserCreateGuild: input.allowUserCreateGuild === true }) };
  let next = { ...data, users: [...data.users, account], system };
  let inviteCode = null;
  if (createGuild) {
    // 首个社区:沿用默认社区,站长成为其频道所有者,并生成一条 7 天、最多 50 次的成员邀请
    inviteCode = randomBytes(8).toString('base64url');
    const entry = { id: randomUUID(), guildId, code: inviteCode, role: 'member', uses: 0, maxUses: 50, expiresAt: now + 7 * 86_400_000, by: name, at: now };
    next = { ...next, guilds: data.guilds.map(item => item.id === guildId ? { ...item, ...guild, name: guild.name || item.name, ownerId: account.id } : item),
      memberships: [...data.memberships, newMembership(guildId, account.id, 'owner')], invites: [...data.invites, entry] };
  }
  persist(next);
  notify();
  const g = guildData(guildId);
  reply(res, 201, { state: snapshot(account.id, g), inviteCode, guildNumber: createGuild ? g.settings.number : null });
}

export async function changeAccount(actor, input, username, key) {
  if (!usernamePattern.test(username || '')) reject(400, 'err.username');
  if (data.users.some(item => item.username === username && item.id !== actor.id)) reject(409, 'err.usernameTaken');
  // 开启邮箱验证后,还没绑邮箱的账号改密须同时验证并绑定邮箱;已绑或没开启时不读 email / emailCode
  const email = emailVerifyRequired() && !actor.email ? validEmail(input.email) : null;
  if (email && data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  if (actor.passwordHash && !(await checkPassword(String(input.oldPassword || ''), actor.passwordHash))) reject(403, 'err.oldPassword');
  if (email) checkCode(bindEmailCodes, `${actor.id}:${email}`, input.emailCode);
  const passwordHash = await hashPassword(validPassword(input.password));
  const current = who(key);
  if (!current || current.id !== actor.id) reject(401, 'err.join', termParams());
  if (current.passwordHash !== actor.passwordHash) reject(403, 'err.oldPassword');
  if (data.users.some(item => item.username === username && item.id !== current.id)) reject(409, 'err.usernameTaken');
  // 派生期间邮箱被别人抢先注册 / 绑定,或本账号已绑上了别的邮箱
  if (email && current.email) reject(409, 'err.emailAlreadyBound');
  if (email && data.users.some(item => item.email === email)) reject(409, 'err.emailTaken');
  const next = { ...current, username, passwordHash, sessions: current.sessions.filter(session => session.hash === key), ...(email && { email }) };
  persist({ ...data, users: data.users.map(item => item.id === current.id ? next : item) });
  if (email) bindEmailCodes.delete(`${actor.id}:${email}`);
  closeRevokedStreams(next);
}

// ===== 临时访客链接(存在 invites 里,kind: 'temp'):限时、锁定单一频道、免注册;访客账号到期或离线即物理删除(见 core 的 cleanTemps) =====
// 还能用的临时链接:没过期、没用尽、绑定的频道还在
export const liveTempLink = code => data.invites.find(item => item.kind === 'temp' && item.code === code && item.expiresAt > Date.now() && (!item.maxUses || item.uses < item.maxUses) && data.rooms.some(room => room.id === item.roomId));
// 创建临时链接(界面与 Bot 共用):hours 1–24(默认 6)、maxUses 0–200(0 不限)、label 最长 24 字、allowTalk 默认 true;每社区未过期的最多 20 条。
// visible:界面创建时只能绑定操作者看得到且进得去的频道(看不到的按不存在处理);Bot 不限
export function createTempLink(g, actor, input, visible) {
  const room = g.rooms.find(item => item.id === input.roomId);
  if (!room || (visible && !visible(room))) reject(404, 'err.roomMissing');
  const hours = input.hours ?? 6;
  const maxUses = input.maxUses ?? 0;
  if (!Number.isInteger(hours) || hours < 1 || hours > 24 || !Number.isInteger(maxUses) || maxUses < 0 || maxUses > 200) reject(400, 'err.params');
  if (input.allowTalk !== undefined && typeof input.allowTalk !== 'boolean') reject(400, 'err.params');
  const now = Date.now();
  if (g.invites.filter(item => item.kind === 'temp' && item.expiresAt > now).length >= 20) reject(409, 'err.tempLinkLimit');
  const link = { id: randomUUID(), guildId: g.id, kind: 'temp', code: randomBytes(8).toString('base64url'), roomId: room.id, label: text(input.label, 24), allowTalk: input.allowTalk !== false, maxUses, uses: 0, expiresAt: now + hours * 3_600_000, by: actor.name, at: now };
  persistGuild(g, withLog({ ...g, invites: [...g.invites, link] }, actor, 'log.tempLinkCreate', { name: room.name }, link.label, {}, logMeta(g, [room.id])));
  return link;
}
// 吊销临时链接;purge 为真时一并清退经它进来的临时访客。返回清退人数。
// visible(可选,下同):界面上非 OW / 站长只能动绑定频道看得到的链接与访客,看不到的按不存在处理;Bot 不传,全量
export function revokeTempLink(g, actor, id, purge, visible) {
  const link = g.invites.find(item => item.kind === 'temp' && item.id === id && (!visible || visible(g.rooms.find(room => room.id === item.roomId))));
  if (!link) reject(404, 'err.tempLinkMissing');
  const count = purge ? purgeTemps(g.members.filter(item => item.temp?.linkId === link.id).map(item => item.id), 'notice.tempPurged') : 0;
  const fresh = guildData(g.id);
  persistGuild(fresh, withLog({ ...fresh, invites: fresh.invites.filter(item => item.id !== link.id) }, actor, 'log.tempLinkRevoke', { name: link.label || link.code }, '', {}, logMeta(fresh, [link.roomId])));
  return count;
}
// 一键清场:{ linkId } 只清退经某条链接进来的(revoke 顺带吊销它);不带 linkId 清退本社区全部临时访客(revokeAll 顺带吊销全部临时链接)。只记 1 条汇总日志
export function purgeGuildTemps(g, actor, input, visible) {
  const seen = roomId => !visible || visible(g.rooms.find(room => room.id === roomId));
  const link = input.linkId === undefined ? null : g.invites.find(item => item.kind === 'temp' && item.id === input.linkId && seen(item.roomId));
  if (input.linkId !== undefined && !link) reject(404, 'err.tempLinkMissing');
  const revoke = link ? input.revoke === true : input.revokeAll === true;
  const revoked = new Set(revoke ? g.invites.filter(item => item.kind === 'temp' && (!link || item === link) && seen(item.roomId)).map(item => item.id) : []);
  const purged = purgeTemps(g.members.filter(item => item.temp && (!link || item.temp.linkId === link.id) && seen(item.temp.roomId)).map(item => item.id), 'notice.tempPurged');
  const fresh = guildData(g.id);
  persistGuild(fresh, withLog({ ...fresh, invites: fresh.invites.filter(item => !revoked.has(item.id)) }, actor, 'log.tempPurge', null, '', { count: purged }, link && logMeta(fresh, [link.roomId])));
  return { purged, revoked: revoked.size };
}
// 界面上管理临时链接的可见范围:OW 与站长不限,其余(MA / VP)只限绑定频道看得到的
const tempScope = (actor, user, g) => (actor.role === 'owner' || user.superAdmin ? undefined : room => canSeeRoom(actor, room, guildView(g), g.rooms));
// 凭临时链接免注册加入:昵称 1–128 字,重名自动加 #2… 后缀;按昵称 + 设备查本社区黑名单;每社区同时最多 200 名临时访客(不占永久成员名额 MEMBER_MAX)
async function tempJoin(res, input, device) {
  const link = liveTempLink(text(input.code, 64));
  if (!link) reject(403, 'err.tempExpired');
  const g = guildData(link.guildId);
  const base = text(input.name, 128);
  if (!base) reject(400, 'err.tempName');
  if (banned(g, base, device)) reject(403, 'err.banned', termParams(g.settings));
  if (g.members.filter(item => item.temp).length >= 200) reject(409, 'err.tempLimit');
  let name = base;
  for (let n = 2; data.users.some(item => item.name.toLowerCase() === name.toLowerCase()); n++) name = `${base}#${n}`;
  const temp = { guildId: g.id, linkId: link.id, roomId: link.roomId, expiresAt: link.expiresAt, allowTalk: link.allowTalk };
  const account = startSession(res, { id: randomUUID(), name, createdAt: Date.now(), sessions: [], temp, lastGuildId: g.id }, true, device, true, link.expiresAt);
  persist({ ...data, users: [...data.users, account], memberships: [...data.memberships, { ...newMembership(g.id, account.id, 'guest'), temp }],
    invites: data.invites.map(item => (item.id === link.id ? { ...item, uses: item.uses + 1 } : item)) });
  notify();
  reply(res, 201, snapshot(account.id, guildData(g.id)));
}

// 无需登录的接口:注册、登录、会长恢复、注册邮箱验证码(都经 limit() 防爆破)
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
  '/api/auth/email-code': ({ req, res, input }) => limit(req, null, () => sendEmailCode(req, res, input)),
  // 临时访客免注册加入(凭 #temp=<码>)
  '/api/temp-join': ({ req, res, input, device }) => limit(req, null, () => tempJoin(res, input, device)),
  // 忘记密码:邮箱验证码找回(只在邮箱验证开启时可用;站长的 /api/recover 不受影响)
  '/api/auth/reset-code': ({ req, res, input }) => limit(req, null, () => sendResetCode(req, res, input)),
  '/api/auth/reset-password': ({ req, res, input, device }) => limit(req, null, () => resetPassword(res, input, device)),
  // 首次开服向导:提交初始化、语音 UDP 连通性自测(都只在全新空库时可用,凭一次性密钥或 OWNER_CODE)
  '/api/setup': ({ req, res, input, device }) => limit(req, null, () => setup(res, input, device)),
  '/api/setup/probe': ({ req, res, input }) => limit(req, null, () => {
    if (!needsSetup()) reject(409, 'err.setupDone');
    if (!setupKey(text(input.token, 256))) reject(403, 'err.setupToken');
    return voiceProbe(req, res, input, `setup:${ipOf(req)}`);
  }),
};

// 请求体解析前分发的接口(键为「方法 路径」)
export const early = {
  'GET /api/setup/status': ({ req, res }) => setupStatus(req, res),
};

export const routes = {
  '/api/logout': ({ req, res, user, key }) => {
    const next = { ...user, sessions: user.sessions.filter(session => session.hash !== key) };
    persist({ ...data, users: data.users.map(item => item.id === user.id ? next : item) });
    // 单域与根域名两条都清(从单域升级到根域名 Cookie、或从普通模式切到独立门户后都不留残余)
    res.appendHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}`);
    if (rootCookieDomain(req)) res.appendHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}${rootCookieDomain(req)}`);
    for (const stream of streams.get(user.id) || []) stream.end();
    return reply(res, 200, { ok: true });
  },
  '/api/account': async ({ req, input, user, key }) => {
    // 设置或修改用户名与密码;已有密码时需验证原密码
    const username = text(input.username, 20).toLowerCase() || user.username;
    await limit(req, user.username || username, () => changeAccount(user, input, username, key));
  },
  // 改密补绑邮箱:获取绑定验证码
  '/api/account/email-code': ({ req, res, input, user }) => sendBindCode(req, res, input, user),
  // 更换已绑定邮箱:获取新邮箱的验证码、凭当前密码与验证码换绑
  '/api/account/change-email-code': ({ req, res, input, user }) => sendChangeCode(req, res, input, user),
  '/api/account/change-email': ({ req, input, user, key }) => limit(req, user.username || user.id, () => changeEmail(input, user, key)),
  '/api/invites': ({ res, input, actor, g }) => {
    // 邀请链接(属于本社区):MA 及以上或持「管理邀请」能力可创建,可设有效天数、次数和默认身份
    if (!canManageInvites(actor, g.settings.groups)) reject(403, 'err.createInvite');
    if (input.revoke) {
      const entry = g.invites.find(item => item.code === input.revoke && item.kind !== 'temp');
      if (entry) persistGuild(g, withLog({ ...g, invites: g.invites.filter(item => item.code !== entry.code) }, actor, 'log.revokeInvite', null, entry.code));
      return;
    }
    const role = ['member', 'vip', 'guest'].includes(input.role) ? input.role : 'member';
    const days = Math.min(30, Math.max(0, Number(input.days) || 0));
    const maxUses = Math.min(1000, Math.max(0, Number(input.maxUses) || 0));
    const entry = { id: randomUUID(), guildId: g.id, code: randomBytes(8).toString('base64url'), role, uses: 0, maxUses, expiresAt: days ? Date.now() + days * 86_400_000 : null, by: actor.name, at: Date.now() };
    if (g.invites.length >= 100) reject(409, 'err.inviteLimit');
    persistGuild(g, withLog({ ...g, invites: [...g.invites, entry] }, actor, 'log.createInvite', null, entry.code));
    notify();
    return reply(res, 201, { code: entry.code });
  },
  // 临时访客链接:MA 及以上、持「管理邀请」能力或站长可创建 / 吊销;{ revoke: 链接 id, purge? } 吊销,否则按 roomId / hours / label / maxUses / allowTalk 创建
  '/api/temp-links': ({ res, input, actor, user, g }) => {
    if (!canManageInvites(actor, g.settings.groups) && !user.superAdmin) reject(403, 'err.tempPermission');
    const guild = guildView(g);
    if (input.revoke !== undefined) {
      const purged = revokeTempLink(g, actor, input.revoke, input.purge === true, tempScope(actor, user, g));
      notify();
      return reply(res, 200, { ok: true, purged });
    }
    const link = createTempLink(g, actor, input, room => canSeeRoom(actor, room, guild, g.rooms) && canEnter(actor, room, guild, g.rooms));
    notify();
    return reply(res, 201, { link });
  },
  '/api/temp-links/purge': ({ res, input, actor, user, g }) => {
    if (!canManageInvites(actor, g.settings.groups) && !user.superAdmin) reject(403, 'err.tempPermission');
    const result = purgeGuildTemps(g, actor, input, tempScope(actor, user, g));
    notify();
    return reply(res, 200, { ok: true, ...result });
  },
  '/api/ban': ({ input, actor, g }) => {
    // 拉黑只作用于本社区:移出本社区并禁止再加入,全局账号保留
    const subject = g.members.find(item => item.id === input.member);
    if (!subject || !canKickGuild(actor, subject, g.settings.groups)) reject(403, 'err.banMember');
    // 顺带记下对方绑定的外部身份(如 EVE 角色):换号走 SSO / 外部同步也进不来
    const ban = { id: randomUUID(), guildId: g.id, userId: subject.id, name: subject.name, devices: subject.devices || [], externalIds: (subject.identities || []).map(item => `${item.provider}:${item.id}`), reason: text(input.reason, 80), by: actor.name, at: Date.now() };
    persistGuild(g, withLog({ ...g, bans: [...g.bans, ban], members: g.members.filter(item => item.id !== subject.id) }, actor, 'log.ban', subject, ban.reason));
    finishKick(g, subject, actor, notice('notice.banned', { name: actor.name }));
  },
  '/api/unban': ({ input, actor, g }) => {
    if (!canBanMembers(actor, g.settings.groups)) reject(403, 'err.manageBans');
    const ban = g.bans.find(item => item.id === input.ban);
    if (!ban) reject(404, 'err.banMissing');
    persistGuild(g, withLog({ ...g, bans: g.bans.filter(item => item !== ban) }, actor, 'log.unban', { name: ban.name }));
  },
  '/api/overlay-key': ({ res, user }) => {
    // 每次生成都会作废旧链接;叠加密钥属于全局账号(叠加页显示本人当前语音所在频道)
    const key = randomBytes(18).toString('hex');
    persistUser(user.id, { overlayKey: digest(key) });
    for (const stream of overlays.get(user.id) || []) stream.end();
    overlays.delete(user.id);
    return reply(res, 200, { key });
  },
  '/api/reset-password': async ({ res, input, actor, user, g }) => {
    // 重置他人密码(已绑定外部身份的成员走外部登录,不可重置):作废对方全部会话,明文临时密码只在本次回复里出现。
    // 密码是全局账号的:对方只加入了本社区且不是站长时,本社区频道所有者可重置;否则(还在别的社区,或是站长)只有站长可以
    const allowed = (operator, subject) => Boolean(operator && subject && subject.id !== operator.id && !subject.identities?.length
      && (operator.superAdmin || (operator.role === 'owner' && !subject.superAdmin && guildIdsOf(subject.id).length === 1)));
    const subject = g.members.find(item => item.id === input.member);
    if (!subject || subject.temp || subject.id === actor.id || subject.identities?.length || (actor.role !== 'owner' && !user.superAdmin)) reject(403, 'err.resetPassword');
    if (!allowed({ ...actor, superAdmin: user.superAdmin }, subject)) reject(403, 'err.resetPasswordCross');
    // 开了邮箱验证且对方已绑邮箱:由本人用邮箱验证码自助找回,管理员不代为重置
    if (emailVerifyRequired() && subject.email) reject(403, 'err.resetPasswordUseEmail');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const password = Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const passwordHash = await hashPassword(password);
    // 派生期间对方可能已被踢出、加入了别的社区或改了密码:以最新数据为准
    const fresh = guildData(g.id);
    const current = fresh?.members.find(item => item.id === subject.id);
    const operator = fresh?.members.find(item => item.id === actor.id);
    if (!current || current.passwordHash !== subject.passwordHash || !operator || !allowed({ ...operator, superAdmin: userById(actor.id)?.superAdmin }, current)
      || (emailVerifyRequired() && current.email)) reject(409, 'err.resetPassword');
    const next = { ...userById(current.id), passwordHash, sessions: [] };
    persistGuild(fresh, withLog(fresh, operator, 'log.resetPassword', next), () => {});
    persist({ ...data, users: data.users.map(item => item.id === next.id ? next : item) });
    // 在线的本人收到明确提示(谁重置了密码),不静默断线
    closeRevokedStreams(next, notice('notice.passwordReset', { name: operator.name }));
    notify();
    return reply(res, 200, { username: next.username || null, password });
  },
};
