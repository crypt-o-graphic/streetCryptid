//! Where a published envelope has to be *sent* for it to leave this phone.
//!
//! The third and last of the "JS writes it down once, the background path reads it" stores, after
//! [`crate::recipients`] (who to seal for) and [`crate::transport`] (how to reach the network).
//! This one answers the question those two do not: **who to hand the sealed bytes to.**
//!
//! # Why this had to exist
//!
//! `docs_write` writes the LOCAL replica, and iroh-docs broadcasts a local insert only for
//! namespaces the live engine has marked as syncing — which a publish-only context never does. So
//! a fix is not off the phone until [`crate::LocationNode::push_trail`] has dialed somebody, and
//! `push_trail` needs peer *tickets*, which are not derivable from anything the native side
//! already holds: [`crate::recipients`] stores endpoint ids, and an id without an addr is not
//! dialable on a cold start.
//!
//! Without this store the native drain path could seal an envelope, write it to a replica nobody
//! reconciles with, and report success — which is precisely what two
//! phones did all day on 2026-08-31 while the stash received nothing from either.
//!
//! # Staleness
//!
//! Same shape as [`crate::recipients`], and safe in the same direction. A ticket for a friend who
//! has left the pool costs one dial to someone who will not accept the namespace; a friend added
//! since the last push is missed until it lands, and the mounted app is by definition running at
//! the moment a friend is added. Neither loses a fix: the entries stay in the local replica and go
//! out on the next push.
//!
//! # Empty is a valid, meaningful value
//!
//! Unlike [`crate::transport`], "nothing to push to" is a real configuration — a user with the
//! stash opted out and no friends yet — not a bootstrap that has not happened. So this store
//! returns an empty config rather than failing. The drain also checks the separately stored
//! repeater roster: only when both have no targets is there no push to make. This is not an error
//! to retry or a warning on every wake for a user who has done nothing wrong.
//!
//! # On storing the stash PSK
//!
//! The same reasoning as the relay token in [`crate::transport`]: it is an `EXPO_PUBLIC_*` value
//! inlined into the app bundle, so anyone holding the binary already has it, and writing it to the
//! app's private data dir adds no exposure that unpacking the IPA or APK does not.

use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use crate::durable::write_atomic;

const DELIVERY_DIR: &str = "delivery";
const CONFIG_FILE: &str = "config";

/// Everything the drain needs to get a published envelope off the device.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct DeliveryConfig {
    /// Every endpoint worth dialing after a drain: the trail stash first when it is opted into,
    /// then every pool member. Mirrors `durablePeerTickets()` in `location-sharing.ts` — the two
    /// must agree, because whichever path publishes has to reach the same set.
    pub peer_tickets: Vec<String>,
    /// Base URL of the trail stash's content API, when the user has opted into durable delivery.
    /// `None` means push to peers only and upload no blobs.
    pub stash_base_url: Option<String>,
    /// Pre-shared key for that API, when the deployment requires one. Meaningless without
    /// `stash_base_url` and always written with it.
    pub stash_psk: Option<String>,
    /// Read friends from the official repeater (the stash) without carrying our own trail on it.
    ///
    /// The stash stays first in `peer_tickets`, because that list is also the pull list and the
    /// stash's position there is how [`crate::contact::PeerRoles`] names it; only the SEND side
    /// leaves it out ([`Self::push_tickets`], [`Self::stash_carrying`]). Appended last: a config
    /// written before it existed decodes through [`LegacyDeliveryConfig`] as `false`, which is what
    /// that config meant.
    pub stash_receive_only: bool,
}

/// [`DeliveryConfig`] as builds before `stash_receive_only` wrote it. postcard has no defaults for
/// missing trailing fields, and a config that fails to decode reads as empty — which would leave a
/// phone that upgrades and then wakes with no JS alive pushing to nobody until the app is opened.
#[derive(Deserialize)]
struct LegacyDeliveryConfig {
    peer_tickets: Vec<String>,
    stash_base_url: Option<String>,
    stash_psk: Option<String>,
}

