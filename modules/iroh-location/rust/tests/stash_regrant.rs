//! A stash that restarts between two publishes, seen from the phone.
//!
//! The hosted stash keeps its namespace list in memory. On 2026-12-13 it restarted half an hour
//! after an iPhone registered; the phone's next batch came back `UnknownNamespace`, and the phone
//! granted again on one task while pushing over iroh on another. The push was refused 45 ms before
//! the grant landed, nothing sent again, and iOS suspended the phone with a session restart its
//! friend never received. So: one publish has to be enough, whatever the stash forgot.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh_location::delivery::DeliveryConfig;
use iroh_location::gate::BatteryState;
use iroh_location::{LocationFix, LocationNode, RecipientKey, ReplicaListener};
use streetcryptid_repeater::stash_batch::{
    decode_request, encode_response, BatchResponse, PublishStatus, BATCH_PATH,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// Long enough that a push which does not wait for the grant is always refused first.
const GRANT_TAKES: Duration = Duration::from_millis(600);

/// What the stash knows. `registered` stands for "our namespace is granted": one phone, one trail.
#[derive(Default)]
struct Stash {
    registered: bool,
    /// The body of every registration, each holding one read ticket.
    grants: Vec<String>,
    /// Hashes of the sealed content held, which is what a friend would be able to fetch.
    stored: BTreeSet<Vec<u8>>,
    batches: Vec<PublishStatus>,
}

async fn serve(state: Arc<Mutex<Stash>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(answer(socket, state.clone()));
        }
    });
    url
}

async fn answer(mut socket: TcpStream, state: Arc<Mutex<Stash>>) {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let (head, body) = loop {
        let n = socket.read(&mut chunk).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        raw.extend_from_slice(&chunk[..n]);
        let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
            continue;
        };
        let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
        let len: usize = head
            .lines()
            .find_map(|l| l.strip_prefix("content-length:"))
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(0);
        if raw.len() >= split + 4 + len {
            break (head, raw[split + 4..split + 4 + len].to_vec());
        }
    };
    let (status, reply) = if head.starts_with("post /v1/namespaces ") {
        tokio::time::sleep(GRANT_TAKES).await;
        let mut stash = state.lock().unwrap();
        stash.registered = true;
        stash.grants.push(String::from_utf8(body).unwrap());
        (201, Vec::new())
    } else if head.starts_with(&format!("post {BATCH_PATH} ")) {
        let request = decode_request(&body).expect("a batch request");
        let mut stash = state.lock().unwrap();
        let status = if stash.registered {
            PublishStatus::Stored
        } else {
            PublishStatus::UnknownNamespace
        };
        if stash.registered {
            stash
                .stored
                .extend(request.publish.iter().map(|e| e.content.clone()));
        }
        if !request.publish.is_empty() {
            stash.batches.push(status);
        }
        let response = BatchResponse {
            published: vec![status; request.publish.len()],
            ..Default::default()
        };
        (200, encode_response(&response))
    } else {
        (409, Vec::new())
    };
    let head = format!(
        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        reply.len()
    );
    let _ = socket.write_all(head.as_bytes()).await;
    let _ = socket.write_all(&reply).await;
}

