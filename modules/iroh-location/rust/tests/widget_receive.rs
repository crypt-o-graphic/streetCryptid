//! A widget's receive (`src/widget_receive.rs`), end to end with a real second process: the
//! app's node stays up holding its stores, as a suspended app does, while another process pulls
//! friends' newest envelopes, opens them against the same sessions and returns the positions.
//! The app is then handed what that process opened.
//!
//! The second process is this test binary run again with `SC_WIDGET_DIR` set, which turns
//! `child_widget` from a no-op into the widget.

use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use iroh_location::delivery::DeliveryConfig;
use iroh_location::widget_receive::receive_in;
use iroh_location::{LocationFix, LocationNode};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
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

fn fix_at(ts: u64, lat: f64) -> LocationFix {
    LocationFix {
        lat,
        lon: 135.7681,
        accuracy_m: 6.0,
        heading_deg: 0.0,
        ts,
        state: None,
        published_delta_s: None,
        limits: None,
    }
}

/// `carrier` takes `author`'s trail from the author, as the stash does after a push.
async fn carry(author: &Arc<LocationNode>, carrier: &Arc<LocationNode>) {
    carrier
        .import_doc_ticket(author.doc_ticket().await.unwrap())
        .await
        .unwrap();
    carrier
        .sync_latest(vec![author.ticket().await.unwrap()], None)
        .await
        .unwrap();
}

async fn pull(author: &Arc<LocationNode>, via: &Arc<LocationNode>, reader: &Arc<LocationNode>) {
    reader
        .import_doc_ticket(author.doc_ticket().await.unwrap())
        .await
        .unwrap();
    reader
        .sync_latest(vec![via.ticket().await.unwrap()], None)
        .await
        .unwrap();
}

