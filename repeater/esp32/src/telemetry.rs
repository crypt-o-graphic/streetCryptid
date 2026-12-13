//! OTLP/HTTP JSON export: the repeater's logs and a `repeater.health` span a minute.
//!
//! Hand-rolled for the reason the app's JS telemetry is: the SDK does not fit. Here it is
//! `opentelemetry-otlp`'s HTTP client, whose rustls pulls in aws-lc-rs, which does not build for
//! Xtensa. This posts JSON through ESP-IDF's own HTTP client (mbedTLS, the certificate bundle).
//!
//! - **Off until someone at the console says so** (`telemetry on`, kept in NVS), as the desktop
//!   repeaters require diagnostics consent. The collector is the build's `SC_REPEATER_OTEL_ENDPOINT`
//!   (the desktop repeaters' variable) unless `telemetry url` set another.
//! - **Bounded queues in PSRAM**, drained oldest first with backoff: a Wi-Fi drop keeps what was
//!   recorded, a long outage drops the oldest. A reboot loses what was queued, which is why every
//!   boot reports how the LAST run ended (`repeater.boot`, `reset.reason`): a crash is visible as
//!   the next boot's reason, the way `app.previous_run` makes one visible on a phone.
//! - **Log bodies are redacted** with the stash's own `redact_log_line`, and nothing here emits
//!   `tracing` (the exporter thread would feed itself).

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use esp_idf_svc::http::client::{Configuration as HttpConfig, EspHttpConnection};
use esp_idf_svc::http::Method;
use esp_idf_svc::sys;
use serde_json::{json, Value};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::layer::Context;
use tracing_subscriber::Layer;

pub const SERVICE_NAME: &str = "streetcryptid-repeater-esp32";
/// The desktop repeaters' collector variable, compiled in the same way.
pub const DEFAULT_ENDPOINT: Option<&str> = option_env!("SC_REPEATER_OTEL_ENDPOINT");

const MAX_LOGS: usize = 400;
const MAX_SPANS: usize = 120;
const EXPORT_EVERY: Duration = Duration::from_secs(15);
const MAX_BACKOFF: Duration = Duration::from_secs(300);

static ENABLED: AtomicBool = AtomicBool::new(false);
static STATE: OnceLock<State> = OnceLock::new();

struct State {
    endpoint: String,
    resource: Value,
    logs: Mutex<VecDeque<Value>>,
    spans: Mutex<VecDeque<Value>>,
    /// The trace every health span of this boot belongs to, so one boot reads as one trace.
    boot_trace: String,
}

