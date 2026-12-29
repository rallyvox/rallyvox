//! RallyVox · 音频转发服务(SFU)
//! 只转发 Opus 音频,不解码、不混音。由 Node 控制面以子进程启动,经 stdin/stdout 交换 JSON 行:
//!   Node→SFU:{op:"offer",req,peer,sdp} / {op:"route",peer,slots:[speaker|null…]} / {op:"drop",peer}
//!   SFU -> Node: {op:"answer",req,sdp,session} / {op:"error",req,message} / {op:"state",peer,connected,session} / {op:"stats",...}
//! 每个收听者固定若干接收槽位,Node 决定槽位里放谁;切换说话者时序号连续、时间戳接上,无需重新协商。
//! 多工作线程:SFU_WORKERS 个线程(默认 CPU 核数,最多 8),各占一个 UDP 端口(SFU_PORT 起连续);
//! 新连接分给连接最少的线程;稳态语音只投递给拥有订阅者的线程,各线程只负责本地收听者。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, ErrorKind, Write};
use std::net::{SocketAddr, UdpSocket};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use str0m::change::SdpOffer;
use str0m::format::Codec;
use str0m::media::{Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{Extension, RtpWrite, SeqNo};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

mod tcp;

type PeerId = usize;
type Name = Arc<str>;

/// 一个接收槽位:固定 SSRC 的发送流,轮流承载不同说话者
struct Slot {
    mid: Mid,
    speaker: Option<Name>,
    /// 当前说话者到本槽位的时间戳偏移
    offset: u32,
    /// 偏移对应的说话者(切换后需重新计算)
    offset_for: Option<Name>,
    seq: u64,
    last_time: u32,
    last_step: u32,
    ssrc: Option<u32>,
    revoke_gen: u64,
    valid_from_seq: u16,
    last_written_at: Instant,
    is_pinned: bool,
    timing_head: usize,
    timing_tail: usize,
}

impl Slot {
    fn new(mid: Mid, seq: u64, now: Instant) -> Self {
        Self {
            mid, speaker: None, offset: 0, offset_for: None, seq, last_time: 0, last_step: 960,
            ssrc: None, revoke_gen: 0, valid_from_seq: seq.wrapping_add(1) as u16,
            last_written_at: now, is_pinned: false, timing_head: 0, timing_tail: 0,
        }
    }
}

/// 收听者的转发名单
#[derive(Default)]
struct Gate {
    /// 固定转发:指挥、喊话、广播
    pinned_mask: u32,
    /// 当前按音量入选的说话者
    active_mask: u32,
}

#[derive(Default)]
struct Listeners {
    targets: Vec<(PeerId, usize)>,
    blocked: bool,
}

struct Peer {
    name: Name,
    room: Name,
    is_pinned_source: bool,
    priority_mask: u32,
    room_loudest: usize,
    base_loudest: usize,
    effective_loudest: usize,
    // 原路数独立保留迟滞与首帧补位，统计保护实际拦下的包。
    full_gate: Gate,
    session: u64,
    // Failed renegotiation advances dispatcher ownership but keeps the live session.
    dispatch_session: u64,
    rtc: Rtc,
    slots: Vec<Slot>,
    gate: Gate,
    pt: Option<Pt>,
    timeout: Instant,
    connected: bool,
    peer_gen: u64,
    dirty: bool,
    last_spoke_at: Option<Instant>,
    opening_batches: u8,
    received: Vec<Pkt>,
}

impl Peer {
    fn state(&self, connected: bool) -> Value {
        json!({ "op": "state", "type": "state", "peer": self.name.as_ref(), "connected": connected, "session": self.session })
    }
}

/// 写一行 JSON 到 stdout(给 Node)
fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// 从 SDP 里按顺序取出各 m 段的 mid 与方向
fn sections(sdp: &str) -> Vec<(String, String)> {
    let mut list = vec![];
    for part in sdp.split("\nm=").skip(1) {
        let mut mid = String::new();
        let mut dir = "sendrecv".to_string();
        for line in part.lines() {
            let line = line.trim_end();
            if let Some(v) = line.strip_prefix("a=mid:") {
                mid = v.to_string();
            }
            if ["a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive"].contains(&line) {
                dir = line[2..].to_string();
            }
        }
        list.push((mid, dir));
    }
    list
}

/// 转发所需的包字段(载荷共享,跨线程克隆很便宜)
#[derive(Clone)]
struct Pkt {
    time: u32,
    marker: bool,
    level: Option<i8>,
    payload: Arc<[u8]>,
    received_at: Instant,
}

/// 跨线程媒体通道容量(批):满了就丢新来的,宁丢 20ms 也不积压
const MEDIA_CAP: usize = 512;
/// 跨线程媒体批次的时效:排队超过它的旧包直接丢弃
const MEDIA_TTL: Duration = Duration::from_millis(80);

/// 跨线程转来的一批语音:(入队时刻, 说话者, 各目标工作线程共享的包)
type Media = (Instant, Name, Arc<[Pkt]>);

enum Ctl {
    Command(Value),
    Offer(Value, u64),
    Release(Name),
    SubMask(Name, u64),
    PinnedSpeaker(Name, bool),
}

enum MainEvent {
    Line(String),
    Gone(Name, usize, u64),
    Eof,
}

/// 工作线程的邮箱:控制命令走无界通道(永不丢)、语音走有界通道,外加唤醒地址(往该线程端口发 1 字节,打断它的 recv 等待)
#[derive(Clone)]
struct Mailbox {
    index: usize,
    ctl: Sender<Ctl>,
    media: SyncSender<Media>,
    wake: SocketAddr,
    pending: Arc<AtomicBool>,
}

impl Mailbox {
    fn command(&self, cmd: Ctl, socket: &UdpSocket) {
        let _ = self.ctl.send(cmd);
        self.wake(socket);
    }

    /// 投递语音;对方通道满时返回 false(由发送线程计入 droppedMedia)
    fn media(&self, media: Media, socket: &UdpSocket, stats: &mut Stats) -> bool {
        let sent = self.media.try_send(media).is_ok();
        if sent && self.wake(socket) {
            stats.tx_calls += 1;
        }
        sent
    }

    fn wake(&self, socket: &UdpSocket) -> bool {
        // 同一批消息只唤醒一次
        if !self.pending.swap(true, Ordering::AcqRel) {
            let _ = socket.send_to(&[0], self.wake);
            return true;
        }
        false
    }
}

const RX_SLICE: Duration = Duration::from_millis(6);
const TX_SLICE: Duration = Duration::from_millis(4);
const WAKE_LIMIT: usize = 256;

#[derive(Default)]
struct Stats {
    rx_calls: u64,
    tx_calls: u64,
    media_out: u64,
    stage_ctl: Duration,
    stage_rx: Duration,
    idle_rx: Duration,
    stage_media: Duration,
    stage_rank: Duration,
    stage_poll: Duration,
    poll_due: Duration,
    poll_timeout: Duration,
    poll_output: Duration,
    poll_enqueue: Duration,
    stage_flush: Duration,
    packets_in: u64,
    packets_out: u64,
    // Successful peer UDP payloads, including control traffic. Excludes local mailbox wakes.
    tx_bytes: u64,
    udp_in: u64,
    rtp_raw: u64,
    written: u64,
    dropped_media: u64,
    dropped_ingress: u64,
    cmd_ingress_saved: u64,
    protect_drops: u64,
    dropped_backpressure: u64,
    dropped_tx_cap: u64,
    dropped_tx_ttl: u64,
    dropped_revoked: u64,
    tx_queue_max: usize,
    tx_prio_max: usize,
    tx_norm_max: usize,
    rx_to_enc_max_us: u128,
    tx_wait_max_us: u128,
    // 1, 2, 4, … 微秒上界。固定桶，不分配、不排序。
    tx_wait: [u64; 32],
    send_max_us: u128,
    prio_out: u64,
    loop_max_us: u128,
    skipped_fanout: u64,
}

impl Stats {
    fn pressure_drops(&self) -> u64 {
        self.dropped_backpressure + self.dropped_ingress + self.dropped_tx_cap + self.dropped_tx_ttl
    }

    fn sent_media(&mut self, pkt: &TxMedia, priority: bool, finished: Instant) {
        let us = finished.duration_since(pkt.enqueued_at).as_micros();
        let bucket = u128::BITS - us.saturating_sub(1).leading_zeros();
        self.tx_wait[bucket.min(31) as usize] += 1;
        self.tx_wait_max_us = self.tx_wait_max_us.max(us);
        self.prio_out += u64::from(priority);
        self.media_out += 1;
    }

    fn tx_wait_p95_us(&self) -> u128 {
        let count: u64 = self.tx_wait.iter().sum();
        if count == 0 {
            return 0;
        }
        let target = (count * 95).div_ceil(100);
        let mut seen = 0;
        for (i, n) in self.tx_wait.iter().enumerate() {
            seen += n;
            if seen >= target {
                return (1u128 << i).min(self.tx_wait_max_us);
            }
        }
        self.tx_wait_max_us
    }
}

struct TxMedia {
    dest: SocketAddr,
    data: Vec<u8>,
    peer_id: PeerId,
    peer_gen: u64,
    slot_idx: usize,
    revoke_gen: u64,
    enqueued_at: Instant,
    written_at: Instant,
}

struct WriteTiming {
    seq: u16,
    received_at: Instant,
    next: usize,
}

const MAX_BATCH: usize = 64;

#[derive(Clone, Copy)]
struct BatchConfig {
    enabled: bool,
    rx: usize,
    tx: usize,
}

impl BatchConfig {
    fn tx_budget(self, value: Option<&str>) -> usize {
        value.and_then(|v| v.parse().ok()).filter(|&v| v > 0).unwrap_or(if self.enabled { 768 } else { 384 })
    }

    fn parse(enabled: Option<&str>, rx: Option<&str>, tx: Option<&str>) -> Self {
        let size = |v: Option<&str>| v.and_then(|v| v.parse::<i64>().ok()).unwrap_or(32).clamp(1, MAX_BATCH as i64) as usize;
        Self { enabled: cfg!(target_os = "linux") && enabled != Some("0"), rx: size(rx), tx: size(tx) }
    }
}

// 仅在工作线程内创建和使用。每次调用前重填所有活跃指针，内核返回后不再解引用。
#[cfg(target_os = "linux")]
struct Messages {
    limit: usize,
    msgs: [libc::mmsghdr; MAX_BATCH],
    iov: [libc::iovec; MAX_BATCH],
    names: [socket2::SockAddrStorage; MAX_BATCH],
}

#[cfg(target_os = "linux")]
impl Messages {
    fn new(limit: usize) -> Box<Self> {
        // SAFETY: C 消息头、指针、长度和地址存储均可全零，包含 musl 的私有填充。
        let mut batch: Box<Self> = Box::new(unsafe { std::mem::zeroed() });
        batch.limit = limit;
        batch
    }

    // 只借用当前槽位，后续组包不再可变借用已挂入消息头的地址和 iovec。
    fn prepare(hdr: &mut libc::msghdr, iov: &mut libc::iovec, name: &mut socket2::SockAddrStorage, base: *mut u8, len: usize) {
        iov.iov_base = base.cast();
        iov.iov_len = len;
        hdr.msg_iov = iov;
        hdr.msg_iovlen = 1;
        hdr.msg_name = std::ptr::from_mut(name).cast();
        hdr.msg_flags = 0;
    }

    fn recv(&mut self, socket: &UdpSocket, ring: &mut [RxPacket], tail: usize, remaining: usize) -> std::io::Result<usize> {
        let count = remaining.min(self.limit).min(ring.len());
        let (left, right) = ring.split_at_mut(tail);
        for (i, pkt) in right.iter_mut().chain(left).take(count).enumerate() {
            let hdr = &mut self.msgs[i].msg_hdr;
            hdr.msg_namelen = self.names[i].size_of();
            Self::prepare(hdr, &mut self.iov[i], &mut self.names[i], pkt.bytes.as_mut_ptr(), pkt.bytes.len());
        }
        // SAFETY: count 不超过空槽和数组容量。各 iovec 独占一个环槽，地址和头分开存放。
        let n = unsafe { libc::recvmmsg(socket.as_raw_fd(), self.msgs.as_mut_ptr(), count as _, libc::MSG_DONTWAIT as _, std::ptr::null_mut()) };
        if n < 0 {
            return Err(std::io::Error::last_os_error());
        }
        for i in 0..n as usize {
            let pkt = &mut ring[(tail + i) % ring.len()];
            let name = std::mem::replace(&mut self.names[i], socket2::SockAddrStorage::zeroed());
            // SAFETY: 只读取成功返回的 UDP 源地址和实际长度。socket2 按 AF_INET/AF_INET6 转换。
            let addr = unsafe { socket2::SockAddr::new(name, self.msgs[i].msg_hdr.msg_namelen) };
            let Some(source) = addr.as_socket() else {
                pkt.size = 0;
                continue;
            };
            pkt.source = source;
            pkt.size = self.msgs[i].msg_len as usize;
        }
        Ok(n as usize)
    }

    fn send(&mut self, socket: &UdpSocket, queue: &VecDeque<TxMedia>, count: usize, stats: &mut Stats) -> (Instant, std::io::Result<usize>) {
        for (i, pkt) in queue.iter().take(count).enumerate() {
            let addr = socket2::SockAddr::from(pkt.dest);
            let hdr = &mut self.msgs[i].msg_hdr;
            hdr.msg_namelen = addr.len();
            self.names[i] = addr.as_storage();
            Self::prepare(hdr, &mut self.iov[i], &mut self.names[i], pkt.data.as_ptr().cast_mut(), pkt.data.len());
        }
        stats.tx_calls += 1;
        let started = Instant::now();
        // SAFETY: count 个队头包与地址在同步调用期间保持有效；内核只读载荷，回写消息头。
        let n = unsafe { libc::sendmmsg(socket.as_raw_fd(), self.msgs.as_mut_ptr(), count as _, libc::MSG_DONTWAIT as _) };
        let result = if n < 0 { Err(std::io::Error::last_os_error()) } else { Ok(n as usize) };
        let finished = Instant::now();
        stats.send_max_us = stats.send_max_us.max(finished.duration_since(started).as_micros());
        (finished, result)
    }
}

struct TxQueues {
    wire_bytes: u64,
    fleet: bool,
    #[cfg(target_os = "linux")]
    batch: Option<Box<Messages>>,
    ctl: VecDeque<(SocketAddr, Vec<u8>)>,
    priority: VecDeque<TxMedia>,
    normal: VecDeque<TxMedia>,
    prio_cap: usize,
    norm_cap: usize,
    pruned_at: Option<Instant>,
    written_normal: usize,
    written_priority: usize,
    // 一轮共用的顺序表，仅为逐包计时；授权与优先级不依赖它。
    timings: Vec<WriteTiming>,
}

impl TxQueues {
    fn new(norm_cap: usize, prio_cap: usize) -> Self {
        Self {
            wire_bytes: 0, fleet: false,
            #[cfg(target_os = "linux")]
            batch: None,
            ctl: VecDeque::new(), priority: VecDeque::with_capacity(prio_cap), normal: VecDeque::with_capacity(norm_cap),
            prio_cap, norm_cap, pruned_at: None, written_normal: 0, written_priority: 0, timings: Vec::with_capacity(norm_cap + prio_cap),
        }
    }

    fn has_normal_room(&self, budgets: Budgets) -> bool {
        let normal = self.normal.len() + self.written_normal;
        normal < self.norm_cap && self.written_normal < budgets.write
            && normal + self.priority.len() + self.written_priority < budgets.tx
    }

    fn can_write_normal(&mut self, budgets: Budgets, peers: &[Option<Peer>], now: Instant, stats: &mut Stats) -> bool {
        if self.has_normal_room(budgets) {
            return true;
        }
        // 同轮共享时间与授权状态，触顶时只需为所有听众清理一次。
        if self.pruned_at == Some(now) || (self.priority.is_empty() && self.normal.is_empty()) {
            return false;
        }
        self.priority.retain(|pkt| !pkt.discarded(peers, now, stats));
        self.normal.retain(|pkt| !pkt.discarded(peers, now, stats));
        self.pruned_at = Some(now);
        self.has_normal_room(budgets)
    }

    fn note_write(&mut self, slot: &mut Slot, received_at: Instant, now: Instant, pinned: bool) {
        if slot.last_written_at != now || slot.timing_tail == 0 {
            slot.timing_head = self.timings.len() + 1;
        } else {
            self.timings[slot.timing_tail - 1].next = self.timings.len() + 1;
        }
        slot.timing_tail = self.timings.len() + 1;
        self.timings.push(WriteTiming { seq: slot.seq as u16, received_at, next: 0 });
        slot.last_written_at = now;
        slot.is_pinned = pinned;
        if pinned {
            self.written_priority += 1;
        } else {
            self.written_normal += 1;
        }
    }

    fn enqueue(&mut self, dest: SocketAddr, data: Vec<u8>, id: PeerId, peers: &mut [Option<Peer>], now: Instant, round_at: Option<Instant>, stats: &mut Stats) {
        if is_handshake(&data) || is_rtcp(&data) {
            self.ctl.push_back((dest, data));
            return;
        }
        // 本服务仅发送非 nackable 的音频 RTP。SSRC 与序号仍在 SRTP 明文头中。
        let Some((ssrc, seq)) = rtp_key(&data) else { return };
        let Some(peer) = peers.get_mut(id).and_then(Option::as_mut) else { return };
        let Some((slot_idx, slot)) = peer.slots.iter_mut().enumerate().find(|(_, slot)| slot.ssrc == Some(ssrc)) else { return };
        if slot.speaker.is_none() || seq.wrapping_sub(slot.valid_from_seq) >= 0x8000 {
            stats.dropped_revoked += 1;
            return;
        }
        if now.duration_since(slot.last_written_at) > MEDIA_TTL {
            stats.dropped_tx_ttl += 1;
            return;
        }
        let mut written_at = slot.last_written_at;
        if Some(slot.last_written_at) == round_at {
            while slot.timing_head != 0 {
                let timing = &self.timings[slot.timing_head - 1];
                let delta = seq.wrapping_sub(timing.seq);
                if delta >= 0x8000 {
                    break;
                }
                slot.timing_head = timing.next;
                if delta == 0 {
                    if self.fleet {
                        // 跨线程与入口暂存也占用同一份播放时效。
                        written_at = timing.received_at;
                    }
                    stats.rx_to_enc_max_us = stats.rx_to_enc_max_us.max(now.duration_since(timing.received_at).as_micros());
                    break;
                }
            }
        }
        let pkt = TxMedia {
            dest, data, peer_id: id, peer_gen: peer.peer_gen, slot_idx, revoke_gen: slot.revoke_gen,
            enqueued_at: now, written_at,
        };
        let (queue, cap) = if slot.is_pinned { (&mut self.priority, self.prio_cap) } else { (&mut self.normal, self.norm_cap) };
        if queue.len() == cap {
            let Some(old) = queue.pop_front() else { return };
            if !old.discarded(peers, now, stats) {
                stats.dropped_tx_cap += 1;
            }
        }
        queue.push_back(pkt);
        self.note_depth(stats);
    }

    fn note_depth(&self, stats: &mut Stats) {
        stats.tx_prio_max = stats.tx_prio_max.max(self.priority.len());
        stats.tx_norm_max = stats.tx_norm_max.max(self.normal.len());
        stats.tx_queue_max = stats.tx_queue_max.max(self.priority.len() + self.normal.len());
    }

    fn waiting(&self) -> bool {
        !self.ctl.is_empty() || !self.priority.is_empty() || !self.normal.is_empty()
    }

    fn flush(&mut self, socket: &UdpSocket, peers: &[Option<Peer>], mut budget: usize, stats: &mut Stats) {
        while let Some((dest, data)) = self.ctl.front() {
            if send(socket, *dest, data, stats, &mut self.wire_bytes).is_none() {
                return;
            }
            self.ctl.pop_front();
        }
        let start = Instant::now();
        // 队列不会在发送阶段增长，扫描上限就是本轮已有的队列长度。
        for (queue, priority) in [(&mut self.priority, true), (&mut self.normal, false)] {
            while let Some(pkt) = queue.front() {
                let now = Instant::now();
                if now.duration_since(start) >= TX_SLICE {
                    return;
                }
                if pkt.discarded(peers, now, stats) {
                    queue.pop_front();
                    continue;
                }
                if budget == 0 {
                    return;
                }
                #[cfg(target_os = "linux")]
                if let Some(batch) = &mut self.batch {
                    // 先剔除失效项再取指针，避免 VecDeque 移动元素使批内地址失效。
                    let mut count = 1;
                    while count < batch.limit.min(budget).min(queue.len()) {
                        if queue[count].discarded(peers, now, stats) {
                            queue.remove(count);
                        } else {
                            count += 1;
                        }
                    }
                    let (finished, result) = batch.send(socket, queue, count, stats);
                    match result {
                        Ok(sent) => {
                            let bytes = batch.msgs[..sent].iter().map(|m| u64::from(m.msg_len)).sum::<u64>();
                            stats.tx_bytes += bytes;
                            self.wire_bytes += bytes + 28 * sent as u64;
                            for pkt in queue.drain(..sent) {
                                stats.sent_media(&pkt, priority, finished);
                            }
                            stats.packets_out += sent as u64;
                            budget -= sent;
                            if sent < count {
                                return;
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => return,
                        Err(e) => {
                            if let Some(failed) = queue.pop_front() {
                                eprintln!("UDP send to {} failed: {e}", failed.dest);
                            }
                        }
                    }
                    continue;
                }
                budget -= 1;
                let Some((finished, sent)) = send(socket, pkt.dest, &pkt.data, stats, &mut self.wire_bytes) else { return };
                if sent {
                    stats.sent_media(pkt, priority, finished);
                }
                queue.pop_front();
            }
        }
    }
}

impl TxMedia {
    fn discarded(&self, peers: &[Option<Peer>], now: Instant, stats: &mut Stats) -> bool {
        self.expired_or_revoked(peers, now, MEDIA_TTL, stats)
    }

    fn expired_or_revoked(&self, peers: &[Option<Peer>], now: Instant, ttl: Duration, stats: &mut Stats) -> bool {
        // 撤权优先于过期统计；peer ID 与槽位下标都可复用。
        if !peers.get(self.peer_id).and_then(Option::as_ref).is_some_and(|peer| {
            peer.peer_gen == self.peer_gen && peer.slots.get(self.slot_idx).is_some_and(|slot| slot.revoke_gen == self.revoke_gen)
        }) {
            stats.dropped_revoked += 1;
        } else if now.duration_since(self.written_at) > ttl {
            stats.dropped_tx_ttl += 1;
        } else {
            return false;
        }
        true
    }
}

fn send(socket: &UdpSocket, dest: SocketAddr, data: &[u8], stats: &mut Stats, wire_bytes: &mut u64) -> Option<(Instant, bool)> {
    stats.tx_calls += 1;
    let started = Instant::now();
    let result = socket.send_to(data, dest);
    let finished = Instant::now();
    stats.send_max_us = stats.send_max_us.max(finished.duration_since(started).as_micros());
    if let Err(ref e) = result {
        if e.kind() == ErrorKind::WouldBlock {
            return None;
        }
        eprintln!("UDP 发送到 {dest} 失败:{e}");
    }
    if let Ok(bytes) = result {
        stats.tx_bytes += bytes as u64;
        *wire_bytes += bytes as u64 + 28;
    }
    stats.packets_out += 1;
    Some((finished, result.is_ok()))
}

fn rtp_key(data: &[u8]) -> Option<(u32, u16)> {
    let hdr = data.get(..12)?;
    Some((
        u32::from_be_bytes(hdr[8..12].try_into().ok()?),
        u16::from_be_bytes(hdr[2..4].try_into().ok()?),
    ))
}

#[derive(Clone, Copy)]
struct FleetConfig {
    enabled: bool,
    min_loudest: usize,
}

fn speaker_limit(value: Option<&str>, default: i64, loudest: usize) -> usize {
    let n = value.and_then(|s| s.parse::<i64>().ok()).unwrap_or(default);
    (n.max(0) as usize).min(loudest)
}

impl FleetConfig {
    fn parse(enabled: Option<&str>, min: Option<&str>, loudest: usize) -> Self {
        Self { enabled: enabled == Some("1"), min_loudest: speaker_limit(min, 1, loudest) }
    }
}

#[derive(Default)]
struct RoomLoad {
    cap: usize,
    tier_cap: usize,
    listeners: usize,
    written: u64,
    backpressure: u64,
    active: HashSet<Name>,
}

#[derive(Default)]
struct FleetWindow {
    slow: bool,
    age: Duration,
    last_drops: u64,
    stable: usize,
    rooms: HashMap<Name, RoomLoad>,
    room_loudest: HashMap<Name, usize>,
}

#[derive(Default)]
struct WorkerEgress {
    bps: AtomicU64,
    streams: AtomicU64,
    reducible_busy: AtomicBool,
    limited: AtomicBool,
}

#[derive(Clone)]
struct Egress {
    mbps: f64,
    budget_bps: u64,
    workers: Arc<Vec<WorkerEgress>>,
    last_bytes: u64,
    last_at: Instant,
    smoothed_bps: f64,
    backoff_ticks: usize,
    last_raise_at: Option<Instant>,
    last_pressure_at: Option<Instant>,
}

impl Egress {
    fn new(value: Option<&str>, workers: usize) -> Self {
        let mbps = value.and_then(|s| s.parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(0.0);
        Self {
            mbps, budget_bps: (mbps * 1_000_000.0 / 8.0).round() as u64,
            workers: Arc::new((0..workers).map(|_| WorkerEgress::default()).collect()),
            last_bytes: 0, last_at: Instant::now(), smoothed_bps: 0.0,
            backoff_ticks: 10, last_raise_at: None, last_pressure_at: None,
        }
    }

    fn sample(&mut self, index: usize, bytes: u64, now: Instant) {
        let dt = now.saturating_duration_since(self.last_at);
        if dt < Duration::from_millis(10) { return; }
        let seconds = dt.as_secs_f64();
        let rate = (bytes.saturating_sub(self.last_bytes) as f64 / seconds).round() as u64;
        self.workers[index].bps.store(rate, Ordering::Relaxed);
        self.last_at = now;
        self.last_bytes = bytes;
        let total: f64 = self.workers.iter().map(|w| w.bps.load(Ordering::Relaxed) as f64).sum();
        self.smoothed_bps += (total - self.smoothed_bps) * (1.0 - (-seconds / 0.5).exp());
    }

    fn pressure(&self) -> bool {
        self.budget_bps > 0 && self.smoothed_bps >= self.budget_bps as f64 * 0.9
    }

    fn recovery_allowance(&self) -> (u64, u64) {
        let mut total_streams = 0;
        let mut limited_workers = 0;
        for worker in self.workers.iter() {
            total_streams += worker.streams.load(Ordering::Relaxed);
            limited_workers += u64::from(worker.limited.load(Ordering::Relaxed));
        }
        let rate = self.smoothed_bps.round() as u64;
        let per_stream = rate.checked_div(total_streams).unwrap_or(0);
        let budget_90 = (self.budget_bps as f64 * 0.9) as u64;
        let headroom = budget_90.saturating_sub(rate);
        (per_stream, headroom / limited_workers.max(1))
    }

    fn update_backoff(&mut self, now: Instant) {
        let recent_raise = self.last_raise_at.is_some_and(|at| now.duration_since(at) < Duration::from_secs(2));
        if self.pressure() {
            if recent_raise {
                self.backoff_ticks = (self.backoff_ticks * 2).min(300);
            }
            self.last_raise_at = None;
            self.last_pressure_at = Some(now);
        } else if self.last_pressure_at.is_some_and(|at| now.duration_since(at) >= Duration::from_secs(90))
            || self.last_raise_at.is_some_and(|at| now.duration_since(at) >= Duration::from_secs(5)) {
            self.backoff_ticks = 10;
            self.last_raise_at = None;
            self.last_pressure_at = None;
        }
    }

    fn busy(&self) -> bool {
        self.budget_bps > 0 && self.smoothed_bps >= self.budget_bps as f64 * 0.75
    }
}

struct LevelEntry {
    level: f32,
    seen: Instant,
    voiced_at: Option<Instant>,
}

impl LevelEntry {
    fn new(level: f32, now: Instant) -> Self {
        Self { level, seen: now, voiced_at: (level >= -60.0).then_some(now) }
    }
}

impl Peer {
    fn update_base(&mut self, now: Instant, levels: &HashMap<Name, LevelEntry>, adaptive: bool, loudest: usize, duck: usize) {
        let tier = if adaptive { self.room_loudest.min(loudest) } else { loudest };
        let priority = adaptive && self.priority_mask != 0 && self.slots.iter().enumerate().any(|(i, slot)| {
            self.priority_mask & (1 << i) != 0 && slot.speaker.as_ref().and_then(|name| levels.get(name))
                .and_then(|entry| entry.voiced_at).is_some_and(|at| now.duration_since(at) < Duration::from_millis(300))
        });
        self.base_loudest = if priority { tier.min(duck) } else { tier };
    }

    fn update_limit(&mut self, window: &FleetWindow, protect: bool) {
        self.effective_loudest = self.base_loudest;
        if protect {
            if let Some(&cap) = window.room_loudest.get(&self.room) {
                self.effective_loudest = self.base_loudest.min(cap);
            }
        }
    }
}

struct Sfu {
    index: usize,
    others: Vec<Mailbox>,
    main: Sender<MainEvent>,
    socket: UdpSocket,
    host: SocketAddr,
    tcp: tcp::Transport,
    debug: bool,
    peers: Vec<Option<Peer>>,
    ids: HashMap<Name, PeerId>,
    free_peers: Vec<PeerId>,
    generation: u64,
    /// 远端地址 → 本地连接槽位
    addrs: HashMap<SocketAddr, PeerId>,
    /// 说话者 → [(收听者槽位, 接收流序号)]
    listeners: HashMap<Name, Listeners>,
    sub_masks: HashMap<Name, u64>,
    levels: HashMap<Name, LevelEntry>,
    loudest: usize,
    adaptive: bool,
    duck_loudest: usize,
    egress: Egress,
    fleet: FleetConfig,
    window: FleetWindow,
    pinned_sources: HashSet<Name>,
    normal_inbox: Vec<Media>,
    written_buf: Vec<PeerId>,
    next_due_at: Option<Instant>,
    received_buf: Vec<PeerId>,
    candidates: Vec<(f32, usize)>,
    tx: TxQueues,
    stats: Stats,
}

impl Sfu {
    fn new(index: usize, others: Vec<Mailbox>, main: Sender<MainEvent>, socket: UdpSocket, host: SocketAddr, loudest: usize, fleet: FleetConfig, egress: Egress, debug: bool, mut tx: TxQueues) -> Self {
        tx.fleet = fleet.enabled;
        Self {
            index, others, main, socket, host, debug,
            tcp: tcp::Transport::default(),
            peers: Vec::new(),
            ids: HashMap::new(),
            free_peers: Vec::new(),
            generation: 0,
            addrs: HashMap::new(),
            listeners: HashMap::new(),
            sub_masks: HashMap::new(),
            levels: HashMap::new(),
            loudest, adaptive: true, duck_loudest: 2.min(loudest), egress,
            fleet, window: FleetWindow::default(), pinned_sources: HashSet::new(), normal_inbox: Vec::new(),
            written_buf: Vec::new(),
            next_due_at: None,
            received_buf: Vec::new(),
            candidates: Vec::new(),
            tx,
            stats: Stats::default(),
        }
    }

    fn offer(&mut self, req: &Value, name: &str, sdp: &str, session: u64) {
        // 仅测试用:延迟答复,用于复现"等待期间已离开语音"的竞态
        if let Some(ms) = std::env::var("SFU_ANSWER_DELAY_MS").ok().and_then(|v| v.parse().ok()) {
            std::thread::sleep(Duration::from_millis(ms));
        }
        let old = self.ids.get(name).copied().filter(|&id| self.peers.get(id).is_some_and(Option::is_some));
        if let Some(id) = old {
            // 协商失败时旧连接仍在,后续 gone 也必须对应主线程的最新分派。
            if let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) { peer.dispatch_session = session; }
        }
        let reply_error = |message: String| {
            emit(json!({ "op": "error", "req": req, "message": message }));
            if old.is_none() {
                let _ = self.main.send(MainEvent::Gone(name.into(), self.index, session));
            }
        };
        let offer = match SdpOffer::from_sdp_string(sdp) {
            Ok(offer) => offer,
            Err(e) => return reply_error(format!("offer: {e:?}")),
        };
        let now = Instant::now();
        let mut rtc = sfu_config().build(now);
        let candidate = match Candidate::host(self.host, "udp") {
            Ok(candidate) => candidate,
            Err(e) => return reply_error(format!("host candidate: {e:?}")),
        };
        rtc.add_local_candidate(candidate);
        self.tcp.advertise(&mut rtc, self.host);
        let answer = match rtc.sdp_api().accept_offer(offer) {
            Ok(answer) => answer,
            Err(e) => return reply_error(format!("accept: {e:?}")),
        };
        // 浏览器的 recvonly 段即本服务的接收槽位(按出现顺序)
        let slots = sections(sdp)
            .into_iter()
            .filter(|(_, dir)| dir == "recvonly")
            .take(32)
            .map(|(mid, _)| Slot::new(Mid::from(mid.as_str()), rand_seq(), now))
            .collect();
        let pt = rtc.codec_config().find(|p| p.spec().codec == Codec::Opus).map(|p| p.pt());
        // 同一成员重新接入:替换旧连接,主线程随 offer 补发原路由。
        if let Some(id) = old {
            self.remove(id, false);
        }
        self.insert(name.into(), session, rtc, slots, pt, now);
        emit(json!({ "op": "answer", "req": req, "session": session, "sdp": answer.to_sdp_string() }));
    }

    fn insert(&mut self, name: Name, session: u64, rtc: Rtc, slots: Vec<Slot>, pt: Option<Pt>, now: Instant) -> PeerId {
        let id = self.free_peers.pop().unwrap_or_else(|| {
            self.peers.push(None);
            self.peers.len() - 1
        });
        self.generation += 1;
        self.ids.insert(name.clone(), id);
        self.next_due_at = Some(self.next_due_at.map_or(now, |t| t.min(now)));
        self.peers[id] = Some(Peer {
            room: "".into(), is_pinned_source: self.pinned_sources.contains(&name),
            room_loudest: self.loudest, base_loudest: self.loudest, effective_loudest: self.loudest, full_gate: Gate::default(),
            name, session, dispatch_session: session, rtc, slots, pt, timeout: now, connected: false,
            peer_gen: self.generation,
            priority_mask: 0, gate: Gate::default(),
            dirty: false, last_spoke_at: None, opening_batches: 0, received: Vec::new(),
        });
        id
    }

    fn remove(&mut self, id: PeerId, report: bool) {
        let Some(mut peer) = self.peers.get_mut(id).and_then(Option::take) else { return };
        peer.rtc.disconnect();
        self.ids.remove(peer.name.as_ref());
        self.addrs.retain(|_, owner| *owner != id);
        self.tcp.remove(id);
        unlisten(&mut self.listeners, id, &peer.slots);
        self.free_peers.push(id);
        if report {
            emit(peer.state(false));
            let _ = self.main.send(MainEvent::Gone(peer.name, self.index, peer.dispatch_session));
        }
    }

    fn protect_enabled(&self) -> bool {
        self.fleet.enabled || self.egress.budget_bps > 0
    }

    #[cfg(test)]
    fn route(&mut self, name: &str, speakers: &[Option<Name>], pinned: HashSet<Name>) {
        self.apply_route(name, speakers, pinned, HashSet::new());
    }

    fn apply_route(&mut self, name: &str, speakers: &[Option<Name>], pinned: HashSet<Name>, priority: HashSet<Name>) {
        let protect = self.protect_enabled();
        // 已迁走/接入失败的连接不留路由,重连由主线程补发。
        let Some(&id) = self.ids.get(name) else { return };
        let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { return };
        unlisten(&mut self.listeners, id, &peer.slots);
        // 迟滞跟随说话者迁移，不让新占用旧槽位的人继承。
        let migrate = |mut old: u32| {
            let mut active_mask = 0;
            while old != 0 {
                let slot = &peer.slots[old.trailing_zeros() as usize];
                if let Some(i) = speakers.iter().take(peer.slots.len()).position(|s| s == &slot.speaker) {
                    active_mask |= 1 << i;
                }
                old &= old - 1;
            }
            active_mask
        };
        let active_mask = migrate(peer.gate.active_mask);
        if protect {
            peer.full_gate.active_mask = migrate(peer.full_gate.active_mask);
        }
        assign_slots(&mut peer.slots, speakers);
        peer.priority_mask = 0;
        peer.gate = Gate { pinned_mask: 0, active_mask };
        for (i, slot) in peer.slots.iter().enumerate() {
            if let Some(speaker) = &slot.speaker {
                if priority.contains(speaker) { peer.priority_mask |= 1 << i; }
                if pinned.contains(speaker) {
                    peer.gate.pinned_mask |= 1 << i;
                }
                let list = self.listeners.entry(speaker.clone()).or_default();
                list.targets.push((id, i));
                list.blocked = false;
            }
        }
        peer.update_base(Instant::now(), &self.levels, self.adaptive, self.loudest, self.duck_loudest);
        peer.update_limit(&self.window, protect);
        peer.gate.trim(peer.effective_loudest);
        if protect {
            peer.full_gate.pinned_mask = peer.gate.pinned_mask;
            peer.full_gate.trim(peer.base_loudest);
            self.window.rooms.entry(peer.room.clone()).or_default();
        }
    }

    fn adjust_rooms(&mut self, now: Instant) -> bool {
        let w = &mut self.window;
        for pkt in [self.tx.priority.front(), self.tx.normal.front()].into_iter().flatten() {
            w.age = w.age.max(now.duration_since(pkt.enqueued_at));
        }
        let drops = self.stats.pressure_drops();
        let fleet_pressure = self.fleet.enabled && (w.slow || w.age >= Duration::from_millis(25) || drops != w.last_drops);
        let egress_pressure = self.egress.pressure();
        let pressure = fleet_pressure || egress_pressure;
        if fleet_pressure {
            self.tx.normal.retain(|p| !p.expired_or_revoked(&self.peers, now, Duration::from_millis(40), &mut self.stats));
            self.tx.priority.retain(|p| !p.discarded(&self.peers, now, &mut self.stats));
        }
        w.last_drops = self.stats.pressure_drops();
        let hold = pressure || (self.fleet.enabled && w.age >= Duration::from_millis(10)) || self.egress.busy();
        w.stable = if hold || w.room_loudest.is_empty() { 0 } else { w.stable + 1 };
        w.slow = false;
        w.age = Duration::ZERO;

        // 按听众所在房间去重，同一来源的跨线程订阅只在本 worker 算一次。
        for peer in self.peers.iter().flatten() {
            let room = w.rooms.entry(peer.room.clone()).or_default();
            room.listeners += 1;
            room.tier_cap = room.tier_cap.max(if self.adaptive { peer.room_loudest } else { self.loudest });
            room.cap = room.cap.max(peer.base_loudest);
            for (i, slot) in peer.slots.iter().enumerate() {
                let Some(name) = &slot.speaker else { continue };
                if peer.gate.pinned_mask & (1 << i) == 0
                    && self.levels.get(name).is_some_and(|entry| now.duration_since(entry.seen) < Duration::from_millis(300)) {
                    room.active.insert(name.clone());
                }
            }
        }
        let floor = self.fleet.min_loudest;
        let recover = w.stable >= self.egress.backoff_ticks;
        let mut target = None;
        for (name, room) in &w.rooms {
            let n = w.room_loudest.get(name).copied().unwrap_or(room.cap).min(room.cap);
            let active = room.active.len();
            if n <= floor { continue; }
            if fleet_pressure {
                let heavy = active >= 3 && room.backpressure * 10 > room.written + room.backpressure;
                if active > n || heavy { w.room_loudest.insert(name.clone(), n - 1); }
            }
            if egress_pressure && active > floor {
                // Pick one room per tick. Preserve small conversations while busy rooms can shed load.
                let score = (active >= 3, room.listeners * active.min(n));
                if target.is_none_or(|(best, _, _)| score > best) { target = Some((score, name, n - 1)); }
            }
        }
        if let Some(((busy, _), name, limit)) = target {
            let other_busy = self.egress.workers.iter().enumerate().any(|(i, worker)| {
                i != self.index && worker.reducible_busy.load(Ordering::Relaxed)
            });
            if busy || !other_busy { w.room_loudest.insert(name.clone(), limit); }
        }

        // Share the available bandwidth among limited workers, then spend each share only once.
        let (per_stream, mut headroom) = if recover && self.egress.budget_bps > 0 {
            self.egress.recovery_allowance()
        } else { (0, 0) };
        w.room_loudest.retain(|name, limit| {
            let room = &w.rooms[name];
            if *limit >= room.tier_cap { return false; }
            if !recover { return true; }
            if self.egress.budget_bps > 0 && *limit < room.cap && *limit < room.active.len() {
                let add_bps = (room.listeners as u64).saturating_mul(per_stream);
                if add_bps > headroom { return true; }
                headroom -= add_bps;
                self.egress.last_raise_at = Some(now);
            }
            *limit += 1;
            *limit < room.tier_cap
        });
        if recover { w.stable = self.egress.backoff_ticks - 5; }
        self.egress.update_backoff(now);
        let mut reducible_busy = false;
        w.rooms.retain(|name, room| {
            if room.listeners == 0 { return false; }
            if room.active.len() >= 3 && room.cap > floor && w.room_loudest.get(name).is_none_or(|&n| n > floor) {
                reducible_busy = true;
            }
            room.listeners = 0;
            room.cap = 0;
            room.tier_cap = 0;
            room.active.clear();
            room.written = 0;
            room.backpressure = 0;
            true
        });
        reducible_busy
    }

    /// 每 100ms 重算名单:除固定转发外取最响 N 路,已入选者加 3dB 迟滞。
    fn rank_loudest(&mut self, now: Instant) {
        self.levels.retain(|_, entry| now.duration_since(entry.seen) < Duration::from_secs(2));
        self.egress.sample(self.index, self.tx.wire_bytes, now);
        let protect = self.protect_enabled();
        for peer in self.peers.iter_mut().flatten() {
            peer.update_base(now, &self.levels, self.adaptive, self.loudest, self.duck_loudest);
        }
        let reducible_busy = protect && self.adjust_rooms(now);
        let mut streams = 0;
        for peer in self.peers.iter_mut().flatten() {
            peer.update_limit(&self.window, protect);
            let mut active_pinned = 0u32;
            let mut rank = |gate: &mut Gate, n| {
                self.candidates.clear();
                for (i, speaker) in peer.slots.iter().enumerate().filter_map(|(i, slot)| slot.speaker.as_ref().map(|s| (i, s))) {
                    let Some(entry) = self.levels.get(speaker) else { continue };
                    if now.duration_since(entry.seen) >= Duration::from_millis(300) { continue; }
                    if gate.pinned_mask & (1 << i) != 0 {
                        active_pinned |= 1 << i;
                    } else {
                        self.candidates.push((entry.level + if gate.active_mask & (1 << i) != 0 { 3.0 } else { 0.0 }, i));
                    }
                }
                self.candidates.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
                gate.active_mask = 0;
                for &(_, i) in self.candidates.iter().take(n) {
                    gate.active_mask |= 1 << i;
                }
            };
            if protect { rank(&mut peer.full_gate, peer.base_loudest); }
            if protect && peer.effective_loudest == peer.base_loudest {
                peer.gate.active_mask = peer.full_gate.active_mask;
            } else {
                rank(&mut peer.gate, peer.effective_loudest);
            }
            streams += u64::from((active_pinned | peer.gate.active_mask).count_ones());
        }
        let worker = &self.egress.workers[self.index];
        worker.streams.store(streams, Ordering::Relaxed);
        worker.reducible_busy.store(reducible_busy, Ordering::Relaxed);
        worker.limited.store(!self.window.room_loudest.is_empty(), Ordering::Relaxed);
        for list in self.listeners.values_mut() {
            list.blocked = !list.targets.iter().any(|&(id, i)| {
                let Some(peer) = self.peers.get(id).and_then(Option::as_ref) else { return false };
                if i >= peer.slots.len() { return false; }
                peer.gate.allows(i, peer.effective_loudest)
                    || (peer.effective_loudest < peer.base_loudest && peer.full_gate.allows(i, peer.base_loudest))
            });
        }
    }

    // 改期或断开可留下偏早的下界。命中时重建，写入过的连接仍由 E 无条件推进。
    fn mark_due(&mut self, now: Instant) {
        if !self.next_due_at.is_some_and(|t| t <= now) {
            return;
        }
        self.next_due_at = None;
        for (id, peer) in self.peers.iter_mut().enumerate() {
            let Some(peer) = peer else { continue };
            if peer.timeout <= now {
                mark_dirty(peer, id, &mut self.written_buf);
            } else {
                self.next_due_at = Some(self.next_due_at.map_or(peer.timeout, |t| t.min(peer.timeout)));
            }
        }
    }

    /// str0m 每次输入后必须取到 Timeout,且只暂存一个输入 RTP 事件。这里仅入队,不转发或发送。
    /// E 对集中写入/定时唤醒的连接各取一次(每个 poll_output 只返回一个输出)。
    fn poll_peer(&mut self, id: PeerId, received_at: Instant, round_at: Option<Instant>) {
        loop {
            let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { return };
            if !peer.rtc.is_alive() {
                break;
            }
            // 只拆分 E，接收阶段的 poll 仍全部计入 stageRxUs。
            let start = round_at.map(|_| Instant::now());
            let output = peer.rtc.poll_output();
            let enqueue_at = start.map(|start| {
                let end = Instant::now();
                self.stats.poll_output += end - start;
                end
            });
            match output {
                Ok(Output::Transmit(t)) => {
                    match t.proto {
                        Protocol::Udp => self.tx.enqueue(t.destination, t.contents.into(), id, &mut self.peers, received_at, round_at, &mut self.stats),
                        Protocol::Tcp => self.tcp.send(id, t.destination, &t.contents),
                        _ => continue,
                    }
                    if let Some(at) = enqueue_at {
                        self.stats.poll_enqueue += at.elapsed();
                    }
                }
                Ok(Output::Timeout(t)) => {
                    peer.timeout = t;
                    self.next_due_at = Some(self.next_due_at.map_or(t, |due| due.min(t)));
                    return;
                }
                Ok(Output::Event(Event::RtpPacket(p))) => {
                    if peer.received.is_empty() {
                        self.received_buf.push(id);
                    }
                    peer.received.push(Pkt { time: p.header.timestamp, marker: p.header.marker, level: p.header.ext_vals.audio_level, payload: p.payload, received_at });
                }
                Ok(Output::Event(Event::Connected)) => {
                    peer.connected = true;
                    emit(peer.state(true));
                }
                Ok(Output::Event(Event::IceConnectionStateChange(IceConnectionState::Disconnected))) => {
                    eprintln!("连接 {} ICE 断开", peer.name);
                    peer.rtc.disconnect();
                }
                Ok(Output::Event(Event::IceConnectionStateChange(state))) if self.debug => {
                    eprintln!("连接 {} ICE 状态:{state:?}", peer.name);
                }
                Ok(Output::Event(_)) => {}
                Err(e) => {
                    eprintln!("连接 {} 出错:{e:?}", peer.name);
                    peer.rtc.disconnect();
                }
            }
        }
        self.remove(id, true);
    }

    fn forward(&mut self, speaker: &Name, packets: &[Pkt], now: Instant, budgets: Budgets) {
        let protect = self.protect_enabled();
        let Some(list) = self.listeners.get_mut(speaker) else { return };
        // 浏览器的 ssrc-audio-level 中 0 最响,约 -30 为正常讲话。
        note_level(&mut self.levels, speaker, packets.iter().rev().find_map(|p| p.level), now);
        if list.blocked {
            return;
        }
        // 两次排名之间 admit 只能填空位。首次全拒后可跳过，路由变化立即失效。
        list.blocked = true;
        for &(id, index) in &list.targets {
            let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { continue };
            if index >= peer.slots.len() { continue; }
            let full = protect && peer.full_gate.admit(index, peer.base_loudest);
            if !peer.gate.admit(index, peer.effective_loudest) {
                if full && peer.effective_loudest < peer.base_loudest {
                    list.blocked = false;
                    if peer.connected && peer.pt.is_some() {
                        self.stats.protect_drops += packets.len() as u64;
                    }
                }
                continue;
            }
            list.blocked = false;
            let (Some(pt), true) = (peer.pt, peer.connected) else { continue };
            let pinned = peer.gate.pinned_mask & (1 << index) != 0;
            let mut load = if self.fleet.enabled && !pinned {
                self.window.rooms.get_mut(&peer.room)
            } else { None };
            let mut remaining = packets;
            while !remaining.is_empty() {
                if !pinned && !self.tx.can_write_normal(budgets, &self.peers, now, &mut self.stats) {
                    self.stats.dropped_backpressure += remaining.len() as u64;
                    if let Some(load) = load {
                        load.backpressure += remaining.len() as u64;
                    }
                    break;
                }
                let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { break };
                let slot = &mut peer.slots[index];
                let mut api = peer.rtc.direct_api();
                let Some(stream) = api.stream_tx_by_mid(slot.mid, None) else { break };
                slot.ssrc.get_or_insert_with(|| *stream.ssrc());
                // 批内触顶时先释放 peer 借用，再检查剩余包能否继续写。
                while let Some((packet, rest)) = remaining.split_first() {
                    // 换人后的首包打 marker,接收端据此重置播放。
                    let (out_time, seq, first) = rewrite(slot, speaker, packet.time, &packet.payload);
                    let write = RtpWrite::new(pt, SeqNo::from(seq), out_time, now, packet.payload.clone()).marker(packet.marker || first);
                    stream.write_rtp(write);
                    self.tx.note_write(slot, packet.received_at, now, pinned);
                    self.stats.written += 1;
                    if let Some(load) = &mut load {
                        load.written += 1;
                    }
                    remaining = rest;
                    if !pinned && !self.tx.has_normal_room(budgets) {
                        break;
                    }
                }
                mark_dirty(peer, id, &mut self.written_buf);
            }
        }
    }

    fn input(&mut self, id: PeerId, input: Input) {
        let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { return };
        if let Err(e) = peer.rtc.handle_input(input) {
            eprintln!("连接 {} 输入出错:{e:?}", peer.name);
            peer.rtc.disconnect();
        }
    }

    fn stun_owner(peers: &[Option<Peer>], input: &mut Input) -> Option<PeerId> {
        // str0m 0.26 accepts a nominated address without checking its protocol.
        // Probe with an impossible source port so even a matching UDP/TCP tuple
        // must pass ICE username and integrity checks before we cache an owner.
        let Input::Receive(_, packet) = input else { return None };
        let source = packet.source;
        packet.source.set_port(0);
        let owner = peers.iter().position(|p| p.as_ref().is_some_and(|p| p.rtc.accepts(input)));
        if let Input::Receive(_, packet) = input {
            packet.source = source;
        }
        owner
    }

    fn receive(&mut self, data: &[u8], source: SocketAddr, now: Instant, received_at: Instant) {
        let known = self.addrs.get(&source).copied();
        // 陌生来源只可能是 ICE 连通性检查,其余不解析也不逐连接询问。
        if known.is_none() && !is_stun(data) {
            return;
        }
        let Ok(contents) = data.try_into() else { return };
        let mut input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination: self.host, contents });
        let id = known.or_else(|| Self::stun_owner(&self.peers, &mut input));
        if self.debug {
            eprintln!("线程 {} 收到 {} 字节 来自 {source},归属 {id:?}", self.index, data.len());
        }
        if let Some(id) = id {
            if known.is_none() {
                self.addrs.insert(source, id);
            }
            self.input(id, input);
            self.poll_peer(id, received_at, None);
        }
    }

    fn process(&mut self, speaker: &Name, packets: &[Pkt], now: Instant, opening: bool, budgets: Budgets) {
        self.stats.packets_in += packets.len() as u64;
        let mask = self.sub_masks.get(speaker).copied().unwrap_or(0);
        let mut shared = None;
        for other in &self.others {
            if !opening && mask & (1u64 << other.index) == 0 {
                self.stats.skipped_fanout += 1;
                continue;
            }
            let shared = shared.get_or_insert_with(|| Arc::<[Pkt]>::from(packets));
            if !other.media((now, speaker.clone(), shared.clone()), &self.socket, &mut self.stats) {
                self.stats.dropped_media += 1;
            }
        }
        self.forward(speaker, packets, now, budgets);
    }

    fn process_received(&mut self, now: Instant, budgets: Budgets) -> bool {
        let has_work = !self.received_buf.is_empty();
        for i in 0..self.received_buf.len() {
            let id = self.received_buf[i];
            // 输入错误可能在同一批后面的包中关闭连接。
            let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) else { continue };
            if peer.received.is_empty() {
                continue;
            }
            let name = peer.name.clone();
            let mut packets = std::mem::take(&mut peer.received);
            let opening = peer.opening(&packets);
            self.process(&name, &packets, now, opening, budgets);
            packets.clear();
            if let Some(peer) = self.peers.get_mut(id).and_then(Option::as_mut) { peer.received = packets; }
        }
        self.received_buf.clear();
        has_work
    }

    fn command(&mut self, ctl: Ctl) {
        match ctl {
            Ctl::Offer(cmd, session) => self.offer(&cmd["req"], cmd["peer"].as_str().unwrap_or_default(), cmd["sdp"].as_str().unwrap_or_default(), session),
            Ctl::SubMask(speaker, 0) => { self.sub_masks.remove(&speaker); }
            Ctl::SubMask(speaker, mask) => { self.sub_masks.insert(speaker, mask); }
            Ctl::PinnedSpeaker(speaker, pinned) => {
                if let Some(peer) = self.ids.get(&speaker).and_then(|&id| self.peers.get_mut(id)).and_then(Option::as_mut) {
                    peer.is_pinned_source = pinned;
                }
                if pinned {
                    self.pinned_sources.insert(speaker);
                } else {
                    self.pinned_sources.remove(&speaker);
                }
            }
            Ctl::Release(name) => {
                if let Some(&id) = self.ids.get(name.as_ref()) {
                    self.remove(id, false);
                }
            }
            Ctl::Command(cmd) => {
                let name = cmd["peer"].as_str().unwrap_or_default();
                match cmd["op"].as_str() {
                    Some("route") => {
                        let slots = route_slots(&cmd);
                        if let Some(peer) = self.ids.get(name).and_then(|&id| self.peers.get_mut(id)).and_then(Option::as_mut) {
                            peer.room = cmd["room"].as_str().unwrap_or_default().into();
                            peer.room_loudest = cmd["roomLoudest"].as_u64().map_or(self.loudest, |n| (n as usize).min(self.loudest));
                        }
                        self.apply_route(name, &slots, route_names(&cmd["pinned"]), route_names(&cmd["priority"]));
                    }
                    Some("drop") | Some("release") => {
                        if let Some(&id) = self.ids.get(name) {
                            self.remove(id, false);
                        }
                    }
                    _ => eprintln!("未知控制消息:{cmd}"),
                }
            }
        }
    }
}

