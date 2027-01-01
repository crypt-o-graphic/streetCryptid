//! A wake's drain (`src/wake_drain.rs`), end to end with a real second process: the app's node
//! stays up holding its stores, as a suspended app does, while another process runs the app's
//! drain over the same state directory and a friend reads what it sent. Then the app carries on,
//! on the counter, the ratchet and the trail log the wake left.
//!
//! The second process is this test binary run again with `SC_WAKE_DRAIN_DIR` set, which turns
//! `child_wake` from a no-op into the wake. It stands in for the iOS Location Push Service
//! Extension.

use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use iroh_location::delivery::DeliveryConfig;
use iroh_location::gate::BatteryState;
use iroh_location::wake_drain::drain_wake;
use iroh_location::{LocationFix, LocationNode, FIX_STATE_LIVE};

const INTERVAL_MS: u64 = 60_000;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len() / 2)
        .map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn battery() -> BatteryState {
    BatteryState {
        level: 0.8,
        charging: false,
        low_power: false,
    }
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_wake() {
    let Ok(dir) = std::env::var("SC_WAKE_DRAIN_DIR") else {
        return;
    };
    let seed = unhex(&std::env::var("SC_WAKE_SEED").unwrap());
    let fix = std::env::var("SC_WAKE_FIX")
        .ok()
        .filter(|raw| !raw.is_empty())
        .map(|raw| {
            let (ts, lat) = raw.split_once(',').unwrap();
            fix_at(ts.parse().unwrap(), lat.parse().unwrap())
        });
    let report = drain_wake(
        std::path::Path::new(&dir),
        &seed,
        fix,
        battery(),
        Some(INTERVAL_MS),
        now_ms(),
        Duration::from_secs(25),
    )
    .await;
    println!(
        "wake outcome={} seq={} fetched={} recipients={} state={} error={}",
        report.outcome,
        report.seq.map_or("-".into(), |seq| seq.to_string()),
        report.iroh_fetched,
        report.recipients,
        report.fix_state.map_or("-".into(), |s| s.to_string()),
        report.error.unwrap_or_default().replace(' ', "_"),
    );
}

/// What a child wake printed, by key.
struct Wake(String);

impl Wake {
    fn get(&self, key: &str) -> &str {
        self.0
            .split_whitespace()
            .find_map(|part| part.strip_prefix(&format!("{key}=")))
            .unwrap_or_else(|| panic!("no {key} in {:?}", self.0))
    }
}

fn wake(dir: &std::path::Path, seed: &[u8], fix: Option<(u64, f64)>) -> Wake {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child_wake", "--nocapture", "--test-threads=1"])
        .env("SC_WAKE_DRAIN_DIR", dir)
        .env("SC_WAKE_SEED", hex(seed))
        .env(
            "SC_WAKE_FIX",
            fix.map_or(String::new(), |(ts, lat)| format!("{ts},{lat}")),
        )
        .stdout(Stdio::piped())
        .output()
        .expect("run the wake");
    assert!(output.status.success(), "the wake's process failed");
    let out = String::from_utf8_lossy(&output.stdout);
    let line = out
        .lines()
        .find_map(|line| line.split("wake outcome=").nth(1))
        .unwrap_or_else(|| panic!("the wake printed nothing: {out}"));
    Wake(format!("outcome={line}"))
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
            .docs_write_ratcheted(0, fix_at(1, 35.0), vec![hex(&phone.endpoint_id())])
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
            stash_base_url: Some("http://127.0.0.1:1".into()),
            stash_psk: None,
            stash_receive_only: false,
        })
        .await
        .unwrap();
}

