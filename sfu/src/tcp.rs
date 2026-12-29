//! Passive ICE-TCP. Each worker owns its listener and all accepted streams.
use super::{PeerId, Sfu};
use std::collections::{HashMap, VecDeque};
use std::io::{self, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};
use str0m::net::{Protocol, Receive, TcpType};
use str0m::{Candidate, Input};

const MAX_FRAME: usize = 8192;
const SEND_BUFFER: usize = 32 * 1024;
const MAX_PENDING: usize = 24 * 1024;
const MAX_UNBOUND_PER_IP: usize = 16;
const MAX_PER_PEER: usize = 4;
const MAX_CONNECTIONS: usize = 512;
const BIND_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const TCP_SLICE: Duration = Duration::from_millis(1);

// Read only up to the next boundary. Coalesced frames stay in the socket for
// subsequent reads, so a busy sender cannot force an unbounded allocation.
#[derive(Default)]
struct Decoder {
    header: [u8; 2],
    payload: Vec<u8>,
    filled: usize,
}

impl Decoder {
    fn read(&mut self, stream: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
        // At most one read for the header and one for the body per visit.
        for _ in 0..2 {
            let buf = if self.filled < 2 {
                &mut self.header[self.filled..]
            } else {
                &mut self.payload[self.filled - 2..]
            };
            match stream.read(buf) {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Ok(n) => self.filled += n,
                Err(e) if retry(&e) => return Ok(None),
                Err(e) => return Err(e),
            }
            if self.filled == 2 {
                let len = u16::from_be_bytes(self.header) as usize;
                if !(1..=MAX_FRAME).contains(&len) {
                    return Err(ErrorKind::InvalidData.into());
                }
                self.payload.resize(len, 0);
            } else if self.filled == self.payload.len() + 2 {
                self.filled = 0;
                return Ok(Some(std::mem::take(&mut self.payload)));
            } else {
                break;
            }
        }
        Ok(None)
    }
}

fn retry(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
}

#[derive(Default)]
struct Outbox(VecDeque<u8>);

impl Outbox {
    fn push(&mut self, data: &[u8]) -> bool {
        if data.is_empty() || data.len() > MAX_FRAME || self.0.len() + 2 + data.len() > MAX_PENDING
        {
            return false;
        }
        self.0.extend((data.len() as u16).to_be_bytes());
        self.0.extend(data);
        true
    }

    fn flush(&mut self, stream: &mut impl Write) -> io::Result<usize> {
        if self.0.is_empty() {
            return Ok(0);
        }
        match stream.write(self.0.as_slices().0) {
            Ok(0) => Err(ErrorKind::WriteZero.into()),
            Ok(n) => {
                self.0.drain(..n);
                Ok(n)
            }
            Err(e) if retry(&e) => Ok(0),
            Err(e) => Err(e),
        }
    }
}

struct Connection {
    stream: TcpStream,
    owner: Option<PeerId>,
    order: u64,
    deadline: Instant,
    decoder: Decoder,
    out: Outbox,
}

#[derive(Default)]
pub(super) struct Transport {
    listener: Option<TcpListener>,
    connections: HashMap<SocketAddr, Connection>,
    rotation: VecDeque<SocketAddr>,
    next_order: u64,
}

impl Transport {
    pub(super) fn bind(addr: SocketAddr) -> io::Result<Self> {
        let listener = TcpListener::bind(addr)?;
        listener.set_nonblocking(true)?;
        Ok(Self {
            listener: Some(listener),
            ..Self::default()
        })
    }

    pub(super) fn advertise(&self, rtc: &mut str0m::Rtc, host: SocketAddr) {
        if self.listener.is_some() {
            match Candidate::builder()
                .tcp()
                .host(host)
                .tcptype(TcpType::Passive)
                .build()
            {
                Ok(candidate) => {
                    rtc.add_local_candidate(candidate);
                }
                Err(e) => eprintln!("ICE-TCP candidate for {host} failed: {e:?}"),
            }
        }
    }

