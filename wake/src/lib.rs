//! The wake service: every registered iPhone gets an identical empty location push on a fixed
//! timer, and less often an identical silent one, and that is all it can do.
//!
//! * The location push starts the app's extension, which publishes one position. The silent push
//!   runs the app itself, which is what gets a stuck one moving again ([`apns::Kind`]).
//! * No endpoint sends a push. [`Service::tick`] is called by a clock and by nothing else.
//! * It knows tokens, and nothing to join them to. The stash knows trails, and no tokens. They are
//!   separate processes with separate storage so that neither can leak the pair.
//! * It writes no token and no address to a log, not even shortened.
//!
//! What it cannot promise: whoever runs BOTH this and the stash could push one phone and watch who
//! syncs. Grouping hides a phone from someone reading logs, not from a malicious operator.

pub mod apns;
pub mod groups;
pub mod store;

use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header::AUTHORIZATION, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use apns::{Apns, Kind};
use store::{Refused, Store};

/// A token not registered again for this long is dropped. The app renews weekly.
pub const MAX_AGE_DAYS: u32 = 30;

/// How late a tick may still be sent, after a restart say.
const GRACE: u64 = 10 * 60;

pub const DEFAULT_PERIOD: u64 = 2 * 60 * 60;
/// A floor on how often a phone's location extension is started; each start costs it battery.
pub const MIN_PERIOD: u64 = 30 * 60;
pub const MAX_PERIOD: u64 = 24 * 60 * 60;

/// A silent push goes out in one location cycle out of this many: every six hours by default.
/// Apple asks for no more than a few an hour and iOS delivers fewer to an app it is sent often.
pub const DEFAULT_BACKGROUND_EVERY: u64 = 3;

