//! The app's own drain, run by a process that is not the app (`docs/social/ONE-PATH.md`): the
//! iOS Location Push Service Extension, woken by a push while the app is suspended.
//!
//! Nothing here is a copy of the app's state. The wake opens the node's state directory, which
//! every process of the app shares under one lock (`durable::StateLock`), and runs
//! [`DrainEngine`] over the real stores: the publish counter, the gate, the outbox, the
//! recipients and the ratchet sessions. What it seals is sealed by the function the app's node
//! seals with ([`crate::seal_ratcheted`]), so a friend cannot tell which process sent an
//! envelope, and the app that wakes later finds the counter, the gate and its own trail log
//! exactly as if it had published itself.
//!
//! # The one difference
//!
//! The app's iroh replica is a database a suspended app still holds open. So the envelopes go
//! into a replica that lives in memory for this one wake and holds only our namespace, on an
//! endpoint with a throwaway identity, and are pushed to the stash and the repeaters carrying
//! our trail ([`wake_publish::iroh_push`], the app's own `TrailDocs::push`). That is where the
//! replica's bytes sit, not another path.
//!
//! Two things follow from it, and both are the same as for a wake that spent a kit ticket:
//!
//! * **An envelope nobody collected is gone.** The app's drain leaves it in the replica for the
//!   next push; this replica ends with the wake. The slot is spent and the next one is not.
//! * **Session recovery does not run.** It reads friends' envelopes, and a wake holds no friend
//!   namespace. The app's next drain, or a widget's receive, does it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use iroh::EndpointAddr;
use tracing::Instrument;

use crate::publish::{
    DrainEngine, DrainLock, FlushOutcome, Motion, PublishError, PublishSink, RecoveryOutcome,
    Sealed, SystemClock,
};
use crate::wake_publish::{self, ended, short, Carry, Entry, OwnRuntime, WakeReport};
use crate::{
    delivery, gate, ns_book, outbox, own_log, recipients, repeater, seq_store, session_store,
    sessions, telemetry, transport, LocationFix,
};

/// The slot grid when the gate has never recorded one: the app's share interval.
const DEFAULT_INTERVAL_MS: u64 = 30 * 60 * 1000;

/// Everything a wake reads from the state directory. Opened per wake and dropped with it, so a
/// process iOS keeps between pushes holds nothing the app could have changed meanwhile.
struct WakeState {
    author: [u8; 32],
    identity_seed: [u8; 32],
    state_dir: PathBuf,
    sessions: sessions::SessionManager,
    seq: seq_store::SeqStore,
    queue: outbox::Outbox,
    recipients: recipients::RecipientStore,
    gate: gate::GateStore,
    own_log: own_log::OwnLog,
    carry: Carry,
    peers: Vec<EndpointAddr>,
}

