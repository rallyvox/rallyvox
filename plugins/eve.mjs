// EVE Online(欧服宁静 Tranquility)集成:SSO v2(OAuth2 + PKCE)、JWT 验签、公开 ESI 与身份规则
// 零依赖:只用 Node 内置模块。环境变量 EVE_SSO_BASE / EVE_ESI_BASE 仅供本地 Mock 测试
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { rank } from '../public/model.js';

export const ssoBase = (process.env.EVE_SSO_BASE || 'https://login.eveonline.com').replace(/\/$/, '');
export const esiBase = (process.env.EVE_ESI_BASE || 'https://esi.evetech.net').replace(/\/$/, '');
const issuers = ['login.eveonline.com', 'https://login.eveonline.com', ssoBase];
const headers = { 'User-Agent': 'RallyVox (self-hosted voice server)', Accept: 'application/json' };
const base64url = buffer => buffer.toString('base64url');

// ===== SSO =====
export function pkce() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

// scope 为空:只确认角色身份,不申请任何 ESI 权限
export function authorizeUrl({ clientId, redirectUri, state, challenge }) {
  const url = new URL(`${ssoBase}/v2/oauth/authorize`);
  for (const [key, value] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: '', state, code_challenge: challenge, code_challenge_method: 'S256' })) url.searchParams.set(key, value);
  return url.href;
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok) throw Object.assign(new Error(`EVE ${response.status} ${url}`), { status: response.status });
  return response.json();
}