/// What `friend` reads of `phone` after pulling from `carrier`.
async fn friend_reads(
    phone: &Arc<LocationNode>,
    carrier: &Arc<LocationNode>,
    friend: &Arc<LocationNode>,
) -> Vec<LocationFix> {
    pull(phone, carrier, friend).await;
    friend
        .read_latest_ratcheted()
        .await
        .expect("friend reads")
        .into_iter()
        .filter(|event| event.author == phone.endpoint_id())
        .map(|event| event.fix)
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_process_runs_the_apps_drain_and_the_app_carries_on() {
    let phone = start_node().await;
    let friend = start_node().await;
    let carrier = start_node().await;
    paired(&phone, &friend, &carrier).await;
    carried_by(&phone, &carrier).await;
    let dir = phone.state_dir_for_tests();
    let seed = phone.identity_secret();

    // The app publishes once, so the gate holds a position and a slot.
    let start = now_ms() - 5 * INTERVAL_MS;
    let first = phone
        .ingest_fix(fix_at(start, 35.0), battery(), INTERVAL_MS, start)
        .await
        .expect("the app's own publish");
    assert_eq!(first.reached, 1, "{first:?}");
    let app_seq = phone.current_seq().await.unwrap();
    assert_eq!(friend_reads(&phone, &carrier, &friend).await.len(), 1);
    phone.take_own_published().await.unwrap();

    // The app is still up and holds every store. Another process takes a fresh position.
    let at = now_ms() - 500;
    let woke = wake(&dir, &seed, Some((at, 35.004)));
    assert_eq!(woke.get("outcome"), "published", "{}", woke.0);
    assert_eq!(woke.get("fetched"), "1", "the carrier collected the bytes");
    assert_eq!(woke.get("recipients"), "1");
    assert_eq!(woke.get("state"), FIX_STATE_LIVE.to_string());
    let wake_seq: u64 = woke.get("seq").parse().unwrap();
    assert!(wake_seq > app_seq, "the wake took the next counter value");

    // The friend opens it: sealed by the real ratchet, one step past the app's.
    let read = friend_reads(&phone, &carrier, &friend).await;
    assert!(
        read.iter().any(|fix| fix.ts == at),
        "the friend must open the wake's envelope: {read:?}"
    );

    // The app sees what the wake did, with nothing copied back: the counter, its own trail,
    // and the gate's position.
    assert_eq!(phone.current_seq().await.unwrap(), wake_seq);
    let own = phone.take_own_published().await.unwrap();
    assert!(
        own.iter().any(|item| item.seq == wake_seq),
        "the wake's position is in the app's own trail"
    );
    assert!(phone.last_seal_report().await.unwrap().is_some());

    // The slot is covered now: a second wake has nothing to send.
    let again = wake(&dir, &seed, None);
    assert_eq!(again.get("outcome"), "nothing_due", "{}", again.0);

    // The app carries on past the wake, and the friend still opens what it sends.
    let later = now_ms() + 2 * INTERVAL_MS;
    let next = phone
        .ingest_fix(fix_at(later, 35.008), battery(), INTERVAL_MS, later)
        .await
        .expect("the app publishes after the wake");
    assert!(next.reached >= 1, "{next:?}");
    assert!(phone.current_seq().await.unwrap() > wake_seq);
    let read = friend_reads(&phone, &carrier, &friend).await;
    assert!(
        read.iter().any(|fix| fix.ts == later),
        "the friend opens the app's next envelope: {read:?}"
    );

    for node in [phone, friend, carrier] {
        node.shutdown().await.expect("shutdown");
    }
}

/// A state directory the app has never used from this build: the wake says what is missing and
/// creates nothing.
#[tokio::test]
async fn a_wake_with_no_shared_state_is_not_ready_and_creates_none() {
    let dir = std::env::temp_dir().join(format!("sc-wake-drain-none-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let report = drain_wake(
        &dir,
        &[7u8; 32],
        None,
        battery(),
        None,
        now_ms(),
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(report.outcome, "not_ready", "{report:?}");
    assert!(!dir.exists(), "a wake never creates the state directory");

    std::fs::create_dir_all(&dir).unwrap();
    let report = drain_wake(
        &dir,
        &[7u8; 32],
        None,
        battery(),
        None,
        now_ms(),
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(report.outcome, "not_ready", "{report:?}");
    assert!(report.error.unwrap().contains("trail author"));
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    let _ = std::fs::remove_dir_all(&dir);
}