impl WakeState {
    /// Open the stores, or say what is missing. Never creates the state directory: a wake that
    /// finds none is on a phone whose app has not run since the state moved into the group.
    fn open(state_dir: &Path, identity_seed: &[u8]) -> Result<Self, String> {
        let identity_seed: [u8; 32] = identity_seed
            .try_into()
            .map_err(|_| "identity seed is not 32 bytes".to_owned())?;
        let author = *iroh::SecretKey::from_bytes(&identity_seed)
            .public()
            .as_bytes();
        if !state_dir.is_dir() {
            return Err("no state directory".to_owned());
        }
        let docs_author: [u8; 32] = std::fs::read(state_dir.join(crate::TRAIL_AUTHOR_FILE))
            .map_err(|e| format!("trail author: {e}"))?
            .try_into()
            .map_err(|_| "trail author: wrong length".to_owned())?;
        let namespace_secret = ns_book::NamespaceBook::open(state_dir, ns_book::TRAIL_BOOK_FILE)
            .map_err(short)?
            .own_secret()
            .ok_or_else(|| "no trail namespace".to_owned())?;
        let transport = transport::TransportStore::open(state_dir)
            .map_err(short)?
            .get()
            .map_err(short)?;
        let recipients = recipients::RecipientStore::open(state_dir).map_err(short)?;
        let delivery = delivery::DeliveryStore::open(state_dir).map_err(short)?;
        let rosters = repeater::RosterBook::open(state_dir).ok();
        let stash = crate::peer_roles_from(Some(&recipients), Some(&delivery), rosters.as_ref())
            .stash()
            .copied();
        let peers =
            crate::carrier_peers(&delivery.get(), stash.as_ref(), rosters.as_ref(), &author);
        let store = session_store::SessionStore::open(state_dir, &identity_seed).map_err(short)?;
        Ok(Self {
            author,
            identity_seed,
            state_dir: state_dir.to_owned(),
            sessions: sessions::SessionManager::new(store, author),
            seq: seq_store::SeqStore::open(state_dir).map_err(short)?,
            queue: outbox::Outbox::open(state_dir).map_err(short)?,
            recipients,
            gate: gate::GateStore::open(state_dir).map_err(short)?,
            own_log: own_log::OwnLog::open(state_dir).map_err(short)?,
            carry: Carry {
                namespace_secret,
                docs_author,
                relay_urls: transport.relay_urls,
                relay_auth_token: transport.relay_auth_token,
                relay_enabled: transport.relay_enabled,
            },
            peers,
        })
    }
}

/// What the sink learned, for the report.
#[derive(Default)]
struct Sent {
    /// Sealed and waiting for the one push.
    entries: Vec<Entry>,
    last_seq: Option<u64>,
    wrapped: u32,
    iroh: Option<&'static str>,
    finished: u32,
    fetched: u32,
    iroh_ms: u64,
    error: Option<String>,
}

/// [`PublishSink`] for a wake: seals with the app's seal against the shared sessions, and
/// carries the envelopes out through a replica in memory.
struct WakeSink<'a> {
    state: &'a WakeState,
    deadline: Instant,
    sent: Mutex<Sent>,
}

impl WakeSink<'_> {
    fn sent(&self) -> std::sync::MutexGuard<'_, Sent> {
        self.sent.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn seal(
        &self,
        seq: u64,
        fix: Option<&LocationFix>,
        ts: u64,
        recipients: &[String],
    ) -> Result<Sealed, PublishError> {
        let state = self.state;
        let sealed = crate::seal_ratcheted(
            &state.sessions,
            &state.identity_seed,
            &state.author,
            seq,
            fix,
            ts,
            recipients,
        )
        .map_err(|e| PublishError::Send(e.to_string()))?;
        let total = recipients.len();
        let dropped = sealed.dropped.len().min(total);
        if fix.is_some() {
            state
                .recipients
                .record_seal(crate::seal_report(total, &sealed.dropped));
        }
        let mut sent = self.sent();
        sent.last_seq = Some(seq);
        if let Some(envelope) = sealed.envelope {
            if fix.is_some() {
                sent.wrapped = (total - dropped) as u32;
            }
            sent.entries.push(Entry {
                null: fix.is_none(),
                envelope,
            });
        }
        Ok(Sealed {
            wrapped: (total - dropped) as u32,
            dropped: dropped as u32,
        })
    }
}

