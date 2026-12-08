//! RallyVox · 音频转发服务(SFU)
//! 只转发 Opus 音频,不解码、不混音。由 Node 控制面以子进程启动,经 stdin/stdout 交换 JSON 行:
//!   Node→SFU:{op:"offer",req,peer,sdp} / {op:"route",peer,slots:[speaker|null…]} / {op:"drop",peer}
//!   SFU→Node:{op:"answer",req,sdp} / {op:"error",req,message} / {op:"state",peer,connected} / {op:"stats",…}
//! 每个收听者固定若干接收槽位,Node 决定槽位里放谁;切换说话者时序号连续、时间戳接上,无需重新协商。
//! 多工作线程:SFU_WORKERS 个线程(默认 CPU 核数,最多 8),各占一个 UDP 端口(SFU_PORT 起连续);
//! 新连接分给连接最少的线程;说话者的包经通道广播给其他线程,各线程只转发给自己负责的收听者。

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, ErrorKind, Write};
use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use str0m::change::SdpOffer;
use str0m::format::Codec;
use str0m::media::{Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{RtpWrite, SeqNo};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

/// 一个接收槽位:固定 SSRC 的发送流,轮流承载不同说话者
struct Slot {
    mid: Mid,
    speaker: Option<String>,
    /// 当前说话者到本槽位的时间戳偏移
    offset: u32,
    /// 偏移对应的说话者(切换后需重新计算)
    offset_for: Option<String>,
    seq: u64,
    last_time: u32,
}

/// 收听者的转发名单
#[derive(Default)]
struct Gate {
    /// 固定转发:指挥、喊话、广播
    pinned: HashSet<String>,
    /// 当前按音量入选的说话者
    active: HashSet<String>,
}

struct Peer {
    rtc: Rtc,
    slots: Vec<Slot>,
    pt: Option<Pt>,
    timeout: Instant,
    connected: bool,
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
}

/// 跨线程媒体通道容量(批):满了就丢新来的,宁丢 20ms 也不积压
const MEDIA_CAP: usize = 512;
/// 跨线程媒体批次的时效:排队超过它的旧包直接丢弃
const MEDIA_TTL: Duration = Duration::from_millis(80);

/// 跨线程转来的一批语音:(入队时刻, 说话者, 包)
type Media = (Instant, String, Vec<Pkt>);

/// 工作线程的邮箱:控制命令走无界通道(永不丢)、语音走有界通道,外加唤醒地址(往该线程端口发 1 字节,打断它的 recv 等待)
#[derive(Clone)]
struct Mailbox {
    ctl: Sender<Value>,
    media: SyncSender<Media>,
    wake: SocketAddr,
    pending: Arc<AtomicBool>,
}

impl Mailbox {
    fn command(&self, cmd: Value, socket: &UdpSocket) {
        let _ = self.ctl.send(cmd);
        self.wake(socket);
    }

    /// 投递语音;对方通道满时返回 false(由发送线程计入 droppedMedia)
    fn media(&self, media: Media, socket: &UdpSocket) -> bool {
        let sent = self.media.try_send(media).is_ok();
        self.wake(socket);
        sent
    }

    fn wake(&self, socket: &UdpSocket) {
        // 同一批消息只唤醒一次
        if !self.pending.swap(true, Ordering::AcqRel) {
            let _ = socket.send_to(&[0], self.wake);
        }
    }
}

struct Sfu {
    index: usize,
    /// 其他工作线程的邮箱(不含自己)
    others: Vec<Mailbox>,
    /// 连接没了(断开 / 接入失败)时告诉主线程:(成员, 本线程序号)
    gone: Sender<(String, usize)>,
    socket: UdpSocket,
    host: SocketAddr,
    peers: HashMap<String, Peer>,
    /// 远端地址 → 成员 id,收到第一个被接受的包后缓存
    addrs: HashMap<SocketAddr, String>,
    /// 说话者 → [(收听者, 槽位序号)]
    listeners: HashMap<String, Vec<(String, usize)>>,
    routes: HashMap<String, (Vec<Option<String>>, Vec<String>)>,
    /// 最响优先(参考 Jitsi / LiveKit 的 loudest-N):每个收听者实际转发的槽位
    gates: HashMap<String, Gate>,
    /// 说话者 → (平滑后的音量 dB,最后收包时间)
    levels: HashMap<String, (f32, Instant)>,
    /// 每个收听者同时转发的最多路数(固定转发者不占名额)
    loudest: usize,
    packets_in: u64,
    packets_out: u64,
    udp_in: u64,
    rtp_raw: u64,
    written: u64,
    /// 丢掉的跨线程语音批次:发往别的线程时对方通道已满,或本线程取出时已过时效
    dropped_media: u64,
}

impl Sfu {
    fn offer(&mut self, req: &Value, peer: &str, sdp: &str) {
        // 仅测试用:延迟答复,用于复现"等待期间已离开语音"的竞态
        if let Some(ms) = std::env::var("SFU_ANSWER_DELAY_MS").ok().and_then(|v| v.parse().ok()) {
            std::thread::sleep(Duration::from_millis(ms));
        }
        // 接入失败:若本线程没有该成员的旧连接,通知主线程扣减负载
        let gone = (!self.peers.contains_key(peer)).then(|| self.gone.clone());
        let index = self.index;
        let reply = |result: Result<String, String>| match result {
            Ok(sdp) => emit(json!({ "op": "answer", "req": req, "sdp": sdp })),
            Err(message) => {
                emit(json!({ "op": "error", "req": req, "message": message }));
                if let Some(gone) = &gone {
                    let _ = gone.send((peer.to_string(), index));
                }
            }
        };
        let offer = match SdpOffer::from_sdp_string(sdp) {
            Ok(offer) => offer,
            Err(e) => return reply(Err(format!("offer: {e:?}"))),
        };
        let now = Instant::now();
        let mut rtc = Rtc::builder()
            .set_ice_lite(true)
            .set_rtp_mode(true)
            .clear_codecs()
            .enable_opus(true, false)
            .build(now);
        rtc.add_local_candidate(Candidate::host(self.host, "udp").expect("host 候选"));
        let answer = match rtc.sdp_api().accept_offer(offer) {
            Ok(answer) => answer,
            Err(e) => return reply(Err(format!("accept: {e:?}"))),
        };
        // 浏览器的 recvonly 段即本服务的接收槽位(按出现顺序)
        let slots = sections(sdp)
            .into_iter()
            .filter(|(_, dir)| dir == "recvonly")
            .map(|(mid, _)| Slot { mid: Mid::from(mid.as_str()), speaker: None, offset: 0, offset_for: None, seq: rand_seq(), last_time: 0 })
            .collect();
        let pt = rtc.codec_config().find(|p| p.spec().codec == Codec::Opus).map(|p| p.pt());
        // 同一成员重新接入:替换旧连接,沿用路由
        self.remove(peer, false);
        self.peers.insert(peer.to_string(), Peer { rtc, slots, pt, timeout: now, connected: false });
        if let Some((slots, pinned)) = self.routes.get(peer).cloned() {
            self.route(peer, slots, pinned);
        }
        reply(Ok(answer.to_sdp_string()));
    }

    fn remove(&mut self, peer: &str, report: bool) {
        if let Some(mut old) = self.peers.remove(peer) {
            old.rtc.disconnect();
            self.addrs.retain(|_, id| id != peer);
            for list in self.listeners.values_mut() {
                list.retain(|(listener, _)| listener != peer);
            }
            self.gates.remove(peer);
            if report {
                emit(json!({ "op": "state", "peer": peer, "connected": false }));
                let _ = self.gone.send((peer.to_string(), self.index));
            }
        }
    }

    fn route(&mut self, peer: &str, slots: Vec<Option<String>>, pinned: Vec<String>) {
        // 主线程只把路由定向投给连接所在的线程;不是本线程的连接(已迁走 / 接入失败)直接忽略,不留路由条目,
        // 重新接入时主线程会在 offer 之后补发缓存的路由
        let Some(p) = self.peers.get_mut(peer) else { return };
        assign_slots(&mut p.slots, &slots);
        for list in self.listeners.values_mut() {
            list.retain(|(listener, _)| listener != peer);
        }
        self.listeners.retain(|_, list| !list.is_empty());
        let gate = self.gates.entry(peer.to_string()).or_default();
        gate.pinned = pinned.iter().cloned().collect();
        gate.active.retain(|speaker| slots.iter().flatten().any(|s| s == speaker));
        for (i, speaker) in slots.iter().enumerate() {
            if let Some(speaker) = speaker {
                self.listeners.entry(speaker.clone()).or_default().push((peer.to_string(), i));
            }
        }
        self.routes.insert(peer.to_string(), (slots, pinned));
    }

    /// 每 100ms 重算各收听者的转发名单:固定转发者之外,取最近仍在发声的最响 N 路;
    /// 已在名单里的加 3dB 余量,避免两人音量接近时来回切换
    fn rank_loudest(&mut self, now: Instant) {
        self.levels.retain(|_, (_, seen)| now.duration_since(*seen) < Duration::from_secs(2));
        for (listener, (slots, _)) in &self.routes {
            let Some(gate) = self.gates.get_mut(listener) else { continue };
            let mut candidates: Vec<(f32, &String)> = slots
                .iter()
                .flatten()
                .filter(|s| !gate.pinned.contains(*s))
                .filter_map(|s| self.levels.get(s).filter(|(_, seen)| now.duration_since(*seen) < Duration::from_millis(300)).map(|(level, _)| (*level + if gate.active.contains(s) { 3.0 } else { 0.0 }, s)))
                .collect();
            candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
            gate.active = candidates.into_iter().take(self.loudest).map(|(_, s)| s.clone()).collect();
        }
    }

    /// 这个包是否转发给该收听者:固定转发者总是放行;名单未满时新开口者立即补入,不等下次重算
    fn admit(&mut self, listener: &str, speaker: &str) -> bool {
        let loudest = self.loudest;
        let gate = self.gates.entry(listener.to_string()).or_default();
        if gate.pinned.contains(speaker) || gate.active.contains(speaker) {
            return true;
        }
        if gate.active.len() < loudest {
            gate.active.insert(speaker.to_string());
            return true;
        }
        false
    }

    /// 取出一个连接的全部输出:发包、记录超时、收集收到的 RTP
    fn drain(&mut self, id: &str, packets: &mut Vec<Pkt>) {
        let Some(peer) = self.peers.get_mut(id) else { return };
        loop {
            if !peer.rtc.is_alive() {
                break;
            }
            match peer.rtc.poll_output() {
                Ok(Output::Transmit(t)) => {
                    let _ = self.socket.send_to(&t.contents, t.destination);
                    self.packets_out += 1;
                }
                Ok(Output::Timeout(t)) => {
                    peer.timeout = t;
                    return;
                }
                Ok(Output::Event(Event::RtpPacket(p))) => packets.push(Pkt { time: p.header.timestamp, marker: p.header.marker, level: p.header.ext_vals.audio_level, payload: p.payload }),
                Ok(Output::Event(Event::Connected)) => {
                    peer.connected = true;
                    emit(json!({ "op": "state", "peer": id, "connected": true }));
                }
                Ok(Output::Event(Event::IceConnectionStateChange(state))) if std::env::var("SFU_DEBUG").is_ok() && state != IceConnectionState::Disconnected => {
                    eprintln!("连接 {id} ICE 状态:{state:?}");
                }
                Ok(Output::Event(Event::IceConnectionStateChange(IceConnectionState::Disconnected))) => {
                    eprintln!("连接 {id} ICE 断开");
                    peer.rtc.disconnect();
                }
                Ok(Output::Event(_)) => {}
                Err(e) => {
                    eprintln!("连接 {id} 出错:{e:?}");
                    peer.rtc.disconnect();
                }
            }
        }
        // 连接已断开
        let id = id.to_string();
        self.remove(&id, true);
    }

    /// 把说话者的包写进所有放了他的槽位;发送时顺带取出的收听者自己的语音包放回队列继续转发
    fn forward(&mut self, speaker: &str, packets: Vec<Pkt>, queue: &mut Vec<(String, Vec<Pkt>)>) {
        let Some(targets) = self.listeners.get(speaker).cloned() else { return };
        let now = Instant::now();
        // 记录说话者音量(浏览器在每个包的 ssrc-audio-level 扩展里给出,0 最响,约 -30 为正常说话)
        note_level(&mut self.levels, speaker, packets.iter().rev().find_map(|p| p.level), now);
        // 真正写了包的收听者(去重):只有它们需要取输出;门控拒绝、未连上、找不到发送流的不白跑 poll_output
        let mut written: Vec<String> = vec![];
        for (listener, index) in &targets {
            if !self.admit(listener, speaker) {
                continue;
            }
            let Some(peer) = self.peers.get_mut(listener) else { continue };
            let (Some(pt), true) = (peer.pt, peer.connected) else { continue };
            let Some(slot) = peer.slots.get_mut(*index) else { continue };
            for packet in &packets {
                // 换人后的首包打 marker,接收端据此重置播放,避免咔哒声
                let (out_time, seq, first) = rewrite(slot, speaker, packet.time);
                let write = RtpWrite::new(pt, SeqNo::from(seq), out_time, now, packet.payload.clone()).marker(packet.marker || first);
                let mut api = peer.rtc.direct_api();
                let Some(stream) = api.stream_tx_by_mid(slot.mid, None) else { continue };
                stream.write_rtp(write);
                self.written += 1;
                // 同一收听者的条目由 route() 连续写入、彼此相邻,比末尾即可去重
                if written.last() != Some(listener) {
                    written.push(listener.clone());
                }
            }
        }
        for listener in written {
            let mut own = vec![];
            self.drain(&listener, &mut own);
            if !own.is_empty() {
                queue.push((listener, own));
            }
        }
    }

    fn input(&mut self, id: &str, input: Input) {
        let Some(peer) = self.peers.get_mut(id) else { return };
        if let Err(e) = peer.rtc.handle_input(input) {
            eprintln!("连接 {id} 输入出错:{e:?}");
            peer.rtc.disconnect();
        }
        let mut packets = vec![];
        self.drain(id, &mut packets);
        self.process(vec![(id.to_string(), packets)]);
    }

    /// 处理本线程连接上收到的语音:广播给其他线程,并转发给本线程的收听者
    fn process(&mut self, mut queue: Vec<(String, Vec<Pkt>)>) {
        while let Some((speaker, packets)) = queue.pop() {
            if packets.is_empty() {
                continue;
            }
            self.packets_in += packets.len() as u64;
            let now = Instant::now();
            for other in &self.others {
                if !other.media((now, speaker.clone(), packets.clone()), &self.socket) {
                    self.dropped_media += 1;
                }
            }
            self.forward(&speaker, packets, &mut queue);
        }
    }

    fn command(&mut self, cmd: Value) {
        let peer = cmd["peer"].as_str().unwrap_or_default().to_string();
        match cmd["op"].as_str() {
            Some("offer") => self.offer(&cmd["req"], &peer, cmd["sdp"].as_str().unwrap_or_default()),
            Some("route") => {
                let slots = cmd["slots"].as_array().map(|list| list.iter().map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
                let pinned = cmd["pinned"].as_array().map(|list| list.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
                self.route(&peer, slots, pinned);
            }
            // 连接迁到别的线程:移除本线程的连接与路由条目(路由由主线程缓存,offer 之后补发给新线程)
            Some("release") | Some("drop") => {
                self.remove(&peer, false);
                self.routes.remove(&peer);
            }
            _ => eprintln!("未知控制消息:{cmd}"),
        }
    }
}

/// 槽位改写:返回 (输出时间戳, 序号, 是否换人后的首包)。换人时新说话者的第一包接在上一包之后 20ms
fn rewrite(slot: &mut Slot, speaker: &str, time: u32) -> (u32, u64, bool) {
    let switched = slot.offset_for.as_deref() != Some(speaker);
    if switched {
        slot.offset = slot.last_time.wrapping_add(960).wrapping_sub(time);
        slot.offset_for = Some(speaker.to_string());
    }
    let out = time.wrapping_add(slot.offset);
    slot.last_time = out;
    slot.seq += 1;
    (out, slot.seq, switched)
}

/// 按路由给槽位分配说话者;空出来的槽位清掉偏移,同一人很久后再回来按换人处理
fn assign_slots(slots: &mut [Slot], speakers: &[Option<String>]) {
    for (i, slot) in slots.iter_mut().enumerate() {
        slot.speaker = speakers.get(i).cloned().flatten();
        if slot.speaker.is_none() {
            slot.offset_for = None;
        }
    }
}

/// 记录说话者音量(ssrc-audio-level,0 最响,约 -30 为正常说话)。
/// 不带该扩展的客户端按 -60dB 兜底,只刷新时间,避免被最响优先排除而失声
fn note_level(levels: &mut HashMap<String, (f32, Instant)>, speaker: &str, level: Option<i8>, now: Instant) {
    match level {
        Some(level) => {
            let entry = levels.entry(speaker.to_string()).or_insert((level as f32, now));
            entry.0 = entry.0 * 0.8 + level as f32 * 0.2;
            entry.1 = now;
        }
        None => levels.entry(speaker.to_string()).or_insert((-60.0, now)).1 = now,
    }
}

/// 主线程的连接分派:每个成员在哪个线程、各线程连接数
#[derive(Default)]
struct Dispatcher {
    owner: HashMap<String, usize>,
    load: Vec<usize>,
}

impl Dispatcher {
    fn new(workers: usize) -> Self {
        Dispatcher { owner: HashMap::new(), load: vec![0; workers] }
    }

    /// 新连接分给连接最少的线程;返回 (目标线程, 原线程)
    fn assign(&mut self, peer: &str) -> (usize, Option<usize>) {
        let old = self.release(peer);
        let target = (0..self.load.len()).min_by_key(|i| self.load[*i]).unwrap();
        self.load[target] += 1;
        self.owner.insert(peer.to_string(), target);
        (target, old)
    }

    fn release(&mut self, peer: &str) -> Option<usize> {
        let old = self.owner.remove(peer)?;
        self.load[old] -= 1;
        Some(old)
    }

    /// 工作线程报告连接没了(断开或接入失败);若成员已迁到别的线程则忽略
    fn gone(&mut self, peer: &str, worker: usize) {
        if self.owner.get(peer) == Some(&worker) {
            self.release(peer);
        }
    }
}

/// 槽位初始序号取随机值(RFC 3550 建议),用时间低位代替随机数,不引入额外依赖
fn rand_seq() -> u64 {
    (Instant::now().elapsed().as_nanos() as u64 ^ std::process::id() as u64) & 0x7fff
}

/// 绑定 UDP 端口并加大收发缓冲区(默认缓冲区在转发线程忙时会溢出丢包)
fn bind_socket(addr: &str) -> UdpSocket {
    use socket2::{Domain, Socket, Type};
    let addr: SocketAddr = addr.parse().expect("SFU_BIND 格式错误");
    let socket = Socket::new(Domain::for_address(addr), Type::DGRAM, None).expect("创建 UDP 套接字失败");
    let _ = socket.set_recv_buffer_size(8 << 20);
    socket.bind(&addr.into()).expect("绑定 UDP 端口失败");
    socket.into()
}

/// RFC 5389 STUN 头:至少 20 字节、首字节 0–3(RFC 7983 按首字节分流时归 STUN)、第 4–7 字节是魔数 0x2112A442
fn is_stun(buf: &[u8]) -> bool {
    buf.len() >= 20 && buf[0] < 4 && buf[4..8] == [0x21, 0x12, 0xA4, 0x42]
}

/// 清空邮箱:控制命令全部先执行,再转发其他线程转来的语音;排队超过 MEDIA_TTL 的旧批次直接丢弃并计数
fn drain_inbox(sfu: &mut Sfu, ctl: &Receiver<Value>, media: &Receiver<Media>) {
    while let Ok(cmd) = ctl.try_recv() {
        sfu.command(cmd);
    }
    while let Ok((at, speaker, packets)) = media.try_recv() {
        if at.elapsed() > MEDIA_TTL {
            sfu.dropped_media += 1;
            continue;
        }
        let mut queue = vec![];
        sfu.forward(&speaker, packets, &mut queue);
        // 发送时顺带取出的本线程收听者自己的语音,照常广播并转发
        sfu.process(queue);
    }
}

/// 工作线程主循环:处理邮箱消息、到期定时器、本线程端口上的 UDP 包
fn run_worker(mut sfu: Sfu, ctl: Receiver<Value>, media: Receiver<Media>, pending: Arc<AtomicBool>) {
    let mut buf = vec![0u8; 2000];
    let mut stats_at = Instant::now();
    let mut ranked_at = Instant::now();
    let mut scanned_at = Instant::now();
    // 读超时只设一次:每轮设置是一次系统调用,线程多时开销可观;str0m 定时器晚 2ms 无碍
    sfu.socket.set_read_timeout(Some(Duration::from_millis(2))).ok();
    loop {
        // 邮箱:先清空控制命令,再处理其他线程转来的语音(标志在清空两条通道之前复位)
        pending.store(false, Ordering::Release);
        drain_inbox(&mut sfu, &ctl, &media);
        // 到期的定时器:每毫秒最多扫描一次
        let now = Instant::now();
        if now.duration_since(scanned_at) >= Duration::from_millis(1) {
            scanned_at = now;
            let due: Vec<String> = sfu.peers.iter().filter(|(_, p)| p.timeout <= now).map(|(id, _)| id.clone()).collect();
            for id in due {
                sfu.input(&id, Input::Timeout(now));
            }
        }
        match sfu.socket.recv_from(&mut buf) {
            // 1 字节的唤醒包:只为打断等待
            Ok((1, _)) => {}
            Ok((n, source)) => {
                sfu.udp_in += 1;
                if n > 12 && buf[0] >> 6 == 2 && buf[1] & 0x7f == 111 {
                    sfu.rtp_raw += 1;
                }
                let known = sfu.addrs.get(&source).cloned();
                // 陌生来源只可能是 ICE 连通性检查(STUN):其余直接丢弃,不转换、也不逐个询问连接
                if known.is_none() && !is_stun(&buf[..n]) {
                    continue;
                }
                let destination = sfu.host;
                let Ok(contents) = buf[..n].try_into() else { continue };
                let input = Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination, contents });
                let id = known.or_else(|| sfu.peers.iter().find(|(_, p)| p.rtc.accepts(&input)).map(|(id, _)| id.clone()));
                if std::env::var("SFU_DEBUG").is_ok() {
                    eprintln!("线程 {} 收到 {n} 字节 来自 {source},归属 {id:?}", sfu.index);
                }
                if let Some(id) = id {
                    sfu.addrs.insert(source, id.clone());
                    sfu.input(&id, input);
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            // Windows 上对端端口关闭会返回 ConnectionReset,忽略
            Err(e) if e.kind() == ErrorKind::ConnectionReset => {}
            Err(e) => eprintln!("UDP 读取失败:{e} {:?}", e.kind()),
        }
        if ranked_at.elapsed() >= Duration::from_millis(100) {
            ranked_at = Instant::now();
            sfu.rank_loudest(ranked_at);
        }
        if stats_at.elapsed() >= Duration::from_secs(5) {
            let seconds = stats_at.elapsed().as_secs_f64();
            emit(json!({ "op": "stats", "worker": sfu.index, "peers": sfu.peers.len(), "inPps": (sfu.packets_in as f64 / seconds).round(), "outPps": (sfu.packets_out as f64 / seconds).round(), "udpIn": (sfu.udp_in as f64 / seconds).round(), "rtpRaw": (sfu.rtp_raw as f64 / seconds).round(), "written": (sfu.written as f64 / seconds).round(), "droppedMedia": sfu.dropped_media }));
            sfu.dropped_media = 0;
            sfu.written = 0;
            sfu.rtp_raw = 0;
            sfu.udp_in = 0;
            sfu.packets_in = 0;
            sfu.packets_out = 0;
            stats_at = Instant::now();
        }
    }
}

fn main() {
    str0m::crypto::from_feature_flags().install_process_default();
    let port: u16 = std::env::var("SFU_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(3479);
    let bind = std::env::var("SFU_BIND").unwrap_or_else(|_| "0.0.0.0".into());
    let public = std::env::var("SFU_PUBLIC_IP").unwrap_or_else(|_| "127.0.0.1".into());
    let loudest = std::env::var("SFU_LOUDEST").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let workers: usize = std::env::var("SFU_WORKERS").ok().and_then(|v| v.parse().ok()).unwrap_or(cores.min(8)).max(1);

    // 先绑定全部端口、建好邮箱,再启动线程
    let sockets: Vec<UdpSocket> = (0..workers).map(|i| bind_socket(&format!("{bind}:{}", port + i as u16))).collect();
    let mut inboxes = vec![];
    let mut mailboxes = vec![];
    for socket in &sockets {
        let (ctl, ctl_rx) = mpsc::channel();
        let (media, media_rx) = mpsc::sync_channel(MEDIA_CAP);
        let mut wake = socket.local_addr().unwrap();
        if wake.ip().is_unspecified() {
            wake.set_ip("127.0.0.1".parse().unwrap());
        }
        let pending = Arc::new(AtomicBool::new(false));
        mailboxes.push(Mailbox { ctl, media, wake, pending: pending.clone() });
        inboxes.push((ctl_rx, media_rx, pending));
    }
    // 主线程发命令用的套接字(只用来发唤醒包),与工作线程端口同一地址族
    let family = if bind.contains(':') { "[::]:0" } else { "0.0.0.0:0" };
    let control = UdpSocket::bind(family).expect("绑定控制套接字");
    let (gone_tx, gone_rx) = mpsc::channel::<(String, usize)>();
    for (index, (socket, (ctl, media, pending))) in sockets.into_iter().zip(inboxes).enumerate() {
        let host: SocketAddr = format!("{public}:{}", port + index as u16).parse().expect("SFU_PUBLIC_IP 格式错误");
        let others = mailboxes.iter().enumerate().filter(|(i, _)| *i != index).map(|(_, m)| m.clone()).collect();
        let sfu = Sfu {
            index,
            others,
            gone: gone_tx.clone(),
            socket,
            host,
            peers: HashMap::new(),
            addrs: HashMap::new(),
            listeners: HashMap::new(),
            routes: HashMap::new(),
            gates: HashMap::new(),
            levels: HashMap::new(),
            loudest,
            packets_in: 0,
            packets_out: 0,
            udp_in: 0,
            rtp_raw: 0,
            written: 0,
            dropped_media: 0,
        };
        std::thread::spawn(move || run_worker(sfu, ctl, media, pending));
    }
    emit(json!({ "op": "ready", "port": port, "workers": workers }));

    // 主线程:读 Node 的命令并分派。offer 给连接最少的线程(原连接在别的线程则先释放);
    // route 只投给该连接所在的线程(还没有连接时只缓存),drop 发给全部线程
    let mut dispatcher = Dispatcher::new(workers);
    // 每个成员最新的 route 原始命令:offer 之后补发给目标线程,迁线程与重新接入不丢路由
    let mut routes: HashMap<String, Value> = HashMap::new();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let cmd: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(e) => {
                eprintln!("控制消息格式错误:{e}");
                continue;
            }
        };
        while let Ok((peer, worker)) = gone_rx.try_recv() {
            dispatcher.gone(&peer, worker);
        }
        // 调试:打印 Node 发来的每条命令(测试据此检查路由与固定转发)
        if std::env::var("SFU_DEBUG").is_ok() && cmd["op"] != "offer" {
            eprintln!("控制 {cmd}");
        }
        let peer = cmd["peer"].as_str().unwrap_or_default().to_string();
        match cmd["op"].as_str() {
            Some("offer") => {
                // 先校验 SDP:非法 SDP 不得拆掉该成员正在进行的通话
                if let Err(e) = SdpOffer::from_sdp_string(cmd["sdp"].as_str().unwrap_or_default()) {
                    emit(json!({ "op": "error", "req": cmd["req"], "message": format!("offer: {e:?}") }));
                    continue;
                }
                let (target, old) = dispatcher.assign(&peer);
                if let Some(old) = old.filter(|old| *old != target) {
                    mailboxes[old].command(json!({ "op": "release", "peer": peer }), &control);
                }
                mailboxes[target].command(cmd, &control);
                // 同一个先进先出的控制通道:缓存的路由一定在 offer 之后执行
                if let Some(cached) = routes.get(&peer) {
                    mailboxes[target].command(cached.clone(), &control);
                }
            }
            Some("route") => {
                if let Some(owner) = dispatcher.owner.get(&peer) {
                    mailboxes[*owner].command(cmd.clone(), &control);
                }
                routes.insert(peer, cmd);
            }
            Some("drop") => {
                dispatcher.release(&peer);
                routes.remove(&peer);
                for mailbox in &mailboxes {
                    mailbox.command(cmd.clone(), &control);
                }
            }
            _ => {
                for mailbox in &mailboxes {
                    mailbox.command(cmd.clone(), &control);
                }
            }
        }
    }
    // Node 退出:本服务随之退出
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(seq: u64) -> Slot {
        Slot { mid: Mid::from("1"), speaker: None, offset: 0, offset_for: None, seq, last_time: 0 }
    }

    fn sfu(loudest: usize) -> Sfu {
        let (gone, _) = mpsc::channel();
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let host = socket.local_addr().unwrap();
        Sfu {
            index: 0,
            others: vec![],
            gone,
            socket,
            host,
            peers: HashMap::new(),
            addrs: HashMap::new(),
            listeners: HashMap::new(),
            routes: HashMap::new(),
            gates: HashMap::new(),
            levels: HashMap::new(),
            loudest,
            packets_in: 0,
            packets_out: 0,
            udp_in: 0,
            rtp_raw: 0,
            written: 0,
            dropped_media: 0,
        }
    }

    /// 收听者 L 的槽位里放 speakers,pinned 固定转发
    fn listen(sfu: &mut Sfu, speakers: &[&str], pinned: &[&str]) {
        let slots = speakers.iter().map(|s| Some(s.to_string())).collect();
        sfu.routes.insert("L".into(), (slots, pinned.iter().map(|s| s.to_string()).collect()));
        let gate = sfu.gates.entry("L".into()).or_default();
        gate.pinned = pinned.iter().map(|s| s.to_string()).collect();
    }

    fn active(sfu: &Sfu) -> Vec<String> {
        let mut list: Vec<String> = sfu.gates["L"].active.iter().cloned().collect();
        list.sort();
        list
    }

    #[test]
    fn 换人时时间戳接续序号连续首包打标记() {
        let mut s = slot(100);
        assert_eq!(rewrite(&mut s, "A", 5000), (960, 101, true));
        assert_eq!(rewrite(&mut s, "A", 5960), (1920, 102, false));
        // 换成 B:B 的时间戳与 A 无关,输出仍接在上一包之后 20ms
        assert_eq!(rewrite(&mut s, "B", 777), (2880, 103, true));
        assert_eq!(rewrite(&mut s, "B", 1737), (3840, 104, false));
        // A 回来:按换人处理
        assert_eq!(rewrite(&mut s, "A", 9000).2, true);
    }

    #[test]
    fn 空槽清掉偏移_同一人回来按换人处理() {
        let mut slots = vec![slot(0), slot(0)];
        rewrite(&mut slots[0], "A", 100);
        rewrite(&mut slots[1], "B", 100);
        assign_slots(&mut slots, &[None, Some("B".into())]);
        assert_eq!(slots[0].offset_for, None);
        assert_eq!(slots[0].speaker, None);
        assert_eq!(slots[1].offset_for.as_deref(), Some("B"));
        assign_slots(&mut slots, &[Some("A".into()), Some("B".into())]);
        assert!(rewrite(&mut slots[0], "A", 50_000_000).2, "隔很久回来应视为换人");
    }

    #[test]
    fn 最响优先_固定转发不占名额_三分贝迟滞() {
        let mut s = sfu(2);
        let now = Instant::now();
        listen(&mut s, &["A", "B", "C", "P"], &["P"]);
        for (who, level) in [("A", -20.0), ("B", -30.0), ("C", -40.0), ("P", -70.0)] {
            s.levels.insert(who.into(), (level, now));
        }
        s.rank_loudest(now);
        assert_eq!(active(&s), ["A", "B"], "取最响 2 路,P 固定转发不参与");
        assert!(s.admit("L", "P"), "固定转发者总是放行");
        assert!(!s.admit("L", "C"), "名额已满时其他人不放行");
        // C 比 B 只响 2dB:B 有 3dB 余量,不切换
        s.levels.insert("C".into(), (-28.0, now));
        s.rank_loudest(now);
        assert_eq!(active(&s), ["A", "B"]);
        // C 比 B 响 5dB:切换
        s.levels.insert("C".into(), (-25.0, now));
        s.rank_loudest(now);
        assert_eq!(active(&s), ["A", "C"]);
    }

    #[test]
    fn 不带音量扩展的说话者不会被饿死() {
        let mut s = sfu(6);
        let now = Instant::now();
        listen(&mut s, &["A", "D"], &[]);
        note_level(&mut s.levels, "A", Some(-20), now);
        note_level(&mut s.levels, "D", None, now);
        assert_eq!(s.levels["D"].0, -60.0);
        s.rank_loudest(now);
        assert_eq!(active(&s), ["A", "D"], "名额未满时无音量扩展者照样转发");
        // 持续收包只刷新时间,不改兜底音量
        note_level(&mut s.levels, "D", None, now + Duration::from_millis(250));
        s.rank_loudest(now + Duration::from_millis(250));
        assert!(active(&s).contains(&"D".to_string()));
    }

    #[test]
    fn 负载计数_迁移与断开() {
        let mut d = Dispatcher::new(2);
        assert_eq!(d.assign("a"), (0, None));
        assert_eq!(d.assign("b"), (1, None));
        // a 重新接入:先释放原线程再分配
        assert_eq!(d.assign("a"), (0, Some(0)));
        assert_eq!(d.load, [1, 1]);
        // 线程 1 报告 a 没了:a 已不在线程 1,忽略
        d.gone("a", 1);
        assert_eq!(d.load, [1, 1]);
        d.gone("b", 1);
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
        let peer_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let (ctl, ctl_rx) = mpsc::channel();
        let (media, media_rx) = mpsc::sync_channel(1);
        s.others.push(Mailbox { ctl, media, wake: peer_socket.local_addr().unwrap(), pending: Arc::new(AtomicBool::new(false)) });
        let pkt = Pkt { time: 0, marker: false, level: Some(-20), payload: Arc::from(vec![0u8; 4]) };
        s.process(vec![("A".into(), vec![pkt.clone()])]);
        s.process(vec![("A".into(), vec![pkt])]);
        assert_eq!(s.dropped_media, 1, "第二批在对方通道已满时丢弃,不阻塞本线程");
        s.others[0].command(json!({ "op": "drop", "peer": "X" }), &s.socket);
        assert!(ctl_rx.try_recv().is_ok(), "控制通道无界,不受语音通道满的影响");
        assert!(media_rx.try_recv().is_ok());
    }

    #[test]
    fn 过期语音批次丢弃计数_控制命令先执行() {
        let mut s = sfu(6);
        listen(&mut s, &["A"], &[]);
        let (ctl_tx, ctl) = mpsc::channel();
        let (media_tx, media) = mpsc::sync_channel(4);
        let stale = Instant::now().checked_sub(Duration::from_millis(200)).unwrap();
        media_tx.try_send((stale, "A".into(), vec![])).unwrap();
        media_tx.try_send((Instant::now(), "A".into(), vec![])).unwrap();
        ctl_tx.send(json!({ "op": "drop", "peer": "L" })).unwrap();
        drain_inbox(&mut s, &ctl, &media);
        assert_eq!(s.dropped_media, 1, "排队 200ms 的旧批次被丢弃,新批次照常处理");
        assert!(!s.routes.contains_key("L"), "控制命令已执行");
        assert!(media.try_recv().is_err(), "两条通道都已清空");
    }

    #[test]
    fn 非本线程连接的路由被忽略_迁走时清掉路由() {
        let mut s = sfu(6);
        s.route("X", vec![Some("A".into())], vec!["A".into()]);
        assert!(s.routes.is_empty() && s.listeners.is_empty() && s.gates.is_empty(), "本线程没有 X 的连接:不留任何路由状态");
        listen(&mut s, &["A"], &[]);
        s.command(json!({ "op": "release", "peer": "L" }));
        assert!(!s.routes.contains_key("L"), "连接迁走时顺手删掉路由条目");
    }

    #[test]
    fn 非法_sdp_在分派前被拒() {
        assert!(SdpOffer::from_sdp_string("v=0\r\nbroken").is_err());
        assert!(SdpOffer::from_sdp_string("").is_err());
    }
}
