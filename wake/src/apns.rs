//! Sending the push. Every phone in a tick gets the same bytes: same headers, same body, same
//! expiry. Nothing in it names a phone, a friend, a namespace or a reason, because there is none.

use std::sync::Arc;

use anyhow::{Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::pkcs8::DecodePrivateKey;
use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;

/// The two pushes this service sends, and so the two kinds of token it keeps. A phone has one
/// token of each kind and they are not interchangeable: Apple refuses either for the other's topic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Kind {
    /// Starts the app's Location Push Service Extension, which takes a position and publishes it.
    /// The app itself stays suspended. Apple accepts it only with token (`.p8`) authentication,
    /// which is the only kind this service has.
    Location,
    /// A silent push: runs the app itself in the background for about thirty seconds, so it can
    /// do what the extension cannot (pull friends, renew its tokens, mint a wake kit, notice it is
    /// stuck). iOS throttles these and may drop them, which is why they are the slower clock.
    Background,
}

impl Kind {
    pub const ALL: [Kind; 2] = [Kind::Location, Kind::Background];

    /// The whole message: the smallest body Apple accepts for the kind. A location push must not
    /// carry `content-available`; a background push is nothing without it. Neither carries
    /// anything else.
    pub fn body(self) -> &'static str {
        match self {
            Kind::Location => r#"{"aps":{}}"#,
            Kind::Background => r#"{"aps":{"content-available":1}}"#,
        }
    }

    pub fn push_type(self) -> &'static str {
        match self {
            Kind::Location => "location",
            Kind::Background => "background",
        }
    }

    /// A location push is delivered now: it has no budget to be polite about. Apple refuses a
    /// background push at any priority but 5.
    pub fn priority(self) -> &'static str {
        match self {
            Kind::Location => "10",
            Kind::Background => "5",
        }
    }

    /// The word for it in a registration and in the log.
    pub fn name(self) -> &'static str {
        self.push_type()
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Kind::ALL.into_iter().find(|k| k.name() == name)
    }
}

const TOPIC_SUFFIX: &str = ".location-query";

/// The topic a location push is sent to: the app's bundle id with `.location-query` on the end.
/// The operator configures the plain bundle id; one that already carries the suffix is left alone.
pub fn location_topic(bundle_id: &str) -> String {
    let bundle_id = bundle_id.trim();
    if bundle_id.ends_with(TOPIC_SUFFIX) {
        bundle_id.to_owned()
    } else {
        format!("{bundle_id}{TOPIC_SUFFIX}")
    }
}

/// Apple refuses a provider token older than an hour, and refuses a new one more often than every
/// twenty minutes.
const JWT_LIFE: u64 = 45 * 60;

const CONCURRENCY: usize = 100;

pub struct ApnsConfig {
    /// `https://api.push.apple.com`, or the sandbox for a development build.
    pub base_url: String,
    /// The app's bundle id (`APNS_TOPIC`). A background push goes to it, a location push to
    /// [`location_topic`] of it.
    pub topic: String,
    pub team_id: String,
    pub key_id: String,
    /// The `.p8` file's contents.
    pub key_pem: String,
}

pub struct Apns {
    client: reqwest::Client,
    config: ApnsConfig,
    /// `apns-topic` for each kind, derived once from the configured bundle id.
    location_topic: String,
    background_topic: String,
    key: SigningKey,
    jwt: Mutex<Option<(String, u64)>>,
}

/// What Apple said about one push.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Accepted,
    /// The token is dead: the app was removed, or the token was replaced.
    Gone,
    /// The token does not belong to this topic or environment. It may be junk, or a token of
    /// the other kind (an ordinary push token is not a location push token) — or we may be pointed
    /// at the wrong environment or bundle id, in which case EVERY token reads this way.
    Mismatched,
    /// Apple refused the push itself: the topic or the push type. That is the account or our
    /// configuration (the location push entitlement is missing, `APNS_TOPIC` is wrong), so every
    /// push of that kind fails the same way. Nothing about the token, which is never dropped for it.
    Misconfigured,
    /// Our credentials were refused. Nothing about the token.
    Unauthorized,
    /// Throttled, an outage, or no answer. Nothing about the token; the next tick tries again.
    Failed,
}