impl PublishSink for WakeSink<'_> {
    async fn publish(
        &self,
        seq: u64,
        fix: LocationFix,
        recipients: Vec<String>,
    ) -> Result<Sealed, PublishError> {
        // The span the app's node opens for every envelope it seals, so "is this device
        // publishing" has one answer whichever process did it.
        let span = tracing::info_span!(
            "publish.fix",
            sc.author = %telemetry::short_hex(&self.state.author),
            sc.seq = seq,
            sc.envelope = tracing::field::Empty,
            sc.entry_hash = tracing::field::Empty,
            recipients = recipients.len(),
            dropped = tracing::field::Empty,
            sc.drop_reason = tracing::field::Empty,
            dropped_peers = tracing::field::Empty,
            payload_ts = fix.ts,
            fix_state = fix.state.unwrap_or(0),
            published_delta_s = fix.published_delta_s.unwrap_or(0),
        );
        let _entered = span.enter();
        let sealed = self.seal(seq, Some(&fix), fix.ts, &recipients)?;
        // The device's own trail: where it was, whoever could read it.
        self.state.own_log.record(seq, &fix);
        Ok(sealed)
    }

    async fn publish_null(
        &self,
        seq: u64,
        ts: u64,
        watchers: Vec<String>,
    ) -> Result<Sealed, PublishError> {
        self.seal(seq, None, ts, &watchers)
    }

    /// Not here: recovery reads friends' envelopes, and a wake holds none (module docs).
    async fn recover(&self, _peers: Vec<String>) -> RecoveryOutcome {
        RecoveryOutcome::default()
    }

    async fn visited(&self, fix: &LocationFix) {
        self.state.own_log.record_visited(fix);
    }

    async fn flush(&self) -> Result<FlushOutcome, PublishError> {
        let entries = std::mem::take(&mut self.sent().entries);
        if entries.is_empty() {
            return Ok(FlushOutcome::NoTargets);
        }
        let peers = self.state.peers.clone();
        if peers.is_empty() {
            self.sent().iroh = Some("none");
            return Ok(FlushOutcome::NoTargets);
        }
        let budget = self
            .deadline
            .saturating_duration_since(Instant::now())
            .saturating_sub(wake_publish::WIND_DOWN);
        if budget < wake_publish::IROH_MIN_BUDGET {
            self.sent().iroh = Some("skipped");
            return Ok(FlushOutcome::Deferred);
        }
        let at = Instant::now();
        let pushed = wake_publish::iroh_push(
            &self.state.carry,
            &self.state.author,
            entries,
            peers,
            budget,
        )
        .await;
        let mut sent = self.sent();
        sent.iroh_ms = at.elapsed().as_millis() as u64;
        match pushed {
            Ok((finished, fetched)) => {
                sent.iroh = Some("pushed");
                sent.finished = finished;
                sent.fetched = fetched;
                // A carrier holding only the record cannot serve it: only bytes count.
                if fetched > 0 {
                    Ok(FlushOutcome::Pushed)
                } else {
                    Err(PublishError::Send("no carrier collected the bytes".into()))
                }
            }
            Err((status, error)) => {
                sent.iroh = Some(status);
                sent.error = Some(error.clone());
                Err(PublishError::Send(error))
            }
        }
    }
}

