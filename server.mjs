import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { t } from './public/i18n.js';
import { canEnter } from './public/model.js';
import { recordError, activeClients, baseDomain, body, clearClient, clearTalk, data, sent, deviceOf, endRecording, extraOrigins, guildBySlug, hostGuild, digest, event, eventRaw, guildData, guildIdsOf, guildView, host, hubFor, isMemberOf, leaveRoom, localRequest, memberIn, notice, notify, openView, origin, overlayState, overlays, ownerCode, persistUser, pickGuild, placeIn, port, presence, receptionRoom, recentVoice, reject, reply, requestGuild, requestOrigin, roomBans, sessionKey, sfuBin, snapshot, store, streams, termParams, text, userById, validHost, voiceHooks, who } from './server/core.mjs';
import { dropVoice, flushVoiceSlots, routeVoice, startSfu, stopSfu } from './server/sfu.mjs';
import * as auth from './server/auth.mjs';
import { liveTempLink } from './server/auth.mjs';
import * as rooms from './server/rooms.mjs';
import * as chat from './server/chat.mjs';
import * as alerts from './server/alerts.mjs';
import * as integrations from './server/integrations.mjs';

// 挂接语音转发钩子并启动转发服务(未配置 SFU_BIN 则退回网状直连)
Object.assign(voiceHooks, { route: routeVoice, drop: dropVoice, flushSlots: flushVoiceSlots });
if (sfuBin) startSfu();

// 路由表:各领域模块导出「路径 → 处理函数」。early 在解析请求体之前分发(键为「方法 路径」);
// open 无需登录;routes 需登录,处理函数没有自行回复时由入口统一广播并回本人快照
const early = new Map(Object.entries({ ...auth.early, ...chat.early, ...integrations.early, ...rooms.early }));
const open = new Map(Object.entries(auth.open));
const routes = new Map(Object.entries({ ...auth.routes, ...rooms.routes, ...chat.routes, ...alerts.routes, ...integrations.routes }));
// 不要求是请求社区成员的接口:账号本身(退出、改密、资料、叠加密钥、头像 / 聊天图上传、私聊)、社区管理(建、加入、退出、解散、切换浏览、转让所有者)与站长管理面板
const globalRoutes = new Set(['/api/logout', '/api/account', '/api/profile', '/api/overlay-key', '/api/upload', '/api/dm', '/api/guilds', '/api/guilds/join', '/api/guilds/leave', '/api/guilds/delete', '/api/guilds/view', '/api/guilds/transfer', '/api/admin/system', '/api/admin/guild-domain', '/api/admin/smtp-test', '/api/admin/smtp', '/api/admin/turn', '/api/admin/backup-now', '/api/admin/voice-probe', '/api/account/email-code', '/api/account/change-email-code', '/api/account/change-email']);
// 作用于本人当前语音所在社区的接口(跨社区浏览时仍控制原社区的语音)
const ackRoutes = new Set(['/api/talk', '/api/priority', '/api/listen', '/api/voice-state']);
const voiceRoutes = new Set(['/api/voice-state', '/api/talk', '/api/priority', '/api/listen', '/api/voice/offer', '/api/signal', '/api/recording']);
// 临时访客只能用这些接口(白名单):进出绑定的频道、说话、闭麦 / 闭听状态、语音信令、频道聊天、麦序与退出;其余(私聊、作战通知、跨社区、账号、资料、上传、管理)一律 403。
// GET 放行频道历史、右栏日志与私聊列表（临时访客的私聊列表恒为空）
const tempRoutes = new Set(['/api/logout', '/api/room', '/api/talk', '/api/voice-state', '/api/voice/offer', '/api/signal', '/api/message', '/api/read', '/api/typing', '/api/react', '/api/message-delete', '/api/queue']);
const tempEarly = new Set(['GET /api/history', 'GET /api/dms', 'GET /api/roster-logs', 'GET /api/setup/status', 'GET /api/auth/activate', 'POST /api/auth/activate']);