/// Arm the exporter. Call once the clock is set (records before it would be stamped 1970).
pub fn start(endpoint: String, instance_id: String) {
    let resource = json!({ "attributes": [
        kv("service.name", SERVICE_NAME),
        kv("service.version", env!("CARGO_PKG_VERSION")),
        kv("service.instance.id", instance_id.as_str()),
        kv("host.type", "esp32s3"),
    ]});
    let state = State {
        endpoint: endpoint.trim_end_matches('/').to_string(),
        resource,
        logs: Mutex::new(VecDeque::new()),
        spans: Mutex::new(VecDeque::new()),
        boot_trace: hex(&random::<16>()),
    };
    if STATE.set(state).is_err() {
        return;
    }
    ENABLED.store(true, Ordering::Relaxed);
    let _ = std::thread::Builder::new()
        .name("otlp".into())
        // PSRAM (spawned from the runtime thread); a TLS handshake wants more than 16 KiB.
        .stack_size(24 * 1024)
        .spawn(export_loop);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// One finished span, `start`..now, with `attrs` (already OTLP `KeyValue`s).
pub fn span(name: &str, start: SystemTime, attrs: Vec<Value>) {
    let Some(state) = STATE.get().filter(|_| enabled()) else {
        return;
    };
    let record = json!({
        "traceId": state.boot_trace,
        "spanId": hex(&random::<8>()),
        "name": name,
        "kind": 1,
        "startTimeUnixNano": nanos(start).to_string(),
        "endTimeUnixNano": nanos(SystemTime::now()).to_string(),
        "attributes": attrs,
    });
    push(&state.spans, record, MAX_SPANS);
}

pub fn kv(key: &str, value: impl Into<AttrValue>) -> Value {
    let value = match value.into() {
        AttrValue::Str(s) => json!({ "stringValue": s }),
        AttrValue::Int(i) => json!({ "intValue": i.to_string() }),
        AttrValue::Bool(b) => json!({ "boolValue": b }),
    };
    json!({ "key": key, "value": value })
}

pub enum AttrValue {
    Str(String),
    Int(i64),
    Bool(bool),
}
impl From<&str> for AttrValue {
    fn from(v: &str) -> Self {
        AttrValue::Str(v.to_string())
    }
}
impl From<String> for AttrValue {
    fn from(v: String) -> Self {
        AttrValue::Str(v)
    }
}
impl From<i64> for AttrValue {
    fn from(v: i64) -> Self {
        AttrValue::Int(v)
    }
}
impl From<usize> for AttrValue {
    fn from(v: usize) -> Self {
        AttrValue::Int(v as i64)
    }
}
impl From<bool> for AttrValue {
    fn from(v: bool) -> Self {
        AttrValue::Bool(v)
    }
}

/// Why the chip last reset, in ESP-IDF's words. `panic`, `task_wdt`, `int_wdt` and `brownout` are
/// a run that died; `sw` is a reboot someone (or a startup failure) asked for.
pub fn reset_reason() -> &'static str {
    match unsafe { sys::esp_reset_reason() } {
        sys::esp_reset_reason_t_ESP_RST_POWERON => "poweron",
        sys::esp_reset_reason_t_ESP_RST_EXT => "external",
        sys::esp_reset_reason_t_ESP_RST_SW => "sw",
        sys::esp_reset_reason_t_ESP_RST_PANIC => "panic",
        sys::esp_reset_reason_t_ESP_RST_INT_WDT => "int_wdt",
        sys::esp_reset_reason_t_ESP_RST_TASK_WDT => "task_wdt",
        sys::esp_reset_reason_t_ESP_RST_WDT => "wdt",
        sys::esp_reset_reason_t_ESP_RST_DEEPSLEEP => "deepsleep",
        sys::esp_reset_reason_t_ESP_RST_BROWNOUT => "brownout",
        sys::esp_reset_reason_t_ESP_RST_SDIO => "sdio",
        _ => "unknown",
    }
}

/// The signal of the access point the board is associated with, if it is.
pub fn wifi_rssi() -> Option<i64> {
    let mut info: sys::wifi_ap_record_t = unsafe { std::mem::zeroed() };
    (unsafe { sys::esp_wifi_sta_get_ap_info(&mut info) } == sys::ESP_OK).then_some(info.rssi as i64)
}

// ── the log layer ───────────────────────────────────────────────────────────────────────────────

/// Mirrors every event that passes the console's filter into the log queue, while enabled.
pub struct OtlpLogLayer;

impl<S: Subscriber> Layer<S> for OtlpLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let Some(state) = STATE.get().filter(|_| enabled()) else {
            return;
        };
        let meta = event.metadata();
        let mut body = BodyVisitor::default();
        event.record(&mut body);
        let (number, text) = match *meta.level() {
            tracing::Level::ERROR => (17, "ERROR"),
            tracing::Level::WARN => (13, "WARN"),
            tracing::Level::INFO => (9, "INFO"),
            tracing::Level::DEBUG => (5, "DEBUG"),
            tracing::Level::TRACE => (1, "TRACE"),
        };
        let now = nanos(SystemTime::now()).to_string();
        let record = json!({
            "timeUnixNano": now,
            "observedTimeUnixNano": now,
            "severityNumber": number,
            "severityText": text,
            "body": { "stringValue": trail_stash::log_redaction::redact_log_line(&body.0) },
            // Loki keeps the body and drops attributes (infra/otel/README.md), so the target is
            // in the body too; the attribute is for Tempo-side joins and future collectors.
            "attributes": [kv("log.target", meta.target())],
        });
        push(&state.logs, record, MAX_LOGS);
    }
}

#[derive(Default)]
struct BodyVisitor(String);

impl Visit for BodyVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, " {}={value:?}", field.name());
        }
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, " {}={value}", field.name());
        }
    }
}

// ── export ──────────────────────────────────────────────────────────────────────────────────────