    fn accept(&mut self, now: Instant, limit: usize) {
        for _ in 0..8 {
            let Some(listener) = &self.listener else {
                break;
            };
            let Ok((stream, addr)) = listener.accept() else {
                break;
            };
            if self.connections.contains_key(&addr)
                || stream.set_nonblocking(true).is_err()
                || stream.set_nodelay(true).is_err()
                || socket2::SockRef::from(&stream)
                    .set_send_buffer_size(SEND_BUFFER)
                    .is_err()
            {
                continue;
            }
            // Rotate within a saturated IP first, never at another IP's expense.
            let pending = self.connections.iter().filter(|(_, c)| c.owner.is_none());
            let same_ip = pending.clone().filter(|(a, _)| a.ip() == addr.ip());
            if same_ip.clone().count() >= MAX_UNBOUND_PER_IP {
                if let Some((&old, _)) = same_ip.min_by_key(|(_, c)| c.order) {
                    self.close(old);
                }
            } else if self.connections.len() >= limit {
                let Some((&old, _)) = pending.min_by_key(|(_, c)| c.order) else {
                    continue;
                };
                self.close(old);
            }
            self.next_order += 1;
            self.connections.insert(
                addr,
                Connection {
                    stream,
                    owner: None,
                    order: self.next_order,
                    deadline: now + BIND_TIMEOUT,
                    decoder: Decoder::default(),
                    out: Outbox::default(),
                },
            );
            self.rotation.push_back(addr);
        }
    }

    fn close(&mut self, addr: SocketAddr) {
        self.connections.remove(&addr);
        self.rotation.retain(|a| *a != addr);
    }

    fn authenticate(&mut self, addr: SocketAddr, id: PeerId) {
        let owned = self.connections.iter().filter(|(_, c)| c.owner == Some(id));
        if owned.clone().count() >= MAX_PER_PEER {
            if let Some((&old, _)) = owned.min_by_key(|(_, c)| c.order) {
                self.close(old);
            }
        }
        if let Some(c) = self.connections.get_mut(&addr) {
            c.owner = Some(id);
        }
    }

    pub(super) fn remove(&mut self, id: PeerId) {
        self.connections.retain(|_, c| c.owner != Some(id));
        self.rotation
            .retain(|addr| self.connections.contains_key(addr));
    }

    pub(super) fn send(&mut self, id: PeerId, addr: SocketAddr, bytes: &[u8]) {
        if let Some(c) = self.connections.get_mut(&addr) {
            if c.owner == Some(id) && !c.out.push(bytes) {
                // Never drop a fragment from the middle of a framed stream.
                self.close(addr);
            }
        }
    }
}

impl Sfu {
    pub(super) fn poll_tcp(&mut self) -> bool {
        if self.tcp.listener.is_none() {
            return false;
        }
        let start = Instant::now();
        self.tcp.accept(start, MAX_CONNECTIONS);
        let mut work = false;
        for _ in 0..self.tcp.rotation.len().min(128) {
            if start.elapsed() >= TCP_SLICE {
                break;
            }
            let Some(addr) = self.tcp.rotation.pop_front() else {
                break;
            };
            match self.service_tcp(addr, start, &mut work) {
                Ok(()) if self.tcp.connections.contains_key(&addr) => {
                    self.tcp.rotation.push_back(addr)
                }
                _ => {
                    self.tcp.connections.remove(&addr);
                }
            }
        }
        work
    }

