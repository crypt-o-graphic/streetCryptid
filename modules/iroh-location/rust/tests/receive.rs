//! Receive, as the core owns it (`LocationNode::receive_from_replica`, `docs/social/ONE-PATH.md`):
//! whoever opens a friend's envelope keeps the position where every holder of the state directory
//! reads it, because opening spends the key. One position per friend, replaced by the next,
//! removed with the friend.

use std::sync::Arc;

use iroh_location::{LocationFix, LocationNode};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn start(node: &Arc<LocationNode>) {
    node.start(
        vec!["https://127.0.0.1:1".into()],
        "test-token".into(),
        true,
        true,
        false,
    )
    .await
    .expect("start node");
}

async fn start_node() -> Arc<LocationNode> {
    let node = LocationNode::new(None, None).expect("construct node");
    start(&node).await;
    node
}

async fn bootstrap_pair(a: &Arc<LocationNode>, b: &Arc<LocationNode>) {
    let a_id = hex(&a.endpoint_id());
    let b_id = hex(&b.endpoint_id());
    let a_eph = a.begin_session(b_id.clone()).await.expect("a ephemeral");
    let b_eph = b.begin_session(a_id.clone()).await.expect("b ephemeral");
    a.complete_session(b_id, b_eph).await.expect("a completes");
    b.complete_session(a_id, a_eph).await.expect("b completes");
}

fn fix_at(ts: u64) -> LocationFix {
    LocationFix {
        lat: 35.0116,
        lon: 135.7681,
        accuracy_m: 6.0,
        heading_deg: 0.0,
        ts,
        state: None,
        published_delta_s: None,
        limits: None,
    }
}

/// The reader's pull, from the author directly. A pull receives: it opens what it brought in.
async fn pull(author: &Arc<LocationNode>, reader: &Arc<LocationNode>) {
    reader
        .import_doc_ticket(author.doc_ticket().await.expect("trail ticket"))
        .await
        .expect("reader imports the trail");
    reader
        .sync_latest(vec![author.ticket().await.expect("endpoint ticket")], None)
        .await
        .expect("reader pulls");
}

/// A pair in which `author` can seal for `reader`, whichever of them the ratchet made initiator.
async fn author_and_reader() -> (Arc<LocationNode>, Arc<LocationNode>) {
    let author = start_node().await;
    let reader = start_node().await;
    bootstrap_pair(&author, &reader).await;
    if reader.endpoint_id() < author.endpoint_id() {
        reader
            .docs_write_ratcheted(1, fix_at(1), vec![hex(&author.endpoint_id())])
            .await
            .expect("initiator's first envelope");
        pull(&reader, &author).await;
        author.read_latest_ratcheted().await.expect("author reads");
    }
    (author, reader)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pull_opens_and_the_app_is_handed_each_position_once() {
    let (author, reader) = author_and_reader().await;
    let author_id = author.endpoint_id();

    author
        .docs_write_ratcheted(10, fix_at(1_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");
    pull(&author, &reader).await;

    let handed = reader.read_latest_ratcheted().await.expect("read");
    let ours: Vec<_> = handed.iter().filter(|f| f.author == author_id).collect();
    assert_eq!(ours.len(), 1, "what the pull opened is handed over");
    assert_eq!((ours[0].seq, ours[0].fix.ts), (10, 1_000));

    let again = reader.read_latest_ratcheted().await.expect("read again");
    assert!(again.is_empty(), "and only once: {again:?}");

    // The next one replaces it.
    author
        .docs_write_ratcheted(11, fix_at(2_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");
    pull(&author, &reader).await;
    let handed = reader.read_latest_ratcheted().await.expect("read");
    assert_eq!(handed.len(), 1);
    assert_eq!((handed[0].seq, handed[0].fix.ts), (11, 2_000));

    for node in [author, reader] {
        node.shutdown().await.expect("shutdown");
    }
}

/// The case the store exists for: the process that opened the envelope is gone (a background
/// runtime, an extension), and the one that draws starts later with nothing in memory.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_opened_by_one_process_is_handed_to_the_next() {
    let (author, reader) = author_and_reader().await;
    let author_id = author.endpoint_id();
    let (identity, recv) = (reader.identity_secret(), reader.recv_secret());

    author
        .docs_write_ratcheted(20, fix_at(5_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");
    pull(&author, &reader).await;
    // Nobody read it. The process ends.
    reader.shutdown().await.expect("shutdown");
    drop(reader);

    let reborn = LocationNode::new(Some(identity), Some(recv)).expect("same identity");
    start(&reborn).await;
    let handed = reborn.read_latest_ratcheted().await.expect("read");
    let ours: Vec<_> = handed.iter().filter(|f| f.author == author_id).collect();
    assert_eq!(ours.len(), 1, "the held position, though the key is spent");
    assert_eq!((ours[0].seq, ours[0].fix.ts), (20, 5_000));
    assert!(reborn.read_latest_ratcheted().await.unwrap().is_empty());

    for node in [author, reborn] {
        node.shutdown().await.expect("shutdown");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_friend_leaves_no_position_behind() {
    let (author, reader) = author_and_reader().await;
    let (identity, recv) = (reader.identity_secret(), reader.recv_secret());

    author
        .docs_write_ratcheted(30, fix_at(9_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");
    pull(&author, &reader).await;
    reader
        .forget_session(hex(&author.endpoint_id()))
        .await
        .expect("forget");
    reader.shutdown().await.expect("shutdown");
    drop(reader);

    let reborn = LocationNode::new(Some(identity), Some(recv)).expect("same identity");
    start(&reborn).await;
    let handed = reborn.read_latest_ratcheted().await.expect("read");
    assert!(handed.is_empty(), "nothing is kept for a removed friend");

    for node in [author, reborn] {
        node.shutdown().await.expect("shutdown");
    }
}

/// Off screen nobody reads the replica, so an envelope that arrives live (no pull brought it,
/// so no pull opens it) has only the widget to open it. A widget drawn for that arrival must
/// show it, and the app is still handed it afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_widget_drawn_by_a_running_node_shows_what_arrived_live() {
    let (author, reader) = author_and_reader().await;
    let author_id = author.endpoint_id();
    let cache = std::env::temp_dir().join(format!("sc-widget-live-{}", std::process::id()));
    let scene = |reader: Arc<LocationNode>| {
        let cache = cache.to_string_lossy().into_owned();
        async move {
            reader
                .widget_scene("/nonexistent/widget-roster.json".into(), cache, Vec::new())
                .await
                .expect("scene")
        }
    };

    // The pull makes the namespace live on the reader; from here nothing pulls or reads.
    author
        .docs_write_ratcheted(30, fix_at(7_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");
    pull(&author, &reader).await;
    author
        .docs_write_ratcheted(31, fix_at(8_000), vec![hex(&reader.endpoint_id())])
        .await
        .expect("seal");

    let mut shown = None;
    for _ in 0..150 {
        let now = scene(reader.clone()).await;
        shown = now
            .friends
            .iter()
            .find(|f| f.endpoint == hex(&author_id))
            .map(|f| f.position.ts);
        if shown == Some(8_000) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(shown, Some(8_000), "the widget opened the live arrival");

    let handed = reader.read_latest_ratcheted().await.expect("read");
    let newest = handed
        .iter()
        .filter(|f| f.author == author_id)
        .map(|f| f.seq)
        .max();
    assert_eq!(newest, Some(31), "and the app is still handed it");
    let _ = std::fs::remove_dir_all(&cache);

    for node in [author, reader] {
        node.shutdown().await.expect("shutdown");
    }
}
