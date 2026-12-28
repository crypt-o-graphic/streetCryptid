//! One publish from a process that holds none of the app's stores: the iOS Location Push Service
//! Extension, woken by a push while the app is suspended (`docs/social/LOCATION-PUSH-PLAN.md`).
//!
//! It spends one ticket from the wake kit (`wake_kit.rs`) and sends what the app's own drain
//! would have sent, by the road the app's drain takes: an **iroh-docs push** to the stash and to
//! the repeaters carrying our trail, through [`TrailDocs::push`], on a replica that lives in
//! memory for this one wake and holds only our namespace. Each of those is an iroh-docs replica of
//! our trail, so from there the entry reaches every friend that pulls it, exactly as one the app
//! published. The wake then stays up until a peer has collected the entry's bytes, because a
//! peer holding only the record cannot serve it.
//!
//! The endpoint has a throwaway identity. iroh-docs admits a sync by namespace, and the app's
//! identity may still be bound to a relay by the suspended app.
//!
//! There is no HTTP road. The stash's batch endpoint is being shut down; a wake that used it
//! would publish to nobody the day it goes.
//!
//! # What it reports
//!
//! This runs for seconds, in a process iOS may end at any point, on a phone nobody is holding.
//! So every step lands in a [`WakeReport`] the caller turns into durable counters (a wake that
//! dies before it ships a span must still be counted), and the same fields go on one `wake.push`
//! span with `wake.bind`, the app's own `trail.push` and `wake.fetch_wait` under it.

use std::future::Future;
use std::path::Path;
use std::time::{Duration, Instant};

use iroh::{protocol::Router, Endpoint, EndpointAddr, SecretKey};
use iroh_blobs::provider::events::{
    ConnectMode, EventMask, EventSender, ProviderMessage, RequestMode, RequestUpdate,
};
use iroh_blobs::{store::mem::MemStore, BlobsProtocol};
use iroh_gossip::net::Gossip;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tracing::Instrument;

use crate::docs::{PeerOutcome, PushReport, TrailDocs};
use crate::wake_kit::{Empty, KitError, KitStore, Published, Spend, Ticket, WakePlan};
use crate::{
    gate, relay, telemetry, LocationFix, StoredFix, FIX_STATE_LIVE, FIX_STATE_NO_FIX,
    FIX_STATE_PARKED, LIMIT_LOW_BATTERY,
};

/// An iroh push is not started with less than this left: binding an endpoint, reaching a relay
/// and one reconciliation do not fit in less, and a push cut off mid-way tells nobody anything.
pub(crate) const IROH_MIN_BUDGET: Duration = Duration::from_secs(6);
/// Kept back from the budget for closing the endpoint and for the caller to record the outcome.
pub(crate) const WIND_DOWN: Duration = Duration::from_secs(2);
const ENDPOINT_BIND_TIMEOUT: Duration = Duration::from_secs(8);
const ROUTER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(1);
/// What the wake's own runtime gets to stop its threads. Only a blocking call can use it up: tasks
/// are dropped where they stand.
const RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(500);
/// The most a wake stays up after a push for peers to collect the entry's bytes.
const FETCH_LINGER: Duration = Duration::from_secs(5);
/// Once somebody holds the bytes and no transfer is open, the wake waits this long for another
/// peer to ask and then goes. A peer that reconciled may fetch from the stash rather than from
/// us, or not at all; waiting for it runs the whole linger.
const FETCH_QUIET: Duration = Duration::from_secs(1);
/// What the other carriers get once the first has the entry (the app's pushes give friends
/// `docs::PUSH_GRACE_AFTER_SETTLE`). A wake dials only the stash and repeaters, and an offline
/// repeater cost every wake the full three seconds with the radio up (2026-12-21/22).
const SETTLE_GRACE: Duration = Duration::from_secs(1);

/// Transfers of the entry's bytes seen by this wake's blob provider.
#[derive(Debug, Clone, Default, PartialEq)]
struct Fetches {
    /// The peers a transfer ran to completion for. By peer, not by transfer: one peer may fetch
    /// once or several times.
    collectors: HashSet<[u8; 32]>,
    /// Requests received and not yet ended either way.
    open: u32,
}

