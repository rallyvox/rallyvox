import assert from 'node:assert/strict';
import { test } from 'node:test';

// 只调用统计方法,不启动浏览器音频设备和轮询定时器。
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null } });
const { Voice, probeVoice } = await import('../public/voice.js');
const peer = quality => ({ pc: { connectionState: 'connected' }, quality });

test('SFU 多槽位按采样间隔计算音频收发码率,首帧不估算', t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const sfu = peer(null);
  const voice = Object.assign(Object.create(Voice.prototype), { state: { sfu: 2 }, sfu });
  const stats = n => new Map([
    ['one', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 1000 * n, packetsReceived: 98 * n, packetsLost: 2 * n, jitter: 0.005 }],
    ['two', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 2000 * n, packetsReceived: 100 * n, jitter: 0.012 }],
    ['out', { type: 'outbound-rtp', kind: 'audio', bytesSent: 1234 * n }],
    ['video', { type: 'outbound-rtp', kind: 'video', bytesSent: 50000 * n }],
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { remoteCandidateId: 'remote', currentRoundTripTime: 0.024 }],
    ['remote', { candidateType: 'relay' }],
  ]);
  voice.readStats(sfu, stats(1));
  assert.equal(voice.connectionSummary().inKbps, null);
  assert.equal(voice.connectionSummary().outKbps, null);
  now += 1500;
  voice.readStats(sfu, stats(2));
  assert.deepEqual(voice.connectionSummary(), { mode: 'sfu', connected: 1, total: 1, rtt: 24, jitter: 12, loss: 0.01, relay: true, protocol: 'relay', stalled: false, receiveOnlyStall: false, inKbps: 16, outKbps: 6.6 });
});

test('直连只汇总已连接对端,分别取最差质量、合计码率和任一中继', () => {
  const peers = new Map();
  const voice = Object.assign(Object.create(Voice.prototype), { peers });
  assert.equal(voice.connectionSummary(), null);
  peers.set('a', peer({ rtt: 48, jitter: 2, loss: 0.02, relay: true, inKbps: 4, outKbps: 2.5 }));
  peers.set('b', peer({ rtt: 36, jitter: 6, loss: 0.05, relay: false, inKbps: 8, outKbps: 3.5 }));
  peers.set('c', { pc: { connectionState: 'disconnected' }, quality: { rtt: 200, inKbps: 30 } });
  assert.deepEqual(voice.connectionSummary(), { mode: 'mesh', connected: 2, total: 3, rtt: 48, jitter: 6, loss: 0.05, relay: true, protocol: 'relay', stalled: false, receiveOnlyStall: false, inKbps: 12, outKbps: 6 });
});

test('mesh retry restarts stalled offers and skips connected, unready and remote-offer peers', () => {
  const restarts = [], offers = [];
  const voice = Object.assign(Object.create(Voice.prototype), {
    peers: new Map(), resumeAudio() {}, checkBlocked() {}, update() {},
    async offer(id) { offers.push(id); },
  });
  function add(id, connectionState, signalingState, sender = {}) {
    voice.peers.set(id, { sender, pc: { connectionState, signalingState, restartIce() { restarts.push(id); } } });
  }
  add('healthy', 'connected', 'stable');
  add('stalled', 'connecting', 'have-local-offer');
  add('failed', 'failed', 'stable');
  add('waiting', 'new', 'stable', null);
  add('incoming', 'connecting', 'have-remote-offer');
  voice.retryConnection();
  assert.deepEqual(restarts, ['stalled', 'failed']);
  assert.deepEqual(offers, restarts);
});

