import { storage as localStorage } from './i18n.js';
import { canHear, canShoutMember, canSpeakIn, guestCanTalk, isPrioritySpeaker } from './model.js';
import { currentLanguage, t } from './i18n.js';

// 槽位粘滞时长:自由说话因安静停麦后,这段时间内保留收发通路(与服务端 SLOT_HOLD_MS 的默认值一致)
export const holdMs = 10_000;
// 语音诊断日志:localStorage 的 echo-voice-debug 设为 1 并刷新后,在控制台(console.debug)每个事件输出一行;
// 没开时为 null,调用处一律写 voiceDebug?.(…),参数都不会求值
export const voiceDebug = localStorage.getItem('echo-voice-debug') === '1' ? (...parts) => console.debug('[voice]', ...parts) : null;
// 音量超过 100% 时放大支路共用的限幅器(DynamicsCompressorNode 的参数):只压接近满幅的峰值,几路放大后叠加也不破音
export const limiterParams = { threshold: -2, knee: 2, ratio: 20, attack: 0.003, release: 0.1 };
// 这个节点自带一段只由上面参数决定的补偿增益(这组参数实测 1.097 倍,约 +0.8dB):不乘回去的话,100% → 105% 切轨时响度会多跳一截,
// 限幅后的峰值也会被顶过满幅(实测 1.04)而在输出端硬削波。改了上面的参数要重新量(.omc/task35c-browser.mjs 有断言)
export const limiterTrim = 0.912;
// 压音:听到别人的优先发言(开着优先发言的频道管理者、喊话、广播)时,其余人的收听音量乘这个系数(约 -13dB);
// 优先发言全部停下后过这么久才恢复,免得指挥句子间的短停顿让背景音量来回起伏
export const duckFactor = 0.22;
export const duckReleaseMs = 300;
// 频道录音:单段最长 4 小时(到时自动停录保存并告知服务端),编码格式按浏览器支持依次挑
export const recordLimitMs = 4 * 3_600_000;
const recordTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];

// 弱网优化:Opus 打开带内纠错(FEC)和静音不发包(DTX),单声道,码率上限 40kbps
function tuneOpus(sdp) {
  const type = sdp.match(/a=rtpmap:(\d+) opus\/48000/i)?.[1];
  if (!type) return sdp;
  return sdp.replace(new RegExp(`a=fmtp:${type} ([^\r\n]*)`), (line, params) => {
    const map = new Map(params.split(';').map(part => part.trim().split('=')));
    for (const [key, value] of Object.entries({ useinbandfec: '1', usedtx: '1', stereo: '0', maxaveragebitrate: '40000' })) map.set(key, value);
    return `a=fmtp:${type} ${[...map].map(([key, value]) => `${key}=${value}`).join(';')}`;
  });
}

// 语音 UDP 连通性自测(开服向导与站长面板共用):只建一个只收不发的音频段(不弹麦克风授权),连上转发服务立即关闭,不进任何频道。
// post(sdp):把 Offer 交给服务端,返回 { mode, answer, iceServers, iceRelayOnly }。服务端开着强制中继时,按返回的中继凭据只走中继重测一次。
// 结果:{ mode: 'mesh' } 或 { mode: 'sfu', ok, relay, ms }
export async function probeVoice(post, config = {}) {
  const started = performance.now();
  const pc = new RTCPeerConnection(config);
  try {
    pc.addTransceiver('audio', { direction: 'recvonly' });
    await pc.setLocalDescription(await pc.createOffer());
    const result = await post(pc.localDescription.sdp);
    if (result.mode !== 'sfu') return { mode: result.mode };
    if (result.iceRelayOnly && config.iceTransportPolicy !== 'relay') {
      pc.close();
      return probeVoice(post, { iceServers: result.iceServers, iceTransportPolicy: 'relay' });
    }
    // 最多等 6 秒
    const connected = new Promise(resolve => {
      pc.oniceconnectionstatechange = () => {
        if (['connected', 'completed'].includes(pc.iceConnectionState)) resolve(true);
        if (pc.iceConnectionState === 'failed') resolve(false);
      };
      setTimeout(() => resolve(false), 6000);
    });
    // This diagnostic must not report a TCP fallback as UDP connectivity.
    const sdp = result.answer.replace(/^a=candidate:\S+[ \t]+\d+[ \t]+tcp[ \t]+[^\r\n]*(?:\r?\n|$)/gim, '');
    await pc.setRemoteDescription({ type: 'answer', sdp });
    const ok = await connected;
    const ms = Math.round(performance.now() - started);
    let relay = false;
    if (ok) {
      const stats = await pc.getStats();
      let pair;
      for (const report of stats.values()) if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId);
      pair ??= [...stats.values()].find(report => report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded');
      relay = stats.get(pair?.localCandidateId)?.candidateType === 'relay';
    }
    return { mode: 'sfu', ok, relay, ms };
  } finally {
    pc.close();
  }
}

export const voicePosition = view => view?.voice?.roomId ? `${view.voice.guildId}:${view.voice.roomId}` : view?.member?.room ? `${view.guild?.id || ''}:${view.member.room}` : '';

const compatibilityKey = 'rv_voice_tcp_compat';

function networkPlan(state, compatible) {
  const iceServers = state.iceServers || [];
  if (compatible) {
    const relays = iceServers.flatMap(server => {
      const urls = [server.urls].flat().filter(url => /^turns:/i.test(url)
        || (/^turn:/i.test(url) && /[?&]transport=tcp(?:&|$)/i.test(url)));
      return urls.length ? [{ ...server, urls }] : [];
    });
    if (relays.length) return { config: { iceServers: relays, iceTransportPolicy: 'relay' } };
    // A server-mandated relay policy must never be relaxed to a direct connection.
    if (state.sfu && !state.iceRelayOnly) return { config: { iceServers: [], iceTransportPolicy: 'all' }, nativeTcp: true };
  }
  return { config: { iceServers, iceTransportPolicy: state.iceRelayOnly ? 'relay' : 'all' }, unavailable: compatible };
}

// Track each direction separately. A retained slot or a muted track is not speech.
function expectMedia(peer, sending, hearing) {
  peer.sendSince = sending ? peer.sendSince ?? performance.now() : null;
  peer.receiveSince = hearing ? peer.receiveSince ?? performance.now() : null;
}

export class Voice {
  constructor(send, update, onVoiceMissing) {
    this.send = send;
    this.update = update;
    this.onVoiceMissing = onVoiceMissing;
    this.peers = new Map();
    // 转发模式:一个连接到转发服务的 PeerConnection,接收槽位 i 播放 slots[i] 这位成员
    this.sfu = null;
    this.sfuFailures = 0;
    this.compatibility = localStorage.getItem(compatibilityKey) === '1';
    this.resetNetworkSession();
    this.lastSfuRetry = -Infinity;
    this.slots = [];
    this.slotAudios = [];
    this.suppressed = false;
    this.deafened = false;
    // 自由说话门控的工作方式(见 setGate);开麦前先记着,处理链建好时下发
    this.gateConfig = { mode: 'open', threshold: 0 };
    // 按成员收听音量(Mumble 式),0~3,存于本地
    this.volumes = new Map();
    try {
      const volumes = JSON.parse(localStorage.getItem('echo-volumes'));
      if (volumes && typeof volumes === 'object' && !Array.isArray(volumes)) {
        for (const [id, value] of Object.entries(volumes)) {
          if (Number.isFinite(value)) this.volumes.set(id, Math.max(0, Math.min(3, value)));
        }
      }
    } catch {}
    // 全局输出音量(0~3)、麦克风增益(0~2);boosts 记着每个播放元素的放大支路(见 applyVolume)
    this.masterVolume = 1;
    this.contextSink = '';
    this.sinkGeneration = 0;
    this.micGain = 1;
    this.boosts = new Map();
    // 压音:ducking 是本地开关,ducked 是此刻是否在压音,priorityIds 是不被压的那几位(见 updateDuck)
    this.ducking = true;
    this.ducked = false;
    this.priorityIds = new Set();
    // 试麦:micTesting 为是否在本机回放自己的声音;micTestOwned 为麦克风是不是试麦临时打开的(见 startMicTest)
    this.micTesting = false;
    this.micTestOwned = false;
    // 软闭麦:语音频道里点麦克风关掉时只停发、不放设备(见 muteMic);micOpening 为正在开麦(等授权与降噪加载,界面显示「正在开启」)
    this.micMuted = false;
    this.micOpening = false;
    this.micDefaultKey = '';
    this.micUsingFallback = false;
    this.onMicEnded = null;
    // 语音受阻:进了语音却一路都没连上(见 checkBlocked)
    this.voiceBlocked = false;
    // 语音期间保持屏幕常亮:keepAwake 为个人设置开关(首次 setKeepAwake 前为 undefined),wakeLock 为已申请的屏幕常亮锁(Promise,见 syncWakeLock)
    this.wakeLock = null;
    // 频道录音:recorder 为正在录的 MediaRecorder,rec 为本段的混音图与分片(见 startRecording);recordingStartedAt 供界面显示计时
    this.recorder = null;
    this.rec = null;
    this.recordingStartedAt = 0;
    // 每 2 秒统计一次各连接的延迟、丢包、抖动
    setInterval(() => { if (this.sfu || this.peers.size) this.measure().then(() => this.update()); }, 2000);
  }