/// Wait for peers to collect the bytes: until every peer in `want` has, or one has and nothing
/// has been open for [`FETCH_QUIET`], or `limit` ran out.
async fn fetches_settled(
    seen: &mut tokio::sync::watch::Receiver<Fetches>,
    want: &HashSet<[u8; 32]>,
    limit: Duration,
) {
    let all = async {
        loop {
            let (done, quiet) = {
                let now = seen.borrow_and_update();
                (
                    want.is_subset(&now.collectors),
                    !now.collectors.is_empty() && now.open == 0,
                )
            };
            if done {
                return;
            }
            if quiet {
                // Go unless something changes first.
                match tokio::time::timeout(FETCH_QUIET, seen.changed()).await {
                    Err(_) | Ok(Err(_)) => return,
                    Ok(Ok(())) => continue,
                }
            }
            if seen.changed().await.is_err() {
                return;
            }
        }
    };
    let _ = tokio::time::timeout(limit, all).await;
}

/// What one wake did. Every field is meant to be read on a dashboard, by someone who cannot ask
/// the phone.
#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct WakeReport {
    /// `published` (a carrier holds the envelope and its bytes) | `unsent` (sealed, and nobody
    /// took it: see `iroh`) |
    /// `stale_kit` (the app published while this wake ran) | `no_kit` | `kit_expired` |
    /// `kit_used_up` | `all_lapsed` | `kit_unreadable` | `no_position` | `seal_failed`.
    pub outcome: String,
    /// The envelope's `seq`, once a ticket was taken.
    pub seq: Option<u64>,
    /// Friends the envelope was sealed for.
    pub recipients: u32,
    /// Tickets left in the kit after this wake.
    pub tickets_left: u32,
    /// How long ago the app minted the kit: how long the app has been silent.
    pub kit_age_ms: u64,
    /// Whether the position was measured on this wake, or is the app's last one sent again.
    pub fresh_fix: bool,
    /// `FIX_STATE_*` as stamped on the envelope.
    pub fix_state: Option<u8>,
    /// `pushed` | `none` (our trail has no carrier: no stash and no repeater) | `skipped` (no
    /// time left) | `bind_failed` | `failed`.
    pub iroh: String,
    pub iroh_peers: u32,
    /// Peers that finished a reconciliation: they hold the entry's record.
    pub iroh_finished: u32,
    /// Of those, how many then fetched its bytes from us before the wake ended. Only these can
    /// serve it.
    pub iroh_fetched: u32,
    pub iroh_ms: u64,
    /// The whole call, kit read to last byte.
    pub total_ms: u64,
    /// The first error met, shortened. Never a key, a token or a position.
    pub error: Option<String>,
}

impl WakeReport {
    /// Whether a durable carrier holds the envelope.
    pub fn delivered(&self) -> bool {
        self.iroh_fetched > 0
    }
}

/// What the extension itself saw of one wake, start to finish: the half of the story the publish
/// cannot know. One `wake.extension` span per wake, recorded last.
#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct WakeExtensionEvent {
    /// How the wake ended: the publish's `outcome`, or `not_authorized`, `locked` (before the
    /// first unlock: the kit and the keys cannot be read), `no_identity`, `disabled`,
    /// `terminated` (iOS called `serviceExtensionWillTerminate` first).
    pub outcome: String,
    /// `fresh` | `timeout` | `error` | `denied` | `skipped`.
    pub fix: String,
    /// How long Core Location took to answer.
    pub fix_wait_ms: u64,
    pub fix_accuracy_m: Option<f64>,
    /// How old the position was when it arrived.
    pub fix_age_ms: Option<u64>,
    /// `always` | `when_in_use` | `denied` | `restricted` | `not_determined`.
    pub authorization: String,
    pub precise: Option<bool>,
    /// What the publish was given to work with.
    pub budget_ms: u64,
    /// The whole wake, from `didReceiveLocationPushPayload` to its completion handler.
    pub wall_ms: u64,
    /// CPU this process used during the wake.
    pub cpu_ms: Option<u64>,
    /// `task_vm_info.phys_footprint` at the end: what the extension's memory limit is judged by.
    pub footprint_bytes: Option<u64>,
    pub footprint_peak_bytes: Option<u64>,
    /// `os_proc_available_memory()` at the end: how far from the limit.
    pub available_bytes: Option<u64>,
    pub low_power: Option<bool>,
    pub battery_pct: Option<u32>,
    /// Wakes this process has served since it started: above 1 means iOS reused the process.
    pub wakes_in_process: u32,
    /// Seconds since the wake before this one, across processes. `None` on the first.
    pub since_last_wake_s: Option<u64>,
    /// Wakes that began and never recorded an ending, counted since the last one that did.
    pub unfinished_before: u32,
    /// The extension's bundle version, which after an app update can lag the app's.
    pub build: Option<String>,
}