fn export_loop() {
    let state = STATE.get().expect("started");
    let mut backoff = EXPORT_EVERY;
    // One HTTPS connection kept across exports: a fresh one per POST was two TLS handshakes
    // every interval, 17-30% of a core on this board. Dropped on any error.
    let mut conn: Option<EspHttpConnection> = None;
    loop {
        std::thread::sleep(backoff);
        if !enabled() {
            continue;
        }
        let logs = state
            .logs
            .lock()
            .map(|q| q.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let spans = state
            .spans
            .lock()
            .map(|q| q.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let mut ok = true;
        if !logs.is_empty() {
            let body = json!({ "resourceLogs": [{
                "resource": state.resource,
                "scopeLogs": [{ "scope": { "name": SERVICE_NAME }, "logRecords": logs }],
            }]});
            ok &= settle(
                &state.logs,
                logs.len(),
                post(&mut conn, &state.endpoint, "/v1/logs", &body),
            );
        }
        if !spans.is_empty() {
            let body = json!({ "resourceSpans": [{
                "resource": state.resource,
                "scopeSpans": [{ "scope": { "name": SERVICE_NAME }, "spans": spans }],
            }]});
            ok &= settle(
                &state.spans,
                spans.len(),
                post(&mut conn, &state.endpoint, "/v1/traces", &body),
            );
        }
        backoff = if ok {
            EXPORT_EVERY
        } else {
            (backoff * 2).min(MAX_BACKOFF)
        };
    }
}

enum Outcome {
    Sent,
    /// 4xx: the collector will never take this batch. Retrying it at the head would wedge every
    /// later record behind it (the phone's spool has the same rule).
    Refused(u16),
    Failed(String),
}

/// Drop what was sent (or refused) from the head of the queue; keep it on failure.
fn settle(queue: &Mutex<VecDeque<Value>>, sent: usize, outcome: Outcome) -> bool {
    let drop_head = |n: usize| {
        if let Ok(mut q) = queue.lock() {
            let n = n.min(q.len());
            q.drain(..n);
        }
    };
    match outcome {
        Outcome::Sent => {
            drop_head(sent);
            true
        }
        Outcome::Refused(status) => {
            println!("telemetry: collector refused a batch ({status}); dropped it");
            drop_head(sent);
            true
        }
        Outcome::Failed(why) => {
            println!("telemetry: export failed ({why}); kept for retry");
            false
        }
    }
}

fn post(conn: &mut Option<EspHttpConnection>, endpoint: &str, path: &str, body: &Value) -> Outcome {
    let bytes = match serde_json::to_vec(body) {
        Ok(b) => b,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    let result = (|| -> Result<u16, sys::EspError> {
        if conn.is_none() {
            *conn = Some(EspHttpConnection::new(&HttpConfig {
                timeout: Some(Duration::from_secs(20)),
                crt_bundle_attach: Some(sys::esp_crt_bundle_attach),
                ..Default::default()
            })?);
        }
        let c = conn.as_mut().expect("just set");
        let len = bytes.len().to_string();
        let url = format!("{endpoint}{path}");
        let headers = [
            ("content-type", "application/json"),
            ("content-length", len.as_str()),
        ];
        c.initiate_request(Method::Post, &url, &headers)?;
        c.write_all(&bytes)?;
        c.initiate_response()?;
        // Read the body to its end, or the connection cannot carry the next request.
        let mut sink = [0u8; 256];
        while c.read(&mut sink)? > 0 {}
        Ok(c.status())
    })();
    if result.is_err() {
        *conn = None;
    }
    match result {
        Ok(status) if (200..300).contains(&status) => Outcome::Sent,
        Ok(status) if (400..500).contains(&status) && status != 429 => Outcome::Refused(status),
        Ok(status) => Outcome::Failed(format!("HTTP {status}")),
        Err(e) => Outcome::Failed(e.to_string()),
    }
}

fn push(queue: &Mutex<VecDeque<Value>>, record: Value, cap: usize) {
    if let Ok(mut q) = queue.lock() {
        if q.len() >= cap {
            q.pop_front();
        }
        q.push_back(record);
    }
}

fn nanos(t: SystemTime) -> u128 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    unsafe { sys::esp_fill_random(b.as_mut_ptr().cast(), N) };
    b
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