// 全服同时在线上限(所有社区合计,临时访客也占名额):网状直连约 12 人到顶;配置转发服务后默认 500,可用 MAX_ONLINE 调整
const maxOnline = Number(process.env.MAX_ONLINE) || (process.env.SFU_BIN ? 500 : 12);
// script-src / style-src 的哈希对应 index.html 中的首屏脚本与样式。
const htmlCsp = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; "
  + "script-src 'self' 'sha256-SqEnOeAu8i3TaC2V45F4OXsh5fpNdLd5nblyXDGgg0A=' 'wasm-unsafe-eval'; script-src-attr 'none'; "
  + "style-src 'self' 'sha256-UqhLyC35Mto99SQWNcFJGZ0Bqj0399wEH1gdapWP+6Y='; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ipc: http://ipc.localhost; worker-src 'self'; media-src 'self' blob:; manifest-src 'self'";
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/mobile.css': ['mobile.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app/alerts.js': ['app/alerts.js', 'text/javascript; charset=utf-8'],
  '/app/integrations.js': ['app/integrations.js', 'text/javascript; charset=utf-8'],
  '/app/composer.js': ['app/composer.js', 'text/javascript; charset=utf-8'],
  '/app/dialogs.js': ['app/dialogs.js', 'text/javascript; charset=utf-8'],
  '/app/mobile.js': ['app/mobile.js', 'text/javascript; charset=utf-8'],
  '/model.js': ['model.js', 'text/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
  '/i18n/app.js': ['i18n/app.js', 'text/javascript; charset=utf-8'],
  '/i18n/html.js': ['i18n/html.js', 'text/javascript; charset=utf-8'],
  '/i18n/server.js': ['i18n/server.js', 'text/javascript; charset=utf-8'],
  '/voice.js': ['voice.js', 'text/javascript; charset=utf-8'],
  '/vad-core.js': ['vad-core.js', 'text/javascript; charset=utf-8'],
  '/vad-worklet.js': ['vad-worklet.js', 'text/javascript; charset=utf-8'],
  '/overlay': ['overlay.html', 'text/html; charset=utf-8'],
  '/overlay.js': ['overlay.js', 'text/javascript; charset=utf-8'],
  '/overlay.css': ['overlay.css', 'text/css; charset=utf-8'],
  '/overlay-view.js': ['overlay-view.js', 'text/javascript; charset=utf-8'],
  // 添加到主屏幕(PWA):清单与图标;不做离线缓存
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  // RNNoise 强力降噪(第三方,见 public/vendor/noise/NOTICE.txt)
  '/vendor/noise/index.js': ['vendor/noise/index.js', 'text/javascript; charset=utf-8'],
  '/vendor/noise/rnnoise-worklet.js': ['vendor/noise/rnnoise-worklet.js', 'text/javascript; charset=utf-8'],
  '/vendor/noise/rnnoise.wasm': ['vendor/noise/rnnoise.wasm', 'application/wasm'],
  '/vendor/noise/rnnoise_simd.wasm': ['vendor/noise/rnnoise_simd.wasm', 'application/wasm'],
};

// CSRF:写接口只认主站 Origin 与 EXTRA_ORIGINS 列出的入口;配了泛子域名时另放行真实社区的子域名(协议、端口须与主站一致,随机子域一律拒绝)
function isAllowedOrigin(req) {
  const reqOrigin = req.headers.origin;
  // 没设 PUBLIC_ORIGIN 时 Host 头不合法直接拒绝(不回落本机地址去比对)
  if (!origin && !validHost(req.headers.host)) return false;
  if (reqOrigin === requestOrigin(req) || extraOrigins.includes(reqOrigin)) return true;
  const hit = baseDomain() && hostGuild(req);
  if (!hit || typeof reqOrigin !== 'string' || !URL.canParse(reqOrigin)) return false;
  const from = new URL(reqOrigin);
  const site = new URL(requestOrigin(req));
  return from.protocol === site.protocol && from.port === site.port && from.hostname === `${hit.slug}.${baseDomain()}`;
}