/// Record one wake as the extension saw it. See [`WakeExtensionEvent`].
#[uniffi::export]
pub fn record_wake_extension(event: WakeExtensionEvent) {
    tracing::info_span!(
        "wake.extension",
        wake.outcome = event.outcome.as_str(),
        wake.fix = event.fix.as_str(),
        wake.fix_wait_ms = event.fix_wait_ms,
        wake.fix_accuracy_m = event.fix_accuracy_m,
        wake.fix_age_ms = event.fix_age_ms,
        wake.authorization = event.authorization.as_str(),
        wake.precise = event.precise,
        wake.budget_ms = event.budget_ms,
        wake.wall_ms = event.wall_ms,
        wake.cpu_ms = event.cpu_ms,
        memory.footprint_bytes = event.footprint_bytes,
        memory.footprint_peak_bytes = event.footprint_peak_bytes,
        memory.available_bytes = event.available_bytes,
        wake.low_power = event.low_power,
        wake.battery_pct = event.battery_pct,
        wake.wakes_in_process = event.wakes_in_process,
        wake.since_last_wake_s = event.since_last_wake_s,
        wake.unfinished_before = event.unfinished_before,
        wake.build = event.build.as_deref(),
    )
    .in_scope(|| {});
}

/// A runtime for one wake, so that nothing a wake starts is there for the next.
///
/// iOS keeps the extension's process and starts later wakes in it, and an endpoint does not go
/// quietly. A close cut off by [`ROUTER_SHUTDOWN_TIMEOUT`] leaves iroh's tasks running for good
/// (iroh takes the endpoint for one that is closing already, even when its last handle is dropped),
/// and iroh-util's connection pool, which the blob downloader starts, holds a sender to itself and
/// never ends, with an endpoint inside. Fifteen wakes in one process on an iPhone SE took its peak
/// from 8.5 to 17.5 MB, of the roughly 25 MB iOS allows an extension. Those tasks also held the
/// `wake.push` span open, so no wake ever exported one.
pub(crate) struct OwnRuntime(Option<tokio::runtime::Runtime>);

impl OwnRuntime {
    pub(crate) fn new() -> std::io::Result<Self> {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("sc-wake")
            .enable_all()
            .build()
            .map(|runtime| Self(Some(runtime)))
    }

    pub(crate) async fn run(
        self,
        wake: impl Future<Output = WakeReport> + Send + 'static,
    ) -> WakeReport {
        self.run_any(wake, |error| {
            let mut report = ended("failed");
            report.error = Some(error);
            report
        })
        .await
    }

    /// Run `work` on this runtime and end the runtime with it. `failed` makes the answer for
    /// work that panicked.
    pub(crate) async fn run_any<T: Send + 'static>(
        mut self,
        work: impl Future<Output = T> + Send + 'static,
        failed: impl FnOnce(String) -> T,
    ) -> T {
        let Some(runtime) = &self.0 else {
            return work.await;
        };
        let report = match runtime.spawn(work).await {
            Ok(report) => report,
            Err(error) => failed(short(error)),
        };
        if let Some(runtime) = self.0.take() {
            // It blocks, which a runtime's own threads may not.
            let _ = tokio::task::spawn_blocking(move || {
                runtime.shutdown_timeout(RUNTIME_SHUTDOWN_TIMEOUT)
            })
            .await;
        }
        report
    }
}

