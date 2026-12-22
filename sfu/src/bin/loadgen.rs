//! 转发服务合成压测客户端(只用于开发压测,不随发行)
//! 启动 rallyvox-sfu 子进程,创建 N 个 str0m 客户端走 127.0.0.1 直连,按阶段让不同人数同时说话,
//! 统计听众收包率、经转发的单程时延,以及转发服务进程的 CPU / 内存。
//! 用法:loadgen <sfu 程序路径> <人数> [阶段说话人数,逗号分隔,默认 1,2,10,21]
//! Defaults: LOAD_THREADS=8, SFU_SLOTS=16, SFU_LOUDEST=4, PHASE_SECS=10.

use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::net::{SocketAddr, UdpSocket};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, MediaKind, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{ExtensionValues, RtpWrite, SeqNo};
use str0m::{Candidate, Event, Input, Output, Rtc};

struct Client {
    index: usize,
    rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    pending: Option<SdpPendingOffer>,
    send_mid: Mid,
    pt: Option<Pt>,
    connected: bool,
    timeout: Instant,
    seq: u64,
    next_send: Instant,
}

/// 所有线程共享:当前说话人数、每个客户端收包数、时延样本
struct Shared {
    epoch: Instant,
    speaking: AtomicUsize,
    received: Vec<AtomicU64>,
    /// 每个客户端本阶段收到过哪些说话者(按编号置位,编号 < 64)
    heard: Vec<AtomicU64>,
    connected: AtomicUsize,
    udp: AtomicU64,
    errors: AtomicU64,
    rtp: AtomicU64,
    delays: Mutex<Vec<u32>>,
}