    fn service_tcp(&mut self, addr: SocketAddr, start: Instant, work: &mut bool) -> io::Result<()> {
        let Some(c) = self.tcp.connections.get_mut(&addr) else {
            return Ok(());
        };
        if start >= c.deadline {
            return Err(ErrorKind::TimedOut.into());
        }
        self.tx.wire_bytes += c.out.flush(&mut c.stream)? as u64;
        for _ in 0..8 {
            let Some(c) = self.tcp.connections.get_mut(&addr) else {
                break;
            };
            let Some(data) = c.decoder.read(&mut c.stream)? else {
                break;
            };
            let now = Instant::now();
            let packet = Receive::new(Protocol::Tcp, addr, self.host, &data)
                .map_err(|_| ErrorKind::InvalidData)?;
            let mut input = Input::Receive(now, packet);
            c.deadline = now + IDLE_TIMEOUT;
            let id = match c.owner {
                Some(id) => id,
                None => {
                    if !super::is_stun(&data) || data[..2] != [0, 1] {
                        return Err(ErrorKind::InvalidData.into());
                    }
                    let id = Self::stun_owner(&self.peers, &mut input)
                        .ok_or(ErrorKind::PermissionDenied)?;
                    self.tcp.authenticate(addr, id);
                    id
                }
            };
            self.input(id, input);
            self.poll_peer(id, now, None);
            *work = true;
            if start.elapsed() >= TCP_SLICE {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::sfu;

    #[test]
    fn split_header_and_body_then_coalesced_frames() {
        let mut decoder = Decoder::default();
        assert_eq!(decoder.read(&mut &[0][..]).unwrap(), None);
        assert_eq!(decoder.read(&mut &[3, 10][..]).unwrap(), None);
        let mut tail = &[11, 12, 0, 1, 13, 0, 2, 14, 15][..];
        for payload in [vec![10, 11, 12], vec![13], vec![14, 15]] {
            assert_eq!(decoder.read(&mut tail).unwrap(), Some(payload));
        }
        assert_eq!(
            decoder.read(&mut tail).unwrap_err().kind(),
            ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn reject_invalid_lengths_before_reading_payload() {
        for size in [0_u16, MAX_FRAME as u16 + 1, u16::MAX] {
            let mut decoder = Decoder::default();
            let err = decoder.read(&mut &size.to_be_bytes()[..]).unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidData);
            assert!(decoder.payload.is_empty());
        }
        let mut frame = (MAX_FRAME as u16).to_be_bytes().to_vec();
        frame.resize(MAX_FRAME + 2, 7);
        assert_eq!(
            Decoder::default()
                .read(&mut &frame[..])
                .unwrap()
                .unwrap()
                .len(),
            MAX_FRAME
        );
    }

    #[test]
    fn partial_writes_and_backpressure_preserve_framing() {
        struct Blocked;
        impl Write for Blocked {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(ErrorKind::WouldBlock.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let mut out = Outbox::default();
        assert!(out.push(&[1, 2, 3]));
        let mut first = [0; 1];
        assert_eq!(out.flush(&mut &mut first[..]).unwrap(), 1);
        assert_eq!(out.flush(&mut Blocked).unwrap(), 0);
        assert!(out.push(&[4]));
        let mut wire = first.to_vec();
        while !out.0.is_empty() {
            out.flush(&mut wire).unwrap();
        }
        assert_eq!(wire, [0, 3, 1, 2, 3, 0, 1, 4]);
    }

    fn connected() -> (Sfu, TcpStream, SocketAddr) {
        let mut worker = sfu(1);
        worker.tcp = Transport::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = worker.tcp.listener.as_ref().unwrap().local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let source = client.local_addr().unwrap();
        worker.tcp.accept(Instant::now(), 1);
        assert!(worker.tcp.connections[&source].stream.nodelay().unwrap());
        (worker, client, source)
    }

    #[test]
    fn unbound_timeout_is_independent_of_partial_input() {
        let (mut worker, mut client, source) = connected();
        let now = Instant::now();
        worker.tcp.accept(now, 1);
        assert_eq!(worker.tcp.connections.len(), 1);
        let deadline = worker.tcp.connections[&source].deadline;
        assert!(deadline <= now + BIND_TIMEOUT);
        client.write_all(&[0]).unwrap();
        worker.poll_tcp();
        assert_eq!(worker.tcp.connections[&source].deadline, deadline);
        worker.tcp.connections.get_mut(&source).unwrap().deadline = now;
        worker.poll_tcp();
        assert!(worker.tcp.connections.is_empty() && worker.tcp.rotation.is_empty());
    }

    #[test]
    fn slow_peer_disconnects_at_byte_limit_without_affecting_udp() {
        let (mut worker, _client, addr) = connected();
        worker.addrs.insert(addr, 7);
        worker.tcp.connections.get_mut(&addr).unwrap().owner = Some(3);
        worker.tcp.send(7, addr, &[8]);
        assert!(worker.tcp.connections[&addr].out.0.is_empty());
        for _ in 0..MAX_PENDING / MAX_FRAME {
            worker.tcp.send(3, addr, &[0; MAX_FRAME - 2]);
        }
        assert_eq!(worker.tcp.connections[&addr].out.0.len(), MAX_PENDING);
        worker.tcp.send(3, addr, &[9]);
        assert!(worker.tcp.connections.is_empty() && worker.tcp.rotation.is_empty());
        assert_eq!(worker.addrs[&addr], 7);
    }

    #[test]
    fn eof_idle_and_peer_removal_release_sockets() {
        let (mut worker, client, addr) = connected();
        drop(client);
        let end = Instant::now() + Duration::from_secs(1);
        while !worker.tcp.connections.is_empty() && Instant::now() < end {
            worker.poll_tcp();
        }
        assert!(worker.tcp.connections.is_empty());
        assert!(!worker.tcp.rotation.contains(&addr));

        let (mut worker, _client, addr) = connected();
        let conn = worker.tcp.connections.get_mut(&addr).unwrap();
        conn.owner = Some(3);
        conn.deadline = Instant::now();
        worker.poll_tcp();
        assert!(worker.tcp.connections.is_empty());

        let (mut worker, _client, addr) = connected();
        worker.tcp.connections.get_mut(&addr).unwrap().owner = Some(3);
        worker.tcp.remove(3);
        assert!(worker.tcp.connections.is_empty() && worker.tcp.rotation.is_empty());
    }

    fn connect(worker: &mut Sfu, limit: usize) -> TcpStream {
        let dest = worker.tcp.listener.as_ref().unwrap().local_addr().unwrap();
        let client = TcpStream::connect(dest).unwrap();
        worker.tcp.accept(Instant::now(), limit);
        client
    }

    #[test]
    fn non_reading_socket_hits_backpressure_and_is_disconnected() {
        let (mut worker, client, addr) = connected();
        socket2::SockRef::from(&client)
            .set_recv_buffer_size(4096)
            .unwrap();
        worker.tcp.authenticate(addr, 3);
        let stream = &worker.tcp.connections[&addr].stream;
        // Linux reports twice the requested size to include kernel overhead.
        let actual = socket2::SockRef::from(stream).send_buffer_size().unwrap();
        assert!(actual <= 2 * SEND_BUFFER, "unexpected SO_SNDBUF: {actual}");
        let mut blocked = false;
        let start = Instant::now();
        for _ in 0..128 {
            worker.tcp.send(3, addr, &[7; MAX_FRAME - 2]);
            let Some(c) = worker.tcp.connections.get_mut(&addr) else {
                break;
            };
            assert!(c.out.0.len() <= MAX_PENDING);
            blocked |= c.out.flush(&mut c.stream).unwrap() == 0;
        }
        assert!(blocked && start.elapsed() < Duration::from_secs(2));
        assert!(worker.tcp.connections.is_empty() && worker.tcp.rotation.is_empty());
    }

    #[test]
    fn unauthenticated_flood_rotates_only_pending_slots() {
        let (mut worker, _client, first) = connected();
        let clients: Vec<_> = (0..MAX_UNBOUND_PER_IP)
            .map(|_| connect(&mut worker, MAX_CONNECTIONS))
            .collect();
        assert_eq!(worker.tcp.connections.len(), MAX_UNBOUND_PER_IP);
        assert!(!worker.tcp.connections.contains_key(&first));
        assert!(clients.iter().all(|c| worker
            .tcp
            .connections
            .contains_key(&c.local_addr().unwrap())));
        assert_eq!(worker.tcp.rotation.len(), MAX_UNBOUND_PER_IP);
    }

    #[test]
    fn full_worker_evicts_oldest_unbound_and_protects_authenticated_connections() {
        let (mut worker, _client, first) = connected();
        worker.tcp.authenticate(first, 1);
        let oldest = connect(&mut worker, 3);
        let later = connect(&mut worker, 3);
        let newest = connect(&mut worker, 3);
        assert!(!worker
            .tcp
            .connections
            .contains_key(&oldest.local_addr().unwrap()));
        assert_eq!(worker.tcp.connections[&first].owner, Some(1));
        worker.tcp.authenticate(later.local_addr().unwrap(), 2);
        worker.tcp.authenticate(newest.local_addr().unwrap(), 3);
        let extra = connect(&mut worker, 3);
        assert!(!worker
            .tcp
            .connections
            .contains_key(&extra.local_addr().unwrap()));
        assert_eq!(worker.tcp.connections.len(), 3);
        assert_eq!(worker.tcp.rotation.len(), 3);
    }

    #[test]
    fn reconnect_replaces_only_the_same_peers_oldest_socket() {
        let (mut worker, _client, other) = connected();
        worker.tcp.authenticate(other, 2);
        let mut clients = Vec::new();
        for _ in 0..=MAX_PER_PEER {
            let client = connect(&mut worker, MAX_CONNECTIONS);
            worker.tcp.authenticate(client.local_addr().unwrap(), 1);
            clients.push(client);
        }
        assert_eq!(worker.tcp.connections[&other].owner, Some(2));
        assert_eq!(worker.tcp.connections.len(), MAX_PER_PEER + 1);
        let stale = clients[0].local_addr().unwrap();
        assert!(!worker.tcp.connections.contains_key(&stale));
        assert!(!worker.tcp.rotation.contains(&stale));
        for client in &clients[1..] {
            assert_eq!(
                worker.tcp.connections[&client.local_addr().unwrap()].owner,
                Some(1)
            );
        }
    }

    #[test]
    fn only_a_valid_ice_password_can_claim_a_socket() {
        crate::tests::init_crypto();
        for valid in [false, true] {
            let (mut worker, mut client, addr) = connected();
            let start = Instant::now();
            let mut server = crate::sfu_config().build(start);
            worker.tcp.advertise(&mut server, worker.host);
            let mut sender = str0m::Rtc::builder().build(start);
            sender.add_local_candidate(
                Candidate::builder()
                    .tcp()
                    .host(addr)
                    .tcptype(TcpType::Active)
                    .build()
                    .unwrap(),
            );
            sender.add_remote_candidate(
                Candidate::builder()
                    .tcp()
                    .host(worker.host)
                    .tcptype(TcpType::Passive)
                    .build()
                    .unwrap(),
            );
            let mut creds = server.direct_api().local_ice_credentials();
            if !valid {
                creds.pass.push('x');
            }
            server
                .direct_api()
                .set_remote_ice_credentials(sender.direct_api().local_ice_credentials());
            sender.direct_api().set_remote_ice_credentials(creds);
            sender.direct_api().set_ice_controlling(true);
            let id = worker.insert("Alpha".into(), 1, server, vec![], None, start);
            let mut now = start;
            sender.handle_input(Input::Timeout(start)).unwrap();
            let request = loop {
                match sender.poll_output().unwrap() {
                    str0m::Output::Transmit(t) => break t.contents,
                    str0m::Output::Timeout(at) => {
                        now = at.max(now + Duration::from_millis(1));
                        assert!(now < start + Duration::from_secs(2));
                        sender.handle_input(Input::Timeout(now)).unwrap();
                    }
                    _ => {}
                }
            };
            assert!(crate::is_stun(&request));
            let mut frame = (request.len() as u16).to_be_bytes().to_vec();
            frame.extend_from_slice(&request);
            client.write_all(&frame).unwrap();
            while worker
                .tcp
                .connections
                .get(&addr)
                .is_some_and(|c| c.owner.is_none())
                && start.elapsed() < Duration::from_secs(2)
            {
                worker.poll_tcp();
            }
            if valid {
                assert_eq!(worker.tcp.connections[&addr].owner, Some(id));
            } else {
                assert!(!worker.tcp.connections.contains_key(&addr));
            }
        }
    }
}