impl Drop for OwnRuntime {
    /// For a caller that gives up on the wake: dropping a runtime inside another one panics.
    fn drop(&mut self) {
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}

/// [`publish_wake`] for the platform: the kit directory by path, the clock read here.
#[uniffi::export(async_runtime = "tokio")]
pub async fn wake_publish(
    kit_dir: String,
    identity_seed: Vec<u8>,
    fix: Option<LocationFix>,
    low_battery: bool,
    budget_ms: u64,
) -> WakeReport {
    let wake = async move {
        publish_wake(
            Path::new(&kit_dir),
            &identity_seed,
            fix,
            low_battery,
            crate::now_ms(),
            Duration::from_millis(budget_ms),
        )
        .await
    };
    // On a runtime of its own, which ends with it: see `OwnRuntime`.
    match OwnRuntime::new() {
        Ok(runtime) => runtime.run(wake).await,
        Err(error) => {
            tracing::warn!(%error, "no runtime for this wake; using the shared one");
            wake.await
        }
    }
}

/// Spend one ticket on `fix` (or on the app's last position when there is none) and send it.
///
/// `budget` is everything the caller can give: nothing here is started that cannot finish
/// inside it, and the call returns before it runs out.
pub async fn publish_wake(
    kit_dir: &Path,
    identity_seed: &[u8],
    fix: Option<LocationFix>,
    low_battery: bool,
    now_ms: u64,
    budget: Duration,
) -> WakeReport {
    let started = Instant::now();
    let span = tracing::info_span!(
        "wake.push",
        sc.author = tracing::field::Empty,
        sc.seq = tracing::field::Empty,
        sc.entry_hash = tracing::field::Empty,
        wake.outcome = tracing::field::Empty,
        wake.recipients = tracing::field::Empty,
        wake.tickets_left = tracing::field::Empty,
        wake.kit_age_ms = tracing::field::Empty,
        wake.fresh_fix = tracing::field::Empty,
        wake.fix_state = tracing::field::Empty,
        wake.fix_age_ms = tracing::field::Empty,
        wake.iroh = tracing::field::Empty,
        wake.iroh_peers = tracing::field::Empty,
        wake.iroh_finished = tracing::field::Empty,
        wake.iroh_fetched = tracing::field::Empty,
        wake.iroh_ms = tracing::field::Empty,
        wake.budget_ms = budget.as_millis() as u64,
        wake.total_ms = tracing::field::Empty,
        wake.error = tracing::field::Empty,
    );
    let mut report = run(
        kit_dir,
        identity_seed,
        fix,
        low_battery,
        now_ms,
        started + budget,
    )
    .instrument(span.clone())
    .await;
    report.total_ms = started.elapsed().as_millis() as u64;
    span.record("wake.outcome", report.outcome.as_str());
    if let Some(seq) = report.seq {
        span.record("sc.seq", seq);
    }
    span.record("wake.recipients", report.recipients);
    span.record("wake.tickets_left", report.tickets_left);
    span.record("wake.kit_age_ms", report.kit_age_ms);
    span.record("wake.fresh_fix", report.fresh_fix);
    if let Some(state) = report.fix_state {
        span.record("wake.fix_state", state);
    }
    span.record("wake.iroh", report.iroh.as_str());
    span.record("wake.iroh_peers", report.iroh_peers);
    span.record("wake.iroh_finished", report.iroh_finished);
    span.record("wake.iroh_fetched", report.iroh_fetched);
    span.record("wake.iroh_ms", report.iroh_ms);
    span.record("wake.total_ms", report.total_ms);
    if let Some(error) = &report.error {
        span.record("wake.error", error.as_str());
    }
    report
}

pub(crate) fn ended(outcome: &str) -> WakeReport {
    WakeReport {
        outcome: outcome.to_owned(),
        iroh: "none".to_owned(),
        ..WakeReport::default()
    }
}

pub(crate) fn short(error: impl std::fmt::Display) -> String {
    let mut text = error.to_string();
    text.truncate(160);
    text
}

/// The position to seal and how to stamp it, as the app's drain would have.
///
/// A fresh fix inside the radius of a standing `parked` keeps it (`gate::still_parked`: a
/// position is not evidence of motion); outside it, the phone has left and the envelope says
/// `live`. With no fresh fix the app's last position goes out again under what the app last
/// declared, except that a `live` one becomes `no-fix`: this wake proves the phone is alive, and
/// that it could not say where.
fn stamp(
    fresh: Option<LocationFix>,
    plan: &WakePlan,
    low_battery: bool,
    now_ms: u64,
) -> Option<(LocationFix, bool)> {
    let parked = plan.last_state == Some(FIX_STATE_PARKED);
    let (mut fix, is_fresh) = match fresh {
        Some(mut fix) => {
            let still = parked
                && plan
                    .parked_at
                    .as_ref()
                    .is_some_and(|anchor| gate::still_parked(&fix, &LocationFix::from(anchor)));
            fix.state = Some(if still {
                FIX_STATE_PARKED
            } else {
                FIX_STATE_LIVE
            });
            (fix, true)
        }
        None => {
            let mut fix = LocationFix::from(plan.last_fix.as_ref()?);
            fix.state = Some(if parked {
                FIX_STATE_PARKED
            } else {
                FIX_STATE_NO_FIX
            });
            (fix, false)
        }
    };
    let limits = plan.limits | if low_battery { LIMIT_LOW_BATTERY } else { 0 };
    fix.limits = Some(limits).filter(|bits| *bits != 0);
    fix.published_delta_s =
        Some((now_ms.saturating_sub(fix.ts) / 1000).min(u64::from(u32::MAX)) as u32);
    Some((fix, is_fresh))
}

async fn run(
    kit_dir: &Path,
    identity_seed: &[u8],
    fresh: Option<LocationFix>,
    low_battery: bool,
    now_ms: u64,
    deadline: Instant,
) -> WakeReport {
    let store = KitStore::new(kit_dir, identity_seed);
    let mut ticket: Ticket = match store.spend(now_ms) {
        Ok(Spend::Ticket(ticket)) => *ticket,
        Ok(Spend::Empty(why)) => {
            return match why {
                Empty::NoKit | Empty::Expired | Empty::UsedUp | Empty::AllLapsed => {
                    ended(why.as_str())
                }
            }
        }
        Err(error) => {
            let mut report = ended(match error {
                KitError::Unreadable => "kit_unreadable",
                _ => "kit_unreadable",
            });
            report.error = Some(short(error));
            return report;
        }
    };
    let span = tracing::Span::current();
    span.record("sc.author", telemetry::short_hex(&ticket.author));

    let mut report = ended("unsent");
    report.seq = Some(ticket.seq);
    report.recipients = ticket.recipients() as u32;
    report.tickets_left = ticket.left as u32;
    report.kit_age_ms = ticket.kit_age_ms;

    let Some((fix, is_fresh)) = stamp(fresh, &ticket.plan, low_battery, now_ms) else {
        report.outcome = "no_position".to_owned();
        return report;
    };
    report.fresh_fix = is_fresh;
    report.fix_state = fix.state;
    span.record("wake.fix_age_ms", now_ms.saturating_sub(fix.ts));

    let envelope = match crate::encode_fix_payload(Some(&fix))
        .map_err(short)
        .and_then(|payload| {
            let author = ticket.author.clone();
            ticket
                .seal(identity_seed, &author, fix.ts, &payload)
                .map_err(short)
        }) {
        Ok(envelope) => envelope,
        Err(error) => {
            report.outcome = "seal_failed".to_owned();
            report.error = Some(error);
            return report;
        }
    };
    span.record(
        "sc.entry_hash",
        tracing::field::display(telemetry::envelope_hash(&envelope)),
    );

    // The last look before anything leaves: a kit the app has replaced or deleted means the app
    // has published since, and this envelope is older than what readers hold (`wake_kit`, rule 3).
    if !store.is_current(&ticket) {
        report.outcome = "stale_kit".to_owned();
        return report;
    }

    let plan = &ticket.plan;
    let left = |deadline: Instant| deadline.saturating_duration_since(Instant::now());

    // The stash and every repeater carrying our trail (`LocationNode::wake_plan`).
    let peers: Vec<EndpointAddr> = plan.peers.clone();
    report.iroh_peers = peers.len() as u32;
    if !peers.is_empty() {
        let budget = left(deadline).saturating_sub(WIND_DOWN);
        if budget < IROH_MIN_BUDGET {
            report.iroh = "skipped".to_owned();
        } else {
            let at = Instant::now();
            let carry = Carry {
                namespace_secret: plan.namespace_secret,
                docs_author: plan.docs_author,
                relay_urls: plan.relay_urls.clone(),
                relay_auth_token: plan.relay_auth_token.clone(),
                relay_enabled: plan.relay_enabled,
            };
            let entries = vec![Entry {
                null: false,
                envelope,
            }];
            match iroh_push(&carry, &ticket.author, entries, peers, budget).await {
                Ok((finished, fetched)) => {
                    report.iroh = "pushed".to_owned();
                    report.iroh_finished = finished;
                    report.iroh_fetched = fetched;
                }
                Err((status, error)) => {
                    report.iroh = status.to_owned();
                    report.error.get_or_insert(error);
                }
            }
            report.iroh_ms = at.elapsed().as_millis() as u64;
        }
    }

    if report.delivered() {
        report.outcome = "published".to_owned();
        // For the app to read back: its own trail, and what its next mint starts from.
        if let Err(error) = store.record_published(Published {
            seq: ticket.seq,
            fix: StoredFix::from(&fix),
            state: fix.state,
            fresh: is_fresh,
        }) {
            report.error.get_or_insert(short(error));
        }
    }
    report
}

/// The peers that reconciled, each once however often it did.
fn finished_peers(report: &PushReport) -> HashSet<[u8; 32]> {
    report
        .per_peer
        .iter()
        .filter(|row| row.outcome == PeerOutcome::Finished)
        .map(|row| row.peer)
        .collect()
}

/// What a short-lived publisher needs to write our trail and reach its carriers.
pub(crate) struct Carry {
    /// Our trail namespace's secret: what makes an entry in it ours to write.
    pub namespace_secret: [u8; 32],
    /// The iroh-docs author the app signs entries with, so that an entry written here replaces
    /// the app's in the one slot instead of sitting beside it.
    pub docs_author: [u8; 32],
    pub relay_urls: Vec<String>,
    pub relay_auth_token: String,
    pub relay_enabled: bool,
}

impl Drop for Carry {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.namespace_secret.zeroize();
        self.docs_author.zeroize();
    }
}