pub fn classify(status: u16, reason: &str) -> Verdict {
    match (status, reason) {
        (200, _) => Verdict::Accepted,
        (410, _) => Verdict::Gone,
        (400, "BadDeviceToken" | "DeviceTokenNotForTopic") => Verdict::Mismatched,
        (400, "TopicDisallowed" | "BadTopic" | "MissingTopic" | "InvalidPushType") => {
            Verdict::Misconfigured
        }
        (403, _) => Verdict::Unauthorized,
        _ => Verdict::Failed,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub accepted: usize,
    pub failed: usize,
    pub unauthorized: usize,
    /// Pushes Apple refused for their topic or push type. Above zero means all of them fail.
    pub misconfigured: usize,
    /// Tokens to forget.
    pub dead: Vec<Vec<u8>>,
}

impl Report {
    /// `Mismatched` tokens are dropped only when Apple accepted another token in the same tick.
    /// Pointed at the wrong environment, Apple refuses all of them, and believing it would erase
    /// the fleet over a typo.
    pub fn from_verdicts(verdicts: Vec<(Vec<u8>, Verdict)>) -> Self {
        let any_accepted = verdicts.iter().any(|(_, v)| *v == Verdict::Accepted);
        let mut report = Self::default();
        for (token, verdict) in verdicts {
            match verdict {
                Verdict::Accepted => report.accepted += 1,
                Verdict::Gone => report.dead.push(token),
                Verdict::Mismatched if any_accepted => report.dead.push(token),
                Verdict::Mismatched | Verdict::Failed => report.failed += 1,
                Verdict::Unauthorized => report.unauthorized += 1,
                Verdict::Misconfigured => report.misconfigured += 1,
            }
        }
        report
    }
}

impl Apns {
    pub fn new(config: ApnsConfig) -> Result<Self> {
        let key = SigningKey::from_pkcs8_pem(config.key_pem.trim())
            .map_err(|_| anyhow::anyhow!("APNS_KEY is not a PKCS#8 P-256 key (the .p8 file)"))?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .context("building the HTTP client")?;
        let location_topic = location_topic(&config.topic);
        let background_topic = location_topic
            .strip_suffix(TOPIC_SUFFIX)
            .unwrap_or(&location_topic)
            .to_owned();
        Ok(Self {
            client,
            config,
            location_topic,
            background_topic,
            key,
            jwt: Mutex::new(None),
        })
    }

    fn mint(&self, now: u64) -> String {
        let header = serde_json::json!({ "alg": "ES256", "kid": self.config.key_id });
        let claims = serde_json::json!({ "iss": self.config.team_id, "iat": now });
        let signed = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let signature: Signature = self.key.sign(signed.as_bytes());
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
    }

    async fn bearer(&self, now: u64) -> String {
        let mut jwt = self.jwt.lock().await;
        match &*jwt {
            Some((token, minted)) if now.saturating_sub(*minted) < JWT_LIFE => token.clone(),
            _ => {
                let token = self.mint(now);
                *jwt = Some((token.clone(), now));
                token
            }
        }
    }

    fn topic(&self, kind: Kind) -> &str {
        match kind {
            Kind::Location => &self.location_topic,
            Kind::Background => &self.background_topic,
        }
    }

    /// Push to every token, in an order that says nothing. `expires` is when Apple should stop
    /// trying a phone that is off: the group's next tick, which replaces this one anyway.
    pub async fn wake(
        self: &Arc<Self>,
        kind: Kind,
        mut tokens: Vec<Vec<u8>>,
        now: u64,
        expires: u64,
    ) -> Report {
        tokens.shuffle(&mut rand::rng());
        let bearer: Arc<str> = self.bearer(now).await.into();
        let slots = Arc::new(Semaphore::new(CONCURRENCY));
        let mut sends = JoinSet::new();
        let mut verdicts = Vec::with_capacity(tokens.len());
        for token in tokens {
            let permit = slots.clone().acquire_owned().await.expect("never closed");
            let apns = self.clone();
            let bearer = bearer.clone();
            sends.spawn(async move {
                let verdict = apns.send(kind, &token, &bearer, expires).await;
                drop(permit);
                (token, verdict)
            });
            while let Some(done) = sends.try_join_next() {
                verdicts.extend(done);
            }
        }
        while let Some(done) = sends.join_next().await {
            verdicts.extend(done);
        }
        Report::from_verdicts(verdicts)
    }

    async fn send(&self, kind: Kind, token: &[u8], bearer: &str, expires: u64) -> Verdict {
        let url = format!("{}/3/device/{}", self.config.base_url, crate::hex(token));
        let sent = self
            .client
            .post(url)
            .bearer_auth(bearer)
            .header("apns-push-type", kind.push_type())
            .header("apns-priority", kind.priority())
            .header("apns-topic", self.topic(kind))
            .header("apns-expiration", expires.to_string())
            .body(kind.body())
            .send()
            .await;
        // The error is dropped, not logged: reqwest prints the URL, and the URL holds the token.
        let Ok(response) = sent else {
            return Verdict::Failed;
        };
        let status = response.status().as_u16();
        if status == 200 {
            return Verdict::Accepted;
        }
        let reason = response
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|v| v["reason"].as_str().map(str::to_owned))
            .unwrap_or_default();
        classify(status, &reason)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use p256::ecdsa::{signature::Verifier, VerifyingKey};
    use p256::pkcs8::{EncodePrivateKey, LineEnding};

    pub(crate) fn config(base_url: &str) -> ApnsConfig {
        let key = SigningKey::from_slice(&[9; 32]).unwrap();
        ApnsConfig {
            base_url: base_url.into(),
            topic: "com.example.app".into(),
            team_id: "TEAM".into(),
            key_id: "KEY".into(),
            key_pem: key.to_pkcs8_pem(LineEnding::LF).unwrap().to_string(),
        }
    }

    #[test]
    fn each_body_is_the_smallest_apple_accepts() {
        let body = |kind: Kind| serde_json::from_str::<serde_json::Value>(kind.body()).unwrap();
        assert_eq!(body(Kind::Location), serde_json::json!({"aps": {}}));
        assert_eq!(
            body(Kind::Background),
            serde_json::json!({"aps": {"content-available": 1}})
        );
        // Apple refuses a background push sent at any other priority.
        assert_eq!(Kind::Background.priority(), "5");
        for kind in Kind::ALL {
            assert_eq!(Kind::from_name(kind.name()), Some(kind));
        }
        assert_eq!(Kind::from_name("alert"), None);
    }

    #[test]
    fn the_topic_is_the_bundle_id_with_the_location_suffix() {
        assert_eq!(
            location_topic("com.example.app"),
            "com.example.app.location-query"
        );
        assert_eq!(
            location_topic("com.example.app.location-query"),
            "com.example.app.location-query"
        );
        assert_eq!(
            location_topic(" com.example.app\n"),
            "com.example.app.location-query"
        );
        let apns = Apns::new(config("http://unused")).unwrap();
        assert_eq!(apns.topic(Kind::Location), "com.example.app.location-query");
        assert_eq!(apns.topic(Kind::Background), "com.example.app");
        // An operator who configured the suffixed topic still gets the plain one for the app.
        let mut suffixed = config("http://unused");
        suffixed.topic = "com.example.app.location-query".into();
        let apns = Apns::new(suffixed).unwrap();
        assert_eq!(apns.topic(Kind::Background), "com.example.app");
    }

    #[test]
    fn a_refused_topic_is_ours_to_fix_and_drops_nobody() {
        for reason in [
            "TopicDisallowed",
            "BadTopic",
            "MissingTopic",
            "InvalidPushType",
        ] {
            assert_eq!(classify(400, reason), Verdict::Misconfigured, "{reason}");
        }
        assert_eq!(classify(400, "DeviceTokenNotForTopic"), Verdict::Mismatched);
        assert_eq!(classify(400, "BadDeviceToken"), Verdict::Mismatched);
        assert_eq!(classify(400, "PayloadEmpty"), Verdict::Failed);
        // Even beside an accepted push, which is what lets a mismatched token go.
        let report = Report::from_verdicts(vec![
            (vec![1], Verdict::Accepted),
            (vec![2], Verdict::Misconfigured),
            (vec![3], Verdict::Mismatched),
        ]);
        assert_eq!(report.dead, vec![vec![3]]);
        assert_eq!((report.accepted, report.misconfigured), (1, 1));
        assert_eq!(report.failed, 0);
    }

    #[test]
    fn the_provider_token_verifies() {
        let apns = Apns::new(config("http://unused")).unwrap();
        let jwt = apns.mint(1_000);
        let (signed, signature) = jwt.rsplit_once('.').unwrap();
        let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
        VerifyingKey::from(&apns.key)
            .verify(signed.as_bytes(), &signature)
            .unwrap();
    }

    #[tokio::test]
    async fn the_provider_token_is_reused_then_renewed() {
        let apns = Apns::new(config("http://unused")).unwrap();
        let first = apns.bearer(1_000).await;
        assert_eq!(first, apns.bearer(1_000 + JWT_LIFE - 1).await);
        assert_ne!(first, apns.bearer(1_000 + JWT_LIFE).await);
    }

    #[test]
    fn a_dead_token_is_forgotten_and_an_outage_is_not() {
        assert_eq!(classify(410, "Unregistered"), Verdict::Gone);
        assert_eq!(classify(429, "TooManyRequests"), Verdict::Failed);
        assert_eq!(classify(503, ""), Verdict::Failed);
        assert_eq!(classify(403, "InvalidProviderToken"), Verdict::Unauthorized);
        let report = Report::from_verdicts(vec![
            (vec![1], Verdict::Accepted),
            (vec![2], Verdict::Gone),
            (vec![3], Verdict::Mismatched),
            (vec![4], Verdict::Failed),
        ]);
        assert_eq!(report.dead, vec![vec![2], vec![3]]);
        assert_eq!((report.accepted, report.failed), (1, 1));
    }

    #[test]
    fn the_wrong_environment_does_not_erase_the_fleet() {
        let report = Report::from_verdicts(vec![
            (vec![1], Verdict::Mismatched),
            (vec![2], Verdict::Mismatched),
        ]);
        assert!(report.dead.is_empty());
        assert_eq!(report.failed, 2);
    }
}