// 静态文件按修改时间缓存字节与 ETag:文件没改就不重复读盘和算摘要,改了刷新即生效。
// 页面去掉开发注释再下发(F12 里看不到):整行的注释连同换行一起删,行内的只删注释本身;只在文件改动后处理一次
const assetCache = new Map();
function assetFile(asset) {
  const url = new URL(`./public/${asset}`, import.meta.url);
  const { mtimeMs } = statSync(url);
  let entry = assetCache.get(asset);
  if (entry?.mtimeMs !== mtimeMs) {
    const raw = readFileSync(url);
    // 主模块加载前的文案也走共享词典,只替换静态文本节点。
    const bytes = asset.endsWith('.html') ? Buffer.from(raw.toString()
      .replace(/\{\{(zh-CN|en):(ui\.\w+)\}\}/g, (_, lang, key) => t(lang, key).replaceAll('&', '&amp;').replaceAll('<', '&lt;'))
      .replace(/^[ \t]*<!--(?:(?!-->)[\s\S])*-->[ \t]*\r?\n/gm, '').replace(/<!--(?:(?!-->)[\s\S])*-->/g, '')) : raw;
    entry = { mtimeMs, bytes, etag: `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 22)}"` };
    assetCache.set(asset, entry);
  }
  return entry;
}

