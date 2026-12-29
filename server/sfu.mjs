// 音频转发服务:Rust 子进程的生命周期与语音槽位路由
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { canHear, canSpeakIn, isGlobal, isPrioritySpeaker, manages, rank, voiceTiers } from '../public/model.js';
import { eventRaw, guildData, iceFor, iceRelayOnly, limitMember, origin, presence, recordError, registerLimiter, reject, reply, refreshRoomTiers, roomTierOf, roomView, sfuAdaptive, sfuBin, sfuSlots, streams, tell } from './core.mjs';

// 成员 id → 收听槽位 [说话者 id | null, ...]
export const voiceSlots = new Map();
export const voiceRouteKeys = new Map();
const pendingVoiceSlots = new Map();
let slotTimer = null;
const sfuWaiting = new Map();
let sfuProcess = null;
let sfuRequest = 0;
// 重启退避:2s → 4s → 8s → 15s 封顶;就绪后稳定运行 30 秒即重置
let sfuBackoff = 2000;
let sfuReadyAt = 0;
// 异常退出后的那次启动就绪时,通知在语音里的人重连
let sfuResetPending = false;
// 进程正在退出:转发服务结束后不再重启
let stopping = false;
let restartTimer;
let watchdog;
export function statsStaleMs(value) {
  const ms = Number(value);
  return value && Number.isFinite(ms) ? Math.min(2_147_483_647, Math.max(15_000, ms)) : 30_000;
}
// 公网部署却没填公网 IP:转发服务默认只报 127.0.0.1,外网玩家连不上语音
const loopback = ['', 'localhost', '127.0.0.1', '::1', '[::1]'];
export const sfuLocalOnly = Boolean(sfuBin && origin && !loopback.includes(new URL(origin).hostname) && loopback.includes(process.env.SFU_PUBLIC_IP || ''));
if (sfuLocalOnly) console.warn('⚠️ 已启用音频转发但 SFU_PUBLIC_IP 未设置(默认 127.0.0.1):外网玩家连不上语音,请在环境变量里填服务器公网 IP。');
// 多入口(可选):SFU_PUBLIC_IPS=主机名=IP,…。按访问的主机名把 Answer 里转发服务的 UDP host 候选地址改写成该入口节点的 IP
// (入口节点转发 UDP,源站 IP 不外露);没匹配上的主机名保持 SFU_PUBLIC_IP。Answer 的 o= / c= 行固定是 0.0.0.0,不用改
const entryIps = new Map((process.env.SFU_PUBLIC_IPS || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, ip] = item.split('=').map(part => part.trim().toLowerCase());
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name) || !isIP(ip || '')) throw new Error('SFU_PUBLIC_IPS 格式为「主机名=IP」,多个用逗号分隔(如 cn.voice.example.com=1.2.3.4)。');
  return [name, ip];
}));
export function applyAnswerPtime(sdp, ptime) {
  if (!ptime || ptime <= 20) return sdp;
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(newline);
  const start = lines.findIndex(line => line.startsWith('m=audio '));
  if (start < 0) return sdp;
  let fmtp, rtpmap;
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('m='); i++) {
    if (lines[i].startsWith('a=ptime:')) {
      lines[i] = `a=ptime:${ptime}`;
      return lines.join(newline);
    }
    if (lines[i].startsWith('a=fmtp:')) fmtp = i;
    if (lines[i].startsWith('a=rtpmap:')) rtpmap = i;
  }
  lines.splice((fmtp ?? rtpmap ?? start) + 1, 0, `a=ptime:${ptime}`);
  return lines.join(newline);
}