async fn start_node() -> Arc<LocationNode> {
    let node = LocationNode::new(None, None).expect("construct node");
    node.start(
        vec!["https://127.0.0.1:1".into()],
        "test-token".into(),
        false,
        true,
        false,
    )
    .await
    .expect("start node");
    node
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn publish(node: &LocationNode, at: u64, north: f64) {
    let fix = LocationFix {
        lat: 47.6 + north,
        lon: -122.3,
        accuracy_m: 5.0,
        heading_deg: 0.0,
        ts: at,
        state: None,
        published_delta_s: None,
        limits: None,
    };
    let battery = BatteryState {
        level: 1.0,
        charging: false,
        low_power: false,
    };
    let outcome = node
        .ingest_fix_within(fix, battery, 60_000, at, 25_000)
        .await
        .expect("ingest");
    assert_eq!(outcome.published, 1, "one slot, one envelope: {outcome:?}");
    assert_eq!(outcome.reached, 1, "sealed for the friend: {outcome:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_publish_reaches_a_stash_that_restarted_since_the_grant() {
    // The lower endpoint id is the ratchet initiator, so it can seal straight after the bootstrap.
    let mut nodes = [start_node().await, start_node().await];
    nodes.sort_by_key(|node| node.endpoint_id());
    let [phone, friend] = nodes;
    let (phone_id, friend_id) = (hex(&phone.endpoint_id()), hex(&friend.endpoint_id()));
    let ours = phone.begin_session(friend_id.clone()).await.unwrap();
    let theirs = friend.begin_session(phone_id.clone()).await.unwrap();
    phone
        .complete_session(friend_id.clone(), theirs)
        .await
        .unwrap();
    friend.complete_session(phone_id, ours).await.unwrap();
    phone
        .set_sharing_recipients(vec![friend_id.clone()], Vec::new())
        .await
        .unwrap();
    // With a key to seal to, the first drain writes a control record beside the fix.
    phone
        .set_recipient_keys(vec![RecipientKey {
            endpoint_id: friend_id,
            recv_public: hex(&friend.recv_public()),
        }])
        .await
        .unwrap();

    // The stash's iroh half: a live node that was never granted our trail, so a push to it ends in
    // `NotFound`, as it did on the night.
    let stash_endpoint = start_node().await;
    let state = Arc::new(Mutex::new(Stash::default()));
    let url = serve(state.clone()).await;
    phone
        .set_delivery_config(DeliveryConfig {
            peer_tickets: vec![stash_endpoint.ticket().await.unwrap()],
            stash_base_url: Some(url),
            stash_psk: None,
            stash_receive_only: false,
        })
        .await
        .unwrap();
    // The opt-in's own grant, which the restart below wipes out.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !state.lock().unwrap().registered {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("opting in grants our namespace");
    // Let every registration of that grant answer, so none lands after the restart.
    tokio::time::sleep(GRANT_TAKES).await;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    publish(&phone, now, 0.0).await;
    let before = state.lock().unwrap().stored.len();
    assert!(
        before > 1,
        "the fix and the control record beside it: {before}"
    );

    // The restart: grants and entries are gone, minutes after the last grant.
    *state.lock().unwrap() = Stash::default();
    publish(&phone, now + 60_000, 0.01).await;

    let stash = state.lock().unwrap();
    assert_eq!(
        stash.batches,
        [PublishStatus::UnknownNamespace, PublishStatus::Stored],
        "refused once, granted, then stored within the same publish"
    );
    assert!(
        stash.stored.len() >= before,
        "slots earlier batches stored are sent again too: {} < {before}",
        stash.stored.len()
    );
}

/// Whether the stash carries a friend is the friend's choice. Every phone used to register its
/// friends' namespaces beside its own, so one friend who carried there put everyone they knew on
/// the stash, whatever those people had chosen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_registers_its_own_namespaces_and_nobody_elses() {
    let (phone, friend) = (start_node().await, start_node().await);
    phone
        .import_doc_ticket(friend.doc_ticket().await.unwrap())
        .await
        .unwrap();
    phone
        .import_profile_ticket(friend.profile_ticket().await.unwrap())
        .await
        .unwrap();
    let state = Arc::new(Mutex::new(Stash::default()));
    let url = serve(state.clone()).await;
    let config = |receive_only| DeliveryConfig {
        peer_tickets: Vec::new(),
        stash_base_url: Some(url.clone()),
        stash_psk: None,
        stash_receive_only: receive_only,
    };

    // Reading: a stash that does not carry us is told about nobody, a new friend included.
    phone.set_delivery_config(config(true)).await.unwrap();
    phone
        .import_doc_ticket(friend.doc_ticket().await.unwrap())
        .await
        .unwrap();
    phone.grant_stash_now().await;
    tokio::time::sleep(GRANT_TAKES * 2).await;
    assert!(state.lock().unwrap().grants.is_empty());

    // Carrying: our trail and our profile.
    phone.set_delivery_config(config(false)).await.unwrap();
    phone
        .import_doc_ticket(friend.doc_ticket().await.unwrap())
        .await
        .unwrap();
    phone
        .import_profile_ticket(friend.profile_ticket().await.unwrap())
        .await
        .unwrap();
    tokio::time::sleep(GRANT_TAKES * 4).await;
    let namespace = |ticket: &str| {
        ticket
            .parse::<iroh_docs::DocTicket>()
            .expect("a docs ticket")
            .capability
            .id()
    };
    let granted: BTreeSet<_> = state
        .lock()
        .unwrap()
        .grants
        .iter()
        .map(|body| {
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            namespace(body["read_ticket"].as_str().unwrap())
        })
        .collect();
    let ours = BTreeSet::from([
        namespace(&phone.doc_ticket().await.unwrap()),
        namespace(&phone.profile_ticket().await.unwrap()),
    ]);
    assert_eq!(granted, ours);
}

/// Counts the announcements that name nobody: "the stash has answered the pull in flight".
#[derive(Default)]
struct Answers(std::sync::atomic::AtomicUsize);

impl ReplicaListener for Answers {
    fn on_friend_entries(&self, authors: Vec<Vec<u8>>) {
        if authors.is_empty() {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

/// The app's roster shows as updating until it hears this, so it must come for the pull an open
/// app makes, whether or not the stash had anything (or was there at all), and never for a
/// background runtime's budgeted one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_app_is_told_when_the_stash_has_answered() {
    use std::sync::atomic::Ordering::SeqCst;
    let phone = start_node().await;
    let answers = Arc::new(Answers::default());
    phone.watch_replica(answers.clone());
    let url = serve(Arc::new(Mutex::new(Stash::default()))).await;
    for (stash, heard) in [(url, 1), ("http://127.0.0.1:1".to_string(), 2)] {
        phone
            .set_delivery_config(DeliveryConfig {
                peer_tickets: Vec::new(),
                stash_base_url: Some(stash),
                stash_psk: None,
                stash_receive_only: false,
            })
            .await
            .unwrap();
        let pull = tokio::spawn({
            let phone = phone.clone();
            async move { phone.sync_latest(Vec::new(), None).await }
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            while answers.0.load(SeqCst) < heard {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("announced");
        pull.abort();
    }
    let _ = phone.pull_latest(Vec::new(), Some(500), None).await;
    assert_eq!(answers.0.load(SeqCst), 2, "a background pull says nothing");
}
