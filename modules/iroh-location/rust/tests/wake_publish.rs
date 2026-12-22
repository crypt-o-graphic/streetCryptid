//! A wake's publish (`src/wake_publish.rs`), end to end on real nodes: the app mints a kit, a
//! caller holding only the kit directory and the identity secret publishes from it, and a friend
//! reads what it sent.
//!
//! The caller stands in for the iOS Location Push Service Extension. It never touches the phone
//! node's stores: everything it uses comes out of the kit.

use std::sync::Arc;
use std::time::Duration;

use iroh_location::delivery::DeliveryConfig;
use iroh_location::wake_publish::publish_wake;
use iroh_location::{LocationFix, LocationNode, FIX_STATE_LIVE};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

async fn start_node() -> Arc<LocationNode> {
    let node = LocationNode::new(None, None).expect("construct node");
    node.start(
        vec!["https://127.0.0.1:1".into()],
        "test-token".into(),
        true,
        true,
        false,
    )
    .await
    .expect("start node");
    // What the app mirrors into the store on every launch, and what a kit copies its relays from.
    node.set_transport_config(iroh_location::transport::TransportConfig {
        relay_urls: vec!["https://127.0.0.1:1".into()],
        relay_auth_token: "test-token".into(),
        relay_enabled: true,
        ip_enabled: true,
        ble_enabled: false,
    })
    .await
    .expect("store transport config");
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

/// `reader` pulls `author`'s trail from `via`.
async fn pull(author: &Arc<LocationNode>, via: &Arc<LocationNode>, reader: &Arc<LocationNode>) {
    reader
        .import_doc_ticket(author.doc_ticket().await.expect("trail ticket"))
        .await
        .expect("reader imports the trail");
    reader
        .sync_latest(vec![via.ticket().await.expect("endpoint ticket")], None)
        .await
        .expect("reader reconciles");
}

/// Pair `phone` and `friend`, with whichever leads having spoken first so the phone can send.
async fn paired(
    phone: &Arc<LocationNode>,
    friend: &Arc<LocationNode>,
    carrier: &Arc<LocationNode>,
) {
    bootstrap_pair(phone, friend).await;
    if friend.endpoint_id() < phone.endpoint_id() {
        friend
            .docs_write_ratcheted(0, fix_at(1), vec![hex(&phone.endpoint_id())])
            .await
            .expect("the leader's first envelope");
        carrier
            .import_doc_ticket(friend.doc_ticket().await.unwrap())
            .await
            .unwrap();
        carrier
            .sync_latest(vec![friend.ticket().await.unwrap()], None)
            .await
            .unwrap();
        pull(friend, carrier, phone).await;
        phone
            .read_latest_ratcheted()
            .await
            .expect("the phone primes");
    }
    phone
        .set_sharing_recipients(vec![hex(&friend.endpoint_id())], vec![])
        .await
        .expect("recipients");
}

/// The phone's trail carried by `carrier`, the way the stash carries it once granted.
async fn carried_by(phone: &Arc<LocationNode>, carrier: &Arc<LocationNode>) {
    carrier
        .import_doc_ticket(phone.doc_ticket().await.unwrap())
        .await
        .unwrap();
    phone
        .set_delivery_config(DeliveryConfig {
            peer_tickets: vec![carrier.ticket().await.unwrap()],
            // Nothing listens here, and a wake never asks: there is no HTTP road.
            stash_base_url: Some("http://127.0.0.1:1".into()),
            stash_psk: None,
            stash_receive_only: false,
        })
        .await
        .unwrap();
}

/// A throwaway endpoint and an in-memory replica push the entry to a carrier, and a friend who
/// pulls from that carrier opens it. Then the app carries on from where the kit left off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_publishes_over_iroh_and_a_friend_reads_it_from_the_carrier() {
    let phone = start_node().await;
    let friend = start_node().await;
    let carrier = start_node().await;
    paired(&phone, &friend, &carrier).await;
    carried_by(&phone, &carrier).await;

    let kit_dir = phone.state_dir_for_tests().join("wake-kit");
    let seed = phone.identity_secret();
    let before = phone.current_seq().await.unwrap();
    assert_eq!(phone.mint_wake_kit().await.expect("mint").recipients, 1);

    let now = now_ms();
    let report = publish_wake(
        &kit_dir,
        &seed,
        Some(fix_at(now - 500)),
        false,
        now,
        Duration::from_secs(25),
    )
    .await;
    assert_eq!(report.outcome, "published", "{report:?}");
    assert_eq!(report.iroh, "pushed");
    assert_eq!(report.seq, Some(before + 1));
    assert_eq!(report.recipients, 1);
    assert!(report.fresh_fix);
    assert_eq!(report.fix_state, Some(FIX_STATE_LIVE));
    assert_eq!(report.iroh_peers, 1);
    assert_eq!(report.iroh_finished, 1);
    assert_eq!(report.iroh_fetched, 1, "the carrier collected the bytes");

    pull(&phone, &carrier, &friend).await;
    let read = friend.read_latest_ratcheted().await.expect("friend reads");
    let got = read
        .iter()
        .find(|e| e.author == phone.endpoint_id() && e.fix.ts == now - 500)
        .unwrap_or_else(|| panic!("the friend must open the wake's envelope: {read:?}"));
    assert_eq!(got.fix.state, Some(FIX_STATE_LIVE));
    assert!(got.fix.published_delta_s.is_some());

    // This phone has never published through its gate, so with no fresh fix there is nothing
    // to send: the ticket is spent and nothing is sealed.
    let report = publish_wake(
        &kit_dir,
        &seed,
        None,
        false,
        now_ms(),
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(report.outcome, "no_position", "{report:?}");
    assert_eq!(report.seq, Some(before + 2));

    // The app publishes: its seq is past every ticket, and the kit is gone.
    let seq = phone.current_seq().await.unwrap() + 1;
    assert!(seq > before + 12);
    phone
        .docs_write_ratcheted(seq, fix_at(now_ms()), vec![hex(&friend.endpoint_id())])
        .await
        .expect("the app publishes");
    let report = publish_wake(
        &kit_dir,
        &seed,
        None,
        false,
        now_ms(),
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(report.outcome, "no_kit");

    for node in [phone, friend, carrier] {
        node.shutdown().await.expect("shutdown");
    }
}

/// A carrier that does not answer: the wake says `unsent`, returns inside its budget, and leaves
/// nothing for the app to read back as published.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_nobody_answers_is_unsent_and_ends_inside_its_budget() {
    let phone = start_node().await;
    let friend = start_node().await;
    let carrier = start_node().await;
    paired(&phone, &friend, &carrier).await;
    carried_by(&phone, &carrier).await;
    phone.mint_wake_kit().await.expect("mint");
    carrier.shutdown().await.expect("the carrier goes away");

    let started = std::time::Instant::now();
    let now = now_ms();
    let report = publish_wake(
        &phone.state_dir_for_tests().join("wake-kit"),
        &phone.identity_secret(),
        Some(fix_at(now)),
        false,
        now,
        Duration::from_secs(10),
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(10), "{report:?}");
    assert_eq!(report.outcome, "unsent", "{report:?}");
    assert_eq!(report.iroh_peers, 1);
    assert_eq!(report.iroh_fetched, 0);

    for node in [phone, friend] {
        node.shutdown().await.expect("shutdown");
    }
}

/// A trail nobody carries has nowhere to go, and the wake builds no endpoint to find that out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_with_no_carrier_builds_nothing() {
    let phone = start_node().await;
    let friend = start_node().await;
    let carrier = start_node().await;
    paired(&phone, &friend, &carrier).await;
    phone.mint_wake_kit().await.expect("mint");

    let now = now_ms();
    let report = publish_wake(
        &phone.state_dir_for_tests().join("wake-kit"),
        &phone.identity_secret(),
        Some(fix_at(now)),
        false,
        now,
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(report.outcome, "unsent", "{report:?}");
    assert_eq!(report.iroh, "none");
    assert_eq!(report.iroh_ms, 0);

    for node in [phone, friend, carrier] {
        node.shutdown().await.expect("shutdown");
    }
}

/// A run of wakes in one process, as iOS keeps an extension process between pushes: each ends
/// well inside the old ten seconds, and none leaves its endpoint's tasks running.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wakes_in_one_process_are_quick_and_leave_nothing_running() {
    let phone = start_node().await;
    let friend = start_node().await;
    let carrier = start_node().await;
    paired(&phone, &friend, &carrier).await;
    carried_by(&phone, &carrier).await;
    let kit_dir = phone.state_dir_for_tests().join("wake-kit");
    let seed = phone.identity_secret();
    phone.mint_wake_kit().await.expect("mint");

    let metrics = tokio::runtime::Handle::current().metrics();
    let mut settled = Vec::new();
    for _ in 0..8 {
        let now = now_ms();
        let at = std::time::Instant::now();
        let report = publish_wake(
            &kit_dir,
            &seed,
            Some(fix_at(now - 500)),
            false,
            now,
            Duration::from_secs(20),
        )
        .await;
        assert_eq!(report.outcome, "published", "{report:?}");
        assert_eq!(report.iroh_fetched, 1);
        eprintln!(
            "wake ms={} tasks={}",
            at.elapsed().as_millis(),
            metrics.num_alive_tasks()
        );
        assert!(
            at.elapsed() < Duration::from_secs(3),
            "a wake does not wait on its own shutdown: {:?}",
            at.elapsed()
        );
        // The close runs on after the wake has answered.
        tokio::time::sleep(Duration::from_secs(4)).await;
        settled.push(metrics.num_alive_tasks());
    }
    // A close cut off part-way left about nine tasks behind per wake (some seventy here). The
    // three nodes in this process come and go by a few, so this is a ceiling and not an equality.
    let grew = settled.last().unwrap().saturating_sub(settled[0]);
    assert!(grew < 30, "tasks left running after each wake: {settled:?}");
    for node in [phone, friend, carrier] {
        node.shutdown().await.expect("shutdown");
    }
}