export function entryAnswer(req, sdp) {
  const ip = entryIps.get((req.headers.host || '').toLowerCase().replace(/:\d+$/, ''));
  return ip ? sdp.replace(/^(a=candidate:\S+ \d+ (?:udp|tcp) \d+ )\S+( \d+ typ host)/gim, `$1${ip}$2`) : sdp;
}
// 运行态摘要(给诊断接口):各工作线程最近一帧统计在读取时求和
const status = { workers: 0, port: 0, restarts: 0, lastExitCode: null, lastExitAt: null, fleetProtect: false };
const workerStats = new Map();
let statsAt = null;
export function sfuStatus() {
  const { fleetProtect, ...info } = status;
  const workers = [...workerStats.values()];
  const sum = key => workers.reduce((total, item) => total + (item[key] ?? 0), 0);
  const levels = workers.map(item => item.protectLevel);
  return { enabled: Boolean(sfuBin), running: Boolean(sfuProcess && sfuReadyAt), ...info,
    stats: statsAt && { updatedAt: statsAt, peers: sum('peers'), inPps: sum('inPps'), outPps: sum('outPps'), udpIn: sum('udpIn'), droppedMedia: sum('droppedMedia'),
      txBytes: sum('txBytes'), egressBps: sum('egressBps'), egressLimited: workers.some(item => Boolean(item.egressLimited)),
      fleetProtect, protectLevel: levels.every(Number.isFinite) ? Math.min(...levels) : null,
      protectRooms: sum('protectRooms'), protectDrops: sum('protectDrops'), cmdIngressSaved: sum('cmdIngressSaved') } };
}
export function startSfu({ staleMs = statsStaleMs(process.env.SFU_STATS_STALE_MS), now = () => performance.now() } = {}) {
  if (stopping || sfuProcess) return;
  clearTimeout(restartTimer);
  let child = null;
  let finished = false;
  function finalize(code, signal) {
    if (finished || child !== sfuProcess) return;
    finished = true;
    clearTimeout(watchdog);
    sfuProcess = null;
    for (const resolve of sfuWaiting.values()) resolve(null);
    sfuWaiting.clear();
    if (stopping) return;
    Object.assign(status, { restarts: status.restarts + 1, lastExitCode: code, lastExitAt: Date.now() });
    workerStats.clear();
    statsAt = null;
    recordError('sfu', `SFU exited(${code ?? signal})`);
    if (sfuReadyAt && Date.now() - sfuReadyAt > 30_000) sfuBackoff = 2000;
    const delay = sfuBackoff;
    sfuBackoff = Math.min(sfuBackoff * 2, 15_000);
    sfuReadyAt = 0;
    sfuResetPending = true;
    console.error(`SFU exited(${code ?? signal}),${delay / 1000} seconds until restart`);
    voiceSlots.clear();
    voiceRouteKeys.clear();
    pendingVoiceSlots.clear();
    restartTimer = setTimeout(startSfu, delay, { staleMs, now }).unref();
  }

  try {
    child = spawn(sfuBin, [], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  } catch (error) {
    finalize(null, error.message);
    return;
  }
  sfuProcess = child;
  child.on('exit', finalize);
  child.on('error', error => {
    if (child !== sfuProcess) return;
    if (child.pid === undefined) finalize(null, error.code || error.message);
    else recordError('sfu', error.message);
  });
  child.stdin?.on('error', () => {});
  if (!child.stdout || !child.stdin) {
    child.kill?.();
    finalize(null, 'missing pipe');
    return;
  }
  let lastSeen = [];
  function checkWorkers(afterGrace = false) {
    if (stopping || child !== sfuProcess) return;
    const oldest = Math.min(...lastSeen);
    const remaining = staleMs - (now() - oldest);
    if (remaining > 0) {
      watchdog = setTimeout(checkWorkers, Math.min(staleMs, remaining)).unref();
    } else if (!afterGrace) {
      // Drain buffered stats after a VM pause before declaring a worker hung.
      watchdog = setTimeout(checkWorkers, 50, true).unref();
    } else {
      recordError('sfu', `SFU stats timeout on worker ${lastSeen.indexOf(oldest)}`);
      child.kill('SIGKILL');
    }
  }
  createInterface({ input: child.stdout }).on('line', line => {
    if (child !== sfuProcess) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    // 运维排查:SFU_STATS=1 时打印转发服务每 5 秒的收发包统计
    if (message.op === 'stats' && process.env.SFU_STATS) console.log('转发统计', line);
    if (message.op === 'stats') {
      workerStats.set(message.worker, message);
      statsAt = Date.now();
      lastSeen[message.worker] = now();
    }
    if (message.op === 'ready') {
      sfuReadyAt = Date.now();
      lastSeen = Array(message.workers || 1).fill(now());
      clearTimeout(watchdog);
      watchdog = setTimeout(checkWorkers, staleMs).unref();
      Object.assign(status, { workers: message.workers, port: message.port, fleetProtect: Boolean(message.fleetProtect) });
      if (sfuResetPending) {
        sfuResetPending = false;
        for (const id of presence.keys()) tell(id, 'voice-reset', {});
      }
    }
    if ((message.op ?? message.type) === 'state' && message.connected === false) resetDisconnected(message, child);
    if (message.op === 'answer' || message.op === 'error') {
      sfuWaiting.get(message.req)?.(message);
      sfuWaiting.delete(message.req);
    }
  });
}
export function sfuSend(message) {
  sfuProcess?.stdin.write(JSON.stringify(message) + '\n');
}

function resetDisconnected({ peer, session }, child) {
  const link = presence.get(peer)?.sfuLink;
  if (session == null || link?.session !== session || link.pending === session) return;
  link.pending = session;
  const send = () => {
    if (stopping || child !== sfuProcess || presence.get(peer)?.sfuLink !== link || link.session !== session) return;
    link.session = null;
    link.nextReset = Date.now() + 5000;
    tell(peer, 'voice-reset', { session });
  };
  const delay = (link.nextReset || 0) - Date.now();
  if (delay > 0) setTimeout(send, delay).unref();
  else send();
}

export function sfuOffer(peer, sdp, link) {
  return new Promise(resolve => {
    if (!sfuProcess) return resolve(null);
    const req = ++sfuRequest;
    sfuWaiting.set(req, answer => {
      // Record before readline can deliver the next frame in the same chunk.
      if (link && answer?.op === 'answer' && req > (link.req || 0)) {
        link.req = req;
        link.session = answer.session;
      }
      resolve(answer);
    });
    sfuSend({ op: 'offer', req, peer, sdp });
    setTimeout(() => sfuWaiting.delete(req) && resolve(null), 5000).unref();
  });
}
// 进程退出时调用:结束转发服务且不再重启
export function stopSfu() {
  stopping = true;
  clearTimeout(watchdog);
  clearTimeout(restartTimer);
  sfuProcess?.kill();
}

// 断开某人的转发连接并清掉其收听槽位(挂到 core 的 voiceHooks.drop)
export function dropVoice(memberId) {
  pendingVoiceSlots.delete(memberId);
  voiceSlots.delete(memberId);
  voiceRouteKeys.delete(memberId);
  sfuSend({ op: 'drop', peer: memberId });
}

// 语音 UDP 连通性自测(开服向导与站长面板共用):用一次性的探针 id 换转发服务的 Answer,不进任何房间、不参与路由;
// 12 秒后无论连没连上都释放这个连接。key 为限流键(向导按 IP、站长按账号),每分钟 6 次
const probeAttempts = registerLimiter(new Map(), 60_000);
export async function voiceProbe(req, res, input, key) {
  limitMember(probeAttempts, key, 60_000, 6, 'err.attempts');
  if (!sfuBin) return reply(res, 200, { mode: 'mesh' });
  if (typeof input.sdp !== 'string' || !input.sdp.startsWith('v=0')) reject(400, 'err.signal');
  const id = `probe:${randomUUID()}`;
  const pending = sfuOffer(id, input.sdp);
  setTimeout(() => dropVoice(id), 12_000).unref();
  const answer = await pending;
  if (answer?.op !== 'answer') reject(503, 'err.voiceServer');
  return reply(res, 200, { mode: 'sfu', answer: entryAnswer(req, answer.sdp), iceServers: iceFor(id), iceRelayOnly: iceRelayOnly(), localOnly: sfuLocalOnly });
}

// 槽位粘滞的到期回收:只留一个定时器,对准最早到期的那位,向上取整到整秒(同一秒内到期的合并成一次);
// 到期只重算路由,不发状态广播
let holdTimer = null;
let holdTimerAt = Infinity;
function scheduleHoldExpiry(at) {
  if (at === holdTimerAt) return;
  clearTimeout(holdTimer);
  holdTimerAt = at;
  holdTimer = at === Infinity ? null : setTimeout(() => {
    holdTimer = null;
    holdTimerAt = Infinity;
    routeVoice();
  }, Math.max(0, at - Date.now()));
  holdTimer?.unref();
}

export function flushVoiceSlots() {
  clearTimeout(slotTimer);
  slotTimer = null;
  if (!pendingVoiceSlots.size) return;
  const frames = new Map();
  for (const [id, slots] of pendingVoiceSlots) {
    const key = slots.join();
    if (!frames.has(key)) frames.set(key, `event: voice-slots\ndata: ${JSON.stringify({ slots })}\n\n`);
    for (const stream of streams.get(id) || []) eventRaw(stream, 'voice-slots', frames.get(key));
  }
  pendingVoiceSlots.clear();
}

// 按谁在说话计算每个收听者的槽位:能听到的说话者按优先级取前 N(喊话 / 广播优先,其次身份高,再次先开口);
// 已在槽位里的说话者位置不动,变化时通知转发服务与本人
export function routeVoice(withNotify = false) {
  refreshRoomTiers();
  if (!sfuBin) return;
  const speakers = [];
  // 粘滞者:刚因安静停麦、槽位还留着的人。每次重算都在这里校验(没过期、没换频道、仍有发言权),
  // 禁言、换身份、频道改模式、调频道都会走到这里,不满足就当场收回,不用在各处写路径分别清
  const holders = [];
  const now = Date.now();
  for (const [id, spot] of presence) {
    if (!spot.talking && spot.slotHoldUntil) {
      const g = guildData(spot.guildId);
      const holder = g?.memberById.get(id);
      const room = g?.roomById.get(spot.room);
      if (spot.slotHoldUntil > now && spot.slotHoldRoom === spot.room && holder && room && canSpeakIn(holder, roomView(room), g.rooms)) {
        holders.push({ id, guildId: spot.guildId, room: spot.room, talking: 'current', until: spot.slotHoldUntil });
      } else spot.slotHoldUntil = 0;
      continue;
    }
    // 按说话者语音所在社区的身份计算
    if (!spot.talking) continue;
    const g = guildData(spot.guildId);
    const member = g?.memberById.get(id);
    // 优先发言者(喊话 / 分层喊话 / 广播,或开着优先发言的频道管理者)和指挥(MA 及以上、该频道管理者)固定转发,不参与转发服务的音量竞争
    const room = member && g.roomById.get(spot.room);
    if (!member) continue;
    const priority = isPrioritySpeaker({ ...member, talking: spot.talking, priority: spot.priority }, room, g.settings.groups, g.rooms);
    const pinned = priority || isGlobal(member.role) || Boolean(room && manages(member, room, g.rooms));
    speakers.push({ id, guildId: spot.guildId, role: member.role, room: spot.room, talking: spot.talking, since: spot.since || 0, priority, pinned });
  }
  speakers.sort((a, b) => (a.talking === 'current') - (b.talking === 'current') || rank(a.role) - rank(b.role) || a.since - b.since);
  // 粘滞者排在所有正在说话的人之后(槽位满了就让位),彼此间刚停麦的优先;不固定转发,指挥也一样
  holders.sort((a, b) => b.until - a.until);
  scheduleHoldExpiry(holders.length ? Math.ceil(Math.min(...holders.map(holder => holder.until)) / 1000) * 1000 : Infinity);
  const byGuild = new Map();
  for (const speaker of [...speakers, ...holders]) {
    if (!byGuild.has(speaker.guildId)) byGuild.set(speaker.guildId, []);
    byGuild.get(speaker.guildId).push(speaker);
  }
  let batch = '';
  const empty = Array(sfuSlots).fill(null);
  for (const [id, spot] of presence) {
    const candidates = byGuild.get(spot.guildId);
    let slots = empty;
    const pinned = [];
    const priority = [];
    if (candidates && !spot.deafened) {
      const g = guildData(spot.guildId);
      const listener = { id, room: spot.room, listening: spot.listening, groups: g.memberById.get(id)?.groups };
      const chosen = new Set();
      for (const speaker of candidates) {
        // 粘滞只留给同频道的人,不占用跨频道监听与旁听的槽位。
        const audible = speaker.until ? speaker.id !== id && speaker.room === spot.room : canHear(speaker, listener, g.rooms);
        if (!audible) continue;
        chosen.add(speaker.id);
        if (speaker.pinned) pinned.push(speaker.id);
        if (speaker.priority) priority.push(speaker.id);
        if (chosen.size === sfuSlots) break;
      }
      // 原槽位优先保留,剩余说话者按优先级填空。
      slots = (voiceSlots.get(id) || empty).map(peer => chosen.delete(peer) ? peer : null);
      let index = 0;
      for (const peer of chosen) {
        while (slots[index] !== null) index++;
        slots[index++] = peer;
      }
    }
    const roomLoudest = sfuAdaptive ? voiceTiers[roomTierOf(spot.guildId, spot.room)].loudest : undefined;
    const key = `${spot.room}|${slots.join()}|${pinned.join()}|${priority.join()}|${roomLoudest}`;
    if (key === voiceRouteKeys.get(id)) continue;
    voiceRouteKeys.set(id, key);
    voiceSlots.set(id, slots);
    pendingVoiceSlots.set(id, slots);
    batch += JSON.stringify({ op: 'route', peer: id, slots, pinned, priority, room: spot.room, ...(roomLoudest !== undefined && { roomLoudest }) }) + '\n';
  }
  if (!batch) return;
  sfuProcess?.stdin.write(batch);
  // offer 与粘滞到期也会独立重算,不能等下一次状态广播。
  if (!withNotify) slotTimer ??= setTimeout(flushVoiceSlots, 10);
}