pub struct Service {
    store: Mutex<Store>,
    apns: Arc<Apns>,
    period: u64,
    /// Zero sends no silent pushes.
    background_every: u64,
    psk: Option<String>,
}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn day(now: u64) -> u32 {
    (now / 86_400) as u32
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

pub fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

impl Service {
    pub fn new(
        store: Store,
        apns: Apns,
        period: u64,
        background_every: u64,
        psk: Option<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store: Mutex::new(store),
            apns: Arc::new(apns),
            period: period.clamp(MIN_PERIOD, MAX_PERIOD),
            background_every,
            psk,
        })
    }

    fn store(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn registered(&self) -> usize {
        self.store().len()
    }

    /// Write registrations to disk. Called every few seconds rather than per request, so a busy
    /// hour does not rewrite the file for each phone.
    pub fn save(&self) -> Result<()> {
        self.store().save()
    }

    /// Send the ticks that are due, if any are. Returns whether one was.
    pub async fn tick(&self, now: u64) -> Result<bool> {
        let mut sent = false;
        for kind in Kind::ALL {
            sent |= self.tick_kind(kind, now).await?;
        }
        Ok(sent)
    }

    async fn tick_kind(&self, kind: Kind, now: u64) -> Result<bool> {
        let (tick, tokens, total) = {
            let mut store = self.store();
            let bits = groups::bits_for(store.count(kind));
            let tick = match kind {
                Kind::Location => groups::latest_tick(now, self.period, bits),
                Kind::Background => {
                    match groups::background_tick(now, self.period, self.background_every, bits) {
                        Some(tick) => tick,
                        None => return Ok(false),
                    }
                }
            };
            if !groups::should_send(tick, now, store.last_sent(kind), GRACE) {
                return Ok(false);
            }
            store.expire(day(now), MAX_AGE_DAYS);
            store.begin_tick(kind, tick.due)?;
            (
                tick,
                store.group(kind, tick.group, tick.bits),
                store.count(kind),
            )
        };
        let woken = tokens.len();
        // A push for a phone that is off is not worth delivering once the next location push is.
        let expires = tick.due + self.period;
        let report = self.apns.wake(kind, tokens, now, expires).await;
        let mut store = self.store();
        for token in &report.dead {
            store.remove(token);
        }
        store.save()?;
        tracing::info!(
            kind = kind.name(),
            group = tick.group,
            groups = 1u32 << tick.bits,
            registered = total,
            woken,
            accepted = report.accepted,
            failed = report.failed,
            unauthorized = report.unauthorized,
            misconfigured = report.misconfigured,
            dropped = report.dead.len(),
            "wake"
        );
        if report.unauthorized > 0 {
            tracing::error!(
                "Apple refused our credentials: check APNS_KEY_ID, APNS_TEAM_ID and the key"
            );
        }
        if report.misconfigured > 0 {
            let cause = match kind {
                Kind::Location => {
                    "that the app id has the Location Push Service Extension entitlement"
                }
                Kind::Background => "that the app id has Push Notifications enabled",
            };
            tracing::error!(
                kind = kind.name(),
                refused = report.misconfigured,
                "Apple refused the push itself (topic or push type), so every wake of this kind \
                 fails: check that APNS_TOPIC is the app's bundle id and {cause}. No token was \
                 dropped for it"
            );
        }
        Ok(true)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenBody {
    token: String,
    /// `location` (the default) or `background`: which push the token is for.
    #[serde(default)]
    kind: Option<String>,
}

/// `PUT /v1/token` registers or renews, `POST /v1/token/remove` forgets, `GET /healthz`. There is
/// no route that sends, and none that says whether a token is known.
pub fn router(service: Arc<Service>) -> Router {
    Router::new()
        .route("/v1/token", axum::routing::put(register))
        .route("/v1/token/remove", post(remove))
        .layer(middleware::from_fn_with_state(service.clone(), authorize))
        .route("/healthz", get(|| async { "ok" }))
        .layer(DefaultBodyLimit::max(1024))
        .with_state(service)
}

/// The key ships in the app, so this stops casual junk and nothing more.
async fn authorize(State(service): State<Arc<Service>>, req: Request, next: Next) -> Response {
    let given = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let allowed = match (&service.psk, given) {
        (None, _) => true,
        // Hashes compare in constant time.
        (Some(psk), Some(given)) => blake3::hash(psk.as_bytes()) == blake3::hash(given.as_bytes()),
        (Some(_), None) => false,
    };
    if allowed {
        next.run(req).await
    } else {
        StatusCode::UNAUTHORIZED.into_response()
    }
}

async fn register(State(service): State<Arc<Service>>, Json(body): Json<TokenBody>) -> StatusCode {
    let Some(token) = unhex(&body.token) else {
        return StatusCode::BAD_REQUEST;
    };
    let Some(kind) = Kind::from_name(body.kind.as_deref().unwrap_or(Kind::Location.name())) else {
        return StatusCode::BAD_REQUEST;
    };
    match service.store().register(token, kind, day(now())) {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(Refused::Malformed) => StatusCode::BAD_REQUEST,
        Err(Refused::Full) => StatusCode::INSUFFICIENT_STORAGE,
    }
}

async fn remove(State(service): State<Arc<Service>>, Json(body): Json<TokenBody>) -> StatusCode {
    let Some(token) = unhex(&body.token) else {
        return StatusCode::BAD_REQUEST;
    };
    service.store().remove(&token);
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::TempDir;
    use axum::body::Body;
    use axum::extract::Path;
    use axum::http::HeaderMap;
    use tower::ServiceExt;

    type Seen = Arc<Mutex<Vec<(String, Vec<(String, String)>, String)>>>;

    /// An APNs that records each push and answers by the token's first byte.
    async fn fake_apple() -> (String, Seen) {
        let seen: Seen = Default::default();
        let record = seen.clone();
        let app = Router::new().route(
            "/3/device/:token",
            post(
                move |Path(token): Path<String>, headers: HeaderMap, body: String| {
                    let record = record.clone();
                    async move {
                        let mut headers: Vec<_> = headers
                            .iter()
                            .filter(|(k, _)| k.as_str() != "host")
                            .map(|(k, v)| (k.to_string(), v.to_str().unwrap().to_string()))
                            .collect();
                        headers.sort();
                        record.lock().unwrap().push((token.clone(), headers, body));
                        if token.starts_with("dd") {
                            (StatusCode::GONE, r#"{"reason":"Unregistered"}"#)
                        } else if token.starts_with("ee") {
                            (StatusCode::BAD_REQUEST, r#"{"reason":"TopicDisallowed"}"#)
                        } else if token.starts_with("ff") {
                            (
                                StatusCode::BAD_REQUEST,
                                r#"{"reason":"DeviceTokenNotForTopic"}"#,
                            )
                        } else {
                            (StatusCode::OK, "")
                        }
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, seen)
    }

    fn service(dir: &TempDir, url: &str, psk: Option<&str>) -> Arc<Service> {
        Service::new(
            Store::open(&dir.0, &[5; 32]).unwrap(),
            Apns::new(apns::tests::config(url)).unwrap(),
            DEFAULT_PERIOD,
            DEFAULT_BACKGROUND_EVERY,
            psk.map(str::to_owned),
        )
    }

    async fn call(
        svc: &Arc<Service>,
        method: &str,
        path: &str,
        psk: &str,
        body: &str,
    ) -> StatusCode {
        let req = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {psk}"))
            .body(Body::from(body.to_owned()))
            .unwrap();
        router(svc.clone()).oneshot(req).await.unwrap().status()
    }

    fn body(byte: &str) -> String {
        format!(r#"{{"token":"{}"}}"#, byte.repeat(32))
    }

    #[tokio::test]
    async fn every_phone_gets_the_same_push_once_and_dead_ones_are_dropped() {
        let dir = TempDir::new();
        let (url, seen) = fake_apple().await;
        let svc = service(&dir, &url, None);
        for byte in ["aa", "bb", "dd"] {
            let status = call(&svc, "PUT", "/v1/token", "", &body(byte)).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        let due = now() / DEFAULT_PERIOD * DEFAULT_PERIOD;
        assert!(svc.tick(due + 1).await.unwrap());
        assert!(!svc.tick(due + 6).await.unwrap(), "one tick, one wake");

        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        for (_, headers, body) in seen.iter() {
            assert_eq!(body, Kind::Location.body());
            assert_eq!(headers, &seen[0].1, "nothing tells two pushes apart");
        }
        let header = |name: &str| {
            let found = seen[0].1.iter().find(|(k, _)| k == name);
            found.map(|(_, v)| v.clone()).unwrap_or_default()
        };
        assert_eq!(header("apns-push-type"), "location");
        assert_eq!(header("apns-priority"), "10");
        assert_eq!(header("apns-topic"), "com.example.app.location-query");
        assert_eq!(
            header("apns-expiration"),
            (due + DEFAULT_PERIOD).to_string()
        );
        assert!(header("authorization").starts_with("Bearer "));
        assert_eq!(seen[0].2, r#"{"aps":{}}"#);
        assert_eq!(svc.registered(), 2);
        drop(svc);
        // And a restart inside the same tick stays quiet.
        let svc = service(&dir, &url, None);
        assert_eq!(svc.registered(), 2);
        assert!(!svc.tick(due + 60).await.unwrap());
    }

    #[tokio::test]
    async fn a_refused_topic_drops_nobody_and_a_token_for_another_topic_goes() {
        let dir = TempDir::new();
        let (url, _seen) = fake_apple().await;
        let svc = service(&dir, &url, None);
        // Apple refuses the topic for every phone: the entitlement is missing. Nobody is dropped.
        for byte in ["ee", "ff"] {
            call(&svc, "PUT", "/v1/token", "", &body(byte)).await;
        }
        let due = now() / DEFAULT_PERIOD * DEFAULT_PERIOD;
        assert!(svc.tick(due + 1).await.unwrap());
        assert_eq!(svc.registered(), 2);
        // Once Apple accepts a push, a token it says is for another topic is believed; one whose
        // push was refused for the topic itself still is not.
        call(&svc, "PUT", "/v1/token", "", &body("aa")).await;
        assert!(svc.tick(due + DEFAULT_PERIOD + 1).await.unwrap());
        assert_eq!(svc.registered(), 2);
        let left = svc.store().group(Kind::Location, 0, 0);
        assert!(left.iter().all(|t| t[0] != 0xff), "the mismatched one went");
    }

    #[tokio::test]
    async fn the_key_is_required_and_removal_says_nothing() {
        let dir = TempDir::new();
        let svc = service(&dir, "http://unused", Some("secret"));
        let put = |psk: &'static str| {
            let svc = svc.clone();
            async move { call(&svc, "PUT", "/v1/token", psk, &body("aa")).await }
        };
        assert_eq!(put("wrong").await, StatusCode::UNAUTHORIZED);
        assert_eq!(put("secret").await, StatusCode::NO_CONTENT);
        for byte in ["aa", "cc"] {
            let status = call(&svc, "POST", "/v1/token/remove", "secret", &body(byte)).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        assert_eq!(svc.registered(), 0);
    }

    #[tokio::test]
    async fn a_body_with_anything_but_a_token_is_refused() {
        let dir = TempDir::new();
        let svc = service(&dir, "http://unused", None);
        for bad in [
            r#"{"token":"zz"}"#.to_owned(),
            r#"{"token":"aabb"}"#.to_owned(),
            format!(r#"{{"token":"{}","namespace":"x"}}"#, "aa".repeat(32)),
            format!(r#"{{"token":"{}","kind":"alert"}}"#, "aa".repeat(32)),
        ] {
            let status = call(&svc, "PUT", "/v1/token", "", &bad).await;
            assert!(status.is_client_error(), "{bad}: {status}");
        }
        assert_eq!(svc.registered(), 0);
    }

    #[tokio::test]
    async fn a_silent_push_goes_to_the_app_tokens_alone_on_the_slower_clock() {
        let dir = TempDir::new();
        let (url, seen) = fake_apple().await;
        let svc = service(&dir, &url, None);
        let background =
            |byte: &str| format!(r#"{{"token":"{}","kind":"background"}}"#, byte.repeat(32));
        call(&svc, "PUT", "/v1/token", "", &body("aa")).await;
        for byte in ["bb", "dd"] {
            let status = call(&svc, "PUT", "/v1/token", "", &background(byte)).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        // The first cycle of a background round: nothing at its start but the location push.
        let cycles = now() / DEFAULT_PERIOD / DEFAULT_BACKGROUND_EVERY * DEFAULT_BACKGROUND_EVERY;
        let start = cycles * DEFAULT_PERIOD;
        assert!(svc.tick(start + 1).await.unwrap());
        assert_eq!(seen.lock().unwrap().len(), 1, "the location token alone");
        seen.lock().unwrap().clear();

        // Half a period later, the silent one, to the two app tokens.
        let due = start + DEFAULT_PERIOD / 2;
        assert!(svc.tick(due + 1).await.unwrap());
        assert!(!svc.tick(due + 6).await.unwrap(), "one tick, one wake");
        let sent = seen.lock().unwrap().clone();
        assert_eq!(sent.len(), 2);
        for (token, headers, body) in &sent {
            assert!(!token.starts_with("aa"), "never the location token");
            assert_eq!(body, r#"{"aps":{"content-available":1}}"#);
            assert_eq!(headers, &sent[0].1, "nothing tells two pushes apart");
        }
        let header = |name: &str| {
            let found = sent[0].1.iter().find(|(k, _)| k == name);
            found.map(|(_, v)| v.clone()).unwrap_or_default()
        };
        assert_eq!(header("apns-push-type"), "background");
        assert_eq!(header("apns-priority"), "5");
        assert_eq!(header("apns-topic"), "com.example.app");
        assert_eq!(
            header("apns-expiration"),
            (due + DEFAULT_PERIOD).to_string()
        );
        assert_eq!(svc.registered(), 2, "the dead app token went");
        seen.lock().unwrap().clear();

        // The next two cycles carry location pushes and no silent one.
        for cycle in 1..DEFAULT_BACKGROUND_EVERY {
            let at = start + cycle * DEFAULT_PERIOD;
            assert!(svc.tick(at + 1).await.unwrap());
            assert!(!svc.tick(at + DEFAULT_PERIOD / 2 + 1).await.unwrap());
        }
        let sent = seen.lock().unwrap().clone();
        assert!(sent.iter().all(|(token, _, _)| token.starts_with("aa")));
    }

    #[tokio::test]
    async fn silent_pushes_can_be_switched_off() {
        let dir = TempDir::new();
        let (url, seen) = fake_apple().await;
        let svc = Service::new(
            Store::open(&dir.0, &[5; 32]).unwrap(),
            Apns::new(apns::tests::config(&url)).unwrap(),
            DEFAULT_PERIOD,
            0,
            None,
        );
        let app = format!(r#"{{"token":"{}","kind":"background"}}"#, "bb".repeat(32));
        call(&svc, "PUT", "/v1/token", "", &app).await;
        let start = now() / DEFAULT_PERIOD * DEFAULT_PERIOD;
        for step in 0..12 {
            svc.tick(start + step * DEFAULT_PERIOD / 2 + 1)
                .await
                .unwrap();
        }
        assert!(seen.lock().unwrap().is_empty());
        assert_eq!(svc.registered(), 1, "kept, for when they are switched on");
    }
}
