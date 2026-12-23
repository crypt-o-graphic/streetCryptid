//! The idle-connection reaper (`StashNode::set_reaper`). Its own test binary: the reaper and the
//! admission check are process-wide and set once.
#![cfg(feature = "node")]

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use iroh::endpoint::{presets, ConnectionError, VarInt};
use iroh::{Endpoint, SecretKey};
use trail_stash::node::{default_delivery, default_waker, StashNode, Storage, REAPED_IDLE};

static SHORT: AtomicBool = AtomicBool::new(false);

#[tokio::test(flavor = "multi_thread")]
async fn a_quiet_connection_is_closed_only_while_the_node_is_short_of_room() -> anyhow::Result<()> {
    StashNode::set_admission(|_, _| true);
    StashNode::set_reaper(
        |live| SHORT.load(Ordering::Relaxed) && live > 0,
        Duration::from_secs(1),
    );
    let config = trail_stash::config::StashConfig::from_env(|_| None);
    let node = StashNode::spawn_with(
        Storage::Memory,
        SecretKey::generate(),
        config.retention,
        &[],
        None,
        default_delivery(),
        default_waker(),
    )
    .await?;

    let client = Endpoint::builder(presets::N0).bind().await?;
    let conn = client
        .connect(node.endpoint_addr(), iroh_blobs::ALPN)
        .await?;

    // Quiet, but the node has room: it stays.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(conn.close_reason().is_none(), "closed with room to spare");
    assert_eq!(StashNode::connection_quiet_times().len(), 1);

    // Short of room: the quiet connection goes, with the reaper's code.
    SHORT.store(true, Ordering::Relaxed);
    let reason = tokio::time::timeout(Duration::from_secs(15), conn.closed()).await?;
    match reason {
        ConnectionError::ApplicationClosed(close) => {
            assert_eq!(close.error_code, VarInt::from_u32(REAPED_IDLE))
        }
        other => panic!("closed for another reason: {other:?}"),
    }
    client.close().await;
    node.shutdown().await;
    Ok(())
}