/// One sealed envelope for our trail: the fix lane's slot, or the null lane's.
pub(crate) struct Entry {
    pub null: bool,
    pub envelope: Vec<u8>,
}

/// Bring up an endpoint and a one-namespace replica in memory, write `entries`, and run the
/// app's own push against `peers`. Returns how many of them finished a reconciliation, and how many
/// of those collected the entries' bytes.
pub(crate) async fn iroh_push(
    plan: &Carry,
    author: &[u8],
    entries: Vec<Entry>,
    peers: Vec<EndpointAddr>,
    budget: Duration,
) -> Result<(u32, u32), (&'static str, String)> {
    let deadline = Instant::now() + budget;
    let relay_mode = if plan.relay_enabled {
        relay::custom_relay_mode(&plan.relay_urls, &plan.relay_auth_token)
            .map_err(|e| ("bind_failed", short(e)))?
    } else {
        iroh::RelayMode::Disabled
    };
    #[allow(unused_mut)]
    let mut builder = Endpoint::builder(iroh::endpoint::presets::N0)
        .secret_key(SecretKey::generate())
        .relay_mode(relay_mode);
    // The OS resolver, for the reason the node uses it (`system_dns`).
    #[cfg(any(target_vendor = "apple", target_os = "android"))]
    if let Some(resolver) = crate::system_dns::resolver() {
        builder = builder.dns_resolver(resolver);
    }
    let endpoint = match tokio::time::timeout(ENDPOINT_BIND_TIMEOUT.min(budget), builder.bind())
        .instrument(tracing::info_span!("wake.bind"))
        .await
    {
        Ok(Ok(endpoint)) => endpoint,
        Ok(Err(error)) => return Err(("bind_failed", short(error))),
        Err(_) => return Err(("bind_failed", "endpoint bind timed out".to_owned())),
    };

    let gossip = Gossip::builder().spawn(endpoint.clone());
    let blobs = MemStore::new();
    // Count the transfers that complete: a peer that reconciled holds our record, and fetches
    // the bytes from us afterwards (`TrailDocs::settle_stranded` is what the other side of
    // leaving before that looks like).
    let (events, mut requests) = EventSender::channel(
        16,
        EventMask {
            connected: ConnectMode::Notify,
            get: RequestMode::NotifyLog,
            get_many: RequestMode::NotifyLog,
            ..EventMask::DEFAULT
        },
    );
    let fetched = Arc::new(tokio::sync::watch::channel(Fetches::default()).0);
    let collectors = fetched.clone();
    let watching = n0_future::task::spawn(async move {
        let mut connections: HashMap<u64, [u8; 32]> = HashMap::new();
        while let Some(message) = requests.recv().await {
            let (connection, mut updates) = match message {
                ProviderMessage::ClientConnectedNotify(msg) => {
                    if let Some(peer) = msg.endpoint_id {
                        connections.insert(msg.connection_id, *peer.as_bytes());
                    }
                    continue;
                }
                ProviderMessage::GetRequestReceivedNotify(msg) => (msg.connection_id, msg.rx),
                ProviderMessage::GetManyRequestReceivedNotify(msg) => (msg.connection_id, msg.rx),
                _ => continue,
            };
            let Some(peer) = connections.get(&connection).copied() else {
                continue;
            };
            let collectors = collectors.clone();
            collectors.send_modify(|fetches| fetches.open += 1);
            n0_future::task::spawn(async move {
                let mut completed = false;
                while let Ok(Some(update)) = updates.recv().await {
                    completed |= matches!(update, RequestUpdate::Completed(_));
                }
                collectors.send_modify(|fetches| {
                    fetches.open = fetches.open.saturating_sub(1);
                    if completed {
                        fetches.collectors.insert(peer);
                    }
                });
            });
        }
    });
    let watching = n0_future::task::AbortOnDropHandle::new(watching);
    let pushed = async {
        let docs = iroh_docs::protocol::Docs::memory()
            .spawn(endpoint.clone(), (*blobs).clone(), gossip.clone())
            .await
            .map_err(short)?;
        // Peers fetch the entry's bytes from us over iroh-blobs once they hold its record.
        let router = Router::builder(endpoint.clone())
            .accept(iroh_gossip::ALPN, gossip.clone())
            .accept(iroh_blobs::ALPN, BlobsProtocol::new(&blobs, Some(events)))
            .accept(iroh_docs::ALPN, docs.clone())
            .spawn();
        let trail = TrailDocs::for_publisher(
            docs,
            (*blobs).clone(),
            plan.namespace_secret,
            plan.docs_author,
        )
        .await
        .map_err(short)?;
        let ns = trail.own_namespace();
        for entry in entries {
            let written = if entry.null {
                trail.write_nul(ns, author, entry.envelope).await
            } else {
                trail.write(ns, author, entry.envelope).await
            };
            written.map_err(short)?;
        }
        let settle_on: Vec<[u8; 32]> = peers.iter().map(|addr| *addr.id.as_bytes()).collect();
        let report = trail
            .push_with_grace(
                ns,
                peers,
                Vec::new(),
                deadline.saturating_duration_since(Instant::now()),
                &settle_on,
                Some(&endpoint),
                SETTLE_GRACE,
            )
            .await
            .map_err(short);
        // Stay up until every peer that reconciled has collected the bytes, or one has and
        // nobody else is asking, or the time is gone.
        // `peers_finished` counts reconciliations, and one peer often makes two in a push (its
        // own and ours): waiting for that many collectors ran out the whole linger on most wakes.
        let mut finished = match &report {
            Ok(Some(report)) => finished_peers(report),
            _ => HashSet::new(),
        };
        let mut seen = fetched.subscribe();
        let wait = deadline
            .saturating_duration_since(Instant::now())
            .min(FETCH_LINGER);
        fetches_settled(&mut seen, &finished, wait)
            .instrument(tracing::info_span!(
                "wake.fetch_wait",
                peers = finished.len()
            ))
            .await;
        // Nobody asks for bytes without holding the record, whether or not we saw it reconcile.
        let collected = fetched.borrow().collectors.clone();
        finished.extend(&collected);
        // Bounded: a router that will not close must not cost the wake its report. What this cuts
        // off, `OwnRuntime` ends.
        let _ = tokio::time::timeout(ROUTER_SHUTDOWN_TIMEOUT, router.shutdown()).await;
        report.map(|_| (finished.len() as u32, collected.len() as u32))
    }
    .await;
    drop(watching);
    pushed.map_err(|error| ("failed", error))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fetches(collectors: &[u8], open: u32) -> Fetches {
        Fetches {
            collectors: peers(collectors),
            open,
        }
    }

    fn peers(ids: &[u8]) -> HashSet<[u8; 32]> {
        ids.iter().map(|id| [*id; 32]).collect()
    }

    /// Every peer that reconciled has the bytes: the wait ends at once.
    #[tokio::test(start_paused = true)]
    async fn the_fetch_wait_ends_when_every_peer_has_the_bytes() {
        let (tx, mut rx) = tokio::sync::watch::channel(fetches(&[], 1));
        let at = tokio::time::Instant::now();
        let waiting = tokio::spawn(async move {
            fetches_settled(&mut rx, &peers(&[1, 2]), FETCH_LINGER).await;
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        tx.send(fetches(&[1, 2], 0)).unwrap();
        waiting.await.unwrap();
        assert!(
            at.elapsed() < Duration::from_millis(400),
            "{:?}",
            at.elapsed()
        );
    }

    /// One peer has them and the other never asks: the wait gives it `FETCH_QUIET`, not the
    /// whole linger.
    #[tokio::test(start_paused = true)]
    async fn the_fetch_wait_does_not_run_out_the_linger_for_a_peer_that_never_asks() {
        let (_tx, mut rx) = tokio::sync::watch::channel(fetches(&[1], 0));
        let at = tokio::time::Instant::now();
        fetches_settled(&mut rx, &peers(&[1, 2]), FETCH_LINGER).await;
        assert_eq!(at.elapsed(), FETCH_QUIET);
    }

    /// A transfer still open keeps the wake up, and one that starts inside the quiet restarts it.
    #[tokio::test(start_paused = true)]
    async fn the_fetch_wait_stays_for_a_transfer_in_flight() {
        let (tx, mut rx) = tokio::sync::watch::channel(fetches(&[1], 0));
        let at = tokio::time::Instant::now();
        let waiting = tokio::spawn(async move {
            fetches_settled(&mut rx, &peers(&[1, 2, 3]), FETCH_LINGER).await;
        });
        tokio::time::sleep(Duration::from_millis(600)).await;
        tx.send(fetches(&[1], 1)).unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!waiting.is_finished(), "an open transfer is waited for");
        tx.send(fetches(&[1, 2], 0)).unwrap();
        waiting.await.unwrap();
        assert_eq!(at.elapsed(), Duration::from_millis(2100) + FETCH_QUIET);
    }

    /// Nobody has collected anything: the wait runs to its limit, as before.
    #[tokio::test(start_paused = true)]
    async fn the_fetch_wait_runs_to_its_limit_when_nobody_collects() {
        let (_tx, mut rx) = tokio::sync::watch::channel(fetches(&[], 0));
        let at = tokio::time::Instant::now();
        fetches_settled(&mut rx, &peers(&[1]), FETCH_LINGER).await;
        assert_eq!(at.elapsed(), FETCH_LINGER);
    }

    const NOW: u64 = 1_790_000_000_000;

    fn at(lat: f64, lon: f64, ts: u64) -> LocationFix {
        LocationFix {
            lat,
            lon,
            accuracy_m: 10.0,
            heading_deg: 0.0,
            ts,
            state: None,
            published_delta_s: None,
            limits: None,
        }
    }

    fn parked_plan() -> WakePlan {
        let anchor = at(35.0, 135.7, NOW - 3_600_000);
        let mut plan = WakePlan::default();
        plan.last_fix = Some(StoredFix::from(&anchor));
        plan.parked_at = Some(StoredFix::from(&anchor));
        plan.last_state = Some(FIX_STATE_PARKED);
        plan
    }

    /// One carrier reconciling twice in a push, a second that failed and a third asleep: one peer
    /// to wait for, not two.
    #[test]
    fn a_peer_that_reconciled_twice_is_waited_for_once() {
        let row = |peer: u8, outcome| crate::docs::PeerPushOutcome {
            peer: [peer; 32],
            outcome,
            latency_ms: None,
            entries_sent: 0,
            held_at_cut: None,
        };
        let report = PushReport {
            peers_finished: 2,
            per_peer: vec![
                row(1, PeerOutcome::Finished),
                row(1, PeerOutcome::Finished),
                row(2, PeerOutcome::Failed),
                row(3, PeerOutcome::Silent),
            ],
            ..PushReport::default()
        };
        assert_eq!(finished_peers(&report), HashSet::from([[1; 32]]));
    }

    #[test]
    fn a_fresh_fix_at_the_stop_stays_parked_and_one_away_from_it_is_live() {
        let plan = parked_plan();
        // ~55 m north of the anchor: inside the hold radius.
        let (near, fresh) =
            stamp(Some(at(35.0005, 135.7, NOW - 2_000)), &plan, false, NOW).unwrap();
        assert!(fresh);
        assert_eq!(near.state, Some(FIX_STATE_PARKED));
        assert_eq!(near.published_delta_s, Some(2));
        // ~1.1 km north: the phone has left.
        let (far, _) = stamp(Some(at(35.01, 135.7, NOW)), &plan, false, NOW).unwrap();
        assert_eq!(far.state, Some(FIX_STATE_LIVE));
    }

    #[test]
    fn a_fresh_fix_is_live_when_the_app_had_not_declared_a_stop() {
        let mut plan = parked_plan();
        plan.last_state = Some(FIX_STATE_LIVE);
        let (fix, _) = stamp(Some(at(35.0, 135.7, NOW)), &plan, false, NOW).unwrap();
        assert_eq!(fix.state, Some(FIX_STATE_LIVE));
    }

    #[test]
    fn without_a_fresh_fix_the_last_position_goes_out_as_proof_of_life() {
        let plan = parked_plan();
        let (fix, fresh) = stamp(None, &plan, false, NOW).unwrap();
        assert!(!fresh);
        assert_eq!(
            fix.state,
            Some(FIX_STATE_PARKED),
            "a standing stop still stands"
        );
        assert_eq!(
            fix.ts,
            NOW - 3_600_000,
            "the position keeps the time it was measured"
        );
        assert_eq!(
            fix.published_delta_s,
            Some(3_600),
            "and the envelope says it is alive now"
        );

        let mut moving = parked_plan();
        moving.last_state = Some(FIX_STATE_LIVE);
        let (fix, _) = stamp(None, &moving, false, NOW).unwrap();
        assert_eq!(
            fix.state,
            Some(FIX_STATE_NO_FIX),
            "alive, and unable to say where"
        );
    }

    #[test]
    fn nothing_is_sealed_with_no_position_at_all() {
        assert!(stamp(None, &WakePlan::default(), false, NOW).is_none());
    }

    #[test]
    fn limits_carry_the_apps_bits_and_a_low_battery() {
        let mut plan = parked_plan();
        let (fix, _) = stamp(None, &plan, false, NOW).unwrap();
        assert_eq!(fix.limits, None);
        plan.limits = crate::LIMIT_FOREGROUND_ONLY;
        let (fix, _) = stamp(None, &plan, true, NOW).unwrap();
        assert_eq!(
            fix.limits,
            Some(crate::LIMIT_FOREGROUND_ONLY | LIMIT_LOW_BATTERY)
        );
    }
}
