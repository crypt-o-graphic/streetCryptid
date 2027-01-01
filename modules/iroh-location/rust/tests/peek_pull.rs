//! The widget's pull itself (`friend_peek::pull_sealed`), in this process: what it does when
//! some of what it asks for cannot be had. (`tests/friend_peek.rs` runs the same pull in the
//! `peek-probe` binary for its memory, and so needs the `cli` feature; this needs nothing.)

use std::sync::Arc;
use std::time::Duration;

use iroh_location::friend_peek::{pull_sealed, PeekPlan};
use iroh_location::{LocationFix, LocationNode};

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