  // 跨社区浏览:人在 A 社区的语音里,界面在看 B 社区(state.member / members / rooms 都是 B 的)。
  // 这时语音只认 state.voice(服务端按 A 社区算好的语音位置、说话态、能否发言、优先发言者)
  get away() {
    return Boolean(this.state?.voice && this.state.voice.guildId !== this.state.guild?.id);
  }

  // 正在本机录制频道语音
  get recording() {
    return Boolean(this.recorder);
  }

  get transmissionBlocked() {
    return this.deafened && !this.deafenKeepsMic;
  }

  // 麦克风在用:设备开着且没有软闭麦(界面的开麦态、音量滑块、自由说话都按它)
  get micActive() {
    return Boolean(this.mic?.readyState === 'live' && !this.micMuted && !this.transmissionBlocked);
  }

  async measure() {
    if (this.measuring) return;
    this.measuring = true;
    try {
      await this.collectStats();
    } finally {
      this.measuring = false;
    }
  }

  async collectStats() {
    const list = this.sfu ? [this.sfu] : this.peers.values();
    for (const peer of list) {
      if (!['connecting', 'connected'].includes(peer.pc.connectionState)) {
        peer.quality = null;
        continue;
      }
      const stats = await peer.pc.getStats().catch(() => null);
      if (stats) this.readStats(peer, stats);
    }
    voiceDebug?.('net', this.sfu ? 'sfu' : 'p2p', JSON.stringify((this.sfu ? [this.sfu] : [...this.peers.values()]).map(peer => peer.quality && { rtt: peer.quality.rtt, loss: +(peer.quality.loss * 100).toFixed(1), jitter: peer.quality.jitter, relay: peer.quality.relay })));
  }

  readStats(peer, stats) {
    let pair;
    const now = performance.now();
    let bytesReceived = 0, bytesSent = 0;
    // 转发模式有多个接收槽位:汇总全部,而不是只看最后一个(可能是空槽位)
    const inbound = { packetsLost: 0, packetsReceived: 0, jitter: null };
    for (const report of stats.values()) {
      if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId);
      if (report.kind !== 'audio') continue;
      if (report.type === 'outbound-rtp') bytesSent += report.bytesSent ?? 0;
      if (report.type !== 'inbound-rtp') continue;
      bytesReceived += report.bytesReceived ?? 0;
      inbound.packetsLost += report.packetsLost ?? 0;
      inbound.packetsReceived += report.packetsReceived ?? 0;
      if (report.packetsReceived > 0 && report.jitter != null) inbound.jitter = Math.max(inbound.jitter ?? 0, report.jitter);
    }
    pair ??= [...stats.values()].find(report => report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded');
    const local = pair && stats.get(pair.localCandidateId);
    const remote = pair && stats.get(pair.remoteCandidateId);
    // 丢包率按两次统计的增量计算
    const lost = (inbound?.packetsLost ?? 0) - (peer.lastLost ?? 0);
    const received = (inbound?.packetsReceived ?? 0) - (peer.lastReceived ?? 0);
    peer.lastLost = inbound?.packetsLost ?? 0;
    peer.lastReceived = inbound?.packetsReceived ?? 0;
    const elapsed = now - peer.lastStatsAt;
    const kbps = delta => elapsed > 0 && delta >= 0 ? Math.round(delta * 80 / elapsed) / 10 : null;
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    const protocol = remote?.protocol || local?.protocol;
    if (peer.sendSince != null && bytesSent > (peer.lastBytesSent ?? 0)) peer.sendSince = now;
    if (peer.receiveSince != null && bytesReceived > (peer.lastBytesReceived ?? 0)) peer.receiveSince = now;
    if (peer === this.sfu && (bytesSent || bytesReceived)) {
      peer.mediaEstablished = true;
      this.iceFailures = 0;
    }
    peer.quality = {
      inKbps: kbps(bytesReceived - peer.lastBytesReceived),
      outKbps: kbps(bytesSent - peer.lastBytesSent),
      rtt: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      loss: lost + received > 0 ? Math.max(0, lost) / (lost + received) : 0,
      jitter: inbound?.jitter != null ? Math.round(inbound.jitter * 1000) : null,
      relay, protocol: relay ? 'relay' : ['udp', 'tcp'].includes(protocol) ? protocol : null,
    };
    peer.lastStatsAt = now;
    peer.lastBytesReceived = bytesReceived;
    peer.lastBytesSent = bytesSent;
  }