// 用授权码换令牌;令牌只用于验明身份,不保存
export async function exchangeCode({ code, verifier, clientId, clientSecret }) {
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier });
  const auth = {};
  if (clientSecret) auth.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else form.set('client_id', clientId);
  const token = await request(`${ssoBase}/v2/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...auth }, body: form });
  return token.access_token;
}

// JWKS 缓存 1 小时;找不到 kid 时强制刷新一次(CCP 轮换密钥)
let jwks = { keys: [], at: 0 };
async function signingKey(kid) {
  const find = () => jwks.keys.find(key => key.kid === kid && key.alg === 'RS256');
  if (!find() || Date.now() - jwks.at > 3_600_000) jwks = { keys: (await request(`${ssoBase}/oauth/jwks`)).keys || [], at: Date.now() };
  const jwk = find();
  if (!jwk) throw new Error('EVE SSO 签名密钥不存在');
  return createPublicKey({ key: jwk, format: 'jwk' });
}

// RS256 验签并校验 exp / iss / aud,返回角色 id 与名字
export async function verifyToken(token, clientId) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('JWT 格式错误');
  const [header, payload] = parts.slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url').toString()));
  if (header.alg !== 'RS256') throw new Error('JWT 算法不支持');
  if (!verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), await signingKey(header.kid), Buffer.from(parts[2], 'base64url'))) throw new Error('JWT 签名无效');
  const audience = [].concat(payload.aud);
  if (!(payload.exp * 1000 > Date.now()) || !issuers.includes(payload.iss) || !audience.includes('EVE Online') || !audience.includes(clientId)) throw new Error('JWT 声明无效');
  const id = /^CHARACTER:EVE:(\d+)$/.exec(payload.sub)?.[1];
  if (!id || typeof payload.name !== 'string') throw new Error('JWT 缺少角色');
  return { id, name: payload.name.slice(0, 37) };
}

// ===== 公开 ESI =====
const esi = (path, options) => request(`${esiBase}/latest${path}${path.includes('?') ? '&' : '?'}datasource=tranquility`, options);
const postJson = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// 军团 / 联盟名称与缩写几乎不变,缓存 1 小时
const details = new Map();
async function cached(key, load) {
  const hit = details.get(key);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.value;
  const value = await load();
  details.set(key, { value, at: Date.now() });
  return value;
}
export const corporation = id => cached(`corp:${id}`, async () => {
  const corp = await esi(`/corporations/${id}/`);
  return { id: String(id), name: corp.name, ticker: corp.ticker, allianceId: corp.alliance_id ? String(corp.alliance_id) : null };
});
export const alliance = id => cached(`alliance:${id}`, async () => {
  const item = await esi(`/alliances/${id}/`);
  return { id: String(id), name: item.name, ticker: item.ticker };
});

// 批量查询角色当前归属(每次最多 1000 个)
export async function affiliation(ids) {
  const result = new Map();
  for (let i = 0; i < ids.length; i += 1000) {
    for (const item of await esi('/characters/affiliation/', postJson(ids.slice(i, i + 1000).map(Number)))) {
      result.set(String(item.character_id), { corpId: String(item.corporation_id), allianceId: item.alliance_id ? String(item.alliance_id) : null });
    }
  }
  return result;
}

// 归属 → 身份记录里的军团 / 联盟字段
export async function describe({ corpId, allianceId }) {
  const corp = await corporation(corpId);
  const ally = allianceId ? await alliance(allianceId) : null;
  return { corpId, corpName: corp.name, corpTicker: corp.ticker, allianceId: ally?.id ?? null, allianceName: ally?.name ?? '', allianceTicker: ally?.ticker ?? '' };
}

// 管理员配置时按名称或 ID 查找军团 / 联盟;找不到返回 null
export async function resolve(type, query) {
  let id = /^\d{1,12}$/.test(query) ? query : null;
  if (!id) {
    const found = await esi('/universe/ids/', postJson([query]));
    id = found[type === 'corp' ? 'corporations' : 'alliances']?.[0]?.id;
    if (!id) return null;
  }
  try {
    if (type === 'alliance') return { type, ...(await alliance(id)) };
    const corp = await corporation(id);
    const ally = corp.allianceId ? await alliance(corp.allianceId) : null;
    return { type, id: corp.id, name: corp.name, ticker: corp.ticker, allianceId: corp.allianceId, allianceName: ally?.name || '' };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

// ===== 身份规则(纯函数) =====
// 单个角色的命中:先看军团级条目(更具体),没有再看联盟级条目;同一级取权限最高
function matchCharacter(cfg, identity) {
  const corpHits = [];
  const allianceHits = [];
  const add = (type, role, scope) => (type === 'corp' ? corpHits : allianceHits).push({ role, scope });
  const { primary } = cfg;
  if (primary && (primary.type === 'corp' ? identity.corpId : identity.allianceId) === primary.id) add(primary.type, primary.role);
  for (const rule of cfg.rules) {
    if ((rule.type === 'corp' ? identity.corpId : identity.allianceId) === rule.id) add(rule.type, rule.role, rule.scope);
  }
  if (cfg.scopeMode === 'corp' && cfg.allowSameAlliance && cfg.primaryAllianceId && identity.allianceId === cfg.primaryAllianceId) add('alliance', cfg.sameAllianceRole);
  return best(corpHits.length ? corpHits : allianceHits);
}
const best = hits => hits.reduce((top, hit) => (!top || rank(hit.role) < rank(top.role) ? hit : top), null);

// 成员名下全部角色中取权限最高的命中;CA 的管辖频道须仍是顶级子频道,否则退回会员
export function evaluate(cfg, identities, rooms) {
  const hit = best(identities.map(identity => matchCharacter(cfg, identity)).filter(Boolean));
  if (hit?.role === 'ca' && !rooms.some(room => room.id === hit.scope && !room.parent)) return { role: 'member' };
  return hit && { role: hit.role, ...(hit.role === 'ca' && { scope: hit.scope }) };
}

// 昵称:[缩写] 角色名,超过 128 字符时保留前缀、截断角色名
export function nickname(identity) {
  const prefix = identity.corpTicker ? `[${identity.corpTicker}] ` : '';
  return prefix + [...identity.name].slice(0, 128 - prefix.length).join('');
}

const adminRoles = ['vp', 'ma', 'ca', 'ca2'];
// 按规则得出成员的新身份:返回 { role, scope } 或 { kick: true };会长永不降级
export function nextRole(cfg, member, rooms) {
  if (member.role === 'owner') return { role: 'owner', scope: member.scope };
  // 还没配置任何规则:不动身份,防止误清全团
  if (!cfg.primary && !cfg.rules.length) return { role: member.role, scope: member.scope };
  const identities = (member.identities || []).filter(item => item.provider === 'eve');
  const hit = evaluate(cfg, identities, rooms);
  // 陌生人策略为「设为游客」时,已是游客的不再按「移出」处置
  if (!hit && cfg.onLeave === 'kick' && cfg.unmatched === 'guest' && member.role === 'guest') return { role: 'guest' };
  if (!hit) return cfg.onLeave === 'kick' ? { kick: true } : { role: 'guest' };
  if (cfg.protectAdmins && adminRoles.includes(member.role)) return { role: member.role, scope: member.scope };
  return hit;
}