impl Peer {
    fn opening(&mut self, packets: &[Pkt]) -> bool {
        let (Some(start), Some(end)) = (packets.first(), packets.last()) else { return false };
        let first = start.received_at;
        if self.last_spoke_at.is_none_or(|seen| first.duration_since(seen) >= Duration::from_millis(300)) {
            self.opening_batches = 2;
        }
        self.last_spoke_at = Some(end.received_at);
        let opening = self.opening_batches != 0 || packets.iter().any(|pkt| pkt.marker);
        self.opening_batches = self.opening_batches.saturating_sub(1);
        opening
    }
}

impl Gate {
    fn trim(&mut self, cap: usize) {
        self.active_mask &= !self.pinned_mask;
        if self.active_mask.count_ones() as usize > cap { self.active_mask = 0; }
    }

    fn allows(&self, index: usize, loudest: usize) -> bool {
        (self.pinned_mask | self.active_mask) & (1 << index) != 0 || (self.active_mask.count_ones() as usize) < loudest
    }

    /// 固定转发总是放行;空名额直接给新开口的人,不等下一轮音量排序。
    fn admit(&mut self, index: usize, loudest: usize) -> bool {
        if !self.allows(index, loudest) {
            return false;
        }
        self.active_mask |= (1 << index) & !self.pinned_mask;
        true
    }
}

