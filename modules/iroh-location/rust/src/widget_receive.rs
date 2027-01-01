//! The app's receive, run by a process that is not the app and has no node
//! (`docs/social/ONE-PATH.md`): an iOS widget refresh.
//!
//! It opens the node's state directory, which every process of the app shares under one lock,
//! pulls friends' newest envelopes into a replica in memory (`friend_peek::pull_sealed`), opens
//! them with the one receive ([`crate::receive_into`]) against the real sessions, and returns
//! each friend's newest position as the session store holds it. Whatever it opens is kept
//! there, so the app's next read is handed it and nothing is opened twice.
//!
//! With `pull: false` nothing is dialled and no key is used: it is a read of what the app, a
//! background pull or an earlier refresh already opened.
//!
//! A position here is the current one and nothing else. There is one per friend, the next
//! replaces it, and removing the friend removes it; nothing in this module writes a position
//! anywhere else.

use std::path::Path;
use std::time::{Duration, Instant};

use iroh::EndpointAddr;
use iroh_tickets::endpoint::EndpointTicket;

use crate::friend_peek::{self, PeekPlan};
use crate::wake_publish::{short, OwnRuntime};
use crate::{delivery, ns_book, relay, repeater, session_store, sessions, transport};

/// A friend's newest position, as this device last opened it.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FriendPosition {
    /// The friend's endpoint id, lowercase hex.
    pub endpoint: String,
    pub lat: f64,
    pub lon: f64,
    pub accuracy_m: f64,
    /// When the position was measured (ms).
    pub ts: u64,
    /// When the friend's phone sealed the envelope carrying it (ms): the last proof it was
    /// alive. Equal to `ts` from a sender that does not say.
    pub sealed_ms: u64,
    /// `FIX_STATE_*`, when the sender said.
    pub state: Option<u8>,
    /// `LIMIT_*` bits, when the sender said.
    pub limits: Option<u8>,
    /// When this device opened it (ms).
    pub received_ms: u64,
}

/// What one widget refresh did.
#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct WidgetRead {
    /// `read` (positions returned, nothing dialled) | `pulled` (a pull ran; see `opened`) |
    /// `not_ready` (the state cannot be used from here: `error` says what is missing).
    pub outcome: String,
    pub friends: Vec<FriendPosition>,
    /// Friend namespaces asked for, and how many answered with content.
    pub namespaces: u32,
    pub answered: u32,
    /// Envelopes this refresh opened.
    pub opened: u32,
    pub total_ms: u64,
    pub error: Option<String>,
}

fn not_ready(error: String) -> WidgetRead {
    WidgetRead {
        outcome: "not_ready".to_owned(),
        error: Some(error),
        ..WidgetRead::default()
    }
}

/// [`receive_in`] for the platform: the state ROOT (the directory the app's node keeps
/// per-identity state under).
#[uniffi::export(async_runtime = "tokio")]
pub async fn widget_receive(
    state_root: String,
    identity_seed: Vec<u8>,
    pull: bool,
    budget_ms: u64,
) -> WidgetRead {
    let work = async move {
        let scope = match <[u8; 32]>::try_from(identity_seed.as_slice()) {
            Ok(seed) => crate::encode_hex(iroh::SecretKey::from_bytes(&seed).public().as_bytes()),
            Err(_) => return not_ready("identity seed is not 32 bytes".to_owned()),
        };
        receive_in(
            &Path::new(&state_root).join(scope),
            &identity_seed,
            pull,
            Duration::from_millis(budget_ms),
        )
        .await
    };
    // On a runtime of its own, which ends with it, for the reason a wake has one: iOS keeps
    // the process, and an endpoint does not go quietly (`wake_publish::OwnRuntime`).
    match OwnRuntime::new() {
        Ok(runtime) => runtime.run_any(work, not_ready).await,
        Err(_) => work.await,
    }
}

/// Receive against the state in `state_dir`: pull when asked, open what came, and return every
/// friend's newest position. Never creates the state directory.
pub async fn receive_in(
    state_dir: &Path,
    identity_seed: &[u8],
    pull: bool,
    budget: Duration,
) -> WidgetRead {
    let started = Instant::now();
    let span = tracing::info_span!(
        "widget.receive",
        widget.pull = pull,
        widget.outcome = tracing::field::Empty,
        widget.friends = tracing::field::Empty,
        widget.namespaces = tracing::field::Empty,
        widget.answered = tracing::field::Empty,
        widget.opened = tracing::field::Empty,
        widget.total_ms = tracing::field::Empty,
        widget.error = tracing::field::Empty,
    );
    let mut read = {
        use tracing::Instrument;
        run(state_dir, identity_seed, pull, budget)
            .instrument(span.clone())
            .await
    };
    read.total_ms = started.elapsed().as_millis() as u64;
    span.record("widget.outcome", read.outcome.as_str());
    span.record("widget.friends", read.friends.len());
    span.record("widget.namespaces", read.namespaces);
    span.record("widget.answered", read.answered);
    span.record("widget.opened", read.opened);
    span.record("widget.total_ms", read.total_ms);
    if let Some(error) = &read.error {
        span.record("widget.error", error.as_str());
    }
    read
}

