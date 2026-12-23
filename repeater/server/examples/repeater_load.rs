//! Load for a repeater you can watch: `cargo run -p trail-stash --features live --release
//! --example repeater_load -- <endpoint-id> [clients] [docs-per-client] [seconds] [rejoin-secs]`.
//!
//! Each client is its own iroh endpoint with an in-memory iroh-docs, the way a phone is. It makes
//! `docs-per-client` documents and keeps live sync with the repeater running on all of them,
//! leaving and rejoining one every few seconds, so the repeater sees what a crowd of friends' phones
//! looks like: concurrent QUIC connections, gossip joins and docs syncs. The repeater has granted
//! none of these namespaces, so each sync ends `NotFound` after the handshake and the protocol
//! start; what this measures is connection and session load, not replication. Watch the
//! repeater's heap report (its `status`, or the `repeater.health` span) while it runs.

use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use iroh::{Endpoint, EndpointAddr, EndpointId};
use iroh_blobs::store::mem::MemStore;
use iroh_docs::protocol::Docs;
use iroh_gossip::net::Gossip;

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let target = EndpointId::from_str(&args.next().ok_or_else(|| {
        anyhow!("usage: <endpoint-id> [clients] [docs] [seconds] [rejoin-secs]")
    })?)?;
    let clients: usize = args.next().map(|s| s.parse()).transpose()?.unwrap_or(10);
    let docs_per: usize = args.next().map(|s| s.parse()).transpose()?.unwrap_or(3);
    let secs: u64 = args.next().map(|s| s.parse()).transpose()?.unwrap_or(120);
    // Seconds between one client's rejoins; each client adds 0-4 so they do not march in step.
    let every: u64 = args.next().map(|s| s.parse()).transpose()?.unwrap_or(3);

    let rejoins = Arc::new(AtomicU64::new(0));
    let failures = Arc::new(AtomicU64::new(0));
    let started = Instant::now();
    let mut tasks = Vec::new();
    for c in 0..clients {
        let rejoins = rejoins.clone();
        let failures = failures.clone();
        tasks.push(tokio::spawn(async move {
            if let Err(e) =
                client(c, target, docs_per, secs, every, rejoins, failures.clone()).await
            {
                failures.fetch_add(1, Ordering::Relaxed);
                eprintln!("client {c}: {e:#}");
            }
        }));
        // A crowd arrives over a few seconds, not in one instant.
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let reporter = {
        let rejoins = rejoins.clone();
        let failures = failures.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(10)).await;
                println!(
                    "{:>4}s  {clients} clients x {docs_per} docs  rejoins {}  failures {}",
                    started.elapsed().as_secs(),
                    rejoins.load(Ordering::Relaxed),
                    failures.load(Ordering::Relaxed)
                );
            }
        })
    };
    for t in tasks {
        let _ = t.await;
    }
    reporter.abort();
    println!(
        "done: {} rejoins, {} failures in {}s",
        rejoins.load(Ordering::Relaxed),
        failures.load(Ordering::Relaxed),
        started.elapsed().as_secs()
    );
    Ok(())
}

async fn client(
    index: usize,
    target: EndpointId,
    docs_per: usize,
    secs: u64,
    every: u64,
    rejoins: Arc<AtomicU64>,
    failures: Arc<AtomicU64>,
) -> Result<()> {
    let endpoint = Endpoint::builder(iroh::endpoint::presets::N0)
        .bind()
        .await?;
    let gossip = Gossip::builder().spawn(endpoint.clone());
    let blobs = MemStore::new();
    let docs = Docs::memory()
        .spawn(endpoint.clone(), (*blobs).clone(), gossip.clone())
        .await?;
    let router = iroh::protocol::Router::builder(endpoint.clone())
        .accept(iroh_gossip::ALPN, gossip.clone())
        .accept(
            iroh_blobs::ALPN,
            iroh_blobs::BlobsProtocol::new(&blobs, None),
        )
        .accept(iroh_docs::ALPN, docs.clone())
        .spawn();

    let peer = EndpointAddr::from(target);
    let mut open = Vec::new();
    for _ in 0..docs_per {
        let doc = docs.api().create().await?;
        let author = docs.api().author_default().await?;
        doc.set_bytes(author, b"k".to_vec(), vec![index as u8; 64])
            .await?;
        doc.start_sync(vec![peer.clone()]).await?;
        open.push(doc);
    }
    let deadline = Instant::now() + Duration::from_secs(secs);
    let mut turn = 0usize;
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(every + (index % 5) as u64)).await;
        let doc = &open[turn % open.len()];
        turn += 1;
        if doc.leave().await.is_err() || doc.start_sync(vec![peer.clone()]).await.is_err() {
            failures.fetch_add(1, Ordering::Relaxed);
        } else {
            rejoins.fetch_add(1, Ordering::Relaxed);
        }
    }
    router.shutdown().await?;
    Ok(())
}