fn mark_dirty(peer: &mut Peer, id: PeerId, dirty: &mut Vec<PeerId>) {
    if !peer.dirty {
        peer.dirty = true;
        dirty.push(id);
    }
}

fn unlisten(listeners: &mut HashMap<Name, Listeners>, id: PeerId, slots: &[Slot]) {
    for speaker in slots.iter().filter_map(|slot| slot.speaker.as_ref()) {
        if let Some(list) = listeners.get_mut(speaker) {
            list.targets.retain(|&(listener, _)| listener != id);
            list.blocked = false;
            if list.targets.is_empty() {
                listeners.remove(speaker);
            }
        }
    }
}

fn route_slots(cmd: &Value) -> Vec<Option<Name>> {
    cmd["slots"].as_array().into_iter().flatten().map(|v| v.as_str().map(Name::from)).collect()
}

// RFC 6716, section 3.1. RTP uses a 48 kHz clock for every Opus mode.
fn opus_frame_samples(payload: &[u8]) -> Option<u32> {
    let toc = *payload.first()?;
    let config = toc >> 3;
    let samples = match config {
        0..=11 => [480, 960, 1920, 2880][(config & 3) as usize],
        12..=15 => 480 << (config & 1),
        _ => 120 << (config & 3),
    };
    let frames = match toc & 3 {
        0 => 1,
        1 | 2 => 2,
        _ => u32::from(payload.get(1)? & 0x3f),
    };
    (frames > 0).then_some((samples * frames).min(5760))
}

// A new speaker starts one packet duration after the latest timestamp.
fn rewrite(slot: &mut Slot, speaker: &Name, time: u32, payload: &[u8]) -> (u32, u64, bool) {
    let switched = slot.offset_for.as_ref() != Some(speaker);
    if switched {
        slot.offset = slot.last_time.wrapping_add(slot.last_step).wrapping_sub(time);
        slot.offset_for = Some(speaker.clone());
    }
    let out = time.wrapping_add(slot.offset);
    let step = out.wrapping_sub(slot.last_time);
    if switched || step < 0x8000_0000 {
        if let Some(samples) = opus_frame_samples(payload) {
            slot.last_step = samples;
        } else if !switched && (480..=2880).contains(&step) {
            slot.last_step = step;
        }
        slot.last_time = out;
    }
    slot.seq += 1;
    // RFC 1982 只在半窗口内有序。长时间不换人的槽也要保持窗口可比较。
    let seq = slot.seq as u16;
    if seq.wrapping_sub(slot.valid_from_seq) >= 0x8000 {
        slot.valid_from_seq = seq.wrapping_sub(0x4000);
    }
    (out, slot.seq, switched)
}

/// 只有被撤销或替换的槽位作废其已排队的 RTP。
fn assign_slots(slots: &mut [Slot], speakers: &[Option<Name>]) {
    for (i, slot) in slots.iter_mut().enumerate() {
        let speaker = speakers.get(i).and_then(Option::as_ref);
        if slot.speaker.is_some() && slot.speaker.as_ref() != speaker {
            slot.revoke_gen += 1;
            slot.valid_from_seq = slot.seq.wrapping_add(1) as u16;
        }
        slot.speaker = speaker.cloned();
        if slot.speaker.is_none() {
            slot.offset_for = None;
        }
    }
}

/// 记录说话者音量。不带扩展的客户端按 -60dB,此后只刷新时间。
fn note_level(levels: &mut HashMap<Name, LevelEntry>, speaker: &Name, level: Option<i8>, now: Instant) {
    if let Some(entry) = levels.get_mut(speaker) {
        if let Some(level) = level {
            let dt = now.saturating_duration_since(entry.seen).as_secs_f32();
            let decay = if dt <= 0.0 { 0.8 } else { (-dt / 0.09_f32).exp().clamp(0.0, 0.95) };
            entry.level = entry.level * decay + level as f32 * (1.0 - decay);
        }
        entry.seen = now;
        if level.unwrap_or(-60) >= -60 { entry.voiced_at = Some(now); }
    } else {
        levels.insert(speaker.clone(), LevelEntry::new(level.unwrap_or(-60) as f32, now));
    }
}

/// 主线程的连接分派:成员所在工作线程、连接代际、各线程连接数。
struct Dispatcher {
    owner: HashMap<Name, (usize, u64)>,
    load: Vec<usize>,
    generation: u64,
}

impl Dispatcher {
    fn new(workers: usize) -> Self {
        Self { owner: HashMap::new(), load: vec![0; workers.max(1)], generation: 0 }
    }

    fn assign(&mut self, name: &Name) -> (usize, Option<usize>, u64) {
        let old = self.release(name);
        let target = (0..self.load.len()).min_by_key(|i| self.load[*i]).unwrap_or(0);
        self.load[target] += 1;
        self.generation += 1;
        self.owner.insert(name.clone(), (target, self.generation));
        (target, old, self.generation)
    }

    fn release(&mut self, name: &str) -> Option<usize> {
        let (old, _) = self.owner.remove(name)?;
        self.load[old] -= 1;
        Some(old)
    }

    fn gone(&mut self, name: &str, worker: usize, session: u64) -> Option<usize> {
        // 同 worker 上的重连也不能被前一个连接的 gone 移走。
        if self.owner.get(name) != Some(&(worker, session)) {
            return None;
        }
        self.release(name)
    }
}

struct CachedRoute {
    cmd: Value,
    speakers: HashSet<Name>,
    pinned: HashSet<Name>,
}

fn route_names(names: &Value) -> HashSet<Name> {
    names.as_array().into_iter().flatten().filter_map(Value::as_str).map(Name::from).collect()
}

#[derive(Default)]
struct PinnedSpeakers(HashMap<Name, usize>);

impl PinnedSpeakers {
    fn update(&mut self, old: &HashSet<Name>, new: &HashSet<Name>, mailboxes: &[Mailbox], control: &UdpSocket) {
        for speaker in old.symmetric_difference(new) {
            let pinned = new.contains(speaker);
            let count = self.0.entry(speaker.clone()).or_default();
            if pinned {
                *count += 1;
                if *count > 1 { continue; }
            } else {
                *count -= 1;
                if *count > 0 { continue; }
                self.0.remove(speaker);
            }
            for mailbox in mailboxes {
                mailbox.command(Ctl::PinnedSpeaker(speaker.clone(), pinned), control);
            }
        }
    }
}

struct Subscription {
    counts: [u32; 64],
    mask: u64,
}

struct Subscriptions(HashMap<Name, Subscription>);

impl Subscriptions {
    fn update(&mut self, speaker: &Name, from: Option<usize>, to: Option<usize>) -> Option<u64> {
        if from == to {
            return None;
        }
        let sub = self.0.entry(speaker.clone()).or_insert_with(|| Subscription { counts: [0; 64], mask: 0 });
        let previous = sub.mask;
        if let Some(worker) = from {
            sub.counts[worker] -= 1;
            if sub.counts[worker] == 0 {
                sub.mask &= !(1u64 << worker);
            }
        }
        if let Some(worker) = to {
            sub.counts[worker] += 1;
            sub.mask |= 1u64 << worker;
        }
        let mask = sub.mask;
        if mask == 0 {
            self.0.remove(speaker);
        }
        (previous != mask).then_some(mask)
    }

    fn publish(&mut self, speaker: &Name, from: Option<usize>, to: Option<usize>, mailboxes: &[Mailbox], control: &UdpSocket) {
        if let Some(mask) = self.update(speaker, from, to) {
            for mailbox in mailboxes {
                mailbox.command(Ctl::SubMask(speaker.clone(), mask), control);
            }
        }
    }
}

/// 槽位初始序号取随机值(RFC 3550 建议),用时间低位代替随机数,不引入额外依赖
fn rand_seq() -> u64 {
    (Instant::now().elapsed().as_nanos() as u64 ^ std::process::id() as u64) & 0x7fff
}

fn positive_env(key: &str, default: usize) -> usize {
    std::env::var(key).ok().and_then(|v| v.parse().ok()).filter(|&v| v > 0).unwrap_or(default)
}

/// 绑定 UDP 端口并加大接收缓冲区(默认缓冲区在转发线程忙时会溢出丢包)
fn bind_socket(addr: &str, rcvbuf: usize) -> (UdpSocket, usize, usize) {
    use socket2::{Domain, Socket, Type};
    let addr: SocketAddr = addr.parse().expect("SFU_BIND 格式错误");
    let socket = Socket::new(Domain::for_address(addr), Type::DGRAM, None).expect("创建 UDP 套接字失败");
    let _ = socket.set_recv_buffer_size(rcvbuf);
    socket.bind(&addr.into()).expect("绑定 UDP 端口失败");
    let rcv = socket.recv_buffer_size().expect("读取 UDP 接收缓冲失败");
    let snd = socket.send_buffer_size().expect("读取 UDP 发送缓冲失败");
    (socket.into(), rcv, snd)
}

fn is_handshake(buf: &[u8]) -> bool {
    matches!(buf, [0..=63, ..])
}

fn is_rtcp(buf: &[u8]) -> bool {
    // 200–204 是常规 RTCP,205/206 是 str0m 的传输/载荷反馈(如 TWCC)。
    matches!(buf, [128..=191, 200..=206, ..])
}