/// Who to pull friends' trails from: the stash, and the repeaters carrying ours. Never a
/// friend's phone: it is asleep, and a widget cannot wait.
fn pull_peers(state_dir: &Path, author: &[u8; 32]) -> Vec<EndpointAddr> {
    let Ok(delivery) = delivery::DeliveryStore::open(state_dir) else {
        return Vec::new();
    };
    let config = delivery.get();
    // The stash is first in the list when it is configured, read-only or not: a pull uses it
    // either way (`DeliveryConfig::peer_tickets`).
    let mut peers: Vec<EndpointAddr> = config
        .stash_base_url
        .as_ref()
        .and(config.peer_tickets.first())
        .and_then(|ticket| ticket.parse::<EndpointTicket>().ok())
        .map(|ticket| relay::scrub_addr(ticket.endpoint_addr().clone()))
        .into_iter()
        .collect();
    if let Ok(rosters) = repeater::RosterBook::open(state_dir) {
        peers.extend(repeater::push_carriers(&rosters.states(), author, &peers));
    }
    peers
}

async fn run(state_dir: &Path, identity_seed: &[u8], pull: bool, budget: Duration) -> WidgetRead {
    let Ok(identity_seed) = <[u8; 32]>::try_from(identity_seed) else {
        return not_ready("identity seed is not 32 bytes".to_owned());
    };
    let author = *iroh::SecretKey::from_bytes(&identity_seed)
        .public()
        .as_bytes();
    if !state_dir.join("sessions").is_dir() {
        return not_ready("no shared state".to_owned());
    }
    let mut read = WidgetRead {
        outcome: "read".to_owned(),
        ..WidgetRead::default()
    };

    // Pull before the sessions are opened. A session store has one holder per process, and
    // where a widget shares a process with the app (Android) a node starting while this one
    // was held would be refused; so it is held for the receive alone, not for the dial.
    let mut sealed = Vec::new();
    if pull {
        let namespaces: Vec<[u8; 32]> =
            match ns_book::NamespaceBook::open(state_dir, ns_book::TRAIL_BOOK_FILE) {
                Ok(book) => book.friends().iter().map(|f| f.namespace).collect(),
                Err(error) => return not_ready(short(error)),
            };
        let transport = transport::TransportStore::open(state_dir)
            .ok()
            .and_then(|store| store.get().ok());
        let peers = pull_peers(state_dir, &author);
        read.namespaces = namespaces.len() as u32;
        if let (Some(transport), false, false) =
            (transport, namespaces.is_empty(), peers.is_empty())
        {
            let plan = PeekPlan {
                namespaces,
                peers,
                relay_urls: transport.relay_urls,
                relay_auth_token: transport.relay_auth_token,
                relay_enabled: transport.relay_enabled,
                batch: 0,
            };
            let (pulled, report) = friend_peek::pull_sealed(&plan, budget).await;
            sealed = pulled;
            read.outcome = "pulled".to_owned();
            read.answered = report.ns_content_ready;
            read.error = report.error;
        }
    }

    let manager = match session_store::SessionStore::open(state_dir, &identity_seed) {
        Ok(store) => sessions::SessionManager::new(store, author),
        Err(error) => return not_ready(short(error)),
    };
    if !sealed.is_empty() {
        read.opened = crate::receive_into(&manager, &author, sealed, None)
            .await
            .len() as u32;
    }
    read.friends = positions_of(&manager);
    read
}

/// The newest position the sessions hold for each friend: one each, which is all there is.
pub(crate) fn positions_of(manager: &sessions::SessionManager) -> Vec<FriendPosition> {
    manager
        .latest_positions()
        .into_iter()
        .filter_map(|(peer, latest)| {
            let fix = crate::decode_fix_payload(&latest.payload).ok()??;
            let sealed_ms = fix
                .published_delta_s
                .map_or(fix.ts, |delta| fix.ts + u64::from(delta) * 1000);
            Some(FriendPosition {
                endpoint: crate::encode_hex(&peer),
                lat: fix.lat,
                lon: fix.lon,
                accuracy_m: fix.accuracy_m,
                ts: fix.ts,
                sealed_ms,
                state: fix.state,
                limits: fix.limits,
                received_ms: latest.received_ms,
            })
        })
        .collect()
}