impl From<LegacyDeliveryConfig> for DeliveryConfig {
    fn from(legacy: LegacyDeliveryConfig) -> Self {
        DeliveryConfig {
            peer_tickets: legacy.peer_tickets,
            stash_base_url: legacy.stash_base_url,
            stash_psk: legacy.stash_psk,
            stash_receive_only: false,
        }
    }
}

fn decode_config(raw: &[u8]) -> Option<DeliveryConfig> {
    match postcard::take_from_bytes::<DeliveryConfig>(raw) {
        Ok((config, rest)) if rest.is_empty() => Some(config),
        _ => postcard::from_bytes::<LegacyDeliveryConfig>(raw)
            .ok()
            .map(DeliveryConfig::from),
    }
}

impl DeliveryConfig {
    /// Whether there is nobody in this config to push to (a read-only stash does not count).
    /// Repeater carriers live in the roster book.
    pub fn is_empty(&self) -> bool {
        self.push_tickets().is_empty()
    }

    /// The stash content endpoint and its key, whenever the stash is in use at all — to read
    /// friends from, and to carry our trail unless [`Self::stash_receive_only`].
    ///
    /// The URL alone decides: `psk` is `None` for a deployment that does not require one, which is
    /// a supported configuration rather than a half-written record. `stash_psk` without
    /// `stash_base_url` is meaningless and ignored.
    pub fn stash(&self) -> Option<(&str, Option<String>)> {
        self.stash_base_url
            .as_deref()
            .map(|url| (url, self.stash_psk.clone()))
    }

    /// [`Self::stash`], only when it carries our own trail: what uploads, batch publishes and the
    /// grant of our own namespaces read. `None` when the stash is off or read-only.
    pub fn stash_carrying(&self) -> Option<(&str, Option<String>)> {
        self.stash().filter(|_| !self.stash_receive_only)
    }

    /// The stash setting as telemetry spells it (`stash.use` on `trail.push`), in the app's own
    /// words: `carry`, `read` or `off`.
    pub fn stash_use(&self) -> &'static str {
        match (self.stash(), self.stash_receive_only) {
            (None, _) => "off",
            (Some(_), true) => "read",
            (Some(_), false) => "carry",
        }
    }

    /// The peers a drain pushes to: [`Self::peer_tickets`] without the stash when it is
    /// read-only. Pulls keep using `peer_tickets` whole.
    pub fn push_tickets(&self) -> Vec<String> {
        let skip = usize::from(self.stash_receive_only && self.stash_base_url.is_some());
        self.peer_tickets.iter().skip(skip).cloned().collect()
    }
}