/// RFC 5389 STUN 头:至少 20 字节、首字节 0–3、第 4–7 字节是魔数 0x2112A442
fn is_stun(buf: &[u8]) -> bool {
    buf.len() >= 20 && buf[0] < 4 && buf[4..8] == [0x21, 0x12, 0xA4, 0x42]
}

#[derive(Clone, Copy)]
struct Budgets {
    rx: usize,
    inbox: usize,
    tx: usize,
    write: usize,
}

#[derive(Clone)]
struct RxPacket {
    bytes: [u8; 2000],
    size: usize,
    source: SocketAddr,
    received_at: Instant,
}

struct RxBatch {
    #[cfg(target_os = "linux")]
    batch: Option<Box<Messages>>,
    ring: Vec<RxPacket>,
    head: usize,
    len: usize,
    budget: usize,
    blocking: bool,
    saturated: bool,
}

impl RxBatch {
    fn new(budget: usize, addr: SocketAddr) -> Self {
        // 至多带一轮的媒体暂存进入下一轮,握手包始终直接处理。
        let ring = vec![RxPacket { bytes: [0; 2000], size: 0, source: addr, received_at: Instant::now() }; 2 * budget];
        Self {
            #[cfg(target_os = "linux")]
            batch: None,
            ring, head: 0, len: 0, budget, blocking: true, saturated: false,
        }
    }

    fn set_blocking(&mut self, socket: &UdpSocket, blocking: bool) {
        if self.blocking != blocking {
            if let Err(e) = socket.set_nonblocking(!blocking) {
                eprintln!("UDP mode switch failed: {e}");
                return;
            }
            self.blocking = blocking;
        }
    }

    fn receive_into_ring(&mut self, socket: &UdpSocket, tail: usize, _remaining: usize) -> std::io::Result<usize> {
        #[cfg(target_os = "linux")]
        if !self.blocking {
            if let Some(batch) = &mut self.batch {
                let free = self.ring.len() - self.len;
                return batch.recv(socket, &mut self.ring, tail, _remaining.min(free));
            }
        }
        let pkt = &mut self.ring[tail];
        (pkt.size, pkt.source) = socket.recv_from(&mut pkt.bytes)?;
        Ok(1)
    }

    fn shed(&mut self, sfu: &mut Sfu) {
        if !sfu.fleet.enabled {
            let dropped = self.len.min(self.budget);
            self.head = (self.head + dropped) % self.ring.len();
            self.len -= dropped;
            sfu.stats.dropped_ingress += dropped as u64;
            return;
        }
        let mut kept = 0;
        for i in 0..self.len {
            let src = (self.head + i) % self.ring.len();
            let pkt = &self.ring[src];
            if i - kept < self.budget {
                if sfu.addrs.get(&pkt.source).and_then(|&id| sfu.peers.get(id)).and_then(Option::as_ref).is_some_and(|peer| peer.is_pinned_source) {
                    sfu.stats.cmd_ingress_saved += 1;
                } else if !is_rtcp(&pkt.bytes[..pkt.size]) {
                    continue;
                }
            }
            if i != kept {
                let dst = (self.head + kept) % self.ring.len();
                self.ring.swap(src, dst);
            }
            kept += 1;
        }
        sfu.stats.dropped_ingress += (self.len - kept) as u64;
        self.len = kept;
    }

    fn read(&mut self, sfu: &mut Sfu, idle: bool) -> bool {
        self.set_blocking(&sfu.socket, idle && self.len == 0);
        let mut slice_at = Instant::now();
        let mut read = 0;
        let mut wakes = 0;
        let mut reset = 0;
        while read < self.budget && self.len < self.ring.len() && wakes + reset < WAKE_LIMIT && slice_at.elapsed() < RX_SLICE {
            let tail = (self.head + self.len) % self.ring.len();
            sfu.stats.rx_calls += 1;
            let remaining = (self.budget - read).min(WAKE_LIMIT - wakes - reset);
            let result = self.receive_into_ring(&sfu.socket, tail, remaining);
            let received_at = Instant::now();
            if self.blocking {
                sfu.stats.idle_rx += received_at.duration_since(slice_at);
                slice_at = received_at;
            }
            let count = match result {
                Ok(n) => n,
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
                // Windows 对端端口关闭可以返回 ConnectionReset。
                Err(e) if e.kind() == ErrorKind::ConnectionReset => {
                    reset += 1;
                    continue;
                }
                Err(e) => {
                    eprintln!("UDP 读取失败:{e} {:?}", e.kind());
                    break;
                }
            };
            self.set_blocking(&sfu.socket, false);
            for i in 0..count {
                let index = (tail + i) % self.ring.len();
                let pkt = &self.ring[index];
                if pkt.size == 1 {
                    wakes += 1;
                    continue;
                }
                read += 1;
                sfu.stats.udp_in += 1;
                if pkt.size == 0 {
                    continue;
                }
                let bytes = &pkt.bytes[..pkt.size];
                if pkt.size > 12 && bytes[0] >> 6 == 2 && bytes[1] & 0x7f == 111 {
                    sfu.stats.rtp_raw += 1;
                }
                if is_handshake(bytes) {
                    sfu.receive(bytes, pkt.source, received_at, received_at);
                } else {
                    // 唤醒与握手在批内留下空位，只向前紧凑已收到的媒体。
                    let dst = (self.head + self.len) % self.ring.len();
                    if dst != index {
                        self.ring.swap(dst, index);
                    }
                    self.ring[dst].received_at = received_at;
                    self.len += 1;
                }
            }
        }
        let mut processed = 0;
        while self.len > 0 && processed < self.budget && slice_at.elapsed() < RX_SLICE {
            let pkt = &self.ring[self.head];
            sfu.receive(&pkt.bytes[..pkt.size], pkt.source, Instant::now(), pkt.received_at);
            self.head = (self.head + 1) % self.ring.len();
            self.len -= 1;
            processed += 1;
        }
        let saturated = read == self.budget || self.len > 0;
        if self.saturated && self.len > 0 {
            // 连续饱和:丢已从内核抽出、超出本轮处理配额的最旧媒体。STUN/DTLS 不进此环。
            self.shed(sfu);
        }
        self.saturated = saturated;
        read != 0 || wakes != 0 || processed != 0 || self.len > 0
    }
}

fn drain_control(sfu: &mut Sfu, ctl: &Receiver<Ctl>) -> Option<bool> {
    let mut work = false;
    loop {
        match ctl.try_recv() {
            Ok(cmd) => sfu.command(cmd),
            Err(mpsc::TryRecvError::Empty) => return Some(work),
            Err(mpsc::TryRecvError::Disconnected) => return work.then_some(true),
        }
        work = true;
    }
}

fn drain_media(sfu: &mut Sfu, media: &Receiver<Media>, budgets: Budgets, now: Instant) -> bool {
    let mut work = sfu.process_received(now, budgets);
    let mut normal = std::mem::take(&mut sfu.normal_inbox);
    for _ in 0..budgets.inbox {
        let Ok((at, speaker, packets)) = media.try_recv() else { break };
        work = true;
        if sfu.fleet.enabled && !sfu.pinned_sources.contains(&speaker) {
            normal.push((at, speaker, packets));
            continue;
        }
        if at.elapsed() > MEDIA_TTL {
            sfu.stats.dropped_media += 1;
            continue;
        }
        sfu.forward(&speaker, &packets, now, budgets);
    }
    for (at, speaker, packets) in normal.drain(..) {
        if at.elapsed() > MEDIA_TTL {
            sfu.stats.dropped_media += 1;
        } else {
            sfu.forward(&speaker, &packets, now, budgets);
        }
    }
    sfu.normal_inbox = normal;
    work
}

/// 工作线程每轮 A 控制 → B 有界收包 → C 集中写入 → D 定时器 → E 统一取输出、分级发包。
fn run_worker(mut sfu: Sfu, ctl: Receiver<Ctl>, media: Receiver<Media>, pending: Arc<AtomicBool>, budgets: Budgets, _batch: BatchConfig) {
    let mut rx = RxBatch::new(budgets.rx, sfu.host);
    if sfu.fleet.enabled {
        sfu.normal_inbox.reserve(budgets.inbox.min(MEDIA_CAP));
    }
    #[cfg(target_os = "linux")]
    if _batch.enabled {
        rx.batch = Some(Messages::new(_batch.rx));
        sfu.tx.batch = Some(Messages::new(_batch.tx));
    }
    let mut stats_at = Instant::now();
    let mut ranked_at = stats_at;
    let mut idle = true;
    sfu.socket.set_read_timeout(Some(Duration::from_millis(2))).expect("设置 UDP 读超时失败");
    loop {
        let started = Instant::now();
        // A. 恢复唤醒标记,先排空无界控制队列。
        pending.store(false, Ordering::Release);
        let Some(ctl_work) = drain_control(&mut sfu, &ctl) else { return };

        // B. 忙时一直非阻塞;只有空闲轮结束后才恢复阻塞等待。
        let rx_at = Instant::now();
        let rx_work = rx.read(&mut sfu, idle && !ctl_work);
        let tcp_work = sfu.poll_tcp();

        // C. 同一个本地说话者每轮只发一个跨线程批次,统一写所有听众。
        let round_at = Instant::now();
        let media_work = drain_media(&mut sfu, &media, budgets, round_at);
        let rank_at = Instant::now();
        if rank_at.duration_since(ranked_at) >= Duration::from_millis(100) {
            ranked_at = rank_at;
            sfu.rank_loudest(ranked_at);
        }

        // D. 仅在最早定时器到期时扫描，和真正写过 RTP 的连接合并去重。
        let now = Instant::now();
        sfu.mark_due(now);
        sfu.stats.poll_due += now.elapsed();
        // E. 脏连接逐个取到 Timeout;先发尽控制包,再在额度内发媒体。
        for i in 0..sfu.written_buf.len() {
            let id = sfu.written_buf[i];
            if let Some(peer) = sfu.peers.get_mut(id).and_then(Option::as_mut) {
                peer.dirty = false;
                // str0m 0.26 直写后只报告到期计时器，需推进时钟才释放 SRTP。
                let at = Instant::now();
                sfu.input(id, Input::Timeout(now));
                sfu.stats.poll_timeout += at.elapsed();
                sfu.poll_peer(id, now, Some(round_at));
            }
        }
        let had_output = !sfu.written_buf.is_empty() || sfu.tx.waiting();
        sfu.written_buf.clear();
        sfu.tx.timings.clear();
        sfu.tx.written_normal = 0;
        sfu.tx.written_priority = 0;
        let flush_at = Instant::now();
        if sfu.fleet.enabled {
            for pkt in [sfu.tx.priority.front(), sfu.tx.normal.front()].into_iter().flatten() {
                sfu.window.age = sfu.window.age.max(flush_at.duration_since(pkt.enqueued_at));
            }
        }
        sfu.tx.flush(&sfu.socket, &sfu.peers, budgets.tx, &mut sfu.stats);
        idle = !(ctl_work || rx_work || tcp_work || media_work || had_output || sfu.tx.waiting());
        let end = Instant::now();
        sfu.stats.stage_ctl += rx_at - started;
        sfu.stats.stage_rx += round_at - rx_at;
        sfu.stats.stage_media += rank_at - round_at;
        sfu.stats.stage_rank += now - rank_at;
        sfu.stats.stage_poll += flush_at - now;
        sfu.stats.stage_flush += end - flush_at;
        sfu.stats.loop_max_us = sfu.stats.loop_max_us.max((end - started).as_micros());
        if sfu.fleet.enabled && end - started >= Duration::from_millis(15) {
            sfu.window.slow = true;
        }

        if stats_at.elapsed() >= Duration::from_secs(5) {
            let seconds = stats_at.elapsed().as_secs_f64();
            let st = std::mem::take(&mut sfu.stats);
            // 5 秒计数清零不能吞掉尚未到 100ms 排名边界的压力。
            sfu.window.slow |= st.pressure_drops() != sfu.window.last_drops;
            sfu.window.last_drops = 0;
            sfu.tx.note_depth(&mut sfu.stats);
            emit(worker_stats(&sfu, &st, seconds));
            stats_at = Instant::now();
        }
    }
}

fn worker_stats(sfu: &Sfu, st: &Stats, seconds: f64) -> Value {
    let mut stats = json!({
        "op": "stats", "worker": sfu.index, "peers": sfu.ids.len(),
        "inPps": (st.packets_in as f64 / seconds).round(), "outPps": (st.packets_out as f64 / seconds).round(),
        "udpIn": (st.udp_in as f64 / seconds).round(), "rtpRaw": (st.rtp_raw as f64 / seconds).round(),
        "written": (st.written as f64 / seconds).round(), "droppedMedia": st.dropped_media,
        "droppedIngress": st.dropped_ingress, "droppedTx": st.dropped_tx_cap + st.dropped_tx_ttl, "txQueueMax": st.tx_queue_max,
        "loopMaxUs": st.loop_max_us, "skippedFanout": st.skipped_fanout,
        "droppedBackpressure": st.dropped_backpressure, "droppedTxCap": st.dropped_tx_cap,
        "droppedTxTtl": st.dropped_tx_ttl, "droppedRevoked": st.dropped_revoked,
        "txPrioMax": st.tx_prio_max, "txNormMax": st.tx_norm_max,
        "rxToEncMaxUs": st.rx_to_enc_max_us, "txWaitP95Us": st.tx_wait_p95_us(),
        "txWaitMaxUs": st.tx_wait_max_us, "sendMaxUs": st.send_max_us,
        "prioOutPps": (st.prio_out as f64 / seconds).round(),
        "rxCalls": st.rx_calls, "txCalls": st.tx_calls, "txBytes": st.tx_bytes,
        "stageCtlUs": st.stage_ctl.as_micros(), "stageRxUs": st.stage_rx.as_micros(), "idleRxUs": st.idle_rx.as_micros(),
        "stageMediaUs": st.stage_media.as_micros(), "stageRankUs": st.stage_rank.as_micros(),
        "stagePollUs": st.stage_poll.as_micros(), "stageFlushUs": st.stage_flush.as_micros(),
        "rtpIn": st.packets_in, "rtpWritten": st.written, "rtpOut": st.media_out, "prioOut": st.prio_out
    });
    stats["pollDueUs"] = json!(st.poll_due.as_micros());
    stats["pollTimeoutUs"] = json!(st.poll_timeout.as_micros());
    stats["pollOutputUs"] = json!(st.poll_output.as_micros());
    stats["pollEnqueueUs"] = json!(st.poll_enqueue.as_micros());
    stats["fleetProtect"] = json!(u8::from(sfu.fleet.enabled));
    stats["egressBps"] = json!(sfu.egress.workers[sfu.index].bps.load(Ordering::Relaxed));
    stats["egressLimited"] = json!(u8::from(sfu.egress.pressure() || (!sfu.window.room_loudest.is_empty() && sfu.egress.budget_bps > 0)));
    stats["protectLevel"] = json!(sfu.window.room_loudest.values().copied().min().unwrap_or(sfu.loudest));
    stats["protectRooms"] = json!(sfu.window.room_loudest.len());
    stats["protectDrops"] = json!(st.protect_drops);
    stats["cmdIngressSaved"] = json!(st.cmd_ingress_saved);
    stats
}

fn sfu_config() -> str0m::RtcConfig {
    let mut config = Rtc::builder()
        .set_ice_lite(true)
        .set_rtp_mode(true)
        .clear_codecs()
        .enable_opus(true, false)
        .clear_extension_map()
        .set_extension(1, Extension::AudioLevel)
        .set_extension(4, Extension::RtpMid);
    // Opus also advertises transport-cc via rtcp-fb independently of extmap.
    let codecs = config.codec_config();
    let mut opus = codecs.params()[0];
    opus.set_fb_transport_cc(false);
    *codecs = str0m::format::CodecConfig::new_from_payload_params(vec![opus]);
    config
}

fn parse_loudest(value: Option<&str>) -> usize {
    value.and_then(|v| v.parse().ok()).unwrap_or(4)
}

fn main() {
    str0m::crypto::from_feature_flags().install_process_default();
    let port: u16 = std::env::var("SFU_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(3479);
    let bind = std::env::var("SFU_BIND").unwrap_or_else(|_| "0.0.0.0".into());
    let public = std::env::var("SFU_PUBLIC_IP").unwrap_or_else(|_| "127.0.0.1".into());
    let loudest = parse_loudest(std::env::var("SFU_LOUDEST").ok().as_deref());
    let fleet = FleetConfig::parse(std::env::var("SFU_FLEET_PROTECT").ok().as_deref(),
        std::env::var("SFU_FLEET_MIN_LOUDEST").ok().as_deref(), loudest);
    let debug = std::env::var("SFU_DEBUG").is_ok();
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let workers = positive_env("SFU_WORKERS", cores.min(8)).min(64);
    let adaptive = std::env::var("SFU_ADAPTIVE").ok().as_deref() != Some("0");
    let duck_loudest = speaker_limit(std::env::var("SFU_DUCK_LOUDEST").ok().as_deref(), 2, loudest);
    let egress = Egress::new(std::env::var("SFU_EGRESS_MBPS").ok().as_deref(), workers);
    let batch = BatchConfig::parse(std::env::var("SFU_BATCH_IO").ok().as_deref(),
        std::env::var("SFU_RX_BATCH").ok().as_deref(), std::env::var("SFU_TX_BATCH").ok().as_deref());
    let budgets = Budgets {
        rx: positive_env("SFU_RX_BUDGET", 64), inbox: positive_env("SFU_INBOX_BUDGET", 32),
        tx: batch.tx_budget(std::env::var("SFU_TX_BUDGET").ok().as_deref()), write: positive_env("SFU_WRITE_BUDGET", 1024),
    };
    let tx_cap = positive_env("SFU_TX_CAP", 2048);
    let tx_prio_cap = positive_env("SFU_TX_PRIO_CAP", 2048);
    let rcvbuf = positive_env("SFU_RCVBUF_KB", 8192).checked_mul(1024).expect("SFU_RCVBUF_KB 溢出");
    // 先绑定全部端口、建好邮箱,再启动线程
    let sockets: Vec<_> = (0..workers).map(|i| bind_socket(&format!("{bind}:{}", port + i as u16), rcvbuf)).collect();
    let (_, rcv, snd) = sockets[0];
    let mut inboxes = vec![];
    let mut mailboxes = vec![];
    for (index, (socket, _, _)) in sockets.iter().enumerate() {
        let (ctl, ctl_rx) = mpsc::channel();
        let (media, media_rx) = mpsc::sync_channel(MEDIA_CAP);
        let mut wake = socket.local_addr().unwrap();
        if wake.ip().is_unspecified() {
            wake.set_ip("127.0.0.1".parse().unwrap());
        }
        let pending = Arc::new(AtomicBool::new(false));
        mailboxes.push(Mailbox { index, ctl, media, wake, pending: pending.clone() });
        inboxes.push((ctl_rx, media_rx, pending));
    }
    // 主线程发命令用的套接字(只用来发唤醒包),与工作线程端口同一地址族
    let family = if bind.contains(':') { "[::]:0" } else { "0.0.0.0:0" };
    let control = UdpSocket::bind(family).expect("绑定控制套接字");
    let (main_tx, main_rx) = mpsc::channel();
    for (index, ((socket, _, _), (ctl, media, pending))) in sockets.into_iter().zip(inboxes).enumerate() {
        let host: SocketAddr = format!("{public}:{}", port + index as u16).parse().expect("SFU_PUBLIC_IP 格式错误");
        let others = mailboxes.iter().filter(|m| m.index != index).cloned().collect();
        let main = main_tx.clone();
        let egress = egress.clone();
        let mut tcp = tcp::Transport::default();
        if std::env::var("SFU_TCP").as_deref() != Ok("0") {
            let addr = socket.local_addr().unwrap();
            match tcp::Transport::bind(addr) {
                Ok(listener) => tcp = listener,
                Err(e) => eprintln!("Warning: worker {index} cannot bind ICE-TCP on {addr}: {e}; using UDP only"),
            }
        }
        std::thread::spawn(move || {
            let mut sfu = Sfu::new(index, others, main, socket, host, loudest, fleet, egress, debug, TxQueues::new(tx_cap, tx_prio_cap));
            sfu.tcp = tcp;
            sfu.adaptive = adaptive;
            sfu.duck_loudest = duck_loudest;
            run_worker(sfu, ctl, media, pending, budgets, batch);
        });
    }
    emit(json!({ "op": "ready", "port": port, "workers": workers, "rcvBuf": rcv, "sndBuf": snd,
        "adaptive": u8::from(adaptive), "egressMbps": egress.mbps,
        "batchIo": u8::from(batch.enabled), "rxBatch": batch.rx, "txBatch": batch.tx, "fleetProtect": u8::from(fleet.enabled) }));

    // stdin 读线程和 gone 共享事件通道:没有 Node 新命令时也立即更新分派与订阅掩码。
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            match line {
                Ok(line) => {
                    if main_tx.send(MainEvent::Line(line)).is_err() {
                        return;
                    }
                }
                Err(e) => {
                    eprintln!("读取控制输入失败:{e}");
                    break;
                }
            }
        }
        let _ = main_tx.send(MainEvent::Eof);
    });
    let mut dispatcher = Dispatcher::new(workers);
    // Keep session numbers distinct across supervisor restarts and safe in JS.
    dispatcher.generation = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as u64;
    let mut routes: HashMap<Name, CachedRoute> = HashMap::new();
    let mut subs = Subscriptions(HashMap::new());
    let mut pins = PinnedSpeakers::default();
    let empty = HashSet::new();
    while let Ok(event) = main_rx.recv() {
        let line = match event {
            MainEvent::Line(line) => line,
            MainEvent::Gone(name, worker, session) => {
                if let Some(worker) = dispatcher.gone(&name, worker, session) {
                    if let Some(route) = routes.get(&name) {
                        pins.update(&route.pinned, &empty, &mailboxes, &control);
                        for speaker in &route.speakers {
                            subs.publish(speaker, Some(worker), None, &mailboxes, &control);
                        }
                    }
                }
                continue;
            }
            MainEvent::Eof => break,
        };
        let cmd: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(e) => {
                eprintln!("控制消息格式错误:{e}");
                continue;
            }
        };
        if debug && cmd["op"] != "offer" {
            eprintln!("控制 {cmd}");
        }
        let name = Name::from(cmd["peer"].as_str().unwrap_or_default());
        match cmd["op"].as_str() {
            Some("offer") => {
                // 非法 SDP 不得拆掉成员的旧通话。
                if let Err(e) = SdpOffer::from_sdp_string(cmd["sdp"].as_str().unwrap_or_default()) {
                    emit(json!({ "op": "error", "req": cmd["req"], "message": format!("offer: {e:?}") }));
                    continue;
                }
                let (target, old, session) = dispatcher.assign(&name);
                if let Some(old) = old.filter(|old| *old != target) {
                    mailboxes[old].command(Ctl::Release(name.clone()), &control);
                }
                mailboxes[target].command(Ctl::Offer(cmd, session), &control);
                if let Some(route) = routes.get(&name) {
                    if old.is_none() {
                        pins.update(&empty, &route.pinned, &mailboxes, &control);
                    }
                    mailboxes[target].command(Ctl::Command(route.cmd.clone()), &control);
                    for speaker in &route.speakers {
                        subs.publish(speaker, old, Some(target), &mailboxes, &control);
                    }
                }
            }
            Some("route") => {
                let speakers: HashSet<Name> = route_slots(&cmd).into_iter().flatten().collect();
                let pinned = if fleet.enabled { route_names(&cmd["pinned"]) } else { HashSet::new() };
                if let Some(&(worker, _)) = dispatcher.owner.get(&name) {
                    if fleet.enabled {
                        pins.update(routes.get(&name).map_or(&empty, |r| &r.pinned), &pinned, &mailboxes, &control);
                    }
                    // 路由先入目标队列,掩码紧接着广播。目标 worker 的 FIFO 不会倒序。
                    mailboxes[worker].command(Ctl::Command(cmd.clone()), &control);
                    let old = routes.get(&name).map(|r| &r.speakers);
                    if let Some(old) = old {
                        for speaker in old.difference(&speakers) {
                            subs.publish(speaker, Some(worker), None, &mailboxes, &control);
                        }
                    }
                    for speaker in speakers.iter().filter(|speaker| !old.is_some_and(|old| old.contains(*speaker))) {
                        subs.publish(speaker, None, Some(worker), &mailboxes, &control);
                    }
                }
                routes.insert(name, CachedRoute { cmd, speakers, pinned });
            }
            Some("drop") | Some("release") => {
                for mailbox in &mailboxes {
                    mailbox.command(Ctl::Command(cmd.clone()), &control);
                }
                if let (Some(worker), Some(route)) = (dispatcher.release(&name), routes.remove(&name)) {
                    pins.update(&route.pinned, &empty, &mailboxes, &control);
                    for speaker in &route.speakers {
                        subs.publish(speaker, Some(worker), None, &mailboxes, &control);
                    }
                }
            }
            _ => {
                for mailbox in &mailboxes {
                    mailbox.command(Ctl::Command(cmd.clone()), &control);
                }
            }
        }
    }
    // Node 退出:本服务随之退出
}