function canSeeChatFile(user, id) {
  const room = store.imageRoom(id);
  if (!room) return store.fileOwner(id) === user.id;
  if (room.startsWith('dm:')) return room.split(':').slice(1).includes(user.id);
  const owner = data.rooms.find(item => item.id === room);
  const g = owner && guildData(owner.guildId);
  const self = g && memberIn(g.id, user.id);
  return Boolean(self && canEnter(self, owner, guildView(g), g.rooms));
}

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
  // Caddy On-Demand TLS 签发许可:只答本机 / 内网直连的询问(带转发头说明经过了公网反代,一律 403);
  // 主站域名与「真实社区 slug.根域名」回 200,其余 404(Caddy 收到非 2xx 就不签证书,防止随机子域刷爆证书限额)
  if (req.method === 'GET' && path === '/internal/tls-ask') {
    if (!localRequest(req)) return res.writeHead(403).end();
    const domain = (searchParams.get('domain') || '').trim().toLowerCase();
    const root = baseDomain();
    const sub = root && domain.endsWith(`.${root}`) ? domain.slice(0, -(root.length + 1)) : '';
    const known = (origin && domain === new URL(origin).hostname) || (sub && !sub.includes('.') && guildBySlug(sub));
    return res.writeHead(known ? 200 : 404).end();
  }
  const key = sessionKey(req);
  const member = who(key);
  // EVE 回调由 CCP 页面跨站跳回,浏览器不带 SameSite=Strict 的设备 Cookie;用发起授权时记下的设备,不重新签发
  const device = path === '/api/auth/eve/callback' ? '' : deviceOf(req, res);
  // 记录成员用过的设备(最多 8 个),拉黑时一并封禁
  if (member && device && !(member.devices || []).includes(device)) {
    persistUser(member.id, { devices: [...(member.devices || []).slice(-7), device] });
  }
  // 短路径 /g/<slug>:真实社区下发与 / 完全相同的页面(同一份 CSP、ETag 与响应头),不存在的 404
  const short = req.method === 'GET' && path.match(/^\/g\/([a-z0-9-]+)\/?$/i);
  const shortGuild = short && guildBySlug(short[1].toLowerCase());
  if (short && !shortGuild) reject(404, 'err.notFound');
  // 添加到主屏幕的清单:经 ?slug=(/g/<slug> 页面带上)或社区子域名命中真实社区时,名称换成社区名、入口直达该社区(slug 本身与 /g/<slug> 落地页一样公开);
  // 没命中(含不存在的 slug)照旧下发默认清单
  if (req.method === 'GET' && path === '/manifest.webmanifest') {
    const bySlug = guildBySlug((searchParams.get('slug') || '').toLowerCase());
    const hit = bySlug || hostGuild(req);
    if (hit) {
      const { name } = guildView(guildData(hit.id));
      const manifest = { ...JSON.parse(assetFile('manifest.webmanifest').bytes), name, short_name: name, start_url: bySlug ? `/g/${hit.slug}` : '/' };
      return res.writeHead(200, { 'Content-Type': assets[path][1], 'Cache-Control': 'no-cache' }).end(JSON.stringify(manifest));
    }
  }
  if (req.method === 'GET' && Object.hasOwn(assets, short ? '/' : path)) {
    const [asset, type] = assets[short ? '/' : path];
    if (type.startsWith('text/html')) {
      res.setHeader('Content-Security-Policy', htmlCsp);
      res.setHeader('X-Frame-Options', 'DENY');
    }
    let { bytes, etag } = assetFile(asset);
    // /g/<slug> 页面的清单链接带上 slug:只改 <link>,不动 <script>,CSP 哈希不变;ETag 按 slug 区分
    if (short) {
      bytes = Buffer.from(bytes.toString().replace('<link rel="manifest" href="/manifest.webmanifest">', `<link rel="manifest" href="/manifest.webmanifest?slug=${shortGuild.slug}">`));
      etag = `${etag.slice(0, -1)}-${shortGuild.slug}"`;
    }
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag, 'Permissions-Policy': 'microphone=(self), camera=()' };
    if (req.headers['if-none-match']?.split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)) return res.writeHead(304, headers).end();
    res.writeHead(200, headers);
    res.end(bytes);
    return;
  }
  // hubDomain 与 portal 只在这里下发(可选字段):它们只取决于访问的域名 / 路径,不随推送变化
  if (req.method === 'GET' && path === '/api/state') {
    // 浏览哪个社区:指定的(?guild= / X-Guild-Id,或 ?invite= 邀请码所属社区)→ ?slug=(/g/<slug> 页面传入)→ 访问的社区子域名 → 本人默认;
    // 指定了还没加入的社区时只给它的公开资料(登录 / 注册 / 加入页展示目标社区用)
    const code = searchParams.get('invite');
    // 临时访客落地页(?temp=):链接有效时给社区与目标频道名,失效为 null
    const temp = searchParams.has('temp') ? liveTempLink(searchParams.get('temp')) || null : undefined;
    const bySlug = guildBySlug((searchParams.get('slug') || '').toLowerCase()) || null;
    const byHost = hostGuild(req);
    const hit = bySlug || byHost;
    const wanted = temp?.guildId || requestGuild(req, searchParams) || (code && data.invites.find(item => item.code === code)?.guildId) || hit?.id || '';
    const guildId = guildData(wanted) ? wanted : pickGuild(member);
    // portal:经 slug 或子域名命中的社区(社区专属入口);viaHost 为经子域名访问
    const portal = hit && { guildId: hit.id, slug: hit.slug, standalone: Boolean(hit.standalone), viaHost: hit === byHost };
    const tempLink = temp && { roomName: data.rooms.find(room => room.id === temp.roomId).name, label: temp.label, allowTalk: temp.allowTalk, expiresAt: temp.expiresAt };
    return reply(res, 200, { ...snapshot(member?.id, guildData(guildId)), hubDomain: hubFor(req.headers.host), ...(portal && { portal }), ...(temp !== undefined && { tempLink }),
      ...(member && { onlineFull: !streams.has(member.id) && streams.size >= maxOnline }) });
  }
  if (early.has(`${req.method} ${path}`)) {
    // 请求体解析前分发的接口:g 为指定或默认的社区,self 为本人在其中的成员视图(不是成员为 undefined),member 为全局账号
    if (member?.temp && !tempEarly.has(`${req.method} ${path}`)) reject(403, 'err.tempDenied');
    const requestedGuild = requestGuild(req, searchParams);
    const g = guildData(requestedGuild) || guildData(pickGuild(member));
    return early.get(`${req.method} ${path}`)({ req, res, member, self: member && memberIn(g.id, member.id), g, requestedGuild, searchParams, device });
  }
  if (req.method === 'GET' && path.startsWith('/files/')) {
    // 聊天图片(chat- 开头)可能来自受限频道或私聊,须登录;头像、频道图、标志保持公开
    const chat = path.startsWith('/files/chat-');
    if (chat && !member) reject(401, 'err.join', termParams());
    // 聊天图片:只给所在频道的社区成员(且进得去该频道)或私聊双方;还没发出去的只给上传者
    if (chat && !canSeeChatFile(member, path.slice(7))) reject(404, 'err.fileMissing');
    const file = store.getFile(path.slice(7));
    if (!file) reject(404, 'err.fileMissing');
    // 文件 ID 随机且内容不变,可长期缓存;禁止被当作页面执行
    res.writeHead(200, { 'Content-Type': file.mime, 'Cache-Control': `${chat ? 'private' : 'public'}, max-age=31536000, immutable`, 'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.end(Buffer.from(file.data));
    return;
  }
  if (req.method === 'GET' && path === '/overlay-events') {
    const key = new URL(req.url, 'http://localhost').searchParams.get('key') || '';
    const owner = key && data.users.find(item => item.overlayKey === digest(key));
    if (!owner) reject(401, 'err.overlayKey');
    const connections = overlays.get(owner.id) || new Set();
    if (connections.size >= 4) reject(409, 'err.overlayLimit');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    connections.add(res);
    overlays.set(owner.id, connections);
    event(res, 'overlay', overlayState(owner.id));
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      connections.delete(res);
      if (!connections.size) overlays.delete(owner.id);
    });
    return;
  }
  if (req.method === 'GET' && path === '/events') {
    if (!member) reject(401, 'err.join', termParams());
    const clientId = text(searchParams.get('client'), 64);
    const resume = searchParams.get('resume') === '1';
    const active = activeClients.get(member.id);
    const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' };
    // 旧页面的自动续连不能替换当前页面,即使它们共用 Cookie。
    if (resume && clientId && active && (active.clientId !== clientId || active.sessionHash !== key)) {
      res.writeHead(200, headers);
      event(res, 'replaced', notice('notice.replacedLogin'));
      return res.end();
    }
    // 每条连接记着正在浏览的社区;指定的社区须已加入。
    const wanted = requestGuild(req, searchParams);
    if (wanted && !isMemberOf(wanted, member.id)) reject(403, 'err.notGuildMember');
    const viewId = wanted || pickGuild(member);
    if (!isMemberOf(viewId, member.id)) reject(403, 'err.notGuildMember');
    if (!streams.has(member.id) && streams.size >= maxOnline) reject(409, 'err.onlineLimit');
    const connections = streams.get(member.id) || new Set();
    res.session = member.sessions.find(session => session.hash === key);
    res.clientId = clientId;
    const restarted = !activeClients.has(member.id);
    activeClients.set(member.id, { clientId, sessionHash: key, expiresAt: res.session.expiresAt });
    if (!resume) recentVoice.delete(member.id);
    res.writeHead(200, headers);
    res.write(': connected\n\n');
    connections.add(res);
    streams.set(member.id, connections);
    // 单端顶号:同账号只保留最新的页面;新连接已加入,旧连接关闭时不会清掉在线状态。
    // 旧页面可能正按着麦,说话态清空,由新页面重新按键(notify() 随后同步);旧页面若在录音,它收到 replaced 后本机停录保存,这里同步熄灭录音标识并补写停止记录
    if (connections.size > 1 && presence.get(member.id)) {
      clearTalk(presence.get(member.id));
      endRecording(member.id, presence.get(member.id));
    }
    for (const old of [...connections]) {
      if (old === res) continue;
      if (!resume || !clientId || old.clientId !== clientId) event(old, 'replaced', notice('notice.replacedLogin'));
      connections.delete(old);
      old.end();
    }
    // 续连只恢复此次断流前的频道;新开页面保留频道记忆和接待频道兜底。
    if (!presence.has(member.id)) {
      const record = recentVoice.get(member.id);
      recentVoice.delete(member.id);
      let recovery = record && record.clientId === clientId && record.until > Date.now() ? record : null;
      // 仅在本进程还未登记该账号时,才用客户端提示补齐丢失的内存记录。
      if (restarted && resume) {
        const vg = text(searchParams.get('vg'), 64);
        const vr = text(searchParams.get('vr'), 64);
        recovery = vg && vr && isMemberOf(vg, member.id) ? { guildId: vg, roomId: vr } : null;
      }
      const g = guildData(resume ? recovery?.guildId : viewId);
      const actor = g && memberIn(g.id, member.id);
      if (actor) {
        const guild = guildView(g);
        const ban = roomBans.get(member.id);
        const canJoin = room => Boolean(room && canEnter(actor, room, guild, g.rooms) && !(ban?.room === room.id && ban.until > Date.now()));
        const roomId = resume ? recovery.roomId : actor.temp ? actor.temp.roomId : actor.lastRoomId;
        const room = g.rooms.find(item => item.id === roomId);
        const entry = resume || actor.temp || canJoin(room) ? room : receptionRoom(g);
        if (canJoin(entry)) placeIn(member.id, entry);
      }
    }
    if (wanted && member.lastGuildId !== wanted) persistUser(member.id, { lastGuildId: wanted });
    openView(res, member.id, viewId);
    notify();
    const heartbeat = setInterval(() => eventRaw(res, 'ping', 'event: ping\ndata: {}\n\n'), 15_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      sent.delete(res);
      connections.delete(res);
      if (!connections.size && streams.get(member.id) === connections) {
        streams.delete(member.id);
        const current = presence.get(member.id);
        const now = Date.now();
        if (res.session.expiresAt <= now) clearClient(member.id);
        else if (current && res.clientId && activeClients.get(member.id)?.sessionHash === key) {
          recentVoice.set(member.id, { clientId: res.clientId, guildId: current.guildId, roomId: current.room, until: now + 600_000 });
        }
        try { leaveRoom(member.id); } catch (error) { recordError('disconnect', error.message); }
        try { notify(); } catch (error) { recordError('notify', error.message); }
      }
    });
    return;
  }
  if (path.startsWith('/api/v1/')) return integrations.handleBot(req, res, path, searchParams);
  if (req.method !== 'POST' || !path.startsWith('/api/')) reject(404, 'err.notFound');
  if (!isAllowedOrigin(req)) reject(403, 'err.origin');
  const input = await body(req, path === '/api/upload' ? 800_000 : 32_768);
  if (open.has(path)) return open.get(path)({ req, res, input, device, searchParams });
  const user = who(key);
  if (!user) reject(401, 'err.join', termParams());
  if (user.temp && !tempRoutes.has(path)) reject(403, 'err.tempDenied');
  const route = routes.get(path);
  if (!route) reject(404, 'err.action');
  // 本次请求作用于哪个社区:语音类接口跟着本人当前的语音(可能不是正在浏览的社区);其余按指定的社区,没指定则本人默认。
  // 需要成员身份的接口,不是该社区成员一律 403(全局接口与社区管理接口除外,由各自的处理函数校验)
  const current = presence.get(user.id);
  const browsing = requestGuild(req, searchParams, input) || pickGuild(user);
  const wanted = voiceRoutes.has(path) && current ? current.guildId : browsing;
  const g = guildData(wanted);
  const self = g && memberIn(g.id, user.id);
  const hangingUp = path === '/api/room' && input.room === null;
  if (!self && !hangingUp && !globalRoutes.has(path)) reject(g ? 403 : 404, g ? 'err.notGuildMember' : 'err.guildMissing');
  // 回传快照默认按正在浏览的社区:语音类接口作用于语音所在社区,但不能把正在看别的社区的前端切回去
  const view = { guildId: guildData(browsing) ? browsing : g?.id };
  if (path === '/api/logout') clearClient(user.id);
  await route({ req, res, input, actor: self || user, user, g, key, current, device, view });
  if (res.headersSent) return;
  notify();
  if (ackRoutes.has(path)) return reply(res, 200, { ok: true });
  // 回本人快照:默认是正在浏览的社区;处理函数可改 view.guildId(建 / 加入社区后切过去);已不是成员(退出、被删)则换本人默认社区
  const back = view.guildId && isMemberOf(view.guildId, user.id) ? view.guildId : pickGuild(userById(user.id));
  reply(res, 200, snapshot(user.id, guildData(back)));
}

const server = createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!error.status) console.error(error);
    if (!res.headersSent) reply(res, error.status || 500, error.status
      ? { error: error.message, code: error.code, params: error.params }
      : { error: t('zh-CN', 'err.internal'), code: 'err.internal', params: {} });
    else res.end();
  });
});

// 优雅退出:停止接入、断开实时连接、结束转发服务、关库
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  for (const connections of [...streams.values(), ...overlays.values()]) for (const stream of connections) stream.end();
  server.closeAllConnections();
  stopSfu();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(port, host, () => {
  console.log(`RallyVox · ${origin || `http://${host}:${port}`}`);
  if (!process.env.OWNER_CODE) console.log(`本地会长恢复码(用于注册频道所有者):${ownerCode}`);
});
