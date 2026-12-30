//! A widget-style receive (`src/friend_peek.rs`) end to end on real nodes: friends publish, a
//! carrier holds their trails, a process with no replica pulls the sealed slots, and they are
//! opened and kept by the one receive the app uses (`LocationNode::receive_sealed`), so the app
//! is handed them afterwards.
//!
//! The pull runs in the `peek-probe` binary, a process of its own, for the reason a widget is
//! one: it has none of the phone's stores. It also makes the peak memory it prints mean
//! something. Run with `--features cli -- --nocapture` to see the numbers.

use std::sync::Arc;

use std::time::Duration;

use iroh_location::friend_peek::{pull_sealed, PeekPlan};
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

struct Probe {
    rounds: Vec<String>,
    sealed: Vec<Vec<u8>>,
}

fn probe(carrier_ticket: &str, rounds: u32, namespaces: &[[u8; 32]]) -> Probe {
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_peek-probe"));
    command
        .arg(carrier_ticket)
        .arg("15000")
        .arg(rounds.to_string());
    for ns in namespaces {
        command.arg(hex(ns));
    }
    let output = command.output().expect("run peek-probe");
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{text}");
    Probe {
        rounds: text
            .lines()
            .filter(|line| line.starts_with("round") || line.starts_with("start"))
            .map(str::to_owned)
            .collect(),
        sealed: text
            .lines()
            .filter_map(|line| line.strip_prefix("sealed "))
            .map(unhex)
            .collect(),
    }
}

async fn peek_n_friends(n: usize, rounds: u32) {
    let phone = start_node().await;
    let carrier = start_node().await;
    let mut friends = Vec::new();
    let mut namespaces = Vec::new();
    let now = now_ms();
    for i in 0..n {
        let friend = start_node().await;
        friend_who_can_send(&phone, &friend, &carrier).await;
        let seq = friend.current_seq().await.unwrap() + 1;
        friend
            .docs_write_ratcheted(
                seq,
                fix_at(now - 1000, 35.0 + i as f64),
                vec![hex(&phone.endpoint_id())],
            )
            .await
            .expect("the friend publishes");
        carry(&friend, &carrier).await;
        namespaces
            .push(PeekPlan::namespace_of(&friend.doc_ticket().await.unwrap()).expect("namespace"));
        friends.push(friend);
    }

    let ticket = carrier.ticket().await.unwrap();
    let ns = namespaces.clone();
    let out = tokio::task::spawn_blocking(move || probe(&ticket, rounds, &ns))
        .await
        .unwrap();
    for line in &out.rounds {
        println!("friends={n} {line}");
    }

    // The widget's receive: the same open-and-keep the app runs, on envelopes it pulled itself.
    // (The phone's node stands in for the widget's sessions: one state directory, one lock.)
    let received = phone
        .receive_sealed(out.sealed.clone())
        .await
        .expect("receive");
    assert_eq!(
        received.len(),
        n,
        "one position per friend: {:?}",
        out.rounds
    );
    for (i, friend) in friends.iter().enumerate() {
        let got = received
            .iter()
            .find(|event| event.author == friend.endpoint_id())
            .expect("this friend's position");
        assert_eq!(got.fix.as_ref().expect("a position").lat, 35.0 + i as f64);
    }
    // The key is spent: the same bytes open nothing a second time.
    let again = phone
        .receive_sealed(out.sealed)
        .await
        .expect("receive again");
    assert!(again.is_empty());

    // And the app, later, is handed every one of them though it opened none itself.
    for friend in &friends {
        pull(friend, &carrier, &phone).await;
    }
    let read = phone.read_latest_ratcheted().await.expect("the app reads");
    for friend in &friends {
        assert!(
            read.iter()
                .any(|fix| fix.author == friend.endpoint_id() && fix.fix.ts == now - 1000),
            "the app must be handed what the widget opened"
        );
    }
    assert!(phone.read_latest_ratcheted().await.unwrap().is_empty());
    drop(namespaces);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_widget_style_receive_reads_two_friends_and_the_app_is_handed_them() {
    peek_n_friends(2, 1).await;
}

/// The measurement: a full friend list, and the same process refreshing eight times.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement, not a check: run with --ignored --nocapture"]
async fn measure_eleven_friends_over_eight_refreshes() {
    let friends = std::env::var("PEEK_FRIENDS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(11);
    peek_n_friends(friends, 8).await;
}

/// What a real friend list looks like to a widget: most trails are at the carrier, one is not
/// (a friend who keeps theirs off the stash), and one of the peers asked is a repeater that is
/// switched off. Neither may cost the friends who can be read their turn, or the pass its
/// whole budget.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_uncarried_trail_and_a_dead_carrier_do_not_starve_the_rest() {
    let phone = start_node().await;
    let carrier = start_node().await;
    let mut carried = Vec::new();
    let mut friends = Vec::new();
    for i in 0..4 {
        let friend = start_node().await;
        friend_who_can_send(&phone, &friend, &carrier).await;
        let seq = friend.current_seq().await.unwrap() + 1;
        friend
            .docs_write_ratcheted(
                seq,
                fix_at(now_ms(), 35.0 + i as f64),
                vec![hex(&phone.endpoint_id())],
            )
            .await
            .expect("the friend publishes");
        carry(&friend, &carrier).await;
        carried.push(PeekPlan::namespace_of(&friend.doc_ticket().await.unwrap()).unwrap());
        friends.push(friend);
    }
    // Nobody asked holds this one, and it is first in the book.
    let mut namespaces = vec![[7u8; 32]];
    namespaces.extend(carried);
    let dead = iroh::EndpointAddr::new(iroh::SecretKey::generate().public());
    let ticket: iroh_tickets::endpoint::EndpointTicket =
        carrier.ticket().await.unwrap().parse().unwrap();
    let plan = PeekPlan {
        namespaces,
        peers: vec![ticket.endpoint_addr().clone(), dead],
        relay_urls: Vec::new(),
        relay_auth_token: String::new(),
        relay_enabled: false,
        batch: 0,
    };
    // A budget shorter than the dead carrier takes to fail: the trail nobody holds is still
    // waiting when it runs out, and everyone else must have been read by then.
    let (sealed, report) = pull_sealed(&plan, Duration::from_millis(1_500)).await;
    println!("{report:?}");
    assert_eq!(sealed.len(), 4, "every carried friend was read: {report:?}");
    for node in friends.into_iter().chain([phone, carrier]) {
        node.shutdown().await.unwrap();
    }
}