/// Pair them and get `friend` to where it can seal for `phone`.
async fn friend_who_can_send(
    phone: &Arc<LocationNode>,
    friend: &Arc<LocationNode>,
    carrier: &Arc<LocationNode>,
) {
    bootstrap_pair(phone, friend).await;
    if phone.endpoint_id() < friend.endpoint_id() {
        // The phone leads: the friend has no sending chain until it reads the phone once.
        let seq = phone.current_seq().await.unwrap() + 1;
        phone
            .docs_write_ratcheted(seq, fix_at(1, 35.0), vec![hex(&friend.endpoint_id())])
            .await
            .expect("the leader's first envelope");
        carry(phone, carrier).await;
        pull(phone, carrier, friend).await;
        friend.read_latest_ratcheted().await.expect("friend primes");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_widget() {
    let Ok(dir) = std::env::var("SC_WIDGET_DIR") else {
        return;
    };
    let seed = unhex(&std::env::var("SC_WIDGET_SEED").unwrap());
    let pull = std::env::var("SC_WIDGET_PULL").as_deref() == Ok("1");
    let read = receive_in(
        std::path::Path::new(&dir),
        &seed,
        pull,
        Duration::from_secs(15),
    )
    .await;
    let mut lats: Vec<String> = read.friends.iter().map(|f| f.lat.to_string()).collect();
    lats.sort();
    println!(
        "widget outcome={} opened={} answered={} lats={} error={}",
        read.outcome,
        read.opened,
        read.answered,
        lats.join(","),
        read.error.unwrap_or_default().replace(' ', "_"),
    );
}

/// What a child widget printed, by key.
struct Widget(String);

impl Widget {
    fn get(&self, key: &str) -> &str {
        self.0
            .split_whitespace()
            .find_map(|part| part.strip_prefix(&format!("{key}=")))
            .unwrap_or_else(|| panic!("no {key} in {:?}", self.0))
    }
}

fn widget(dir: &std::path::Path, seed: &[u8], pull: bool) -> Widget {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child_widget", "--nocapture", "--test-threads=1"])
        .env("SC_WIDGET_DIR", dir)
        .env("SC_WIDGET_SEED", hex(seed))
        .env("SC_WIDGET_PULL", if pull { "1" } else { "0" })
        .stdout(Stdio::piped())
        .output()
        .expect("run the widget");
    assert!(output.status.success(), "the widget's process failed");
    let out = String::from_utf8_lossy(&output.stdout);
    let line = out
        .lines()
        .find_map(|line| line.split("widget outcome=").nth(1))
        .unwrap_or_else(|| panic!("the widget printed nothing: {out}"));
    Widget(format!("outcome={line}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_process_receives_and_the_app_is_handed_what_it_opened() {
    let phone = start_node().await;
    let carrier = start_node().await;
    let now = now_ms();
    let mut friends = Vec::new();
    for i in 0..2 {
        let friend = start_node().await;
        friend_who_can_send(&phone, &friend, &carrier).await;
        let seq = friend.current_seq().await.unwrap() + 1;
        friend
            .docs_write_ratcheted(
                seq,
                fix_at(now - 1000, 36.0 + i as f64),
                vec![hex(&phone.endpoint_id())],
            )
            .await
            .expect("the friend publishes");
        carry(&friend, &carrier).await;
        // The app knows the friend's trail, as it does from pairing on.
        phone
            .import_doc_ticket(friend.doc_ticket().await.unwrap())
            .await
            .unwrap();
        friends.push(friend);
    }
    // The carrier is this phone's stash.
    phone
        .set_delivery_config(DeliveryConfig {
            peer_tickets: vec![carrier.ticket().await.unwrap()],
            stash_base_url: Some("http://127.0.0.1:1".into()),
            stash_psk: None,
            stash_receive_only: false,
        })
        .await
        .unwrap();
    phone
        .set_transport_config(iroh_location::transport::TransportConfig {
            relay_urls: vec!["https://127.0.0.1:1".into()],
            relay_auth_token: "test-token".into(),
            relay_enabled: true,
            ip_enabled: true,
            ble_enabled: false,
        })
        .await
        .unwrap();
    let dir = phone.state_dir_for_tests();
    let seed = phone.identity_secret();

    // Nothing opened yet: a read with no pull has nothing to show.
    let before = widget(&dir, &seed, false);
    assert_eq!(before.get("outcome"), "read", "{}", before.0);
    assert_eq!(
        before.0.split("lats=").nth(1).unwrap().split(' ').next(),
        Some("")
    );

    // The app is still up and holds every store. Another process pulls and opens.
    let pulled = widget(&dir, &seed, true);
    assert_eq!(pulled.get("outcome"), "pulled", "{}", pulled.0);
    assert_eq!(pulled.get("opened"), "2", "{}", pulled.0);
    assert_eq!(pulled.get("lats"), "36,37", "{}", pulled.0);

    // A later refresh with no pull shows the same, and a second pull opens nothing twice.
    let read = widget(&dir, &seed, false);
    assert_eq!(read.get("lats"), "36,37", "{}", read.0);
    let again = widget(&dir, &seed, true);
    assert_eq!(again.get("opened"), "0", "{}", again.0);
    assert_eq!(again.get("lats"), "36,37", "{}", again.0);

    // The app is handed both, though it opened neither.
    for friend in &friends {
        pull(friend, &carrier, &phone).await;
    }
    let handed = phone.read_latest_ratcheted().await.expect("the app reads");
    for friend in &friends {
        assert!(
            handed
                .iter()
                .any(|fix| fix.author == friend.endpoint_id() && fix.fix.ts == now - 1000),
            "the app must be handed what the widget opened: {handed:?}"
        );
    }

    for node in friends.into_iter().chain([phone, carrier]) {
        node.shutdown().await.expect("shutdown");
    }
}

/// No shared state: the widget says so and creates nothing.
#[tokio::test]
async fn a_widget_with_no_shared_state_is_not_ready_and_creates_none() {
    let dir = std::env::temp_dir().join(format!("sc-widget-none-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let read = receive_in(&dir, &[7u8; 32], true, Duration::from_secs(5)).await;
    assert_eq!(read.outcome, "not_ready", "{read:?}");
    assert!(!dir.exists());
}
