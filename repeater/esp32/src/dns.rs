//! iroh's DNS through the board's own resolver (root `AGENTS.md`: iroh's DNS is the OS resolver,
//! never a nameserver list).
//!
//! iroh's default resolver reads `/etc/resolv.conf`, which ESP-IDF has not got, and so queried a
//! fixed public nameserver list from every board. lwIP's own resolver has no TXT query, which
//! iroh's endpoint lookups need, and its `getaddrinfo` blocks, so every question here goes to the
//! nameserver lwIP holds AT THAT MOMENT (`dns_getserver`: DHCP's, or the router's), read per query
//! and never kept across a network change, over tokio's UDP on the runtime thread.
//!
//! Not `spawn_blocking` + `getaddrinfo`: that build crashed in tokio ~18 s after every boot (see
//! the runtime builder in `main.rs`), and a blocking thread is 128 KiB of PSRAM besides.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::time::Duration;

use esp_idf_svc::sys;
use iroh::dns::{BoxIter, DnsError, DnsResolver, Resolver, TxtRecordData};
use simple_dns::rdata::RData;

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

const TIMEOUT: Duration = Duration::from_secs(3);
const TRIES: usize = 2;

pub fn resolver() -> DnsResolver {
    DnsResolver::custom(LwipResolver)
}

fn err(e: impl std::error::Error + Send + Sync + 'static) -> DnsError {
    DnsError::from(n0_error::AnyError::from_std(e))
}

fn other(msg: &'static str) -> DnsError {
    err(std::io::Error::other(msg))
}

/// The first nameserver lwIP holds now (DHCP's, or the router's over IPv6).
fn current_nameserver() -> Option<SocketAddr> {
    unsafe {
        let ip = sys::dns_getserver(0);
        if ip.is_null() {
            return None;
        }
        let ip = &*ip;
        let addr = if ip.type_ == sys::lwip_ip_addr_type_IPADDR_TYPE_V6 as u8 {
            let w = ip.u_addr.ip6.addr;
            let mut b = [0u8; 16];
            for (i, word) in w.iter().enumerate() {
                b[i * 4..i * 4 + 4].copy_from_slice(&word.to_ne_bytes());
            }
            IpAddr::V6(Ipv6Addr::from(b))
        } else {
            IpAddr::V4(Ipv4Addr::from(ip.u_addr.ip4.addr.to_ne_bytes()))
        };
        (!addr.is_unspecified()).then_some(SocketAddr::new(addr, 53))
    }
}

/// One question to the nameserver lwIP holds now, over tokio's UDP on the runtime thread: no
/// blocking thread, no wake from another one.
async fn query(
    host: &str,
    qtype: simple_dns::TYPE,
) -> Result<Vec<simple_dns::rdata::RData<'static>>, DnsError> {
    use simple_dns::{Name, Packet, PacketFlag, Question, CLASS, QCLASS, QTYPE};

    let server = current_nameserver().ok_or_else(|| other("lwIP holds no nameserver"))?;
    let id: u16 = (unsafe { sys::esp_random() } & 0xffff) as u16;
    let mut packet = Packet::new_query(id);
    packet.set_flags(PacketFlag::RECURSION_DESIRED);
    packet.questions.push(Question::new(
        Name::new(host).map_err(err)?,
        QTYPE::TYPE(qtype),
        QCLASS::CLASS(CLASS::IN),
        false,
    ));
    let bytes = packet.build_bytes_vec_compressed().map_err(err)?;

    let bind: SocketAddr = if server.is_ipv6() {
        (Ipv6Addr::UNSPECIFIED, 0).into()
    } else {
        (Ipv4Addr::UNSPECIFIED, 0).into()
    };
    let socket = tokio::net::UdpSocket::bind(bind).await.map_err(err)?;
    socket.connect(server).await.map_err(err)?;
    let mut buf = vec![0u8; 1500];
    for _ in 0..TRIES {
        socket.send(&bytes).await.map_err(err)?;
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let n = match tokio::time::timeout_at(deadline, socket.recv(&mut buf)).await {
                Err(_) => break,
                Ok(r) => r.map_err(err)?,
            };
            let Ok(reply) = Packet::parse(&buf[..n]) else {
                continue;
            };
            if reply.id() != id {
                continue;
            }
            match reply.rcode() {
                simple_dns::RCODE::NoError => {}
                simple_dns::RCODE::NameError => return Err(n0_error::e!(DnsError::NxDomain)),
                _ => return Err(other("the nameserver refused the query")),
            }
            return Ok(reply
                .answers
                .into_iter()
                .map(|rr| rr.rdata.into_owned())
                .collect());
        }
    }
    Err(n0_error::e!(DnsError::Timeout))
}

#[derive(Debug)]
struct LwipResolver;

impl Resolver for LwipResolver {
    fn lookup_ipv4(&self, host: String) -> BoxFuture<Result<BoxIter<Ipv4Addr>, DnsError>> {
        Box::pin(async move {
            let v4: Vec<Ipv4Addr> = query(&host, simple_dns::TYPE::A)
                .await?
                .into_iter()
                .filter_map(|r| match r {
                    RData::A(a) => Some(Ipv4Addr::from(a.address)),
                    _ => None,
                })
                .collect();
            Ok(Box::new(v4.into_iter()) as BoxIter<Ipv4Addr>)
        })
    }

    fn lookup_ipv6(&self, host: String) -> BoxFuture<Result<BoxIter<Ipv6Addr>, DnsError>> {
        Box::pin(async move {
            let v6: Vec<Ipv6Addr> = query(&host, simple_dns::TYPE::AAAA)
                .await?
                .into_iter()
                .filter_map(|r| match r {
                    RData::AAAA(a) => Some(Ipv6Addr::from(a.address)),
                    _ => None,
                })
                .collect();
            Ok(Box::new(v6.into_iter()) as BoxIter<Ipv6Addr>)
        })
    }

    fn lookup_txt(&self, host: String) -> BoxFuture<Result<BoxIter<TxtRecordData>, DnsError>> {
        Box::pin(async move {
            let records: Vec<TxtRecordData> = query(&host, simple_dns::TYPE::TXT)
                .await?
                .into_iter()
                .filter_map(|r| match r {
                    RData::TXT(txt) => Some(TxtRecordData::from(
                        txt.iter_raw()
                            .map(|(k, v)| {
                                let mut s = k.to_vec();
                                if let Some(v) = v {
                                    s.push(b'=');
                                    s.extend_from_slice(v);
                                }
                                s.into_boxed_slice()
                            })
                            .collect::<Vec<_>>(),
                    )),
                    _ => None,
                })
                .collect();
            Ok(Box::new(records.into_iter()) as BoxIter<TxtRecordData>)
        })
    }

    /// lwIP owns the cache.
    fn clear_cache(&self) {}

    /// Nothing to rebind: every query asks lwIP afresh.
    fn reset(&self) -> Box<dyn Resolver> {
        Box::new(LwipResolver)
    }
}