/// [`drain_wake`] for the platform: the state ROOT (the directory the app's node keeps
/// per-identity state under), the clock read here.
///
/// `fix` is a position measured on this wake, or `None` when there was none: the drain then
/// repeats the last one under whatever the app last declared, as a heartbeat does.
#[uniffi::export(async_runtime = "tokio")]
pub async fn wake_drain(
    state_root: String,
    identity_seed: Vec<u8>,
    fix: Option<LocationFix>,
    battery: gate::BatteryState,
    budget_ms: u64,
) -> WakeReport {
    let wake = async move {
        let scope = match <[u8; 32]>::try_from(identity_seed.as_slice()) {
            Ok(seed) => crate::encode_hex(iroh::SecretKey::from_bytes(&seed).public().as_bytes()),
            Err(_) => {
                let mut report = ended("not_ready");
                report.error = Some("identity seed is not 32 bytes".to_owned());
                return report;
            }
        };
        drain_wake(
            &Path::new(&state_root).join(scope),
            &identity_seed,
            fix,
            battery,
            None,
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

/// Run the app's drain once over the state in `state_dir` and carry what it seals to the
/// stash and the repeaters.
///
/// `interval_ms` is the slot grid; `None` uses the one the gate last published on. `budget` is
/// everything the caller can give, and the call returns before it runs out.
///
/// Outcomes: `published` (a carrier holds an envelope and its bytes) | `unsent` (sealed, and
/// nobody took it) | `not_ready` (the state cannot be used from here yet: `error` says what is
/// missing) | `no_position` | `nothing_due` (the slot is already covered) | `all_lapsed` |
/// `suspended` (critical battery) | `failed`.
pub async fn drain_wake(
    state_dir: &Path,
    identity_seed: &[u8],
    fix: Option<LocationFix>,
    battery: gate::BatteryState,
    interval_ms: Option<u64>,
    now_ms: u64,
    budget: Duration,
) -> WakeReport {
    let started = Instant::now();
    let span = tracing::info_span!(
        "wake.push",
        sc.author = tracing::field::Empty,
        sc.seq = tracing::field::Empty,
        wake.path = "drain",
        wake.outcome = tracing::field::Empty,
        wake.recipients = tracing::field::Empty,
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
        state_dir,
        identity_seed,
        fix,
        battery,
        interval_ms,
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

async fn run(
    state_dir: &Path,
    identity_seed: &[u8],
    fix: Option<LocationFix>,
    battery: gate::BatteryState,
    interval_ms: Option<u64>,
    now_ms: u64,
    deadline: Instant,
) -> WakeReport {
    let state = match WakeState::open(state_dir, identity_seed) {
        Ok(state) => state,
        Err(error) => {
            let mut report = ended("not_ready");
            report.error = Some(error);
            return report;
        }
    };
    let span = tracing::Span::current();
    span.record("sc.author", telemetry::short_hex(&state.author));
    if let Some(fix) = &fix {
        span.record("wake.fix_age_ms", now_ms.saturating_sub(fix.ts));
    }

    let before = state.gate.get();
    let interval_ms = interval_ms
        .or(before.slot_interval_ms)
        .unwrap_or(DEFAULT_INTERVAL_MS);
    let sink = WakeSink {
        state: &state,
        deadline,
        sent: Mutex::new(Sent::default()),
    };
    // One wake is one run in this process; the app's runs are another process's, and two
    // processes sending at once take different counters under the state lock.
    let lock = DrainLock::default();
    let engine = DrainEngine {
        seq: &state.seq,
        queue: &state.queue,
        recipients: &state.recipients,
        gate: &state.gate,
        sink: &sink,
        quality: gate::FixQualityConfig::default(),
        lock: &lock,
        clock: &SystemClock,
        app_limits: crate::sharing_limits_in(&state.state_dir),
    };
    let fresh = fix.is_some();
    let outcome = match fix {
        Some(fix) => engine.ingest(fix, battery, interval_ms, now_ms).await,
        None => {
            engine
                .heartbeat(Motion::Unknown, battery, interval_ms, now_ms)
                .await
        }
    };

    let sent = sink.sent.into_inner().unwrap_or_else(|e| e.into_inner());
    let mut report = ended("unsent");
    report.seq = sent.last_seq;
    report.recipients = sent.wrapped;
    report.iroh = sent.iroh.unwrap_or("none").to_owned();
    report.iroh_peers = state.peers.len() as u32;
    report.iroh_finished = sent.finished;
    report.iroh_fetched = sent.fetched;
    report.iroh_ms = sent.iroh_ms;
    report.error = sent.error;
    let after = state.gate.get();
    report.fix_state = after.last_state;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            report.outcome = "failed".to_owned();
            report.error.get_or_insert(short(error));
            return report;
        }
    };
    report.fresh_fix = fresh && outcome.accepted;
    report.outcome = if outcome.suspended {
        "suspended"
    } else if after.last_known_fix.is_none() {
        "no_position"
    } else if outcome.published == 0 {
        "nothing_due"
    } else if outcome.reached == 0 {
        "all_lapsed"
    } else if report.delivered() {
        "published"
    } else {
        "unsent"
    }
    .to_owned();
    report
}