/// When the native drain last managed each step, in ms since epoch.
///
/// Three separate answers because the gaps between them are the whole diagnosis: accepted but not
/// published is a gate or battery decision, published but not pushed is a phone talking to its own
/// replica, and neither is visible from a single "last seen" number.
#[derive(Debug, Clone, Default, PartialEq, Eq, uniffi::Record)]
pub struct PublishWatermarks {
    /// A fix passed the confidence gate and became this device's position.
    pub last_accepted_at: Option<u64>,
    /// A drain put at least one envelope on the wire.
    pub last_published_at: Option<u64>,
    /// A push completed, so those envelopes actually left the device.
    pub last_pushed_at: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
pub enum DeliveryError {
    #[error("delivery config io: {0}")]
    Io(String),
}

impl From<std::io::Error> for DeliveryError {
    fn from(e: std::io::Error) -> Self {
        DeliveryError::Io(e.to_string())
    }
}

/// The delivery settings, cached in memory and mirrored to disk.
#[derive(Debug)]
pub struct DeliveryStore {
    dir: PathBuf,
    path: PathBuf,
    /// Read on every drain and written only when the pool or the stash opt-in changes, so the
    /// asymmetry of `RwLock` is the right one.
    current: RwLock<DeliveryConfig>,
}

impl DeliveryStore {
    pub fn open(state_dir: &Path) -> Result<Self, DeliveryError> {
        let dir = state_dir.join(DELIVERY_DIR);
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(CONFIG_FILE);
        // A config we cannot decode is treated as absent rather than as an error. Unlike the seq
        // counter, nothing here is corrupted by starting over: JS rewrites it on the next launch,
        // and until then the entries wait in the local replica.
        let current = match std::fs::read(&path) {
            Ok(raw) => decode_config(&raw).unwrap_or_default(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => DeliveryConfig::default(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            dir,
            path,
            current: RwLock::new(current),
        })
    }

    /// Where to send right now. Empty when nothing has been stored yet.
    pub fn get(&self) -> DeliveryConfig {
        self.current
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Replace the settings, durable before returning.
    pub fn set(&self, config: DeliveryConfig) -> Result<(), DeliveryError> {
        let bytes = postcard::to_allocvec(&config)
            .map_err(|e| DeliveryError::Io(format!("encode: {e}")))?;
        write_atomic(&self.dir, &self.path, &bytes)?;
        *self.current.write().unwrap_or_else(|e| e.into_inner()) = config;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(receive_only: bool) -> DeliveryConfig {
        DeliveryConfig {
            peer_tickets: vec!["stash".into(), "friend".into()],
            stash_base_url: Some("https://stash.example".into()),
            stash_psk: Some("psk".into()),
            stash_receive_only: receive_only,
        }
    }

    #[test]
    fn a_read_only_stash_is_pulled_from_and_never_pushed_to() {
        let read = config(true);
        assert_eq!(read.peer_tickets, vec!["stash", "friend"]);
        assert_eq!(read.push_tickets(), vec!["friend"]);
        assert!(read.stash().is_some());
        assert!(read.stash_carrying().is_none());
        assert_eq!(read.stash_use(), "read");

        let carry = config(false);
        assert_eq!(carry.push_tickets(), vec!["stash", "friend"]);
        assert!(carry.stash_carrying().is_some());
        assert_eq!(carry.stash_use(), "carry");
    }

    #[test]
    fn receive_only_without_a_stash_drops_nobody() {
        let mut off = config(true);
        off.stash_base_url = None;
        off.peer_tickets = vec!["friend".into()];
        assert_eq!(off.push_tickets(), vec!["friend"]);
        assert_eq!(off.stash_use(), "off");
    }

    #[test]
    fn a_stash_alone_read_only_is_nothing_to_push_to() {
        let mut lone = config(true);
        lone.peer_tickets.truncate(1);
        assert!(lone.is_empty());
        lone.stash_receive_only = false;
        assert!(!lone.is_empty());
    }

    #[test]
    fn a_config_from_before_receive_only_still_decodes() {
        #[derive(Serialize)]
        struct Old {
            peer_tickets: Vec<String>,
            stash_base_url: Option<String>,
            stash_psk: Option<String>,
        }
        let raw = postcard::to_allocvec(&Old {
            peer_tickets: vec!["stash".into()],
            stash_base_url: Some("https://stash.example".into()),
            stash_psk: None,
        })
        .unwrap();
        let decoded = decode_config(&raw).expect("legacy config decodes");
        assert_eq!(decoded.peer_tickets, vec!["stash"]);
        assert!(!decoded.stash_receive_only);

        let current = config(true);
        let raw = postcard::to_allocvec(&current).unwrap();
        assert_eq!(decode_config(&raw), Some(current));
    }

    #[test]
    fn the_store_reopens_what_it_wrote() {
        let dir = std::env::temp_dir().join(format!("sc-delivery-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = DeliveryStore::open(&dir).unwrap();
        store.set(config(true)).unwrap();
        assert_eq!(DeliveryStore::open(&dir).unwrap().get(), config(true));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