#[cfg(test)]
mod tests {
    use super::*;
    use str0m::media::{Direction, MediaKind};

    const BUDGETS: Budgets = Budgets { rx: 64, inbox: 32, tx: 384, write: 1024 };

    fn slot(seq: u64) -> Slot {
        Slot::new(Mid::from("1"), seq, Instant::now())
    }

    pub(super) fn sfu(loudest: usize) -> Sfu {
        configured(loudest, None, None)
    }

    fn configured(loudest: usize, enabled: Option<&str>, min: Option<&str>) -> Sfu {
        let (tx, _) = mpsc::channel();
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let host = socket.local_addr().unwrap();
        Sfu::new(0, vec![], tx, socket, host, loudest, FleetConfig::parse(enabled, min, loudest), Egress::new(None, 1), false, TxQueues::new(2048, 2048))
    }

    pub(super) fn init_crypto() {
        static CRYPTO: std::sync::Once = std::sync::Once::new();
        CRYPTO.call_once(|| str0m::crypto::from_feature_flags().install_process_default());
    }

    fn peer(sfu: &mut Sfu, name: &str, slots: usize) -> PeerId {
        init_crypto();
        let now = Instant::now();
        sfu.insert(name.into(), 1, Rtc::builder().build(now), (0..slots).map(|_| slot(0)).collect(), None, now)
    }

    fn listen(sfu: &mut Sfu, speakers: &[&str], pinned: &[&str]) -> PeerId {
        let id = peer(sfu, "L", speakers.len());
        let slots: Vec<_> = speakers.iter().map(|&s| Some(Name::from(s))).collect();
        sfu.route("L", &slots, pinned.iter().copied().map(Name::from).collect());
        id
    }