  // 发送端:提高音频的网络优先级,限制码率
  async tuneSender(peer, maxBitrate = 40000) {
    const sender = peer.sender;
    if (!sender || peer.failedBitrate === maxBitrate) return;
    if (peer.failedBitrate) peer.failedBitrate = undefined;
    if (peer.bitrate === maxBitrate && !peer.tuning) return;
    if (peer.tuning) {
      peer.pendingBitrate = maxBitrate;
      return;
    }
    peer.tuning = true;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      params.encodings[0] = { ...params.encodings[0], maxBitrate, priority: 'high', networkPriority: 'high' };
      await sender.setParameters(params);
      peer.bitrate = maxBitrate;
    } catch (error) {
      peer.failedBitrate = maxBitrate;
      this.report(peer, error);
    } finally {
      peer.tuning = false;
      const pending = peer.pendingBitrate;
      peer.pendingBitrate = undefined;
      if (pending && this.sfu === peer && peer.pc.connectionState === 'connected') this.tuneSender(peer, pending);
    }
  }

  setVolume(id, value) {
    this.volumes.set(id, value);
    localStorage.setItem('echo-volumes', JSON.stringify(Object.fromEntries(this.volumes)));
    this.route();
  }

  // 全局输出音量(0~3):与按成员音量相乘,乘积封顶 3 倍
  setMasterVolume(value) {
    this.masterVolume = Math.max(0, Math.min(3, value));
    if (this.testAudio) this.testAudio.volume = Math.min(1, this.masterVolume);
    this.route();
  }

  setDucking(enabled) {
    this.ducking = enabled;
    this.route();
  }

  // 每次重算路由时更新压音态:进入立即生效,退出延迟 duckReleaseMs(期间又有优先发言就取消恢复)
  updateDuck(self) {
    const rooms = this.state?.rooms;
    const speakers = !this.ducking ? [] : this.away ? this.state.voice.prioritySpeakers || []
      : self?.room ? this.state.members.filter(other => canHear(other, self, rooms) && isPrioritySpeaker(other, rooms.find(room => room.id === other.room), this.state.groups, rooms)).map(other => other.id) : [];
    if (speakers.length) {
      clearTimeout(this.duckTimer);
      this.duckTimer = null;
      this.priorityIds = new Set(speakers);
      if (!this.ducked) voiceDebug?.('duck on');
      this.ducked = true;
    } else if (this.ducked && !this.duckTimer) {
      this.duckTimer = setTimeout(() => {
        this.duckTimer = null;
        this.ducked = false;
        voiceDebug?.('duck off');
        this.route();
        this.update();
      }, duckReleaseMs);
    }
  }

  // 麦克风增益(0~2):直接发给正在运行的门控节点,不用重新采集
  setMicGain(value) {
    this.micGain = Math.max(0, Math.min(2, value));
    this.chain?.gate.port.postMessage({ type: 'micGain', value: this.micGain });
  }

  // 一路收听的音量,分两条轨:
  //   不超过 100%(或静音):播放元素自己出声,浏览器的回声消除照常工作;
  //   超过 100%:播放元素静音、只负责拉流,声音改走「流 → 增益 → 共用限幅器 → 输出」。
  // muted 是这一路此刻该不该静音(由路由决定)
  applyVolume(audio, id, muted) {
    const effective = Math.min(3, (this.masterVolume ?? 1) * (this.volumes.get(id) ?? 1));
    const context = this.audioContext;
    // 放大的前提:上下文在运行(否则会没声音);选了非默认扬声器时上下文也得能切过去(否则放大后的声音从默认扬声器出来)
    const boosted = !muted && effective > 1 && context?.state === 'running' && this.contextSink === (this.outputId || '');
    let boost = this.boosts.get(audio);
    if (boosted && !boost) {
      if (!this.limiter) {
        this.limiter = context.createDynamicsCompressor();
        for (const [key, value] of Object.entries(limiterParams)) this.limiter[key].value = value;
        const trim = context.createGain();
        trim.gain.value = limiterTrim;
        this.limiter.connect(trim).connect(context.destination);
      }
      boost = { source: context.createMediaStreamSource(audio.srcObject), gain: context.createGain(), target: 0 };
      boost.gain.gain.value = 0;
      boost.source.connect(boost.gain).connect(this.limiter);
      this.boosts.set(audio, boost);
    }
    // 压音只乘在最后的音量上,走哪条轨仍按没压音时的倍率定:本来在放大轨的(如 200%)压音期间留在放大轨、只压增益,不来回切轨
    const duck = this.ducked && !this.priorityIds.has(id) ? duckFactor : 1;
    audio.muted = muted || boosted;
    audio.volume = Math.max(0, Math.min(1, effective * duck));
    // 增益约 10 毫秒滑到目标(回原生轨时滑到 0),切轨与槽位换人都不会咔哒,也不会两条轨同时出声;压音的进出用 30 毫秒
    const target = boosted ? effective * duck : 0;
    if (boost && boost.target !== target) boost.gain.gain.setTargetAtTime(boost.target = target, context.currentTime, boost.duck !== duck ? 0.03 : 0.01);
    if (boost) boost.duck = duck;
    // 录音里这一路的音量与此刻听到的一致(静音、闭听为 0,含按人音量、输出音量与压音)
    this.recordSource(audio, muted ? 0 : effective * duck);
  }

  // 播放元素移除时拆掉它的放大支路(录音中另从混音里卸下这一路)
  dropBoost(audio) {
    const node = this.rec?.sources.get(audio);
    if (node) {
      node.source.disconnect();
      node.gain.disconnect();
      this.rec.sources.delete(audio);
    }
    const boost = this.boosts.get(audio);
    if (!boost) return;
    boost.source.disconnect();
    boost.gain.disconnect();
    this.boosts.delete(audio);
  }

  playChannelSound(joined) {
    const context = this.audioContext;
    if (!context || context.state !== 'running') return;
    const tone = context.createOscillator();
    const volume = context.createGain();
    const start = context.currentTime;
    tone.frequency.setValueAtTime(joined ? 660 : 880, start);
    tone.frequency.setValueAtTime(joined ? 880 : 660, start + 0.09);
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(0.1, start + 0.01);
    volume.gain.linearRampToValueAtTime(0, start + 0.17);
    tone.connect(volume).connect(context.destination);
    tone.start(start);
    tone.stop(start + 0.17);
  }

  // 作战通知提示音:要盖得过游戏声,比进出频道的提示音长、也响得多。
  // 普通为三声上扬、停一拍再来一遍(约 1 秒);紧急为五组急促的高低警报(约 1.4 秒)。音符为 0 表示停顿
  playAlertSound(urgent) {
    const context = this.audioContext;
    if (!context || context.state !== 'running') return;
    const start = context.currentTime;
    const notes = urgent ? [988, 740, 988, 740, 988, 740, 988, 740, 988, 740] : [784, 988, 1175, 0, 784, 988, 1175];
    const step = urgent ? 0.14 : 0.15;
    const peak = urgent ? 0.1 : 0.22;
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.type = urgent ? 'square' : 'triangle';
    volume.gain.setValueAtTime(0, start);
    notes.forEach((frequency, index) => {
      const at = start + index * step;
      if (frequency) tone.frequency.setValueAtTime(frequency, at);
      volume.gain.setTargetAtTime(frequency ? peak : 0, at, 0.004);
    });
    const end = start + notes.length * step;
    volume.gain.setTargetAtTime(0, end - 0.03, 0.008);
    tone.connect(volume).connect(context.destination);
    tone.start(start);
    tone.stop(end + 0.05);
  }

  // 语音操作提示音(按键说话、开关麦、闭听):比进出频道的更短更轻,不盖过游戏声与队友说话。
  // 从 from 到 to 两个音高:glide 为一路滑过去(按键说话的短促单音),否则前后各占一半(双音);peak 为峰值增益
  playCue(from, to, length, peak, glide) {
    const context = this.audioContext;
    if (!context || context.state !== 'running') return;
    const tone = context.createOscillator();
    const volume = context.createGain();
    const start = context.currentTime;
    const end = start + length;
    tone.frequency.setValueAtTime(from, start);
    if (glide) tone.frequency.exponentialRampToValueAtTime(to, end);
    else tone.frequency.setValueAtTime(to, start + length / 2);
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(peak, start + 0.005);
    volume.gain.setValueAtTime(peak, end - 0.015);
    volume.gain.linearRampToValueAtTime(0, end);
    tone.connect(volume).connect(context.destination);
    tone.start(start);
    tone.stop(end);
  }

  // 按键说话:开始为清脆上扬的一下,真正停麦(语音保持到期)为略低的下行一下
  playPttSound(on) {
    this.playCue(on ? 720 : 600, on ? 840 : 500, 0.04, on ? 0.06 : 0.05, true);
  }

  // 开麦 / 软闭麦:上扬 / 下行双音
  playMicSound(on) {
    this.playCue(on ? 520 : 780, on ? 780 : 520, 0.11, 0.07);
  }

  // 闭听 / 取消闭听:更低沉的下行 / 上扬双音
  playDeafenSound(deafened) {
    this.playCue(deafened ? 580 : 380, deafened ? 380 : 580, 0.13, 0.08);
  }

  // 供界面读取:成员的连接质量(转发模式下为本机到服务器)、已连通的语音连接数
  qualityOf(id) {
    return this.state?.sfu ? this.sfu?.quality : this.peers.get(id)?.quality;
  }

  connectionSummary() {
    if (!this.sfu && !this.peers.size) return null;
    const peers = this.sfu ? [this.sfu] : [...this.peers.values()];
    const connected = peers.filter(peer => peer.pc.connectionState === 'connected');
    const samples = connected.map(peer => peer.quality).filter(Boolean);
    const relay = samples.some(sample => sample.relay);
    const direct = samples.find(sample => sample.protocol === 'tcp') || samples.find(sample => sample.protocol === 'udp');
    const stalledSince = key => peers.some(peer => ['connecting', 'connected'].includes(peer.pc.connectionState)
      && peer[key] != null && peer.lastStatsAt - peer[key] >= 6000);
    const sendStalled = stalledSince('sendSince');
    const receiveStalled = stalledSince('receiveSince');
    const worst = key => samples.reduce((max, sample) => sample[key] == null ? max : Math.max(max ?? 0, sample[key]), null);
    const rate = key => samples.reduce((sum, sample) => sample[key] == null ? sum : (sum ?? 0) + sample[key], null);
    return {
      mode: this.state?.sfu ? 'sfu' : 'mesh', connected: connected.length, total: peers.length,
      rtt: worst('rtt'), jitter: worst('jitter'), loss: worst('loss'), relay,
      inKbps: rate('inKbps'), outKbps: rate('outKbps'),
      stalled: sendStalled || receiveStalled, receiveOnlyStall: receiveStalled && !sendStalled,
      protocol: relay ? 'relay' : direct?.protocol ?? null,
    };
  }

  resetNetworkSession() {
    this.autoCompat = false;
    this.autoCompatTried = false;
    this.nativeMissing = false;
    this.iceFailures = 0;
  }

  get networkCompatibility() {
    return this.compatibility || this.autoCompat;
  }

  get compatUnavailable() {
    return this.nativeMissing || Boolean(this.networkCompatibility && this.state && networkPlan(this.state, true).unavailable);
  }

  setNetworkCompatibility(enabled) {
    this.compatibility = enabled;
    localStorage.setItem(compatibilityKey, enabled ? '1' : '0');
    this.resetNetworkSession();
    this.sfuFailures = 0;
    if (!this.state || !voicePosition(this.state)) return this.update();
    if (this.state.sfu) return this.retryConnection();
    const { config } = networkPlan(this.state, enabled);
    for (const [id, peer] of this.peers) {
      const { pc } = peer;
      pc.setConfiguration({ ...pc.getConfiguration(), ...config });
      pc.restartIce();
      if (peer.sender && pc.signalingState === 'stable') this.offer(id, peer).catch(error => this.report(peer, error));
    }
    this.update();
  }

  retryConnection() {
    this.resumeAudio();
    if (this.state?.sfu) {
      this.leaveSfu();
      this.syncSfu();
    } else {
      for (const [id, peer] of this.peers) {
        const { connectionState, signalingState } = peer.pc;
        if (connectionState === 'connected' || !peer.sender || !['stable', 'have-local-offer'].includes(signalingState)) continue;
        peer.pc.restartIce();
        this.offer(id, peer).catch(error => this.report(peer, error));
      }
    }
    this.checkBlocked();
    this.update();
  }

  connectedCount() {
    const list = this.sfu ? [this.sfu] : [...this.peers.values()];
    return list.filter(peer => peer.pc.connectionState === 'connected').length;
  }

  // 语音受阻:人在语音里、有要建的连接(转发模式连语音服务器,直连模式连同频道的人),却一路都没连上。
  // 8 秒仍没连上或有连接直接失败(failed)时置 voiceBlocked,界面据此提示排查加速器 / 代理与 UDP 端口;任一路连上、离开语音或断线立即清除。
  // 转发模式按「人在不在语音频道」判断而不是 this.sfu:连接失败后的断开重连期间不清除,提示不会忽隐忽现
  checkBlocked(failed = false) {
    const waiting = (this.state?.sfu ? Boolean(this.state.voice?.roomId || this.state.member?.room) : this.peers.size > 0) && !this.connectedCount();
    const blocked = waiting && (failed || this.voiceBlocked);
    if (!waiting || blocked) {
      clearTimeout(this.blockedTimer);
      this.blockedTimer = null;
    } else if (!this.blockedTimer) {
      this.blockedTimer = setTimeout(() => {
        this.blockedTimer = null;
        this.checkBlocked(true);
      }, 8000);
    }
    if (blocked === this.voiceBlocked) return;
    this.voiceBlocked = blocked;
    voiceDebug?.('blocked', blocked);
    this.update();
  }

  setKeepAwake(enabled) {
    // 第一次设置时开始监听可见性:切到后台时浏览器会自动释放常亮锁,可见性变化时按当前状态释放或重新申请
    if (this.keepAwake === undefined) document.addEventListener('visibilitychange', () => this.syncWakeLock());
    this.keepAwake = enabled;
    this.syncWakeLock();
  }

  // 开关打开、人在语音里(含跨社区浏览时的 state.voice)且页面可见时申请屏幕常亮,否则释放;
  // 浏览器不支持或系统拒绝(如低电量)时静默放弃,不打扰用户
  syncWakeLock() {
    const want = Boolean(this.keepAwake && (this.state?.voice?.roomId || this.state?.member?.room) && document.visibilityState === 'visible');
    if (want === Boolean(this.wakeLock)) return;
    if (want) {
      this.wakeLock = Promise.resolve(navigator.wakeLock?.request('screen')).catch(() => null);
      return;
    }
    this.wakeLock.then(lock => lock?.release());
    this.wakeLock = null;
  }

  sync(state, { preserveSession = false } = {}) {
    if (!preserveSession && !voicePosition(state)) this.resetNetworkSession();
    this.state = state;
    this.syncWakeLock();
    // 换了频道、离开语音、掉线(语音位置不再是开录时那个),或服务端公开过本段录音后又熄灭了(失去权限、同频道重进等):先停录并保存已录片段,
    // 杜绝本机在不公开的情况下续录;announced 记着推送里见过 recording: true,开录前后在途的旧推送不会误停。服务端那边由换频道 / 离开 / 权限回收本身补写停止记录
    if (this.rec) {
      if ((this.rec.announced && !state.voice?.recording) || this.rec.spot !== `${state.voice?.guildId}:${state.voice?.roomId}`) this.stopRecording().catch(error => console.warn('自动停录失败', error));
      else this.rec.announced ||= Boolean(state.voice.recording);
    }
    if (state.sfu) {
      this.syncSfu();
      this.route();
      this.checkBlocked();
      return;
    }
    // 直连跨社区浏览:A 社区的对端原样保留(回到 A 或在别处进语音时再按成员表同步);记下最后一份 A 的状态,发送端按它判断谁听得到
    if (this.away) {
      this.checkBlocked();
      return this.route();
    }
    this.home = state;
    const self = state.member;
    const wanted = new Set();
    if (self?.room) {
      for (const other of state.members) {
        if (other.id === self.id || !other.room) continue;
        if (self.room !== other.room && !canShoutMember(self, state.groups) && !canShoutMember(other, state.groups)) continue;
        wanted.add(other.id);
        if (!this.peers.has(other.id)) this.createPeer(other.id);
      }
    }
    for (const [id, peer] of this.peers) {
      if (wanted.has(id)) continue;
      peer.pc.close();
      this.dropBoost(peer.audio);
      peer.audio?.remove();
      this.peers.delete(id);
    }
    this.route();
    this.checkBlocked();
  }

  createPeer(id) {
    if (!globalThis.RTCPeerConnection) return;
    // 服务端可配置为强制走中继(跨国或严格防火墙时更稳)
    const plan = networkPlan(this.state, this.networkCompatibility);
    const pc = new RTCPeerConnection(plan.config);
    const initiator = this.state.member.id < id;
    const peer = { pc, sender: null, audio: null, pendingIce: [], incoming: Promise.resolve(), outgoing: Promise.resolve() };
    this.peers.set(id, peer);
    pc.onicecandidate = event => {
      if (event.candidate) this.signalOut(id, peer, { candidate: event.candidate });
    };
    pc.onconnectionstatechange = () => {
      // 连接失败时由发起方重启 ICE,自动重连
      if (pc.connectionState === 'failed' && initiator) {
        pc.restartIce();
        this.offer(id, peer).catch(error => this.report(peer, error));
      }
      this.checkBlocked(pc.connectionState === 'failed');
      this.update();
    };
    pc.ontrack = event => {
      if (event.track.kind !== 'audio' || peer.audio) return;
      peer.audio = document.createElement('audio');
      peer.audio.autoplay = true;
      peer.audio.srcObject = new MediaStream([event.track]);
      peer.audio.dataset.peer = id;
      this.applySink(peer.audio);
      document.body.append(peer.audio);
      this.route();
    };
    if (initiator) {
      peer.sender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
      this.offer(id, peer).catch(error => this.report(peer, error));
    }
  }

  report(peer, error) {
    if (peer.pc.signalingState !== 'closed') console.warn('语音连接异常', error);
  }

  signalOut(id, peer, signal) {
    const tuned = signal.description ? { description: { type: signal.description.type, sdp: tuneOpus(signal.description.sdp) } } : signal;
    const send = () => this.send('/api/signal', { to: id, signal: tuned }, { signal: AbortSignal.timeout(5000) });
    peer.outgoing = peer.outgoing.then(async () => {
      try {
        await send();
      } catch (error) {
        if (!tuned.description || peer.pc.signalingState === 'closed') throw error;
        await send();
      }
    }).catch(error => this.report(peer, error));
  }

  async offer(id, peer) {
    await peer.pc.setLocalDescription(await peer.pc.createOffer());
    this.signalOut(id, peer, { description: peer.pc.localDescription });
  }

  receive({ from, signal }) {
    if (!this.peers.has(from) && this.away && signal.description?.type === 'offer') this.createPeer(from);
    const peer = this.peers.get(from);
    if (!peer) return;
    peer.incoming = peer.incoming.then(async () => {
      const pc = peer.pc;
      if (pc.signalingState === 'closed') return;
      if (signal.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(signal.candidate);
        else peer.pendingIce.push(signal.candidate);
        return;
      }
      await pc.setRemoteDescription(signal.description);
      for (const candidate of peer.pendingIce.splice(0)) await pc.addIceCandidate(candidate);
      if (signal.description.type === 'offer') {
        const transceiver = pc.getTransceivers().find(item => item.receiver.track.kind === 'audio');
        transceiver.direction = 'sendrecv';
        peer.sender = transceiver.sender;
        await pc.setLocalDescription(await pc.createAnswer());
        this.signalOut(from, peer, { description: pc.localDescription });
      }
      this.tuneSender(peer);
      this.route();
    }).catch(error => this.report(peer, error));
  }

  // noise:浏览器自带的回声消除、噪声抑制、自动增益,以及 RNNoise 强力降噪;deviceId 为空时用系统默认麦克风。
  // 正在开麦时再调用(连点、按住发言键时自动开麦)复用进行中的这一次
  enableMic(noise = {}, deviceId = '') {
    if (!this.micOpening) this.micPending = this.openMic(noise, deviceId);
    return this.micPending;
  }

  async defaultInputKey() {
    const devices = await navigator.mediaDevices?.enumerateDevices?.();
    const item = devices?.find(device => device.kind === 'audioinput' && device.deviceId === 'default');
    return item?.groupId || item?.label ? `${item.groupId || ''}|${item.label || ''}` : '';
  }

  async inputNeedsRecovery(deviceId) {
    if (deviceId) {
      if (!this.micUsingFallback) return false;
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.some(device => device.kind === 'audioinput' && device.deviceId === deviceId);
    }
    const key = await this.defaultInputKey();
    return Boolean(key && key !== this.micDefaultKey);
  }

  async openMic(noise, deviceId) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error(t(currentLanguage(), 'voice.secureContext'));
    if (this.mic?.readyState === 'live') return;
    const { echoCancellation = true, noiseSuppression = true, autoGainControl = true, rnnoise = true } = noise;
    // 开麦要等设备授权与降噪加载;期间若已关麦(离开、被降为游客),回来后释放刚拿到的设备
    const epoch = this.micEpoch = (this.micEpoch || 0) + 1;
    this.micOpening = true;
    this.update();
    try {
      // 降噪与门控的加载和设备授权同时进行(进语音频道时已预热过),不等拿到麦克风才开始拉
      this.preloadChain(rnnoise);
      // 强力降噪开着就关掉浏览器自带的噪声抑制(不管本机存的勾选值):两层叠加会吞人声、压低响度
      const audio = { echoCancellation, noiseSuppression: rnnoise ? false : noiseSuppression, autoGainControl, channelCount: 1 };
      let stream, usingFallback = false;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio });
      } catch (error) {
        if (epoch !== this.micEpoch) return;
        // 选定的设备已拔出或失效:改用系统默认设备再试一次
        if (!deviceId || !['OverconstrainedError', 'NotFoundError'].includes(error.name)) throw error;
        stream = await navigator.mediaDevices.getUserMedia({ audio });
        usingFallback = true;
      }
      if (epoch !== this.micEpoch) return stream.getTracks().forEach(track => track.stop());
      localStorage.setItem('rv-mic-granted', '1');
      const raw = this.raw = stream.getAudioTracks()[0];
      const key = deviceId ? '' : this.defaultInputKey().catch(error => {
        console.warn('读取默认麦克风失败', error);
        return '';
      });
      // 处理链(降噪、自由说话门控)就绪后才算开麦:加载期间不能把原始轨道当作麦克风(界面会提前显示已开麦)
      const [{ track: mic, chain }, defaultKey] = await Promise.all([this.buildChain(raw, rnnoise, noiseSuppression), key]);
      if (epoch !== this.micEpoch) {
        // releaseMic() 已在等待期间执行过:此时才建好的处理链与轨道一并释放
        mic.stop();
        stream.getTracks().forEach(track => track.stop());
        this.dropChain(chain);
        return;
      }
      this.chain = chain;
      this.micDefaultKey = defaultKey;
      this.micUsingFallback = usingFallback;
      this.mic = mic;
      this.onMicReady?.();
      this.mic.enabled = false;
      // 提示音用的上下文,开麦时确保已唤醒
      this.resumeAudio();
      const onEnded = () => {
        if (this.raw !== raw) return;
        this.suspendNoise();
        this.gateClosed();
        this.update();
        this.onMicEnded?.();
      };
      if (raw.readyState === 'ended') onEnded(); // 加载处理链期间设备已断开
      else raw.addEventListener('ended', onEnded);
      // 实际生效的采集参数(浏览器可能不按请求给),以及这次是否走了强力降噪、有没有门控
      voiceDebug?.('mic', JSON.stringify({ ...Object.fromEntries(['echoCancellation', 'noiseSuppression', 'autoGainControl', 'sampleRate'].map(key => [key, this.raw.getSettings()[key]])), rnnoise: Boolean(chain?.node), gate: Boolean(chain) }));
      this.playMicTest();
      this.route();
    } catch (error) {
      if (epoch !== this.micEpoch) return;
      // 被拒绝:忘掉「本机授权过麦克风」(进语音频道不再自动开麦)
      if (['NotAllowedError', 'PermissionDeniedError'].includes(error.name)) localStorage.removeItem('rv-mic-granted');
      throw error;
    } finally {
      // 被 releaseMic 作废的那次不动:那边已复位,新的一次可能正在开
      if (epoch === this.micEpoch) {
        this.micOpening = false;
        if (!this.chain) this.suspendNoise();
        this.update();
      }
    }
  }

  // 预热开麦要用的降噪与门控,不碰麦克风、不弹授权:进语音频道时调一次,开麦时再调一次(已在加载的直接复用)。
  // 降噪模块与 WASM 只走网络,总是预拉;音频线程模块要往降噪上下文里加,等有了上下文或提示音上下文已在运行(用户交互过)才加载,
  // 免得浏览器警告「AudioContext 未经用户手势启动」。加载失败的清掉缓存,下次重拉;报错由 buildChain 处理(降级为浏览器降噪 / 原始轨道)
  suspendNoise() {
    this.noiseContext?.suspend().catch(() => {});
  }

  preloadChain(rnnoise = true) {
    if (!globalThis.AudioContext) return;
    const load = (key, make) => {
      if (this[key]) return;
      const promise = this[key] = make();
      promise.catch(() => { if (this[key] === promise) this[key] = null; });
    };
    if (rnnoise) {
      load('noiseMod', () => import('./vendor/noise/index.js'));
      load('rnnoiseBinaryPromise', () => this.noiseMod.then(({ loadRnnoise }) => loadRnnoise({ url: '/vendor/noise/rnnoise.wasm', simdUrl: '/vendor/noise/rnnoise_simd.wasm' })));
    }
    if (!this.noiseContext && this.audioContext?.state !== 'running') return;
    this.noiseContext ??= new AudioContext({ sampleRate: 48000 });
    if (!this.micOpening && !this.mic) this.suspendNoise();
    load('gateReady', () => this.noiseContext.audioWorklet.addModule('/vad-worklet.js'));
    if (rnnoise) load('workletReady', () => this.noiseContext.audioWorklet.addModule('/vendor/noise/rnnoise-worklet.js'));
  }

  // 频道内软闭麦:只停发,设备、降噪链与发送通路都留着(浏览器的录音标记还亮着),再开麦 0 毫秒、蓝牙耳机不用重新切换;
  // 离开语音、换设备或降噪参数时才真正释放(releaseMic)。音量条归零,门控的回报不再当作开口(试麦照常)
  muteMic() {
    this.micMuted = true;
    this.pressing = false;
    this.suppressed = true;
    this.sendHold = null;
    if (this.mic) this.mic.enabled = false;
    this.gateClosed();
    this.route();
    this.update();
  }

  unmuteMic() {
    if (this.transmissionBlocked) return;
    this.micMuted = false;
    this.resumeAudio();
    // 闭麦期间门控的回报被忽略、界面这边当作已关;音频线程只在开关变化时才报,所以按它最后报的状态接上:
    // 开麦时人正在说话(或阈值为 0 的常开门),自由说话照样当场开口
    if (this.gateOpen) {
      this.gateSpeaking = true;
      this.onVad?.(true);
    }
    this.route();
    this.update();
  }

  route() {
    const self = this.state?.member;
    const talking = this.away ? this.state.voice.talking : self?.talking;
    if (this.mic) this.mic.enabled = Boolean((talking || this.pressing) && !this.suppressed && !this.micMuted && !this.transmissionBlocked);
    this.recordMic();
    if (this.state) this.updateDuck(self);
    if (this.state?.sfu) return this.routeSfu(self);
    if (this.away) return this.routeAway();
    const now = Date.now();
    const room = self?.room && this.state.rooms.find(item => item.id === self.room);
    // 发送端粘滞:自由说话因安静停麦后的一小段时间里(见 holdSend),对同频道的人不摘轨道(麦克风已关,只发静音),再开口时不用等换轨道
    const holding = this.mic && this.sendHold?.until > now && this.sendHold.room === self?.room && canSpeakIn(self, room, this.state.rooms);
    for (const [id, peer] of this.peers) {
      const other = this.state.members.find(item => item.id === id);
      const near = Boolean(room && other?.room === room.id);
      const track = (this.mic?.enabled && canHear(self, other, this.state.rooms)) || (holding && near) ? this.mic : null;
      expectMedia(peer, track?.enabled, !this.deafened && canHear(other, self, this.state.rooms));
      if (peer.sender && track !== peer.requestedTrack) {
        peer.requestedTrack = track;
        peer.sender.replaceTrack(track).catch(error => this.report(peer, error));
      }
      // 收听端粘滞:同伴刚停止在本频道说话,之后一小段时间里只要还在同频道、仍有发言权就不静音,对方再开口时首包直接出声
      if (other?.talking === 'current') peer.talked = true;
      else if (peer.talked) {
        peer.talked = false;
        peer.heardUntil = now + holdMs;
        this.routeAfter(holdMs);
      }
      if (peer.audio) {
        const sticky = peer.heardUntil > now && near && canSpeakIn(other, room, this.state.rooms);
        const muted = this.deafened || !(canHear(other, self, this.state.rooms) || sticky);
        this.applyVolume(peer.audio, id, muted);
        if (voiceDebug) this.debugListen(peer, 'peer', id, id, sticky, muted);
      }
    }
  }

  // 直连跨社区浏览:发送端按最后一份 A 社区的成员表判断谁听得到(只有本频道讲话,喊话在跨社区时不可用);
  // 收听端不按 B 的成员表静音——对端只在要我听时才挂上轨道,这里除闭听外一律出声
  routeAway() {
    const home = this.home;
    const voiceState = this.state.voice;
    const me = home?.member && { ...home.member, room: voiceState.roomId, talking: voiceState.talking, listening: voiceState.listening };
    for (const [id, peer] of this.peers) {
      const other = home?.members.find(item => item.id === id);
      const track = this.mic?.enabled && me && canHear(me, other, home.rooms) ? this.mic : null;
      expectMedia(peer, track?.enabled, false);
      if (peer.sender && track !== peer.requestedTrack) {
        peer.requestedTrack = track;
        peer.sender.replaceTrack(track).catch(error => this.report(peer, error));
      }
      if (peer.audio) this.applyVolume(peer.audio, id, this.deafened);
    }
  }

  // 诊断日志:收听通路(转发槽位或直连对端)换了人,或在出声 / 粘滞 / 静音之间切换时记一行;holder 上记着上一次的状态
  debugListen(holder, kind, index, id, sticky, muted) {
    const key = `${id || '-'} ${muted ? 'muted' : sticky ? 'sticky' : 'on'}`;
    if (holder.debugKey !== key) voiceDebug(kind, index, holder.debugKey = key);
  }

  // 粘滞到期时重算一次路由(摘轨道、静音)
  routeAfter(ms) {
    setTimeout(() => this.route(), ms + 20);
  }

  // 直连模式的发送端粘滞:on 为假即取消(显式停麦、关麦);换了频道或失去发言权自动失效(见 route)
  holdSend(on) {
    this.sendHold = on ? { until: Date.now() + holdMs, room: this.state?.member?.room } : null;
    if (on) this.routeAfter(holdMs);
  }

  // 麦克风处理链,都在同一个 48kHz 上下文里(RNNoise 要求 48kHz):
  //   麦克风 → [RNNoise 降噪,第 2 声道带出每帧的语音概率] → 自由说话门控 → 新轨道
  // 返回新轨道与这条链;浏览器没有 AudioWorklet 时退回原始轨道(按键说话照常,自由说话不可用)
  async buildChain(raw, rnnoise, noiseSuppression) {
    this.noiseContext ??= new AudioContext({ sampleRate: 48000 });
    const context = this.noiseContext;
    // 不等上下文启动:用户还没在页面上交互过时(如进语音频道自动开麦),浏览器让 resume() 一直挂着,等它会卡在「正在开启」;
    // 挂起的上下文里照样能加载模块、建好处理链,之后按键说话或点一下页面时 resumeAudio() 会把它唤醒
    context.resume().catch(() => {});
    // 门控模块、降噪模块、WASM、降噪音频线程模块一起等(预热过的直接复用),不再一个加载完才开始下一个;降噪那一组失败不连累门控
    this.preloadChain(rnnoise);
    let noise;
    try {
      [, noise] = await Promise.all([this.gateReady,
        rnnoise && Promise.all([this.noiseMod, this.rnnoiseBinaryPromise, this.workletReady]).catch(error => ({ error }))]);
    } catch (error) {
      console.warn('自由说话门控加载失败,改用原始轨道', error);
      return { track: raw, chain: null };
    }
    let node = null;
    if (rnnoise) {
      try {
        if (noise.error) throw noise.error;
        const [{ RnnoiseWorkletNode }, wasmBinary] = noise;
        node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary, outputChannelCount: [2] });
      } catch (error) {
        console.warn('强力降噪加载失败,改用浏览器降噪', error);
        // 不走降噪节点:采集时关掉的浏览器降噪按本机设置恢复
        raw.applyConstraints({ noiseSuppression: Boolean(noiseSuppression) }).catch(() => {});
      }
    }
    const source = context.createMediaStreamSource(new MediaStream([raw]));
    // 输入声道数写死、不做混音:上游是降噪节点时,音频与语音概率两个声道原样送进门控
    const gate = new AudioWorkletNode(context, 'rallyvox-vad-gate', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: node ? 2 : 1, channelCountMode: 'explicit', channelInterpretation: 'discrete',
      processorOptions: { hasProb: Boolean(node), micGain: this.micGain, ...this.gateConfig },
    });
    gate.port.onmessage = event => this.onGate(gate, event.data);
    const destination = context.createMediaStreamDestination();
    (node ? source.connect(node).connect(gate) : source.connect(gate)).connect(destination);
    return { track: destination.stream.getAudioTracks()[0], chain: { source, node, gate } };
  }

  dropChain(chain) {
    if (!chain) return;
    chain.source.disconnect();
    chain.node?.disconnect();
    chain.node?.destroy();
    chain.gate.disconnect();
    chain.gate.port.postMessage('destroy');
  }

  // 门控的工作方式:mode 为 'vad' 时由门控判定开口(自由说话),'open' 时直通(按键说话 / 喊话 / 广播);threshold 为灵敏度滑块的值
  setGate(config) {
    this.gateConfig = config;
    this.chain?.gate.port.postMessage({ type: 'config', ...config });
  }

  // 音频线程的回报:门开 / 关(onVad)、麦克风音量(onMeter,约 43 毫秒一次)。回调由界面层挂上;软闭麦时不理会(试麦除外)
  onGate(gate, data) {
    if (this.chain?.gate !== gate) return;
    // gateOpen:音频线程最后报的开关(软闭麦时也记着,开回时据此接上,见 unmuteMic)
    if (data.type === 'vad') {
      this.gateOpen = data.speaking;
      if (!data.speaking) this.waitForSilence = false;
    }
    if (this.micMuted && !this.micTesting) return;
    if (data.type === 'meter') {
      this.micLevel = data.level;
      this.onMeter?.(data.level);
    } else if (data.type === 'vad') {
      this.gateSpeaking = data.speaking;
      voiceDebug?.('gate', data.speaking ? 'open' : 'close', 'level=' + data.level.toFixed(4), 'prob=' + (this.chain.node ? data.prob.toFixed(2) : '-'));
      this.onVad?.(data.speaking);
    }
  }

  // 麦克风没了(关麦、设备拔出):门控视为已关,音量归零
  gateClosed() {
    this.micLevel = 0;
    this.onMeter?.(0);
    if (!this.gateSpeaking) return;
    this.gateSpeaking = false;
    this.onVad?.(false);
  }

  // 麦克风实时音量(均方根,0~1;降噪开着时是降噪之后的)
  level() {
    return this.micLevel || 0;
  }

  // 试麦:把处理后(降噪、麦克风增益之后)的麦克风轨道克隆一份,交给独立的播放元素在本机回放,不经过任何发送通路。
  // 发送轨道的 enabled 跟着说话态走(没说话时是关的),克隆的轨道单独设为开启,所以不按发言键、不在语音频道里也听得到自己;
  // 本来没开麦时由试麦临时开麦(micTestOwned),停止试麦时再关掉
  async startMicTest(noise, deviceId) {
    if (this.micTesting) return;
    // 与录音互斥:录音中不能试麦(回放的自己会被录进去)
    if (this.recorder) throw new Error(t(currentLanguage(), 'app.record.micTestBusy'));
    this.micTesting = true;
    this.micTestOwned = this.mic?.readyState !== 'live';
    this.update();
    try {
      if (this.micTestOwned) await this.enableMic(noise, deviceId);
      else this.playMicTest();
    } catch (error) {
      this.micTesting = false;
      this.micTestOwned = false;
      this.update();
      throw error;
    }
  }

  stopMicTest() {
    if (!this.micTesting) return;
    this.micTesting = false;
    this.dropMicTest();
    // 软闭麦中试的麦:之后门控的回报不再理会,音量条归零
    if (this.micMuted) this.gateClosed();
    const talking = this.away ? this.state.voice.talking : this.state?.member?.talking;
    // 试麦临时开的麦克风:没在真的说话就关掉(浏览器标签上的录音提示随之消失)
    if (this.micTestOwned && !this.pressing && !talking) this.releaseMic();
    this.micTestOwned = false;
    this.update();
  }

  // 按当前的麦克风轨道(重新)开始回放:开麦、重新采集后都调用一次,换成新轨道接着放
  playMicTest() {
    this.dropMicTest();
    if (!this.micTesting || this.mic?.readyState !== 'live') return;
    this.testTrack = this.mic.clone();
    this.testTrack.enabled = true;
    const audio = this.testAudio = document.createElement('audio');
    audio.autoplay = true;
    audio.srcObject = new MediaStream([this.testTrack]);
    // 不走放大支路:回放音量随输出音量,封顶 100%,免得炸耳
    audio.volume = Math.min(1, this.masterVolume);
    audio.dataset.micTest = '';
    this.applySink(audio);
    document.body.append(audio);
  }

  dropMicTest() {
    this.testTrack?.stop();
    this.testTrack = null;
    this.testAudio?.remove();
    this.testAudio = null;
  }

  // ===== 频道录音(所听即所录):独立混音上下文里,把此刻播放的每一路远程语音(按听到的音量)与本人真正发出去的麦克风轨道
  // 混到一个 MediaStreamAudioDestinationNode,交给 MediaRecorder 每秒吐一片;全程只在本机,不经过服务端。
  // 调用方须先经服务端开启(公开录音状态)再调这里;roomName 用于文件名
  async startRecording(roomName) {
    if (this.recorder) return;
    const mimeType = recordTypes.find(type => globalThis.MediaRecorder?.isTypeSupported(type));
    if (!mimeType) throw new Error(t(currentLanguage(), 'err.recordUnsupported'));
    // 试麦中开录音:先停试麦
    this.stopMicTest();
    const context = new AudioContext();
    context.resume().catch(() => {});
    // 几路叠加后用同一套限幅,与放大支路一致,不破音
    const limiter = context.createDynamicsCompressor();
    for (const [key, value] of Object.entries(limiterParams)) limiter[key].value = value;
    const trim = context.createGain();
    trim.gain.value = limiterTrim;
    const destination = context.createMediaStreamDestination();
    limiter.connect(trim).connect(destination);
    const recorder = new MediaRecorder(destination.stream, { mimeType });
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    // spot:开录时的语音位置,换了就自动停(见 sync)
    this.rec = { context, limiter, trim, chunks, roomName, spot: `${this.state?.voice?.guildId}:${this.state?.voice?.roomId}`, sources: new Map(), micTrack: null, micSource: null };
    this.recorder = recorder;
    this.recordingStartedAt = Date.now();
    recorder.start(1000);
    // 到时自动停录保存,并告知服务端熄灭录音标识
    this.recordTimer = setTimeout(() => this.stopRecording().then(() => this.send('/api/recording', { enabled: false })).then(() => this.onRecordLimit?.())
      .catch(error => console.warn('录音到时停止失败', error)), recordLimitMs);
    // 重算一次路由:把此刻的各路语音与麦克风挂进混音
    this.route();
    this.update();
  }

  // 停录:收齐最后一片、拆掉混音图;save 且录到了数据时按「RallyVox-<频道名>-<开始时间>.<扩展名>」下载到本机
  async stopRecording({ save = true } = {}) {
    const { recorder, rec, recordingStartedAt } = this;
    if (!recorder) return;
    this.recorder = null;
    this.rec = null;
    clearTimeout(this.recordTimer);
    const stopped = new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true }));
    recorder.stop();
    this.update();
    await stopped;
    rec.context.close();
    if (!save || !rec.chunks.length) return;
    const pad = value => String(value).padStart(2, '0');
    const at = new Date(recordingStartedAt);
    const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
    // 频道名去掉文件名里不允许的字符与空白
    const name = rec.roomName.replace(/[\\/:*?"<>|\s\u0000-\u001f]+/g, '_').slice(0, 40) || 'voice';
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(rec.chunks, { type: recorder.mimeType }));
    link.download = `RallyVox-${name}-${stamp}.${recorder.mimeType.startsWith('audio/mp4') ? 'm4a' : 'webm'}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }

  // 一路远程语音(播放元素)挂进混音并设音量;没在录时什么都不做
  recordSource(audio, gain) {
    if (!this.rec) return;
    let node = this.rec.sources.get(audio);
    if (!node) {
      node = { source: this.rec.context.createMediaStreamSource(audio.srcObject), gain: this.rec.context.createGain() };
      node.gain.gain.value = 0;
      node.source.connect(node.gain).connect(this.rec.limiter);
      this.rec.sources.set(audio, node);
    }
    node.gain.gain.setTargetAtTime(gain, this.rec.context.currentTime, 0.01);
  }

  // 本人的麦克风:处理后的发送轨道(没在说话、软闭麦时它是关着的,只录到静音,不录底噪);开麦、重新采集、关麦后换上新轨道
  recordMic() {
    const rec = this.rec;
    if (!rec || rec.micTrack === (this.mic || null)) return;
    rec.micSource?.disconnect();
    rec.micTrack = this.mic || null;
    rec.micSource = this.mic ? rec.context.createMediaStreamSource(new MediaStream([this.mic])) : null;
    rec.micSource?.connect(rec.limiter);
  }

  releaseMic() {
    // 试麦状态保留:设置页重新采集(先关再开)后由 enableMic 换上新轨道接着放
    this.dropMicTest();
    this.micEpoch = (this.micEpoch || 0) + 1;
    // 设备真的放掉了:软闭麦与「正在开启」一并复位(正在进行的那次开麦已作废)
    this.micMuted = false;
    this.micOpening = false;
    this.waitForSilence = false;
    this.gateOpen = false;
    const raw = this.raw;
    this.raw = null;
    this.micDefaultKey = '';
    this.micUsingFallback = false;
    raw?.stop();
    this.dropChain(this.chain);
    this.chain = null;
    this.suspendNoise();
    this.mic?.stop();
    this.mic = null;
    this.gateClosed();
    this.sendHold = null;
    this.route();
    this.update();
  }

  // 扬声器输出设备:已有和之后新建的播放元素都切过去;空字符串为系统默认
  setOutput(deviceId) {
    const next = deviceId || '';
    if (next === (this.outputId || '') && this.outputId !== undefined) return;
    this.outputId = next;
    const gen = ++this.sinkGeneration;
    for (const audio of [...this.slotAudios, ...[...this.peers.values()].map(peer => peer.audio), this.testAudio]) if (audio) this.applySink(audio, gen);
    this.applyContextSink(gen);
    this.route();
  }

  applySink(audio, gen = this.sinkGeneration) {
    if (this.outputId === undefined || !audio.setSinkId) return;
    const target = this.outputId || '';
    const current = () => this.sinkGeneration === gen && (this.slotAudios.includes(audio)
      || this.testAudio === audio || [...this.peers.values()].some(peer => peer.audio === audio));
    audio.setSinkId(target).then(() => {
      if (current()) audio.play?.().catch(() => {});
    }, error => {
      if (!current()) return;
      console.warn('Audio output switch failed', error);
      if (target) {
        this.onOutputFallback?.(target);
        this.setOutput('');
      }
    });
  }

  applyContextSink(gen = this.sinkGeneration) {
    if (!this.audioContext) return;
    const target = this.outputId || '';
    // A superseded switch can still move the context off its last confirmed sink.
    if (this.contextSinkPending) this.contextSink = null;
    if (this.contextSink === target) return;
    if (!this.audioContext.setSinkId) {
      this.route();
      return;
    }
    this.contextSinkPending = true;
    this.audioContext.setSinkId(target).then(() => {
      if (this.sinkGeneration !== gen) return;
      this.contextSinkPending = false;
      this.contextSink = target;
      this.route();
    }, error => {
      if (this.sinkGeneration !== gen) return;
      this.contextSinkPending = false;
      console.warn('AudioContext sink switch failed', error);
      this.route();
    });
  }

  resumeAudio() {
    // 提示音(作战通知、@我、进出频道)的音频上下文不依赖开麦:首次用户交互时创建并唤醒
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
      // 上下文被挂起或恢复时重算一次:放大支路只在它运行时才能用,停了要立刻退回播放元素出声
      this.audioContext.onstatechange = () => this.route();
      this.applyContextSink();
    }
    this.audioContext.resume().catch(() => {});
    // 降噪链在另一个上下文里:它被浏览器挂起时麦克风会没声音,一并唤醒
    if (this.micOpening || (this.chain && this.raw?.readyState === 'live')) this.noiseContext?.resume().catch(() => {});
    for (const audio of [...this.slotAudios, ...[...this.peers.values()].map(peer => peer.audio)]) audio?.play().catch(() => {});
  }

  // ===== 转发模式(自研音频转发服务)=====
  // 进入语音频道即连接,离开或实时连接断开即断开;谁能听到谁由服务端按槽位决定
  syncSfu() {
    const origin = voicePosition(this.state);
    if (origin && !this.sfu && !this.retryTimer) {
      const joining = this.joinSfu();
      const sfu = this.sfu;
      joining.catch(error => {
        if (this.sfu !== sfu) return;
        if (!sfu?.mediaEstablished) this.autoCompat = false;
        console.warn('语音服务器连接失败', error);
        this.leaveSfu();
        if (error?.status === 409 && error?.code === 'err.joinVoice') this.onVoiceMissing?.(origin);
        else this.retrySfu();
      });
    }
    if (!origin) {
      this.sfuFailures = 0;
      if (this.sfu || this.retryTimer) this.leaveSfu();
    }
  }

  // 延迟后重新接入;同一时间只保留一个重连定时器
  retrySfu(fast = false) {
    if (this.retryTimer) return;
    const first = fast && !this.sfuFailures && Date.now() - this.lastSfuRetry >= 4000;
    const base = first ? 500 : Math.min(24000, 4000 * 2 ** this.sfuFailures);
    this.sfuFailures++;
    this.scheduleSfuRetry(base * (1 + Math.random() / 2));
  }

  scheduleSfuRetry(ms) {
    this.retryTimer = setTimeout(() => {
      this.lastSfuRetry = Date.now();
      this.retryTimer = null;
      this.syncSfu();
    }, ms);
  }

  failSfu(sfu) {
    if (sfu !== this.sfu) return;
    // Spend the automatic attempt once. A failed trial must restore normal ICE.
    if (!sfu.mediaEstablished) {
      this.iceFailures++;
      this.autoCompat = false;
    }
    const fallback = !this.compatibility && !this.autoCompatTried && this.iceFailures >= 2;
    if (fallback) {
      this.autoCompatTried = true;
      this.autoCompat = true;
    }
    this.leaveSfu();
    if (fallback) this.scheduleSfuRetry(500 + Math.random() * 250);
    else this.retrySfu(true);
    this.checkBlocked(true);
    this.update();
  }

  async joinSfu() {
    const plan = networkPlan(this.state, this.networkCompatibility);
    const pc = new RTCPeerConnection(plan.config);
    const sfu = { pc, quality: null };
    this.sfu = sfu;
    sfu.sender = pc.addTransceiver('audio', { direction: 'sendonly' }).sender;
    for (let i = 0; i < this.state.sfu; i++) {
      const audio = document.createElement('audio');
      audio.muted = true;
      audio.autoplay = true;
      audio.srcObject = new MediaStream([pc.addTransceiver('audio', { direction: 'recvonly' }).receiver.track]);
      audio.dataset.slot = i;
      this.applySink(audio);
      document.body.append(audio);
      this.slotAudios.push(audio);
    }
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') this.failSfu(sfu);
    };
    pc.onconnectionstatechange = () => {
      if (this.sfu !== sfu) return;
      if (pc.connectionState === 'connected') {
        if (sfu.connectTimer) clearTimeout(sfu.connectTimer);
        sfu.mediaEstablished = true;
        this.iceFailures = 0;
        this.nativeMissing = false;
        this.sfuFailures = 0;
        sfu.failedBitrate = undefined;
        this.tuneSender(sfu, this.state?.voice?.bitrate || 40000);
      }
      // 连接失败(服务器重启、网络中断):断开后重连
      if (pc.connectionState === 'failed') return this.failSfu(sfu);
      this.checkBlocked();
      this.update();
    };
    await pc.setLocalDescription(await pc.createOffer());
    if (this.sfu !== sfu) return;
    const { sdp, slots, session } = await this.send('/api/voice/offer', { sdp: pc.localDescription.sdp }, { signal: AbortSignal.timeout(8000) });
    if (this.sfu !== sfu) return;
    // 服务端答复里加上 FEC、DTX、码率上限,浏览器发送时据此编码
    sfu.session = session;
    if (plan.nativeTcp && !/^a=candidate:\S+[ \t]+\d+[ \t]+tcp[ \t]+[^\r\n]*[ \t]tcptype[ \t]+passive\b/im.test(sdp)) {
      this.nativeMissing = true;
      return this.failSfu(sfu);
    }
    const answer = plan.nativeTcp ? sdp.replace(/^a=candidate:\S+[ \t]+\d+[ \t]+udp[ \t]+[^\r\n]*(?:\r?\n|$)/gim, '') : sdp;
    await pc.setRemoteDescription({ type: 'answer', sdp: tuneOpus(answer) });
    if (this.sfu !== sfu) return;
    if (pc.connectionState !== 'connected' && voicePosition(this.state)) {
      sfu.connectTimer = setTimeout(() => this.failSfu(sfu), 10000);
    }
    if (!sfu.slotsReceived) this.slots = slots;
    this.route();
    this.update();
  }

  leaveSfu() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const old = this.sfu;
    this.sfu = null;
    if (old?.connectTimer) clearTimeout(old.connectTimer);
    old?.pc.close();
    for (const audio of this.slotAudios) {
      this.dropBoost(audio);
      audio.remove();
    }
    this.slotAudios = [];
    this.slots = [];
    this.update();
  }

  resetSfu(payload) {
    if (!voicePosition(this.state)) return;
    if (payload?.session == null) {
      this.leaveSfu();
      this.sfuFailures = 0;
      this.scheduleSfuRetry(Math.random() * 1500);
      return;
    }
    if (this.retryTimer || payload.session !== this.sfu?.session) return;
    if (this.sfu.pc.connectionState === 'connecting' || (this.autoCompat && !this.sfu.mediaEstablished)) {
      return this.failSfu(this.sfu);
    }
    this.leaveSfu();
    this.retrySfu(true);
  }

  setSlots(slots) {
    if (this.sfu) this.sfu.slotsReceived = true;
    this.slots = slots;
    this.route();
  }

  routeSfu(self) {
    if (this.sfu?.pc.connectionState === 'connected') this.tuneSender(this.sfu, this.state?.voice?.bitrate || 40000);
    const away = this.away;
    const room = !away && self?.room && this.state.rooms.find(item => item.id === self.room);
    // 游客只有在接待频道才挂上麦克风轨道(其他频道只能听);跨社区浏览时按语音所在社区算好的 canTalk
    const track = (away ? this.state.voice.canTalk : guestCanTalk(self, room)) && this.mic?.readyState === 'live' ? this.mic : null;
    if (this.sfu && track !== this.sfu.requestedTrack) {
      this.sfu.requestedTrack = track;
      this.sfu.sender.replaceTrack(track).catch(error => console.warn('语音发送异常', error));
    }
    let hearing = false;
    this.slotAudios.forEach((audio, index) => {
      const id = this.slots[index];
      // 跨社区浏览:B 的成员表里找不到 A 的人;槽位由服务端按 A 社区严格分好,非空即该听
      if (away) {
        this.applyVolume(audio, id, this.deafened || !id);
        if (voiceDebug) this.debugListen(audio, 'slot', index, id, false, this.deafened || !id);
        return;
      }
      const other = id && this.state.members.find(item => item.id === id);
      // 粘滞槽位:对方刚因安静停麦(说话态已清空),服务端还给他留着槽位。同频道且仍有发言权就不静音,对方再开口时首包直接出声;
      // 离开频道、被禁言、频道模式收回发言权或槽位被清空,立即静音
      const sticky = Boolean(other && !other.talking && room && other.room === room.id && canSpeakIn(other, room, this.state.rooms));
      const live = other && canHear(other, self, this.state.rooms);
      hearing ||= Boolean(live);
      const muted = this.deafened || !other || !(live || sticky);
      this.applyVolume(audio, id, muted);
      if (voiceDebug) this.debugListen(audio, 'slot', index, id, sticky, muted);
    });
    if (this.sfu) expectMedia(this.sfu, track?.enabled, hearing && !this.deafened);
  }
}