fn env(name: &str, default: usize) -> usize {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn new_client(index: usize, slots: usize) -> (Client, String) {
    let socket = {
        use socket2::{Domain, Socket, Type};
        let s = Socket::new(Domain::IPV4, Type::DGRAM, None).unwrap();
        let _ = s.set_recv_buffer_size(1 << 20);
        s.bind(&"127.0.0.1:0".parse::<SocketAddr>().unwrap().into()).expect("绑定客户端端口");
        UdpSocket::from(s)
    };
    socket.set_nonblocking(true).unwrap();
    let local = socket.local_addr().unwrap();
    let now = Instant::now();
    let mut rtc = Rtc::builder().set_rtp_mode(true).clear_codecs().enable_opus(true, false).build(now);
    rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
    let mut change = rtc.sdp_api();
    let send_mid = change.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
    for _ in 0..slots {
        change.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
    }
    let (offer, pending) = change.apply().expect("生成 offer");
    let pt = rtc.codec_config().find(|p| p.spec().codec == Codec::Opus).map(|p| p.pt());
    let client = Client { index, rtc, socket, local, pending: Some(pending), send_mid, pt, connected: false, timeout: now, seq: 1, next_send: now };
    (client, offer.to_sdp_string())
}

/// 说话者 i 的音量:编号越小越响,相邻相差 4dB(大于转发服务 3dB 的防抖余量),便于核对"最响优先"选中的是谁
fn level_of(index: usize) -> i8 {
    -((10 + 4 * index).min(127) as i8)
}

/// 取出一个客户端的全部输出:发包、记录超时、统计收到的 RTP
fn poll(c: &mut Client, shared: &Shared) {
    loop {
        match c.rtc.poll_output() {
            Ok(Output::Transmit(t)) => {
                let _ = c.socket.send_to(&t.contents, t.destination);
            }
            Ok(Output::Timeout(t)) => {
                c.timeout = t;
                break;
            }
            Ok(Output::Event(Event::Connected)) => {
                c.connected = true;
                shared.connected.fetch_add(1, Ordering::Relaxed);
            }
            Ok(Output::Event(Event::RtpPacket(p))) => {
                shared.received[c.index].fetch_add(1, Ordering::Relaxed);
                if p.payload.len() >= 10 {
                    let sender = u16::from_be_bytes([p.payload[8], p.payload[9]]) as u64;
                    if sender < 64 {
                        shared.heard[c.index].fetch_or(1 << sender, Ordering::Relaxed);
                    }
                }
                shared.rtp.fetch_add(1, Ordering::Relaxed);
                if p.payload.len() >= 8 && c.index % 10 == 9 {
                    let sent = u64::from_be_bytes(p.payload[..8].try_into().unwrap());
                    let delay = Instant::now().duration_since(shared.epoch).as_micros() as u64 - sent;
                    shared.delays.lock().unwrap().push(delay as u32);
                }
            }
            Ok(Output::Event(_)) => {}
            Err(_) => break,
        }
    }
}

fn run_clients(mut clients: Vec<Client>, shared: Arc<Shared>) {
    let mut buf = vec![0u8; 2000];
    loop {
        // Windows 的 sleep 最小约 15ms,有活时不休眠
        let mut worked = false;
        let now = Instant::now();
        let speaking = shared.speaking.load(Ordering::Relaxed);
        for c in clients.iter_mut() {
            // 收包
            loop {
                match c.socket.recv_from(&mut buf) {
                    Ok((n, source)) => {
                        worked = true;
                        shared.udp.fetch_add(1, Ordering::Relaxed);
                        let Ok(contents) = buf[..n].try_into() else { continue };
                        let input = Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: c.local, contents });
                        if let Err(e) = c.rtc.handle_input(input) {
                            if shared.errors.fetch_add(1, Ordering::Relaxed) < 3 {
                                eprintln!("客户端输入出错:{e:?}");
                            }
                        }
                        poll(c, &shared);
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            if c.timeout <= now {
                let _ = c.rtc.handle_input(Input::Timeout(now));
            }
            // 说话者每 20ms 发一个 Opus 大小的包,载荷前 8 字节为发送时刻(微秒)
            let is_speaker = c.index >= 1 && c.index <= speaking || (speaking >= 21 && c.index == 0);
            if c.connected && is_speaker && c.next_send <= now {
                c.next_send = now + Duration::from_millis(20);
                c.seq += 1;
                let mut payload = vec![0u8; 80];
                let micros = now.duration_since(shared.epoch).as_micros() as u64;
                payload[..8].copy_from_slice(&micros.to_be_bytes());
                // 第 9、10 字节:发送者编号,听众据此核对收到的是谁
                payload[8..10].copy_from_slice(&(c.index as u16).to_be_bytes());
                let ext = ExtensionValues { audio_level: Some(level_of(c.index)), voice_activity: Some(true), ..Default::default() };
                if let (Some(pt), Some(stream)) = (c.pt, c.rtc.direct_api().stream_tx_by_mid(c.send_mid, None)) {
                    stream.write_rtp(RtpWrite::new(pt, SeqNo::from(c.seq), (c.seq * 960) as u32, now, payload).ext_vals(ext));
                }
            }
            poll(c, &shared);
        }
        if !worked {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

/// 转发服务进程累计 CPU 秒数与内存(MB),用 PowerShell 读取
fn usage(pid: u32) -> (f64, f64) {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-Command", &format!("$p = Get-Process -Id {pid}; \"$($p.CPU) $($p.WorkingSet64)\"")])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let mut parts = out.split_whitespace().map(|v| v.parse::<f64>().unwrap_or(0.0));
    (parts.next().unwrap_or(0.0), parts.next().unwrap_or(0.0) / 1048576.0)
}

fn main() {
    str0m::crypto::from_feature_flags().install_process_default();
    let args: Vec<String> = std::env::args().collect();
    // 测试辅助:打印一份合法的 offer SDP(1 路发送 + 2 路接收)后退出
    if args.get(1).map(String::as_str) == Some("--print-offer") {
        println!("{}", new_client(0, 2).1);
        return;
    }
    let sfu_path = args.get(1).expect("缺少 sfu 程序路径");
    let count: usize = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(30);
    let phases: Vec<usize> = args.get(3).map(|v| v.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or(vec![1, 2, 10, 21]);
    let slots = env("SFU_SLOTS", 16);
    let threads = env("LOAD_THREADS", 8).max(1);
    let phase_secs = env("PHASE_SECS", 10) as u64;

    let mut sfu = Command::new(sfu_path)
        .env("SFU_PORT", "17490")
        .env("SFU_BIND", "127.0.0.1")
        .env("SFU_PUBLIC_IP", "127.0.0.1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("启动转发服务");
    let pid = sfu.id();
    let mut stdin = sfu.stdin.take().unwrap();
    let (answers, answer_rx) = mpsc::channel::<Value>();
    let stdout = sfu.stdout.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if v["op"] == "stats" && std::env::var("LOAD_DEBUG").is_ok() {
                    eprintln!("  转发统计 {v}");
                }
                if v["op"] == "answer" || v["op"] == "error" {
                    let _ = answers.send(v);
                }
            }
        }
    });
    let mut send = |v: Value| {
        writeln!(stdin, "{v}").unwrap();
        stdin.flush().unwrap();
    };

    // 建立全部客户端
    let ids: Vec<String> = (0..count).map(|i| format!("c{i}")).collect();
    let mut clients = vec![];
    for i in 0..count {
        let (mut client, offer) = new_client(i, slots);
        send(json!({ "op": "offer", "req": i, "peer": ids[i], "sdp": offer }));
        let answer = answer_rx.recv_timeout(Duration::from_secs(5)).expect("转发服务无答复");
        assert_eq!(answer["op"], "answer", "{answer}");
        let answer = SdpAnswer::from_sdp_string(answer["sdp"].as_str().unwrap()).unwrap();
        client.rtc.sdp_api().accept_answer(client.pending.take().unwrap(), answer).expect("接受答复");
        clients.push(client);
    }
    let shared = Arc::new(Shared {
        epoch: Instant::now(),
        speaking: AtomicUsize::new(0),
        received: (0..count).map(|_| AtomicU64::new(0)).collect(),
        heard: (0..count).map(|_| AtomicU64::new(0)).collect(),
        connected: AtomicUsize::new(0),
        udp: AtomicU64::new(0),
        errors: AtomicU64::new(0),
        rtp: AtomicU64::new(0),
        delays: Mutex::new(vec![]),
    });
    let mut groups: Vec<Vec<Client>> = (0..threads).map(|_| vec![]).collect();
    for (i, c) in clients.into_iter().enumerate() {
        groups[i % threads].push(c);
    }
    for group in groups {
        let shared = shared.clone();
        std::thread::spawn(move || run_clients(group, shared));
    }
    let started = Instant::now();
    while shared.connected.load(Ordering::Relaxed) < count {
        assert!(started.elapsed() < Duration::from_secs(60), "60 秒内只连通 {}", shared.connected.load(Ordering::Relaxed));
        std::thread::sleep(Duration::from_millis(100));
    }
    println!("{count} 个合成客户端全部连通,用时 {:.1} 秒", started.elapsed().as_secs_f64());

    let loudest = env("SFU_LOUDEST", 4);
    let mut failures = 0;
    for &speaking in std::iter::once(&0).chain(phases.iter()) {
        // 路由:全员同频道;说话者按开口顺序进槽位(会长 c0 在 21 人阶段最后开口,固定转发)
        let mut order: Vec<usize> = (1..=speaking.min(count - 1)).collect();
        // 服务端按优先级排序:会长(固定转发)排在最前
        if speaking >= 21 {
            order.insert(0, 0);
        }
        for (i, id) in ids.iter().enumerate() {
            let mut list: Vec<Value> = order.iter().filter(|&&s| s != i).take(slots).map(|&s| json!(ids[s])).collect();
            list.resize(slots, Value::Null);
            let pinned: Vec<&String> = if order.contains(&0) && i != 0 { vec![&ids[0]] } else { vec![] };
            send(json!({ "op": "route", "peer": id, "slots": list, "pinned": pinned }));
        }
        shared.speaking.store(speaking, Ordering::Relaxed);
        std::thread::sleep(Duration::from_secs(2));
        let before: Vec<u64> = shared.received.iter().map(|v| v.load(Ordering::Relaxed)).collect();
        shared.delays.lock().unwrap().clear();
        for heard in &shared.heard {
            heard.store(0, Ordering::Relaxed);
        }
        let udp0 = shared.udp.load(Ordering::Relaxed);
        let rtp0 = shared.rtp.load(Ordering::Relaxed);
        let (cpu0, _) = usage(pid);
        let t0 = Instant::now();
        std::thread::sleep(Duration::from_secs(phase_secs));
        let secs = t0.elapsed().as_secs_f64();
        let (cpu1, mem) = usage(pid);
        if std::env::var("LOAD_DEBUG").is_ok() {
            eprintln!("  客户端合计:UDP {:.0} 包/秒,RTP {:.0} 包/秒", (shared.udp.load(Ordering::Relaxed) - udp0) as f64 / secs, (shared.rtp.load(Ordering::Relaxed) - rtp0) as f64 / secs);
        }
        // 听众:从不说话的客户端(序号大于 21)
        let rates: Vec<f64> = shared.received.iter().enumerate().filter(|(i, _)| *i > 21).map(|(i, v)| (v.load(Ordering::Relaxed) - before[i]) as f64 / secs).collect();
        let min = rates.iter().cloned().fold(f64::MAX, f64::min);
        let avg = rates.iter().sum::<f64>() / rates.len().max(1) as f64;
        let mut delays = shared.delays.lock().unwrap().clone();
        delays.sort_unstable();
        let pick = |q: f64| delays.get(((delays.len() as f64 - 1.0) * q) as usize).map(|v| *v as f64 / 1000.0).unwrap_or(0.0);
        let unpinned = order.iter().filter(|&&s| s != 0).count().min(slots);
        let expected = unpinned.min(loudest) + usize::from(order.contains(&0));
        println!(
            "{speaking:>3} 人说话:转发 CPU {:5.1}%(单核),内存 {:5.1}MB;听众收包 最少 {:5.1} 平均 {:5.1} 包/秒(期望 {});时延 p50 {:.1}ms p99 {:.1}ms",
            100.0 * (cpu1 - cpu0) / secs, mem, min, avg, expected * 50, pick(0.5), pick(0.99)
        );
        // 核对听众收到的说话者:会长(固定转发)+ 音量最响的 N 位(编号越小越响,即 c1..cN)
        let mut want = 0u64;
        for &s in order.iter().filter(|&&s| s != 0).take(slots).take(loudest) {
            want |= 1 << s;
        }
        if order.contains(&0) {
            want |= 1;
        }
        let wrong = shared.heard.iter().enumerate().filter(|(i, _)| *i > 21).filter(|(_, h)| h.load(Ordering::Relaxed) != want).count();
        if wrong > 0 {
            failures += 1;
            println!("      ✗ {wrong} 位听众收到的说话者与期望不符(期望编号掩码 {want:#x})");
        } else if speaking > 0 {
            let top = loudest.min(order.iter().filter(|&&s| s != 0).count());
            let pinned = if order.contains(&0) { "会长固定转发 + " } else { "" };
            println!("      ✓ 每位听众收到的正是期望的说话者({pinned}最响 {top} 位)");
        }
    }
    let _ = sfu.kill();
    if failures > 0 {
        std::process::exit(1);
    }
}
