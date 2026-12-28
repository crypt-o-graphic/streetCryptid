//! A pull of friends' newest envelopes by a process that has no replica of its own: an iOS widget
//! refresh, which cannot open the app's (the suspended app holds it).
//!
//! **Measured (2026-12-27), not yet called from Swift.** It exists because such a pull has to fit
//! a widget extension's limits (30 MB of memory by crash-log evidence, and a run time Apple does
//! not state); `tests/friend_peek.rs` and the `peek-probe` binary report what it costs.
//!
//! It is `wake_publish.rs` turned around. That brings up a throwaway endpoint and a one-namespace
//! replica in memory, and pushes. This brings up the same and pulls: each friend's namespace by
//! its public id, from the stash and the repeaters, then hands back the sealed bytes of every
//! newest slot. Opening them is not done here: the caller gives them to
//! [`LocationNode::receive_sealed`](crate::LocationNode::receive_sealed), the receive every
//! process shares (`docs/social/ONE-PATH.md`).
//!
//! Nothing here touches a key or a coordinate, and nothing is written to disk.

use std::time::{Duration, Instant};

use iroh::{protocol::Router, Endpoint, EndpointAddr, SecretKey};
use iroh_blobs::store::mem::MemStore;
use iroh_gossip::net::Gossip;
use tracing::Instrument;

use crate::docs::TrailDocs;
use crate::relay;

const ENDPOINT_BIND_TIMEOUT: Duration = Duration::from_secs(4);
/// Namespaces in the live engine at once. One at a time is no smaller and three times slower
/// on a real network; all at once holds every connection open together.
pub const DEFAULT_BATCH: usize = 3;
const ROUTER_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(500);

/// What a peek needs, none of it secret: namespace ids are read capabilities the stash already
/// holds, and the peers are public addresses.
#[derive(Debug, Clone, Default)]
pub struct PeekPlan {
    /// Each friend's trail namespace id.
    pub namespaces: Vec<[u8; 32]>,
    /// The stash and repeaters. Never a friend's phone: it is asleep, and a widget cannot wait.
    pub peers: Vec<EndpointAddr>,
    pub relay_urls: Vec<String>,
    pub relay_auth_token: String,
    pub relay_enabled: bool,
    /// Namespaces reconciled at a time (`TrailDocs::pull_sealed_batched`); 0 means
    /// [`DEFAULT_BATCH`].
    pub batch: usize,
}

impl PeekPlan {
    /// The namespace a docs read ticket names.
    pub fn namespace_of(ticket: &str) -> Option<[u8; 32]> {
        let parsed: iroh_docs::DocTicket = ticket.parse().ok()?;
        Some(parsed.capability.id().to_bytes())
    }
}

/// How one peek went, for whoever decides whether this fits.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PeekReport {
    pub bind_ms: u64,
    /// Reconciliation and content fetch, all namespaces at once.
    pub sync_ms: u64,
    pub total_ms: u64,
    pub namespaces: u32,
    pub ns_content_ready: u32,
    pub ns_deadline: u32,
    pub ns_no_answer: u32,
    /// Sealed slots that came back with their bytes.
    pub sealed: u32,
    /// Rust's live heap at each stage, when the counting allocator is compiled in: with the
    /// endpoint up, with the namespaces imported, and with the pass finished and everything
    /// still held.
    pub live_bound: u64,
    pub live_imported: u64,
    pub live_synced: u64,
    pub error: Option<String>,
}

/// Rust's live heap now, or 0 without the counting allocator (`alloc_stats.rs`).
pub fn rust_live_bytes() -> u64 {
    crate::alloc_stats::snapshot().map_or(0, |snapshot| snapshot.live_bytes)
}

fn short(error: impl std::fmt::Display) -> String {
    let mut text = error.to_string();
    text.truncate(120);
    text
}

/// Pull every namespace in `plan` from its peers into memory and return the newest sealed slots.
/// Whatever landed before `budget` ran out is returned.
pub async fn pull_sealed(plan: &PeekPlan, budget: Duration) -> (Vec<Vec<u8>>, PeekReport) {
    let started = Instant::now();
    let deadline = started + budget;
    let mut report = PeekReport {
        namespaces: plan.namespaces.len() as u32,
        ..PeekReport::default()
    };
    let sealed = match run(plan, deadline, &mut report)
        .instrument(tracing::info_span!("peek.pull"))
        .await
    {
        Ok(sealed) => sealed,
        Err(error) => {
            report.error = Some(error);
            Vec::new()
        }
    };
    report.sealed = sealed.len() as u32;
    report.total_ms = started.elapsed().as_millis() as u64;
    (sealed, report)
}

async fn run(
    plan: &PeekPlan,
    deadline: Instant,
    report: &mut PeekReport,
) -> Result<Vec<Vec<u8>>, String> {
    let relay_mode = if plan.relay_enabled {
        relay::custom_relay_mode(&plan.relay_urls, &plan.relay_auth_token).map_err(short)?
    } else {
        iroh::RelayMode::Disabled
    };
    #[allow(unused_mut)]
    let mut builder = Endpoint::builder(iroh::endpoint::presets::N0)
        .secret_key(SecretKey::generate())
        .relay_mode(relay_mode);
    #[cfg(any(target_vendor = "apple", target_os = "android"))]
    if let Some(resolver) = crate::system_dns::resolver() {
        builder = builder.dns_resolver(resolver);
    }
    let at = Instant::now();
    let endpoint = tokio::time::timeout(ENDPOINT_BIND_TIMEOUT, builder.bind())
        .await
        .map_err(|_| "endpoint bind timed out".to_owned())?
        .map_err(short)?;
    report.bind_ms = at.elapsed().as_millis() as u64;
    report.live_bound = rust_live_bytes();

    let gossip = Gossip::builder().spawn(endpoint.clone());
    let blobs = MemStore::new();
    let docs = iroh_docs::protocol::Docs::memory()
        .spawn(endpoint.clone(), (*blobs).clone(), gossip.clone())
        .await
        .map_err(short)?;
    // Only document sync is accepted inbound: a carrier we reconcile with opens one back, and
    // refusing it made passes stall. Gossip and blob requests are refused. Gossip is how a live
    // node hears of later writes, which a one-shot read never waits for, and accepting it was
    // most of the memory: 25 friends cost 22 MB with it and 12 MB without (2026-12-27).
    let router = Router::builder(endpoint.clone())
        .accept(iroh_docs::ALPN, docs.clone())
        .spawn();
    let pulled = async {
        let trail = TrailDocs::for_reader(docs, (*blobs).clone(), &plan.namespaces)
            .await
            .map_err(short)?;
        report.live_imported = rust_live_bytes();
        let batch = if plan.batch == 0 {
            DEFAULT_BATCH
        } else {
            plan.batch
        };
        let at = Instant::now();
        let (pass, sealed) = trail
            .pull_sealed_batched(plan.peers.clone(), Some(deadline.into()), batch)
            .await
            .map_err(short)?;
        report.sync_ms = at.elapsed().as_millis() as u64;
        report.live_synced = rust_live_bytes();
        report.ns_content_ready = pass.ends.content_ready as u32;
        report.ns_deadline = pass.ends.deadline as u32;
        report.ns_no_answer = pass.ends.no_answer as u32;
        Ok(sealed)
    }
    .await;
    let _ = tokio::time::timeout(ROUTER_SHUTDOWN_TIMEOUT, router.shutdown()).await;
    pulled
}