    #[test]
    fn failed_offer_preserves_active_session_and_drop_is_silent() {
        let mut s = sfu(1);
        let (tx, rx) = mpsc::channel();
        s.main = tx;
        let id = peer(&mut s, "a", 0);
        s.offer(&json!(1), "a", "invalid", 2);
        assert_eq!(s.peers[id].as_ref().unwrap().state(false),
            json!({"op":"state", "type":"state", "peer":"a", "connected":false, "session":1}));
        s.remove(id, true);
        assert!(matches!(rx.try_recv(), Ok(MainEvent::Gone(_, 0, 2))));
        let id = peer(&mut s, "a", 0);
        s.remove(id, false);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn stale_peer_work_is_ignored() {
        let mut s = sfu(1);
        let id = peer(&mut s, "old", 1);
        let now = Instant::now();
        assert!(!s.peers[id].as_mut().unwrap().opening(&[]));
        s.remove(id, false);
        for stale in [id, usize::MAX] {
            s.remove(stale, false);
            s.input(stale, Input::Timeout(now));
            s.poll_peer(stale, now, None);
            s.tx.enqueue(s.host, vec![0x80; 12], stale, &mut s.peers, now, None, &mut s.stats);
        }
        assert_eq!(s.free_peers, vec![id]);
        assert!(s.tx.normal.is_empty());
        assert!(rtp_key(&[0; 11]).is_none());
    }

    #[test]
    fn stale_listeners_do_not_interrupt_routing() {
        let mut s = sfu(1);
        let live = listen(&mut s, &["A"], &[]);
        let gone = peer(&mut s, "gone", 1);
        s.remove(gone, false);
        let speaker = Name::from("A");
        for id in [gone, usize::MAX] {
            s.ids.insert("gone".into(), id);
            s.route("gone", &[Some(speaker.clone())], HashSet::new());
            s.listeners.get_mut(&speaker).unwrap().targets.insert(0, (id, 0));
        }
        s.listeners.get_mut(&speaker).unwrap().targets.insert(0, (live, 9));
        s.forward(&speaker, &[packet()], Instant::now(), BUDGETS);
        assert_eq!(active(&s, live), ["A"]);
        s.route("L", &[Some("B".into())], HashSet::new());
        assert_eq!(s.listeners.get("B").unwrap().targets, [(live, 0)]);
    }

    fn active(sfu: &Sfu, id: PeerId) -> Vec<String> {
        let peer = sfu.peers[id].as_ref().unwrap();
        let mut list: Vec<_> = peer.slots.iter().enumerate().filter(|(i, _)| peer.gate.active_mask & (1 << i) != 0)
            .map(|(_, slot)| slot.speaker.as_ref().unwrap().to_string()).collect();
        list.sort();
        list
    }

    fn mailbox(index: usize, bound: usize) -> (Mailbox, Receiver<Ctl>, Receiver<Media>, UdpSocket) {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let (ctl, ctl_rx) = mpsc::channel();
        let (media, media_rx) = mpsc::sync_channel(bound);
        (Mailbox { index, ctl, media, wake: socket.local_addr().unwrap(), pending: Arc::new(AtomicBool::new(false)) }, ctl_rx, media_rx, socket)
    }

    fn packet() -> Pkt {
        Pkt { time: 0, marker: true, level: Some(-20), payload: Arc::from([0u8; 4]), received_at: Instant::now() }
    }

    fn rtp_header(index: usize, seq: u16) -> Vec<u8> {
        let mut data = vec![0u8; 12];
        data[..2].copy_from_slice(&[0x80, 111]);
        data[2..4].copy_from_slice(&seq.to_be_bytes());
        data[8..12].copy_from_slice(&(index as u32 + 1).to_be_bytes());
        data
    }

    fn tx_rtp(s: &mut Sfu, id: PeerId, dest: SocketAddr, index: usize, seq: u16, now: Instant) {
        let peer = s.peers[id].as_mut().unwrap();
        let slot = &mut peer.slots[index];
        slot.ssrc = Some(index as u32 + 1);
        slot.seq = seq as u64;
        slot.last_written_at = now;
        slot.is_pinned = peer.gate.pinned_mask & (1 << index) != 0;
        s.tx.enqueue(dest, rtp_header(index, seq), id, &mut s.peers, now, None, &mut s.stats);
    }

    #[test]
    fn 换人时时间戳接续序号连续首包打标记() {
        let mut s = slot(100);
        assert_eq!(rewrite(&mut s, &"A".into(), 5000, &[]), (960, 101, true));
        assert_eq!(rewrite(&mut s, &"A".into(), 5960, &[]), (1920, 102, false));
        // 换成 B:B 的时间戳与 A 无关,输出仍接在上一包之后 20ms
        assert_eq!(rewrite(&mut s, &"B".into(), 777, &[]), (2880, 103, true));
        assert_eq!(rewrite(&mut s, &"B".into(), 1737, &[]), (3840, 104, false));
        // A 回来:按换人处理
        assert_eq!(rewrite(&mut s, &"A".into(), 9000, &[]).2, true);
    }

    #[test]
    fn 空槽清掉偏移_同一人回来按换人处理() {
        let mut slots = vec![slot(0), slot(0)];
        rewrite(&mut slots[0], &"A".into(), 100, &[]);
        rewrite(&mut slots[1], &"B".into(), 100, &[]);
        assign_slots(&mut slots, &[None, Some("B".into())]);
        assert_eq!(slots[0].offset_for, None);
        assert_eq!(slots[0].speaker, None);
        assert_eq!(slots[1].offset_for.as_deref(), Some("B"));
        assign_slots(&mut slots, &[Some("A".into()), Some("B".into())]);
        assert!(rewrite(&mut slots[0], &"A".into(), 50_000_000, &[]).2);
    }

    #[test]
    fn 最响优先_固定转发不占名额_三分贝迟滞() {
        let mut s = sfu(2);
        let now = Instant::now();
        let id = listen(&mut s, &["A", "B", "C", "P"], &["P"]);
        for (who, level) in [("A", -20.0), ("B", -30.0), ("C", -40.0), ("P", -70.0)] {
            s.levels.insert(who.into(), LevelEntry::new(level, now));
        }
        s.rank_loudest(now);
        assert_eq!(active(&s, id), ["A", "B"], "取最响 2 路,P 固定转发不参与");
        assert!(s.peers[id].as_mut().unwrap().gate.admit(3, 2), "固定转发者总是放行");
        assert!(!s.peers[id].as_mut().unwrap().gate.admit(2, 2), "名额已满时其他人不放行");
        // C 比 B 只响 2dB:B 有 3dB 余量,不切换
        s.levels.insert("C".into(), LevelEntry::new(-28.0, now));
        s.rank_loudest(now);
        assert_eq!(active(&s, id), ["A", "B"]);
        // C 比 B 响 5dB:切换
        s.levels.insert("C".into(), LevelEntry::new(-25.0, now));
        s.rank_loudest(now);
        assert_eq!(active(&s, id), ["A", "C"]);
    }

    #[test]
    fn 位图换槽保留原说话者迟滞_撤槽清位并立即补位() {
        let mut s = sfu(1);
        let id = peer(&mut s, "L", 32);
        let now = Instant::now();
        let mut slots = vec![None; 32];
        slots[0] = Some("A".into());
        slots[1] = Some("B".into());
        slots[31] = Some("P".into());
        s.route("L", &slots, HashSet::from(["P".into()]));
        let gate = &mut s.peers[id].as_mut().unwrap().gate;
        assert_eq!(gate.pinned_mask, 1 << 31);
        assert!(gate.admit(31, 1) && gate.admit(0, 1) && !gate.admit(1, 1));
        assert_eq!(gate.active_mask, 1);
        slots.swap(0, 31);
        s.route("L", &slots, HashSet::from(["P".into()]));
        let gate = &s.peers[id].as_ref().unwrap().gate;
        assert_eq!((gate.pinned_mask, gate.active_mask), (1, 1 << 31));
        s.levels.insert("A".into(), LevelEntry::new(-30.0, now));
        s.levels.insert("B".into(), LevelEntry::new(-28.0, now));
        s.rank_loudest(now);
        assert_eq!(active(&s, id), ["A"]);
        s.route("L", &[None, Some("B".into())], HashSet::new());
        let gate = &mut s.peers[id].as_mut().unwrap().gate;
        assert_eq!((gate.pinned_mask, gate.active_mask), (0, 0));
        assert!(gate.admit(1, 1));
        assert_eq!(gate.active_mask, 2);
    }

    #[test]
    fn 到期才扫描_新接入提前唤醒_脏连接合并去重() {
        let mut s = sfu(1);
        let id = peer(&mut s, "L", 1);
        let due = s.next_due_at.unwrap();
        s.mark_due(due - Duration::from_micros(1));
        assert!(s.written_buf.is_empty());
        assert_eq!(s.next_due_at, Some(due));
        s.mark_due(due);
        assert_eq!(s.written_buf, [id]);
        s.input(id, Input::Timeout(due));
        s.poll_peer(id, due, Some(due));
        let next = s.peers[id].as_ref().unwrap().timeout;
        assert_eq!(s.next_due_at, Some(next));
        let early = next - Duration::from_micros(1);
        let other = s.insert("M".into(), 2, Rtc::builder().build(early), vec![], None, early);
        assert_eq!(s.next_due_at, Some(early));
        s.mark_due(early);
        assert_eq!(s.written_buf, [id, other]);
        assert_eq!(s.next_due_at, Some(next));
        s.mark_due(next);
        assert_eq!(s.written_buf, [id, other]);
    }

    #[test]
    fn 批量发送预算与环境覆盖() {
        let batch = BatchConfig::parse(None, None, None);
        let single = BatchConfig::parse(Some("0"), None, None);
        assert_eq!(batch.tx_budget(None), if cfg!(target_os = "linux") { 768 } else { 384 });
        assert_eq!(single.tx_budget(None), 384);
        assert_eq!(batch.tx_budget(Some("0")), batch.tx_budget(None));
        assert_eq!(batch.tx_budget(Some("512")), 512);
        assert_eq!(single.tx_budget(Some("1024")), 1024);
    }

    #[test]
    fn 不带音量扩展的说话者不会被饿死() {
        let mut s = sfu(6);
        let now = Instant::now();
        let id = listen(&mut s, &["A", "D"], &[]);
        note_level(&mut s.levels, &"A".into(), Some(-20), now);
        note_level(&mut s.levels, &"D".into(), None, now);
        assert_eq!(s.levels["D"].level, -60.0);
        s.rank_loudest(now);
        assert_eq!(active(&s, id), ["A", "D"], "名额未满时无音量扩展者照样转发");
        // 持续收包只刷新时间,不改兜底音量
        note_level(&mut s.levels, &"D".into(), None, now + Duration::from_millis(250));
        s.rank_loudest(now + Duration::from_millis(250));
        assert!(active(&s, id).contains(&"D".to_string()));
    }

    #[test]
    fn 负载计数_迁移与断开() {
        let mut d = Dispatcher::new(2);
        assert_eq!(d.assign(&"a".into()), (0, None, 1));
        assert_eq!(d.assign(&"b".into()), (1, None, 2));
        // a 重新接入:先释放原线程再分配
        assert_eq!(d.assign(&"a".into()), (0, Some(0), 3));
        assert_eq!(d.load, [1, 1]);
        // 线程 1 报告 a 没了:a 已不在线程 1,忽略
        d.gone("a", 1, 1);
        d.gone("a", 0, 1);
        assert_eq!(d.load, [1, 1]);
        d.gone("b", 1, 2);
        assert_eq!(d.load, [1, 0]);
        assert_eq!(d.release("a"), Some(0));
        assert_eq!(d.load, [0, 0]);
        assert_eq!(d.release("a"), None);
    }

    #[test]
    fn 陌生来源只认_stun_头() {
        // 绑定请求:类型 0x0001、长度 0、魔数、12 字节事务号
        let mut binding = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
        binding.extend_from_slice(&[7; 12]);
        assert!(is_stun(&binding));
        // 带属性的成功响应(类型 0x0101)同样认
        let mut response = binding.clone();
        response[0] = 0x01;
        response.extend_from_slice(&[0; 12]);
        assert!(is_stun(&response));
        // 短包
        assert!(!is_stun(&binding[..19]));
        assert!(!is_stun(&[]));
        // RTP(首字节 0x80)与 DTLS 握手(首字节 0x16),哪怕第 4–7 字节凑巧是魔数
        let mut rtp = binding.clone();
        rtp[0] = 0x80;
        rtp[1] = 111;
        assert!(!is_stun(&rtp));
        let mut dtls = vec![0x16, 0xFE, 0xFD, 0x00, 0x00, 0x00, 0x00, 0x00];
        dtls.extend_from_slice(&[0; 20]);
        assert!(!is_stun(&dtls));
        dtls[4..8].copy_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
        assert!(!is_stun(&dtls));
        // 随机垃圾与魔数不符
        let garbage: Vec<u8> = (0..64u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8 | 0x40).collect();
        assert!(!is_stun(&garbage));
        let mut wrong = binding.clone();
        wrong[7] = 0x43;
        assert!(!is_stun(&wrong));
    }

    #[test]
    fn 对方语音通道满时丢弃计数_控制命令不受影响() {
        let mut s = sfu(6);
        let (box1, ctl, media, _socket) = mailbox(1, 1);
        s.others.push(box1);
        let name: Name = "A".into();
        s.command(Ctl::SubMask(name.clone(), 1 << 1));
        s.process(&name, &[packet()], Instant::now(), false, BUDGETS);
        s.process(&name, &[packet()], Instant::now(), false, BUDGETS);
        assert_eq!(s.stats.dropped_media, 1, "第二批在对方通道已满时丢弃,不阻塞本线程");
        s.others[0].command(Ctl::Command(json!({ "op": "drop", "peer": "X" })), &s.socket);
        assert!(ctl.try_recv().is_ok(), "控制通道无界,不受语音通道满的影响");
        assert!(media.try_recv().is_ok());
    }

    #[test]
    fn 过期语音批次丢弃计数_控制命令先执行() {
        let mut s = sfu(6);
        listen(&mut s, &["A"], &[]);
        let (ctl_tx, ctl) = mpsc::channel();
        let (media_tx, media) = mpsc::sync_channel(4);
        let stale = Instant::now().checked_sub(Duration::from_millis(200)).unwrap();
        media_tx.try_send((stale, "A".into(), Arc::from([packet()]))).unwrap();
        media_tx.try_send((Instant::now(), "A".into(), Arc::from([packet()]))).unwrap();
        ctl_tx.send(Ctl::Command(json!({ "op": "drop", "peer": "L" }))).unwrap();
        assert_eq!(drain_control(&mut s, &ctl), Some(true));
        assert!(drain_media(&mut s, &media, Budgets { inbox: 2, ..BUDGETS }, Instant::now()));
        assert_eq!(s.stats.dropped_media, 1, "排队 200ms 的旧批次被丢弃,新批次照常处理");
        assert!(!s.ids.contains_key("L") && s.listeners.is_empty(), "控制命令已执行");
        assert!(media.try_recv().is_err(), "两条通道都已清空");
    }

    #[test]
    fn 非本线程连接的路由被忽略_迁走时清掉路由() {
        let mut s = sfu(6);
        s.route("X", &[Some("A".into())], HashSet::new());
        assert!(s.ids.is_empty() && s.listeners.is_empty(), "本线程没有 X 的连接:不留任何路由状态");
        listen(&mut s, &["A"], &[]);
        s.command(Ctl::Release("L".into()));
        assert!(!s.ids.contains_key("L") && s.listeners.is_empty(), "连接迁走时顺手删掉路由条目");
    }

    #[test]
    fn stun_dtls_rtcp优先_媒体满时不淘汰控制() {
        let mut s = sfu(6);
        s.tx = TxQueues::new(1, 1);
        let id = listen(&mut s, &["A", "P"], &["P"]);
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let dest = socket.local_addr().unwrap();
        let now = Instant::now();
        tx_rtp(&mut s, id, dest, 0, 1, now);
        tx_rtp(&mut s, id, dest, 1, 2, now);
        let controls: Vec<_> = (0..=3).chain(20..=63).map(|byte| vec![byte, 0]).chain((200..=206).map(|byte| vec![128, byte])).collect();
        for data in &controls {
            s.tx.enqueue(dest, data.clone(), id, &mut s.peers, now, None, &mut s.stats);
        }
        assert_eq!(s.tx.normal.len(), 1);
        assert_eq!(s.tx.priority.len(), 1);
        assert_eq!(s.tx.ctl.len(), controls.len());
        s.tx.flush(&s.socket, &s.peers, 1, &mut s.stats);
        let mut buf = [0; 20];
        for data in &controls {
            let n = socket.recv(&mut buf).unwrap();
            assert_eq!(&buf[..n], data);
        }
        assert_eq!(socket.recv(&mut buf).unwrap(), 12);
        assert_eq!(buf[3], 2, "普通队列满时仍先发指挥");
        s.tx.flush(&s.socket, &s.peers, 1, &mut s.stats);
        assert_eq!(socket.recv(&mut buf).unwrap(), 12);
        assert_eq!(buf[3], 1);
        assert_eq!(s.stats.prio_out, 1);
        assert_eq!(s.stats.dropped_tx_cap + s.stats.dropped_tx_ttl, 0);
    }

    #[test]
    fn 写前触顶清除撤权包并保留其他槽位() {
        let mut s = sfu(6);
        s.tx = TxQueues::new(3, 1);
        let id = listen(&mut s, &["A", "B", "P"], &["P"]);
        let dest = s.host;
        let now = Instant::now();
        let budgets = Budgets { tx: 3, ..BUDGETS };
        tx_rtp(&mut s, id, dest, 0, 1, now);
        tx_rtp(&mut s, id, dest, 2, 2, now);
        s.peers[id].as_mut().unwrap().slots[2].revoke_gen += 1;
        assert!(s.tx.can_write_normal(budgets, &s.peers, now, &mut s.stats));
        assert_eq!(s.tx.pruned_at, None);
        tx_rtp(&mut s, id, dest, 1, 3, now);
        tx_rtp(&mut s, id, dest, 0, 4, now);
        s.peers[id].as_mut().unwrap().slots[1].revoke_gen += 1;
        assert!(s.tx.can_write_normal(budgets, &s.peers, now, &mut s.stats));
        assert!(s.tx.priority.is_empty());
        assert_eq!(s.tx.normal.iter().map(|p| p.data[3]).collect::<Vec<_>>(), [1, 4]);
        assert_eq!(s.stats.dropped_revoked, 2);
        assert_eq!(s.stats.dropped_tx_ttl + s.stats.dropped_backpressure, 0);
    }

    #[test]
    fn 写前触顶清除过期包且同轮只扫描一次() {
        let mut s = sfu(6);
        s.tx = TxQueues::new(2, 1);
        let id = listen(&mut s, &["A"], &[]);
        let dest = s.host;
        let now = Instant::now();
        tx_rtp(&mut s, id, dest, 0, 1, now);
        tx_rtp(&mut s, id, dest, 0, 2, now);
        let next = now + MEDIA_TTL + Duration::from_millis(1);
        assert!(s.tx.can_write_normal(BUDGETS, &s.peers, next, &mut s.stats));
        assert!(s.tx.normal.is_empty());
        assert_eq!(s.stats.dropped_tx_ttl, 2);
        tx_rtp(&mut s, id, dest, 0, 3, next);
        tx_rtp(&mut s, id, dest, 0, 4, next);
        for _ in 0..3 {
            assert!(!s.tx.can_write_normal(BUDGETS, &s.peers, next, &mut s.stats));
        }
        assert_eq!(s.tx.normal.iter().map(|p| p.data[3]).collect::<Vec<_>>(), [3, 4]);
        // 人为改变包龄，验证同轮不再访问队列，下一轮才重新判定。
        s.tx.normal[0].written_at = now;
        assert!(!s.tx.can_write_normal(BUDGETS, &s.peers, next, &mut s.stats));
        assert_eq!(s.stats.dropped_tx_ttl, 2);
        assert!(s.tx.can_write_normal(BUDGETS, &s.peers, next + Duration::from_millis(1), &mut s.stats));
        assert_eq!(s.stats.dropped_tx_ttl, 3);
        assert_eq!(s.stats.dropped_revoked + s.stats.dropped_backpressure, 0);
    }

    #[test]
    fn 发送队列超容与过期分别计数() {
        let mut s = sfu(6);
        s.tx = TxQueues::new(2, 2);
        let id = listen(&mut s, &["A"], &[]);
        let dest = s.host;
        let now = Instant::now();
        let stale = now - MEDIA_TTL - Duration::from_millis(1);
        tx_rtp(&mut s, id, dest, 0, 1, now);
        tx_rtp(&mut s, id, dest, 0, 2, now);
        tx_rtp(&mut s, id, dest, 0, 3, now);
        assert_eq!(s.tx.normal.iter().map(|p| p.data[3]).collect::<Vec<_>>(), [2, 3]);
        assert_eq!(s.stats.dropped_tx_cap, 1);
        assert_eq!(s.stats.tx_queue_max, 2);
        s.tx.normal.front_mut().unwrap().written_at = stale;
        s.tx.flush(&s.socket, &s.peers, 1, &mut s.stats);
        assert_eq!(s.stats.dropped_tx_ttl, 1);
        assert_eq!(s.stats.dropped_revoked + s.stats.dropped_backpressure, 0);
        assert_eq!(s.stats.packets_out, 1);
        assert!(!s.tx.waiting());
    }

    #[test]
    fn 撤权或连接复用截断旧代际_新增空槽保留原流() {
        let mut s = sfu(6);
        let id = peer(&mut s, "L", 2);
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let dest = socket.local_addr().unwrap();
        let now = Instant::now();
        s.route("L", &[Some("A".into()), None], HashSet::new());
        tx_rtp(&mut s, id, dest, 0, 1, now);
        s.route("L", &[Some("A".into()), Some("B".into())], HashSet::new());
        s.tx.flush(&s.socket, &s.peers, 8, &mut s.stats);
        let mut buf = [0; 20];
        assert_eq!(socket.recv(&mut buf).unwrap(), 12);
        assert_eq!(buf[3], 1);
        tx_rtp(&mut s, id, dest, 0, 2, now);
        tx_rtp(&mut s, id, dest, 1, 1, now);
        // 模拟撤权前尚留在 str0m 发送队列、撤权后才加密的包。
        s.peers[id].as_mut().unwrap().slots[0].seq = 3;
        s.route("L", &[None, Some("B".into())], HashSet::new());
        s.tx.enqueue(dest, rtp_header(0, 3), id, &mut s.peers, now, None, &mut s.stats);
        s.route("L", &[Some("C".into()), Some("B".into())], HashSet::new());
        s.tx.enqueue(dest, rtp_header(0, 3), id, &mut s.peers, now, None, &mut s.stats);
        assert_eq!(s.tx.normal.len(), 2, "str0m 在途旧包不会以新代际入队");
        s.tx.flush(&s.socket, &s.peers, 1, &mut s.stats);
        assert_eq!(socket.recv(&mut buf).unwrap(), 12);
        assert_eq!(buf[11], 2, "撤 A 不占用发送配额，B 不受影响");
        tx_rtp(&mut s, id, dest, 0, 4, now);
        s.command(Ctl::Command(json!({ "op": "drop", "peer": "L" })));
        assert_eq!(peer(&mut s, "new", 1), id);
        s.tx.flush(&s.socket, &s.peers, 8, &mut s.stats);
        assert_eq!(socket.recv(&mut buf).unwrap_err().kind(), ErrorKind::WouldBlock);
        assert_eq!(s.stats.dropped_tx_cap + s.stats.dropped_tx_ttl, 0, "撤权不污染拥塞计数");
        assert_eq!(s.stats.dropped_revoked, 4);
        assert_eq!(s.stats.packets_out, 2);
    }

    #[test]
    fn 订阅掩码未到时投递开口批次_稳态按掩码裁剪() {
        let mut s = sfu(6);
        let (source, source_ctl, _, _source_socket) = mailbox(0, 4);
        let (target, target_ctl, target_media, _target_socket) = mailbox(1, 4);
        let (empty, _empty_ctl, empty_media, _empty_socket) = mailbox(2, 4);
        s.others.extend([target.clone(), empty.clone()]);
        let mut target_sfu = sfu(6);
        peer(&mut target_sfu, "L", 1);
        target.command(Ctl::Command(json!({"op":"route","peer":"L","slots":["A"]})), &s.socket);
        let name: Name = "A".into();
        let mut subs = Subscriptions(HashMap::new());
        subs.publish(&name, None, Some(1), &[source, target, empty], &s.socket);
        assert_eq!(drain_control(&mut target_sfu, &target_ctl), Some(true));
        assert!(target_sfu.listeners.contains_key(&name));
        let id = peer(&mut s, "A", 0);
        let now = Instant::now();
        for (ms, marker, delivered) in [(0, true, true), (20, false, true), (40, false, false), (60, true, true), (360, false, true), (380, false, true), (400, false, false)] {
            assert!(!s.sub_masks.contains_key(&name));
            let at = now + Duration::from_millis(ms);
            s.peers[id].as_mut().unwrap().received.push(Pkt { marker, received_at: at, ..packet() });
            s.received_buf.push(id);
            assert!(s.process_received(at, BUDGETS));
            if delivered {
                let (_, speaker, packets) = target_media.try_recv().unwrap();
                assert_eq!(speaker, name);
                assert_eq!(packets[0].received_at, at);
                assert!(empty_media.try_recv().is_ok(), "首包窗口有意绕过零掩码");
            }
            assert!(target_media.try_recv().is_err() && empty_media.try_recv().is_err());
        }
        assert_eq!(s.stats.skipped_fanout, 4);
        assert_eq!(drain_control(&mut s, &source_ctl), Some(true));
        s.process(&name, &[packet()], now, false, BUDGETS);
        assert!(target_media.try_recv().is_ok() && empty_media.try_recv().is_err());
        assert_eq!(s.stats.skipped_fanout, 5);
        assert_eq!(subs.update(&name, None, Some(1)), None, "第二个听众不重复广播");
        assert_eq!(subs.update(&name, Some(1), Some(2)), Some(6), "迁移后两线仍各有一人");
        assert_eq!(subs.update(&name, Some(1), None), Some(4));
        assert_eq!(subs.update(&name, Some(2), None), Some(0));
    }

    #[test]
    fn 槽位半窗口与回卷后仍正常收发() {
        let mut s = sfu(6);
        let id = listen(&mut s, &["A"], &[]);
        let dest = s.host;
        let now = Instant::now();
        let a: Name = "A".into();
        let slot = &mut s.peers[id].as_mut().unwrap().slots[0];
        for i in 0..0xffff {
            rewrite(slot, &a, i * 960, &[]);
        }
        tx_rtp(&mut s, id, dest, 0, 0xffff, now);
        s.route("L", &[Some("B".into())], HashSet::new());
        assert_eq!(s.peers[id].as_ref().unwrap().slots[0].valid_from_seq, 0);
        s.tx.enqueue(dest, rtp_header(0, 0xffff), id, &mut s.peers, now, None, &mut s.stats);
        tx_rtp(&mut s, id, dest, 0, 0, now);
        s.tx.flush(&s.socket, &s.peers, 1, &mut s.stats);
        assert_eq!(s.stats.dropped_revoked, 2);
        assert_eq!(s.stats.packets_out, 1);
    }

    #[test]
    fn opus_toc_sets_duration_before_the_first_switch() {
        for (toc, samples) in [(0x08, 960), (0x50, 1920), (0x58, 2880), (0x70, 480), (0x78, 960),
            (0x80, 120), (0x88, 240), (0x90, 480), (0xf8, 960), (0xf9, 1920), (0xfa, 1920)] {
            assert_eq!(opus_frame_samples(&[toc]), Some(samples));
        }
        assert_eq!(opus_frame_samples(&[0xfb, 0xc6]), Some(5760));
        assert_eq!(opus_frame_samples(&[0xfb, 7]), Some(5760));
        assert_eq!(opus_frame_samples(&[0xfb]), None);
        assert_eq!(opus_frame_samples(&[0xfb, 0]), None);
        assert_eq!(opus_frame_samples(&[]), None);
        let mut slot = slot(0);
        let first = rewrite(&mut slot, &"a".into(), 123, &[0x50]).0;
        assert_eq!(rewrite(&mut slot, &"b".into(), 456, &[0x08]).0, first + 1920);
    }

    #[test]
    fn late_packet_cannot_rewind_the_switch_timestamp_or_duration() {
        let mut slot = slot(0);
        let a = Name::from("a");
        let first = rewrite(&mut slot, &a, 0, &[0x50]).0;
        for time in [1920, 5760] { rewrite(&mut slot, &a, time, &[0x50]); }
        rewrite(&mut slot, &a, 3840, &[0x08]);
        assert_eq!(slot.last_time, first + 5760);
        assert_eq!(rewrite(&mut slot, &"b".into(), 0, &[0x08]).0, first + 5760 + 1920);
    }

    #[test]
    fn priority_dtx_does_not_rearm_ducking_or_block_background_audio() {
        let mut s = sfu(4);
        let id = peer(&mut s, "L", 5);
        s.command(Ctl::Command(json!({"op":"route","peer":"L","slots":["p","a","b","c","d"],
            "pinned":["p"],"priority":["p"]})));
        let now = Instant::now();
        let p = Name::from("p");
        note_level(&mut s.levels, &p, Some(-60), now);
        for tick in 0..=20 {
            let at = now + Duration::from_millis(tick * 100);
            if tick > 0 && tick % 4 == 0 {
                note_level(&mut s.levels, &p, Some(-100), at);
                assert_eq!(s.levels["p"].seen, at);
                assert_eq!(s.levels["p"].voiced_at, Some(now));
            }
            for speaker in ["a","b","c","d"] { note_level(&mut s.levels, &speaker.into(), Some(-30), at); }
            s.rank_loudest(at);
            assert_eq!(active(&s, id).len(), if tick < 3 { 2 } else { 4 });
            assert_eq!(s.listeners["d"].blocked, tick < 3);
        }
        let at = now + Duration::from_millis(2100);
        note_level(&mut s.levels, &p, None, at);
        s.rank_loudest(at);
        assert_eq!(active(&s, id).len(), 2);
        assert_eq!(LevelEntry::new(-61., now).voiced_at, None);
    }

    #[test]
    fn egress_reduces_one_heavy_room_before_small_conversations() {
        let mut s = sfu(3);
        s.egress = Egress::new(Some("0.008"), 1);
        let now = s.egress.last_at;
        for (room, listeners, slots) in [("busy", 6, &["a","b","c","d","e"][..]), ("medium", 2, &["a","b","c"]), ("small", 3, &["x","y"])] {
            for i in 0..listeners {
                let name = format!("{room}{i}");
                peer(&mut s, &name, slots.len());
                s.command(Ctl::Command(json!({"op":"route","peer":name,"room":room,"slots":slots})));
            }
            for &speaker in slots { note_level(&mut s.levels, &speaker.into(), Some(-20), now); }
        }
        s.egress.smoothed_bps = 1000.;
        for (tick, expected) in [[2,3,3], [1,3,3], [1,2,3], [1,1,3], [1,1,2], [1,1,1]].into_iter().enumerate() {
            s.rank_loudest(now + Duration::from_millis(tick as u64));
            let limits = ["busy","medium","small"].map(|name| s.window.room_loudest.get(name).copied().unwrap_or(3));
            assert_eq!(limits, expected);
        }
    }

    fn small_room(egress: Egress, limit: usize) -> Sfu {
        let mut s = sfu(2);
        s.egress = egress;
        for name in ["l1", "l2", "l3"] {
            peer(&mut s, name, 2);
            s.command(Ctl::Command(json!({"op":"route","peer":name,"room":"small","slots":["x","y"]})));
        }
        if limit < 2 { s.window.room_loudest.insert("small".into(), limit); }
        s
    }

    fn rank_small_room(s: &mut Sfu, at: Instant) {
        for name in ["x","y"] { note_level(&mut s.levels, &name.into(), Some(-20), at); }
        s.rank_loudest(at);
    }

    #[test]
    fn pinned_streams_count_toward_small_room_recovery() {
        let mut s = small_room(Egress::new(Some("0.8"), 1), 1);
        for i in 0..40 {
            let name = format!("listener{i}");
            peer(&mut s, &name, 1);
            s.command(Ctl::Command(json!({"op":"route","peer":name,"room":"large","slots":["p"],"pinned":["p"]})));
        }
        s.egress.smoothed_bps = 60000.;
        let now = s.egress.last_at;
        for tick in 1..=10 {
            let at = now + Duration::from_millis(100 * tick);
            note_level(&mut s.levels, &"p".into(), Some(-20), at);
            s.tx.wire_bytes += 6000;
            rank_small_room(&mut s, at);
            let worker = &s.egress.workers[0];
            assert_eq!(worker.streams.load(Ordering::Relaxed), if tick < 10 { 43 } else { 46 });
            assert_eq!(worker.limited.load(Ordering::Relaxed), tick < 10);
        }
        assert!(s.window.room_loudest.is_empty());
        rank_small_room(&mut s, now + Duration::from_millis(1300));
        assert_eq!(s.egress.workers[0].streams.load(Ordering::Relaxed), 6);
    }

    #[test]
    fn sole_limited_worker_uses_global_stream_cost_and_all_headroom() {
        let mut s = small_room(Egress::new(Some("0.8"), 8), 1);
        for worker in &s.egress.workers[1..] {
            worker.bps.store(8300, Ordering::Relaxed);
            worker.streams.store(6, Ordering::Relaxed);
        }
        s.egress.smoothed_bps = 60000.;
        let now = s.egress.last_at;
        for tick in 1..=10 {
            s.tx.wire_bytes += 190;
            rank_small_room(&mut s, now + Duration::from_millis(100 * tick));
            if tick == 9 { assert_eq!(s.egress.recovery_allowance(), (1333, 30000)); }
        }
        assert!(s.window.room_loudest.is_empty());
        assert_eq!(s.egress.workers[0].streams.load(Ordering::Relaxed), 6);
    }

    #[test]
    fn small_room_waits_for_remote_busy_room_to_reach_floor() {
        let mut small = small_room(Egress::new(Some("0.8"), 2), 2);
        let mut busy = sfu(3);
        busy.index = 1;
        busy.egress = small.egress.clone();
        listen(&mut busy, &["a","b","c"], &[]);
        let now = busy.egress.last_at;
        for name in ["a","b","c"] { note_level(&mut busy.levels, &name.into(), Some(-20), now); }
        busy.rank_loudest(now);
        small.egress.smoothed_bps = 95000.;
        busy.egress.smoothed_bps = 95000.;
        for tick in 1..=2 {
            let at = now + Duration::from_millis(tick * 100);
            assert!(small.egress.workers[1].reducible_busy.load(Ordering::Relaxed));
            small.tx.wire_bytes += 9500;
            rank_small_room(&mut small, at);
            assert!(small.window.room_loudest.is_empty());
            busy.rank_loudest(at);
            assert_eq!(busy.window.room_loudest[""], 3 - tick as usize);
        }
        assert!(!small.egress.workers[1].reducible_busy.load(Ordering::Relaxed));
        small.tx.wire_bytes += 9500;
        rank_small_room(&mut small, now + Duration::from_millis(300));
        assert_eq!(small.window.room_loudest["small"], 1);
    }

    #[test]
    fn eight_limited_workers_cannot_each_spend_the_global_headroom() {
        let egress = Egress::new(Some("0.064"), 8);
        let mut workers: Vec<_> = (0..8).map(|index| {
            let mut s = sfu(3);
            s.index = index;
            s.egress = egress.clone();
            s.egress.smoothed_bps = 5600.;
            listen(&mut s, &["a","b","c"], &[]);
            s.window.room_loudest.insert("".into(), 2);
            s
        }).collect();
        for tick in 0..=300 {
            let at = egress.last_at + Duration::from_millis(tick * 100);
            for s in &mut workers {
                for name in ["a","b","c"] { note_level(&mut s.levels, &name.into(), Some(-20), at); }
                s.tx.wire_bytes = tick * 70;
                s.rank_loudest(at);
                assert_eq!(s.window.room_loudest[""], 2);
            }
        }
        assert_eq!(workers[0].egress.recovery_allowance(), (350, 200));
    }

    #[test]
    fn steady_egress_at_35_percent_per_stream_settles_at_two() {
        let mut s = sfu(3);
        s.egress = Egress::new(Some("0.008"), 1);
        let id = listen(&mut s, &["a","b","c"], &[]);
        let mut cap = 3;
        let mut flips = 0;
        let now = s.egress.last_at;
        for tick in 1..=300 {
            let at = now + Duration::from_millis(tick * 100);
            for name in ["a","b","c"] { note_level(&mut s.levels, &name.into(), Some(-20), at); }
            s.tx.wire_bytes += cap as u64 * 35;
            s.rank_loudest(at);
            let next = active(&s, id).len();
            if next != cap { flips += 1; }
            cap = next;
            if tick >= 20 { assert_eq!(cap, 2); }
        }
        assert_eq!(flips, 1);
    }

    #[test]
    fn simultaneous_room_recovery_reserves_bandwidth_for_each_raise() {
        let mut s = sfu(4);
        s.egress = Egress::new(Some("0.008"), 1);
        let now = s.egress.last_at;
        for room in ["one", "two"] {
            peer(&mut s, room, 3);
            s.command(Ctl::Command(json!({"op":"route","peer":room,"room":room,"roomLoudest":3,"slots":["a","b","c"]})));
        }
        for name in ["a","b","c"] { note_level(&mut s.levels, &name.into(), Some(-20), now); }
        // At 60% both raises fit exactly. At 64% only one fits.
        for (rate, remaining) in [(600., 0), (640., 1)] {
            for room in ["one", "two"] { s.window.room_loudest.insert(room.into(), 2); }
            s.egress.smoothed_bps = rate;
            s.rank_loudest(now);
            s.window.stable = 9;
            s.rank_loudest(now);
            assert_eq!(s.window.room_loudest.len(), remaining);
        }
    }

    #[test]
    fn failed_egress_raises_keep_the_capped_backoff_until_sustained_recovery() {
        let mut s = sfu(3);
        s.egress = Egress::new(Some("0.008"), 1);
        listen(&mut s, &["a","b","c"], &[]);
        let mut at = s.egress.last_at;
        s.window.room_loudest.insert("".into(), 2);
        for delay in [10, 20, 40, 80, 160, 300, 300] {
            for tick in 1..=delay {
                at += Duration::from_millis(100);
                for name in ["a","b","c"] { note_level(&mut s.levels, &name.into(), Some(-20), at); }
                s.tx.wire_bytes += 40;
                s.rank_loudest(at);
                assert_eq!(s.window.room_loudest.is_empty(), tick == delay);
            }
            at += Duration::from_millis(100);
            s.tx.wire_bytes += 400;
            s.rank_loudest(at);
            assert_eq!(s.window.room_loudest[""], 2);
            assert_eq!(s.egress.backoff_ticks, (2 * delay).min(300));
            s.egress.smoothed_bps = 400.;
        }
        let mut recovered = s.egress.clone();
        recovered.last_raise_at = Some(at + Duration::from_secs(30));
        recovered.update_backoff(at + Duration::from_secs(34));
        assert_eq!(recovered.backoff_ticks, 300);
        recovered.update_backoff(at + Duration::from_secs(35));
        assert_eq!(recovered.backoff_ticks, 10);
        s.rank_loudest(at + Duration::from_secs(89));
        assert_eq!(s.egress.backoff_ticks, 300);
        s.rank_loudest(at + Duration::from_secs(90));
        assert_eq!(s.egress.backoff_ticks, 10);
    }

    #[test]
    fn idle_worker_publishes_zero_without_incoming_traffic() {
        let egress = Egress::new(Some("1"), 1);
        let workers = egress.workers.clone();
        let state = &workers[0];
        state.bps.store(500, Ordering::Relaxed);
        state.streams.store(3, Ordering::Relaxed);
        state.reducible_busy.store(true, Ordering::Relaxed);
        state.limited.store(true, Ordering::Relaxed);
        let (ctl, commands) = mpsc::channel();
        let (_tx, media) = mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || {
            let mut s = sfu(4);
            s.egress = egress;
            run_worker(s, commands, media, Arc::new(AtomicBool::new(false)), BUDGETS, BatchConfig::parse(None, None, None));
        });
        let start = Instant::now();
        while state.bps.load(Ordering::Relaxed) != 0 && start.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(10));
        }
        drop(ctl);
        worker.join().unwrap();
        assert_eq!(state.bps.load(Ordering::Relaxed), 0);
        assert_eq!(state.streams.load(Ordering::Relaxed), 0);
        assert!(!state.reducible_busy.load(Ordering::Relaxed));
        assert!(!state.limited.load(Ordering::Relaxed));
    }

    #[test]
    fn rewrite_learns_frame_duration_and_ignores_dtx() {
        let mut slot = slot(0);
        let a = Name::from("a");
        let b = Name::from("b");
        for time in [0, 960, 2880, 22080] { rewrite(&mut slot, &a, time, &[]); }
        assert_eq!(slot.last_step, 1920);
        let last = slot.last_time;
        let first = rewrite(&mut slot, &b, u32::MAX - 959, &[]).0;
        assert_eq!(first - last, 1920);
        let second = rewrite(&mut slot, &b, 0, &[]).0;
        assert_eq!(second - first, 960);
        assert_eq!(rewrite(&mut slot, &a, 60000, &[]).0 - second, 960);
    }

    #[test]
    fn level_decay_follows_elapsed_time() {
        let now = Instant::now();
        let mut levels = HashMap::new();
        for (name, ms) in [("a", 20), ("b", 40)] {
            let speaker = Name::from(name);
            note_level(&mut levels, &speaker, Some(-60), now);
            for step in 1..=80 / ms {
                note_level(&mut levels, &speaker, Some(-10), now + Duration::from_millis(step * ms));
            }
        }
        assert!((levels["a"].level - levels["b"].level).abs() < 1.0);
        let c = Name::from("c");
        note_level(&mut levels, &c, None, now);
        note_level(&mut levels, &c, Some(-10), now);
        assert!((levels["c"].level + 50.0).abs() < 0.01);
    }

    #[test]
    fn only_recent_priority_speech_ducks_the_room() {
        let mut s = configured(4, Some("1"), None);
        let id = peer(&mut s, "L", 5);
        let mut cmd = json!({"op":"route","peer":"L","slots":["p","a","b","c","d"],"pinned":["p"],"roomLoudest":3});
        s.command(Ctl::Command(cmd.clone()));
        let now = Instant::now();
        for name in ["p","a","b","c","d"] { s.levels.insert(name.into(), LevelEntry::new(-20., now)); }
        s.rank_loudest(now);
        assert_eq!(active(&s, id).len(), 3);
        cmd["priority"] = json!(["p"]);
        s.command(Ctl::Command(cmd.clone()));
        let listener = s.peers[id].as_ref().unwrap();
        assert_eq!(listener.priority_mask, 1);
        assert_eq!(listener.effective_loudest, 2);
        assert!(active(&s, id).len() <= 2);
        let later = now + Duration::from_millis(299);
        for name in ["a","b","c","d"] { s.levels.insert(name.into(), LevelEntry::new(-20., later)); }
        s.rank_loudest(later);
        assert_eq!(active(&s, id).len(), 2);
        assert!(s.listeners["c"].blocked);
        assert!(!s.listeners["p"].blocked);
        s.rank_loudest(now + Duration::from_millis(300));
        assert_eq!(active(&s, id).len(), 3);
        s.adaptive = false;
        s.levels.insert("p".into(), LevelEntry::new(-20., later));
        s.command(Ctl::Command(cmd));
        s.rank_loudest(now + Duration::from_millis(301));
        assert_eq!(active(&s, id).len(), 4);
    }

    #[test]
    fn route_caps_apply_immediately_and_reset_for_legacy_routes() {
        for limit in [0, 2, 6] {
            let mut s = sfu(limit);
            let id = peer(&mut s, "L", 2);
            let mut cmd = json!({"op":"route","peer":"L","room":"r","slots":["a","p"],"pinned":["p"]});
            for cap in [json!(3), json!(0), Value::Null] {
                cmd["roomLoudest"] = cap.clone();
                s.command(Ctl::Command(cmd.clone()));
                let listener = s.peers[id].as_mut().unwrap();
                let n = limit.min(cap.as_u64().unwrap_or(6) as usize);
                assert_eq!(listener.effective_loudest, n);
                assert_eq!(listener.gate.admit(0, n), n > 0);
                assert!(listener.gate.admit(1, n));
            }
        }
    }

    #[test]
    fn egress_samples_all_workers_and_smooths_wire_rates() {
        for value in [None, Some("bad"), Some("-1"), Some("NaN"), Some("inf"), Some("0")] {
            assert_eq!(Egress::new(value, 1).budget_bps, 0);
        }
        let mut first = Egress::new(Some("0.008"), 2);
        let mut second = first.clone();
        assert_eq!(first.budget_bps, 1000);
        let now = first.last_at;
        first.sample(0, 1, now + Duration::from_millis(9));
        assert_eq!(first.last_bytes, 0);
        let at = now + Duration::from_millis(100);
        first.sample(0, 200, at);
        second.sample(1, 300, at);
        assert_eq!(first.workers[1].bps.load(Ordering::Relaxed), 3000);
        assert!((second.smoothed_bps - 906.35).abs() < 0.1);
        assert!(second.pressure());
        assert!(!first.busy());
    }

    #[test]
    fn standalone_egress_limits_from_room_cap_and_holds_until_below_75_percent() {
        let mut s = sfu(6);
        s.egress = Egress::new(Some("0.008"), 1);
        let id = peer(&mut s, "L", 5);
        s.command(Ctl::Command(json!({"op":"route","peer":"L","room":"r","roomLoudest":3,
            "slots":["a","b","c","p","d"],"pinned":["p"]})));
        let now = s.egress.last_at;
        for name in ["p","a","b","c"] { s.levels.insert(name.into(), LevelEntry::new(-20., now)); }
        let dest = s.host;
        tx_rtp(&mut s, id, dest, 0, 1, now);
        s.egress.smoothed_bps = 900.;
        s.tx.wire_bytes = 90;
        s.rank_loudest(now + Duration::from_millis(100));
        assert_eq!(s.tx.normal.len(), 1);
        assert_eq!(active(&s, id).len(), 2);
        let stats = worker_stats(&s, &s.stats, 5.);
        assert_eq!(stats["egressBps"], 900);
        assert_eq!(stats["egressLimited"], 1);
        s.tx.wire_bytes += 90;
        s.rank_loudest(now + Duration::from_millis(200));
        assert_eq!(active(&s, id).len(), 1);
        let listener = s.peers[id].as_mut().unwrap();
        assert!(listener.gate.admit(3, listener.effective_loudest));
        listener.connected = true;
        listener.pt = Some(Pt::from(111));
        for name in ["b","c","d"] { s.forward(&name.into(), &[packet()], now, BUDGETS); }
        assert_eq!(s.stats.protect_drops, 2);
        s.egress.smoothed_bps = 750.;
        for step in 3..=14 {
            s.tx.wire_bytes += 75;
            s.rank_loudest(now + Duration::from_millis(step * 100));
            assert_eq!(s.window.room_loudest["r"], 1);
        }
        assert_eq!(worker_stats(&s, &s.stats, 5.)["egressLimited"], 1);
        for step in 1..=15 {
            s.rank_loudest(now + Duration::from_millis((14 + step) * 100));
            if step == 9 { assert_eq!(s.window.room_loudest["r"], 1); }
            if step == 10 { assert_eq!(s.window.room_loudest["r"], 2); }
        }
        assert!(s.window.room_loudest.is_empty());
        assert_eq!(s.peers[id].as_ref().unwrap().effective_loudest, 3);
        assert_eq!(worker_stats(&s, &s.stats, 5.)["egressLimited"], 0);
    }

    #[test]
    fn loudest_default_and_overrides() {
        assert_eq!(speaker_limit(None, 2, 4), 2);
        assert_eq!(speaker_limit(Some("bad"), 2, 0), 0);
        assert_eq!(speaker_limit(Some("-1"), 2, 4), 0);
        assert_eq!(speaker_limit(Some("7"), 2, 4), 4);
        assert_eq!(parse_loudest(None), 4);
        assert_eq!(parse_loudest(Some("bad")), 4);
        for n in 1..=16 {
            assert_eq!(parse_loudest(Some(&n.to_string())), n);
        }
    }

    #[test]
    fn zero_loudest_forwards_only_pinned_speakers() {
        let limit = parse_loudest(Some("0"));
        assert_eq!(limit, 0);
        let mut s = sfu(limit);
        let (id, now, _socket, _client) = connected_listener(&mut s);
        s.route("L", &[Some("normal".into()), Some("pinned".into())], HashSet::from(["pinned".into()]));
        for step in 0..2 {
            let at = now + Duration::from_millis(100 * step);
            s.forward(&"normal".into(), &[Pkt { level: Some(0), ..packet() }], at, BUDGETS);
            s.forward(&"pinned".into(), &[packet()], at, BUDGETS);
            s.rank_loudest(at);
            assert!(active(&s, id).is_empty());
        }
        assert_eq!(s.tx.written_normal, 0);
        assert_eq!(s.tx.written_priority, 2);
    }

    #[test]
    fn empty_route_discards_queued_media_without_sending_bytes() {
        let mut s = sfu(4);
        let id = peer(&mut s, "L", 1);
        s.tx.flush(&s.socket, &s.peers, 8, &mut s.stats);
        assert_eq!(s.stats.tx_bytes, 0);
        s.route("L", &[Some("A".into())], HashSet::new());
        let dest = s.host;
        tx_rtp(&mut s, id, dest, 0, 1, Instant::now());
        s.route("L", &[None], HashSet::new());
        s.tx.flush(&s.socket, &s.peers, 8, &mut s.stats);
        assert_eq!(s.stats.dropped_revoked, 1);
        assert_eq!(s.stats.tx_bytes, 0);
    }

    #[test]
    fn clearing_and_restoring_slots_resumes_srtp_on_the_same_connection() {
        let mut s = sfu(4);
        let (id, start, socket, mut client) = connected_listener(&mut s);
        let remote = socket.local_addr().unwrap();
        let mut received = Vec::new();
        for i in 0..3 {
            let now = start + Duration::from_millis(i * 20);
            let speaker = (i != 1).then(|| Name::from("A"));
            s.route("L", &[speaker, None], HashSet::new());
            s.forward(&"A".into(), &[Pkt { time: i as u32 * 960, ..packet() }], now, BUDGETS);
            s.poll_peer(id, now, Some(now));
            s.input(id, Input::Timeout(now));
            s.poll_peer(id, now, Some(now));
            if i == 1 {
                assert!(s.tx.normal.is_empty() && s.tx.priority.is_empty());
                continue;
            }
            let data = s.tx.normal.pop_front().unwrap().data;
            client.handle_input(Input::Receive(now, Receive {
                proto: Protocol::Udp, source: s.host, destination: remote, contents: data.as_slice().try_into().unwrap(),
            })).unwrap();
            loop {
                match client.poll_output().unwrap() {
                    Output::Timeout(_) => break,
                    Output::Event(Event::RtpPacket(p)) => received.push((p.header.ssrc, p.header.sequence_number)),
                    _ => {}
                }
            }
        }
        assert_eq!(received.len(), 2);
        assert_eq!(received[1], (received[0].0, received[0].1.wrapping_add(1)));
    }

    #[test]
    fn answer_prefers_udp_and_only_advertises_passive_tcp_when_bound() {
        init_crypto();
        let now = Instant::now();
        let tcp = tcp::Transport::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let host = "127.0.0.1:3479".parse().unwrap();
        let answer = |transport: &tcp::Transport| {
            let mut client = Rtc::builder().build(now);
            let mut change = client.sdp_api();
            change.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
            let (offer, _) = change.apply().unwrap();
            let mut server = sfu_config().build(now);
            server.add_local_candidate(Candidate::host(host, "udp").unwrap());
            transport.advertise(&mut server, host);
            server.sdp_api().accept_offer(offer).unwrap().to_sdp_string()
        };
        let sdp = answer(&tcp);
        let candidates: Vec<_> = sdp.lines().filter(|l| l.starts_with("a=candidate:")).collect();
        assert_eq!(candidates.len(), 2);
        let udp = candidates.iter().find(|l| l.contains(" udp ")).unwrap();
        let tcp = candidates.iter().find(|l| l.contains(" tcp ")).unwrap();
        assert!(udp.contains(" 127.0.0.1 3479 typ host"));
        assert!(tcp.contains(" 127.0.0.1 3479 typ host tcptype passive"));
        let priority = |line: &str| line.split_whitespace().nth(3).unwrap().parse::<u32>().unwrap();
        assert!(priority(udp) > priority(tcp));
        let disabled = answer(&tcp::Transport::default());
        assert_eq!(disabled.matches("a=candidate:").count(), 1);
        assert!(disabled.contains(" udp ") && !disabled.contains(" tcp "));
    }

    #[test]
    fn browser_opus_offer_keeps_only_level_and_mid() {
        init_crypto();
        let now = Instant::now();
        let mut server = sfu_config().build(now);
        server.add_local_candidate(Candidate::host("127.0.0.1:3479".parse().unwrap(), "udp").unwrap());
        let offer = "v=0
o=- 123456789 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
a=extmap-allow-mixed
m=audio 9 UDP/TLS/RTP/SAVPF 111 0 8
c=IN IP4 0.0.0.0
a=ice-ufrag:abcd
a=ice-pwd:abcdefghijklmnopqrstuvwx
a=ice-options:trickle
a=fingerprint:sha-256 00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F
a=setup:actpass
a=mid:0
a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01
a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid
a=recvonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1
a=rtpmap:0 PCMU/8000
a=rtpmap:8 PCMA/8000
".replace('\n', "\r\n");
        let offer = SdpOffer::from_sdp_string(&offer).unwrap();
        let answer = server.sdp_api().accept_offer(offer).unwrap().to_sdp_string();
        assert!(answer.contains("a=sendonly") && answer.contains("useinbandfec=1"));
        assert_eq!(answer.matches("a=extmap:").count(), 2);
        assert!(answer.contains("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level"));
        assert!(answer.contains("a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid"));
        assert!(!answer.contains("transport-cc"));
    }

    fn measure_ranked_srtp(legacy: bool, level_id: u8, mid_id: u8) -> usize {
        let mut s = sfu(1);
        let (id, now, socket, mut client, mid) = connected_pair(&mut s, legacy, level_id, mid_id);
        s.route("L", &[Some("quiet".into()), Some("loud".into())], HashSet::new());
        let pt = s.peers[id].as_ref().unwrap().pt.unwrap();
        for (i, (name, level)) in [("quiet", -45), ("loud", -12)].into_iter().enumerate() {
            let at = now + Duration::from_millis(20 * i as u64);
            let ext = str0m::rtp::ExtensionValues {
                audio_level: Some(level), voice_activity: Some(true), ..Default::default()
            };
            let write = RtpWrite::new(pt, SeqNo::from(i as u64 + 1), i as u32 * 960, at, packet().payload).ext_vals(ext);
            client.direct_api().stream_tx_by_mid(mid, None).unwrap().write_rtp(write);
            client.handle_input(Input::Timeout(at)).unwrap();
            loop {
                match client.poll_output().unwrap() {
                    Output::Timeout(_) => break,
                    Output::Event(_) => {}
                    Output::Transmit(t) => {
                        s.input(id, Input::Receive(at, Receive {
                            proto: Protocol::Udp, source: socket.local_addr().unwrap(), destination: s.host,
                            contents: t.contents.as_ref().try_into().unwrap(),
                        }));
                        s.poll_peer(id, at, None);
                    }
                }
            }
            let packets = std::mem::take(&mut s.peers[id].as_mut().unwrap().received);
            assert_eq!(packets.len(), 1);
            assert_eq!(packets[0].level, Some(level));
            s.forward(&name.into(), &packets, at, BUDGETS);
            assert_eq!(s.levels[name].level, level as f32);
            s.poll_peer(id, at, Some(at));
            s.input(id, Input::Timeout(at));
            s.poll_peer(id, at, Some(at));
        }
        s.rank_loudest(now + Duration::from_millis(100));
        assert_eq!(active(&s, id), ["loud"]);
        let data = &s.tx.normal.front().unwrap().data;
        // Inspect the clear RFC 8285 one-byte header on the encrypted datagram.
        assert_eq!(&data[12..14], &[0xbe, 0xde]);
        let end = 16 + usize::from(u16::from_be_bytes([data[14], data[15]])) * 4;
        let mut ids = Vec::new();
        let mut pos = 16;
        while pos < end {
            let byte = data[pos];
            pos += 1;
            if byte == 0 { continue; }
            ids.push(byte >> 4);
            pos += usize::from(byte & 15) + 1;
        }
        assert_eq!(pos, end);
        assert_eq!(ids, if legacy { vec![2, 3, 4] } else { vec![mid_id] });
        data.len()
    }

    #[test]
    fn remapped_level_and_mid_preserve_speaker_ranking() {
        measure_ranked_srtp(false, 5, 1);
    }

    #[test]
    fn forwarded_srtp_size_and_audio_level_ranking() {
        let before = measure_ranked_srtp(true, 1, 4);
        let after = measure_ranked_srtp(false, 1, 4);
        println!("Forwarded SRTP: {before} -> {after} bytes");
        assert_eq!(before, after + 8);
    }

    #[test]
    fn rtcp_sender_and_receiver_reports_without_twcc() {
        use str0m::rtp::{RawPacket, rtcp::Rtcp};
        let mut s = sfu(4);
        let (id, start, socket, mut client, mid) = connected_pair(&mut s, false, 1, 4);
        let pt = s.peers[id].as_ref().unwrap().pt.unwrap();
        let uplink_ssrc = client.direct_api().stream_tx_by_mid(mid, None).unwrap().ssrc();
        let remote = socket.local_addr().unwrap();
        s.route("L", &[Some("A".into()), None], HashSet::new());
        let mut sr = false;
        let mut rr = false;
        let mut uplink_rr = false;
        for i in 0..600 {
            let now = start + Duration::from_millis(i * 20 + (i % 2) * 3);
            s.forward(&"A".into(), &[Pkt { time: i as u32 * 960, ..packet() }], now, BUDGETS);
            let write = RtpWrite::new(pt, SeqNo::from(i + 1), i as u32 * 960, now, packet().payload);
            client.direct_api().stream_tx_by_mid(mid, None).unwrap().write_rtp(write);
            let server = &mut s.peers[id].as_mut().unwrap().rtc;
            for outbound in [true, false] {
                let (from, to, source, destination) = if outbound {
                    (&mut *server, &mut client, s.host, remote)
                } else {
                    (&mut client, &mut *server, remote, s.host)
                };
                from.handle_input(Input::Timeout(now)).unwrap();
                loop {
                    match from.poll_output().unwrap() {
                        Output::Timeout(_) => break,
                        Output::Event(event) => match event.as_raw_packet() {
                            // str0m can merge reception blocks into a sender report.
                            Some(RawPacket::RtcpRx(packet)) => {
                                let reports = match packet {
                                    Rtcp::SenderReport(r) => {
                                        sr |= !outbound && r.sender_info.sender_packet_count > 0;
                                        &r.reports
                                    }
                                    Rtcp::ReceiverReport(r) => &r.reports,
                                    _ => continue,
                                };
                                for r in reports.iter() {
                                    if outbound {
                                        rr |= r.last_sr_time != 0 && r.packets_lost == 1 && r.jitter > 0;
                                    } else if r.ssrc == uplink_ssrc {
                                        uplink_rr |= r.max_seq > 31 && r.packets_lost == 1 && r.fraction_lost > 0;
                                    }
                                }
                            }
                            Some(RawPacket::RtcpTx(Rtcp::Twcc(_))) => panic!("unexpected TWCC"),
                            _ => {}
                        },
                        Output::Transmit(t) => {
                            let data = t.contents.as_ref();
                            if !is_handshake(data) && !is_rtcp(data) {
                                let (_, seq) = rtp_key(data).unwrap();
                                if (outbound && i == 20) || (!outbound && seq == 31) { continue; }
                            }
                            to.handle_input(Input::Receive(now, Receive {
                                proto: Protocol::Udp, source, destination, contents: data.try_into().unwrap(),
                            })).unwrap();
                        }
                    }
                }
            }
            if sr && rr && uplink_rr { return; }
        }
        panic!("missing RTCP reports: SR={sr}, RR={rr}, uplink RR={uplink_rr}");
    }

    fn connected_listener(s: &mut Sfu) -> (PeerId, Instant, UdpSocket, Rtc) {
        let (id, now, socket, client, _) = connected_pair(s, false, 1, 4);
        (id, now, socket, client)
    }

    fn connected_pair(s: &mut Sfu, legacy: bool, level_id: u8, mid_id: u8) -> (PeerId, Instant, UdpSocket, Rtc, Mid) {
        init_crypto();
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let remote = socket.local_addr().unwrap();
        let start = Instant::now();
        let standard = Rtc::builder().set_rtp_mode(true).clear_codecs().enable_opus(true, false);
        let mut client = standard.clone().enable_raw_packets(true)
            .clear_extension_map()
            .set_extension(level_id, Extension::AudioLevel)
            .set_extension(2, Extension::AbsoluteSendTime)
            .set_extension(3, Extension::TransportSequenceNumber)
            .set_extension(mid_id, Extension::RtpMid)
            .build(start);
        client.add_local_candidate(Candidate::host(remote, "udp").unwrap());
        let config = if legacy { standard.set_ice_lite(true) } else { sfu_config() };
        let mut server = config.enable_raw_packets(true).build(start);
        server.add_local_candidate(Candidate::host(s.host, "udp").unwrap());
        let mut change = client.sdp_api();
        let send_mid = change.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
        let mids = [(); 2].map(|_| change.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None));
        let (offer, pending) = change.apply().unwrap();
        let offered = offer.to_sdp_string();
        assert!(offered.contains("abs-send-time") && offered.contains("transport-wide-cc") && offered.contains("transport-cc"));
        let answer = server.sdp_api().accept_offer(offer).unwrap();
        let sdp = answer.to_sdp_string();
        assert!(sdp.contains(&format!("a=extmap:{level_id} urn:ietf:params:rtp-hdrext:ssrc-audio-level")));
        assert!(sdp.contains(&format!("a=extmap:{mid_id} urn:ietf:params:rtp-hdrext:sdes:mid")));
        for ext in ["abs-send-time", "transport-wide-cc", "transport-cc"] {
            assert_eq!(sdp.contains(ext), legacy, "{sdp}");
        }
        client.sdp_api().accept_answer(pending, answer).unwrap();

        let wire = |from: &mut Rtc, to: &mut Rtc, source, dest, now| loop {
            match from.poll_output().unwrap() {
                Output::Timeout(_) => break,
                Output::Event(_) => {}
                Output::Transmit(t) => {
                    to.handle_input(Input::Receive(now, Receive {
                        proto: Protocol::Udp, source, destination: dest, contents: t.contents.as_ref().try_into().unwrap(),
                    })).unwrap();
                }
            }
        };
        for step in 1..40 {
            let now = start + Duration::from_millis(10 * step);
            client.handle_input(Input::Timeout(now)).unwrap();
            server.handle_input(Input::Timeout(now)).unwrap();
            wire(&mut client, &mut server, remote, s.host, now);
            wire(&mut server, &mut client, s.host, remote, now);
            if client.is_connected() && server.is_connected() {
                break;
            }
        }
        assert!(client.is_connected() && server.is_connected());
        let pt = server.codec_config().find(|p| p.spec().codec == Codec::Opus).unwrap().pt();
        let now = start + Duration::from_millis(400);
        let id = s.insert("L".into(), 1, server, mids.map(|mid| Slot::new(mid, 0, start)).into(), Some(pt), now);
        s.peers[id].as_mut().unwrap().connected = true;
        (id, now, socket, client, send_mid)
    }

    #[test]
    fn 满额剪枝仍更新音量_晋升固定补位与新听众均首帧直写() {
        let mut s = sfu(1);
        let (id, now, _socket, _client) = connected_listener(&mut s);
        let slots = [Some("A".into()), Some("B".into())];
        s.route("L", &slots, HashSet::new());
        s.levels.insert("A".into(), LevelEntry::new(-40.0, now));
        s.levels.insert("B".into(), LevelEntry::new(-41.0, now));
        s.rank_loudest(now);
        assert!(s.listeners["B"].blocked);
        let b: Name = "B".into();
        let at = now + Duration::from_millis(20);
        s.forward(&b, &[Pkt { level: Some(0), ..packet() }], at, BUDGETS);
        assert_eq!(s.stats.written, 0);
        assert_eq!(s.levels["B"].seen, at);
        assert!(s.levels["B"].level > -37.0);
        let later = now + Duration::from_millis(100);
        s.rank_loudest(later);
        assert_eq!(active(&s, id), ["B"]);
        s.forward(&b, &[packet()], later, BUDGETS);
        assert_eq!(s.tx.written_normal, 1);
        assert!(s.listeners["A"].blocked);
        let other = peer(&mut s, "M", 1);
        s.route("M", &slots[..1], HashSet::new());
        s.forward(&"A".into(), &[packet()], later, BUDGETS);
        assert_eq!(active(&s, other), ["A"]);
        s.remove(other, false);
        s.forward(&"A".into(), &[packet()], later, BUDGETS);
        assert!(s.listeners["A"].blocked);
        s.route("L", &slots, HashSet::from(["A".into()]));
        s.forward(&"A".into(), &[packet()], later, BUDGETS);
        assert_eq!(s.tx.written_priority, 1);
        s.route("L", &slots[..1], HashSet::new());
        s.forward(&"A".into(), &[packet()], later, BUDGETS);
        assert_eq!(s.tx.written_normal, 2);
        assert_eq!(active(&s, id), ["A"]);
    }

    #[test]
    fn 直写需要到期输入_有界普通写入与指挥真实srtp() {
        let mut s = sfu(6);
        s.tx = TxQueues::new(1, 2);
        let (id, now, socket, mut client) = connected_listener(&mut s);
        let remote = socket.local_addr().unwrap();
        s.route("L", &[Some("A".into()), Some("P".into())], HashSet::from(["P".into()]));
        let budgets = Budgets { tx: 4, write: 1, ..BUDGETS };
        s.forward(&"A".into(), &[packet(), packet(), packet()], now, budgets);
        s.forward(&"P".into(), &[packet(), Pkt { time: 960, ..packet() }], now, budgets);
        assert_eq!(s.stats.written, 3);
        assert_eq!(s.stats.dropped_backpressure, 2);
        assert_eq!(s.peers[id].as_ref().unwrap().slots[0].seq, 1, "拒绝的普通包未调用 write_rtp");
        s.mark_due(now - Duration::from_micros(1));
        assert_eq!(s.written_buf, [id], "跳扫也要推进新写入的连接");
        s.poll_peer(id, now, Some(now));
        assert!(s.tx.normal.is_empty() && s.tx.priority.is_empty(), "直写后不会立即获得 SRTP");
        assert!(s.peers[id].as_ref().unwrap().timeout <= now, "str0m 要求推进到期计时器");
        s.input(id, Input::Timeout(now));
        s.poll_peer(id, now, Some(now));
        assert_eq!(s.tx.normal.len(), 1);
        assert_eq!(s.tx.priority.len(), 2);
        assert_eq!(s.tx.normal[0].enqueued_at, now);
        assert_eq!(s.stats.dropped_tx_cap + s.stats.dropped_tx_ttl + s.stats.dropped_revoked, 0);
        s.tx.flush(&s.socket, &s.peers, 3, &mut s.stats);
        assert_eq!(s.stats.prio_out, 2);
        let peer = s.peers[id].as_ref().unwrap();
        let mut buf = [0; 1500];
        for index in [1, 1, 0] {
            loop {
                let n = socket.recv(&mut buf).unwrap();
                if is_rtcp(&buf[..n]) || is_handshake(&buf[..n]) { continue; }
                assert_eq!(rtp_key(&buf[..n]).unwrap().0, peer.slots[index].ssrc.unwrap());
                client.handle_input(Input::Receive(now, Receive {
                    proto: Protocol::Udp, source: s.host, destination: remote, contents: buf[..n].try_into().unwrap(),
                })).unwrap();
                loop {
                    match client.poll_output().unwrap() {
                        Output::Event(Event::RtpPacket(p)) => { assert_eq!(&*p.payload, &[0; 4]); break; }
                        Output::Timeout(_) => panic!("SRTP 未解密为 RTP"),
                        _ => {}
                    }
                }
                break;
            }
        }
    }

    #[test]
    fn 默认及显式关闭保持全额与原始入口淘汰() {
        for flag in [None, Some("0"), Some("true")] {
            let mut s = configured(2, flag, Some("0"));
            let id = listen(&mut s, &["a", "b", "c"], &[]);
            let now = Instant::now();
            for name in ["a", "b", "c"] { s.levels.insert(name.into(), LevelEntry::new(-20., now)); }
            let mut rx = RxBatch::new(2, s.host);
            rx.len = 3;
            rx.ring[0].bytes[..2].copy_from_slice(&[128, 200]);
            rx.ring[0].size = 2;
            rx.shed(&mut s);
            assert_eq!((rx.head, rx.len, s.stats.dropped_ingress), (2, 1, 2));
            s.stats.dropped_backpressure = 1000;
            s.rank_loudest(now);
            assert!(s.window.room_loudest.is_empty());
            assert_eq!(active(&s, id).len(), 2);
        }
        assert_eq!(FleetConfig::parse(Some("1"), Some("-1"), 6).min_loudest, 0);
        assert_eq!(FleetConfig::parse(Some("1"), Some("9"), 6).min_loudest, 6);
    }

    #[test]
    fn 入口环跨尾保留指挥与控制原序() {
        let mut s = configured(2, Some("1"), None);
        let id = peer(&mut s, "P", 0);
        let command = "127.0.0.1:12341".parse().unwrap();
        s.addrs.insert(command, id);
        s.command(Ctl::PinnedSpeaker("P".into(), true));
        let mut rx = RxBatch::new(3, s.host);
        rx.head = 4;
        rx.len = 6;
        for i in 0..6 {
            let pkt = &mut rx.ring[(4 + i) % 6];
            pkt.size = 3;
            pkt.bytes[..3].copy_from_slice(&[128, if i == 2 { 201 } else { 111 }, i as u8]);
            if i == 1 || i == 4 { pkt.source = command; }
        }
        rx.shed(&mut s);
        assert_eq!((rx.len, s.stats.dropped_ingress, s.stats.cmd_ingress_saved), (3, 3, 2));
        assert_eq!((0..rx.len).map(|i| rx.ring[(rx.head+i)%6].bytes[2]).collect::<Vec<_>>(), [1, 2, 4]);
        s.command(Ctl::PinnedSpeaker("P".into(), false));
        rx.shed(&mut s);
        assert_eq!((rx.len, rx.ring[rx.head].bytes[2]), (1, 2));
    }

    #[test]
    fn 多听众撤权与断开只广播首尾翻转() {
        let (mb, ctl, _, socket) = mailbox(0, 1);
        let boxes = [mb];
        let mut pins = PinnedSpeakers::default();
        let p = HashSet::from([Name::from("P")]);
        let empty = HashSet::new();
        let mut d = Dispatcher::new(1);
        let (_, _, session) = d.assign(&"L".into());
        pins.update(&empty, &p, &boxes, &socket);
        pins.update(&empty, &p, &boxes, &socket);
        pins.update(&p, &p, &boxes, &socket);
        pins.update(&p, &empty, &boxes, &socket);
        assert!(matches!(ctl.try_recv(), Ok(Ctl::PinnedSpeaker(n, true)) if &*n == "P"));
        assert!(ctl.try_recv().is_err());
        assert_eq!(d.gone("L", 0, session), Some(0));
        pins.update(&p, &empty, &boxes, &socket);
        assert!(matches!(ctl.try_recv(), Ok(Ctl::PinnedSpeaker(n, false)) if &*n == "P"));
        assert!(pins.0.is_empty());
    }

    #[test]
    fn 跨线程先写指挥再对普通施加背压() {
        let mut s = configured(2, Some("1"), None);
        let (_, now, _, _) = connected_listener(&mut s);
        s.command(Ctl::Command(json!({"op":"route","peer":"L","slots":["a","P"],"pinned":["P"]})));
        s.command(Ctl::PinnedSpeaker("P".into(), true));
        let (tx, rx) = mpsc::sync_channel(2);
        for name in ["a", "P"] {
            tx.send((Instant::now(), Name::from(name), Arc::from([packet()]))).unwrap();
        }
        assert!(drain_media(&mut s, &rx, Budgets { tx: 1, ..BUDGETS }, now));
        assert_eq!((s.tx.written_priority, s.tx.written_normal, s.stats.dropped_backpressure), (1, 0, 1));
    }

    #[test]
    fn 高压房独立降级_精确计数_十窗后每五窗回升() {
        let mut s = configured(3, Some("1"), None);
        let a = peer(&mut s, "A", 4);
        let b = peer(&mut s, "B", 2);
        s.command(Ctl::Command(json!({"op":"route","peer":"A","room":"hot","slots":["a","b","c","d"]})));
        s.command(Ctl::Command(json!({"op":"route","peer":"B","room":"quiet","slots":["x","y"]})));
        let peer = s.peers[a].as_mut().unwrap();
        peer.connected = true;
        peer.pt = Some(Pt::from(111));
        let now = Instant::now();
        for name in ["a","b","c","d","x","y"] { s.levels.insert(name.into(), LevelEntry::new(-20., now)); }
        for step in 1..=3 {
            s.stats.dropped_ingress += 1;
            s.rank_loudest(now + Duration::from_millis(50 * step));
            assert_eq!(active(&s, a).len(), (3 - step as usize).max(1));
            assert_eq!(active(&s, b).len(), 2);
            assert_eq!(s.window.room_loudest.len(), 1);
        }
        for name in ["b","b","c","d"] { s.forward(&name.into(), &[packet(), packet()], now, BUDGETS); }
        assert_eq!(s.stats.protect_drops, 6);
        for step in 1..=15 {
            s.rank_loudest(now + Duration::from_millis(150 + 100 * step));
            assert_eq!(s.peers[a].as_ref().unwrap().effective_loudest, if step < 10 { 1 } else if step < 15 { 2 } else { 3 });
        }
        assert!(s.window.room_loudest.is_empty());
    }

    #[test]
    fn 压力先清四十毫秒普通包_指挥仍受八十毫秒限制() {
        let mut s = configured(2, Some("1"), None);
        let id = listen(&mut s, &["a","P"], &["P"]);
        let dest = s.host;
        let now = Instant::now();
        tx_rtp(&mut s, id, dest, 0, 1, now);
        tx_rtp(&mut s, id, dest, 1, 1, now);
        s.rank_loudest(now + Duration::from_millis(41));
        assert_eq!((s.tx.normal.len(), s.tx.priority.len(), s.stats.dropped_tx_ttl), (0, 1, 1));
        s.rank_loudest(now + Duration::from_millis(81));
        assert_eq!((s.tx.priority.len(), s.stats.dropped_tx_ttl), (0, 2));
    }

    #[test]
    fn 唤醒包不消耗单轮真实包配额() {
        let mut s = sfu(6);
        let tx = UdpSocket::bind("127.0.0.1:0").unwrap();
        let mut rx = RxBatch::new(2, s.host);
        for _ in 0..10 {
            tx.send_to(&[0], s.host).unwrap();
        }
        for _ in 0..3 {
            tx.send_to(&[0; 20], s.host).unwrap();
        }
        assert!(rx.read(&mut s, true));
        assert_eq!(s.stats.udp_in, 2);
        assert!(!rx.blocking);
        assert!(rx.read(&mut s, false));
        assert_eq!(s.stats.udp_in, 3);
    }

    #[test]
    fn 批量开关与上下限() {
        let default = BatchConfig::parse(None, None, None);
        assert_eq!(default.enabled, cfg!(target_os = "linux"));
        assert_eq!((default.rx, default.tx), (32, 32));
        let off = BatchConfig::parse(Some("0"), Some("0"), Some("65"));
        assert!(!off.enabled);
        assert_eq!((off.rx, off.tx), (1, 64));
        let on = BatchConfig::parse(Some("1"), Some("17"), Some("bad"));
        assert_eq!(on.enabled, cfg!(target_os = "linux"));
        assert_eq!((on.rx, on.tx), (17, 32));
    }

    #[test]
    fn 套接字实读缓冲与逐包调用计数() {
        let (socket, rcv, snd) = bind_socket("127.0.0.1:0", 8 << 20);
        let check = socket2::SockRef::from(&socket);
        assert_eq!(rcv, check.recv_buffer_size().unwrap());
        assert_eq!(snd, check.send_buffer_size().unwrap());
        assert!(rcv > 0 && snd > 0);
        let mut s = sfu(6);
        let mut rx = RxBatch::new(4, s.host);
        for _ in 0..2 {
            assert!(send(&socket, s.host, &[128, 111], &mut s.stats, &mut s.tx.wire_bytes).unwrap().1);
        }
        assert!(rx.read(&mut s, false));
        assert_eq!((s.stats.tx_calls, s.stats.rx_calls, s.stats.udp_in), (2, 3, 2));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn 批收混合唤醒握手与媒体跨环尾保序() {
        for addr in ["127.0.0.1:0", "[::1]:0"] {
            let mut s = sfu(6);
            s.socket = UdpSocket::bind(addr).unwrap();
            s.host = s.socket.local_addr().unwrap();
            let tx = UdpSocket::bind(addr).unwrap();
            let mut rx = RxBatch::new(8, s.host);
            rx.batch = Some(Messages::new(8));
            rx.head = 15;
            let mut stun = [0; 20];
            stun[..8].copy_from_slice(&[0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]);
            let pressure_before = s.stats.pressure_drops();
            for data in [&[0][..], &rtp_header(0, 1), &[], &stun, &rtp_header(0, 2)] {
                tx.send_to(data, s.host).unwrap();
            }
            assert!(rx.read(&mut s, false));
            assert_eq!((s.stats.rx_calls, s.stats.udp_in, s.stats.dropped_ingress), (2, 4, 0));
            assert_eq!(s.stats.pressure_drops(), pressure_before);
            assert_eq!((rx.head, rx.len), (1, 0)); // 仅两个媒体包经过环
            for (index, seq) in [(15, 1), (0, 2)] {
                assert_eq!(rx.ring[index].source, tx.local_addr().unwrap());
                assert_eq!(rx.ring[index].bytes[..12], rtp_header(0, seq));
            }
            tx.send_to(&[0], s.host).unwrap();
            tx.send_to(&stun, s.host).unwrap();
            assert!(rx.read(&mut s, true));
            assert_eq!((s.stats.rx_calls, s.stats.udp_in, rx.head), (5, 5, 1));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn 多目标批发与逐包同序_撤权不入批_控制先于指挥() {
        for enabled in [false, true] {
            let mut s = sfu(6);
            s.tx.batch = enabled.then(|| Messages::new(32));
            let id = listen(&mut s, &["A", "P", "B"], &["P"]);
            let a = UdpSocket::bind("127.0.0.1:0").unwrap();
            let b = UdpSocket::bind("127.0.0.1:0").unwrap();
            let dest = a.local_addr().unwrap();
            let now = Instant::now();
            for (slot, seq) in [(0, 1), (2, 2), (0, 3), (1, 4)] {
                tx_rtp(&mut s, id, dest, slot, seq, now);
            }
            tx_rtp(&mut s, id, b.local_addr().unwrap(), 0, 5, now);
            s.peers[id].as_mut().unwrap().slots[2].revoke_gen += 1;
            s.tx.ctl.push_back((dest, vec![22, 0]));
            s.tx.flush(&s.socket, &s.peers, 4, &mut s.stats);
            assert_eq!((s.stats.packets_out, s.stats.prio_out, s.stats.dropped_revoked), (5, 1, 1));
            let stats = worker_stats(&s, &s.stats, 5.0);
            assert_eq!(stats["txBytes"], 2 + 4 * 12);
            assert!(stats.get("tx_bytes").is_none());
            assert_eq!(s.stats.tx_calls, if enabled { 3 } else { 5 });
            assert!(!s.tx.waiting());
            let window = std::mem::take(&mut s.stats);
            assert_eq!(s.tx.wire_bytes, window.tx_bytes + 5 * 28);
            for (socket, expected) in [(&a, vec![0, 4, 1, 3]), (&b, vec![5])] {
                socket.set_nonblocking(true).unwrap();
                let mut buf = [0; 12];
                for seq in expected {
                    let n = socket.recv(&mut buf).unwrap();
                    if seq == 0 {
                        assert_eq!(&buf[..n], &[22, 0]);
                    } else {
                        assert_eq!((n, buf[3]), (12, seq));
                    }
                }
                assert_eq!(socket.recv(&mut buf).unwrap_err().kind(), ErrorKind::WouldBlock);
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn 短提交原序保留_下轮只弹坏地址() {
        let mut s = sfu(6);
        s.tx.batch = Some(Messages::new(32));
        let id = listen(&mut s, &["A"], &[]);
        let sink = UdpSocket::bind("127.0.0.1:0").unwrap();
        let dest = sink.local_addr().unwrap();
        let bad = "127.0.0.1:0".parse().unwrap();
        for (i, target) in [dest, bad, dest, dest].into_iter().enumerate() {
            tx_rtp(&mut s, id, target, 0, i as u16 + 1, Instant::now());
        }
        s.tx.flush(&s.socket, &s.peers, 4, &mut s.stats);
        assert_eq!(s.stats.tx_bytes, 12);
        assert_eq!((s.stats.tx_calls, s.stats.packets_out), (1, 1));
        assert_eq!(s.tx.normal.iter().map(|p| p.data[3]).collect::<Vec<_>>(), [2, 3, 4]);
        s.tx.flush(&s.socket, &s.peers, 2, &mut s.stats);
        assert_eq!(s.stats.tx_bytes, 36);
        assert_eq!((s.stats.tx_calls, s.stats.packets_out), (3, 3));
        assert_eq!(s.stats.tx_wait.iter().sum::<u64>(), 3);
        assert!(!s.tx.waiting());
        sink.set_nonblocking(true).unwrap();
        for seq in [1, 3, 4] {
            let mut buf = [0; 12];
            assert_eq!(sink.recv(&mut buf).unwrap(), 12);
            assert_eq!(buf[3], seq);
        }
    }

    #[test]
    fn 非法_sdp_在分派前被拒() {
        assert!(SdpOffer::from_sdp_string("v=0\r\nbroken").is_err());
        assert!(SdpOffer::from_sdp_string("").is_err());
    }
}