test('the UDP probe excludes TCP candidates even when TCP is the only path', async t => {
  const previous = globalThis.RTCPeerConnection;
  t.after(() => {
    if (previous === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = previous;
  });
  t.mock.method(globalThis, 'setTimeout', () => {});
  const udp = 'a=candidate:1 1 udp 2130706175 192.0.2.1 3479 typ host';
  const tcp = 'a=candidate:2 1 TCP 1526725887 192.0.2.1 3479 typ host tcptype passive';
  const applied = [];
  globalThis.RTCPeerConnection = class {
    addTransceiver() {}
    createOffer() { return { sdp: 'v=0' }; }
    setLocalDescription(offer) { this.localDescription = offer; }
    setRemoteDescription({ sdp }) {
      applied.push(sdp);
      this.iceConnectionState = sdp.includes('a=candidate:') ? 'connected' : 'failed';
      this.oniceconnectionstatechange();
    }
    getStats() { return new Map(); }
    close() {}
  };
  const probe = answer => probeVoice(async () => ({ mode: 'sfu', answer }));
  assert.equal((await probe(`v=0\r\n${tcp}\r\n${udp}\r\n`)).ok, true);
  assert.equal((await probe(`v=0\n${tcp.toLowerCase()}`)).ok, false);
  assert.deepEqual(applied, [`v=0\r\n${udp}\r\n`, 'v=0\n']);
});

test('only active audio directions can stall, including during connection setup', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const self = { id: 'me', room: 'fleet', role: 'member' };
  const other = { id: 'other', room: 'fleet' };
  const sfu = { pc: { connectionState: 'connecting' }, sender: { replaceTrack: async () => {} } };
  const voice = Object.assign(Object.create(Voice.prototype), {
    sfu, state: { sfu: 1, member: self, members: [self, other], rooms: [{ id: 'fleet' }] },
    slots: [other.id], slotAudios: [{}], mic: { readyState: 'live', enabled: false },
    applyVolume() {}, tuneSender() {},
  });
  const sample = (ms, sent = 0, received = 0) => {
    now += ms;
    voice.readStats(sfu, new Map([
      ['send', { kind: 'audio', type: 'outbound-rtp', bytesSent: sent }],
      ['receive', { kind: 'audio', type: 'inbound-rtp', bytesReceived: received }],
    ]));
    return voice.connectionSummary().stalled;
  };
  voice.routeSfu(self);
  assert.equal(sample(60000), false, 'quiet room with a retained slot');
  voice.mic.enabled = true;
  voice.routeSfu(self);
  assert.equal(sample(5999), false);
  assert.equal(sample(1, 0, 100), true, 'inbound progress cannot hide failed sending');
  assert.equal(voice.connectionSummary().receiveOnlyStall, false);
  assert.equal(sample(1, 200, 100), false);
  sfu.pc.connectionState = 'connected';
  other.talking = 'current';
  voice.routeSfu(self);
  assert.equal(sample(6000, 400, 100), true, 'outbound progress cannot hide failed reception');
  assert.equal(voice.connectionSummary().receiveOnlyStall, true);
  assert.equal(sample(6000, 400, 100), true);
  assert.equal(voice.connectionSummary().receiveOnlyStall, false, 'both directions stalled');
  other.talking = null;
  voice.mic.enabled = false;
  voice.routeSfu(self);
  assert.equal(sample(60000, 400, 100), false);
  other.talking = 'current';
  voice.deafened = true;
  voice.routeSfu(self);
  assert.equal(sample(60000, 400, 100), false);
});

test('only recognized transport names reach the connection summary', () => {
  const sfu = peer(null);
  const voice = Object.assign(Object.create(Voice.prototype), { state: { sfu: 1 }, sfu });
  for (const [protocol, candidateType, expected] of [
    ['udp', 'host', 'udp'], ['tcp', 'host', 'tcp'], ['udp', 'relay', 'relay'], ['private.example', 'host', null],
  ]) {
    voice.readStats(sfu, new Map([
      ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { candidateType }], ['remote', { protocol }],
    ]));
    assert.equal(voice.connectionSummary().protocol, expected);
  }
});

test('changing compatibility mode restarts a connected mesh peer with the new TURN policy', () => {
  const policies = [], offers = [];
  let restarts = 0;
  const pc = {
    connectionState: 'connected', signalingState: 'stable',
    getConfiguration: () => ({ bundlePolicy: 'max-bundle' }),
    setConfiguration: config => policies.push(config),
    restartIce: () => restarts++,
  };
  const tcp = 'turn:relay.example:3478?transport=tcp';
  const iceServers = [{ urls: ['turn:relay.example:3478?transport=udp', tcp] }];
  const voice = Object.assign(Object.create(Voice.prototype), {
    state: { member: { room: 'fleet' }, iceServers },
    peers: new Map([['other', { sender: {}, pc }]]),
    async offer(id) { offers.push(id); }, update() {},
  });
  voice.setNetworkCompatibility(true);
  voice.setNetworkCompatibility(false);
  assert.equal(restarts, 2);
  assert.deepEqual(offers, ['other', 'other']);
  assert.deepEqual(policies, [
    { bundlePolicy: 'max-bundle', iceTransportPolicy: 'relay', iceServers: [{ urls: [tcp] }] },
    { bundlePolicy: 'max-bundle', iceTransportPolicy: 'all', iceServers },
  ]);
});
