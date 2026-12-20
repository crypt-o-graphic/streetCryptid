//! The tokens, encrypted on disk.
//!
//! They must outlive a restart: the phones worth waking are asleep, and a sleeping phone cannot
//! register again. They are encrypted rather than hashed because Apple needs the token itself to
//! deliver a push. The key is not on the same volume, so a copied disk or backup reads as noise; a
//! compromise of the running process is not something this can defend against.
//!
//! What is kept is the token, which of the two pushes it is for, the DAY it was last registered,
//! and when the last tick of each kind was sent. A phone's two tokens are two unrelated rows. No
//! address, no time of day, no account, no namespace, no endpoint id. Adding any of them would
//! build the join this service exists to avoid (docs/social/ARCHITECTURE.md §10).

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::Rng;
use serde::{Deserialize, Serialize};

use crate::apns::Kind;
use crate::groups;

const MAGIC: &[u8; 8] = b"scwake02";
const FILE: &str = "tokens.bin";

/// APNs tokens are 32 bytes today; Apple says not to assume it, so allow room.
pub const MIN_TOKEN: usize = 16;
pub const MAX_TOKEN: usize = 128;

/// Past this, new tokens are refused. The registration key ships in the app, so this is what bounds
/// a flood of invented ones.
pub const MAX_TOKENS: usize = 5_000_000;

#[derive(Default, Serialize, Deserialize)]
struct State {
    last_sent: u64,
    last_background: u64,
    /// `(token, day last registered, kind)`, days since the Unix epoch.
    tokens: Vec<(Vec<u8>, u32, Kind)>,
}

pub struct Store {
    path: PathBuf,
    cipher: XChaCha20Poly1305,
    place_key: [u8; 32],
    tokens: HashMap<Vec<u8>, (u32, Kind)>,
    last_sent: u64,
    last_background: u64,
    dirty: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    Malformed,
    Full,
}

impl Store {
    /// Open or create the store. A file that does not decrypt is an error, never an empty store:
    /// starting over would silently drop every phone.
    pub fn open(dir: &Path, key: &[u8; 32]) -> Result<Self> {
        let file_key = blake3::derive_key("streetcryptid wake 2026 token file", key);
        let cipher = XChaCha20Poly1305::new(&file_key.into());
        let path = dir.join(FILE);
        let state = match fs::read(&path) {
            Ok(bytes) => decrypt(&cipher, &bytes)
                .with_context(|| format!("cannot read {}; is WAKE_KEY right?", path.display()))?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => State::default(),
            Err(err) => return Err(err).with_context(|| format!("reading {}", path.display())),
        };
        Ok(Self {
            path,
            cipher,
            place_key: blake3::derive_key("streetcryptid wake 2026 group placement", key),
            tokens: state
                .tokens
                .into_iter()
                .map(|(token, day, kind)| (token, (day, kind)))
                .collect(),
            last_sent: state.last_sent,
            last_background: state.last_background,
            dirty: false,
        })
    }

    pub fn len(&self) -> usize {
        self.tokens.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }

    /// How many tokens of one kind. Groups are sized by this, since each kind is its own crowd.
    pub fn count(&self, kind: Kind) -> usize {
        self.tokens.values().filter(|(_, k)| *k == kind).count()
    }

    /// The `due` of the last tick of this kind that was started.
    pub fn last_sent(&self, kind: Kind) -> u64 {
        match kind {
            Kind::Location => self.last_sent,
            Kind::Background => self.last_background,
        }
    }

    /// A token registered again under the other kind changes kind: it can only be one.
    pub fn register(&mut self, token: Vec<u8>, kind: Kind, today: u32) -> Result<(), Refused> {
        if !(MIN_TOKEN..=MAX_TOKEN).contains(&token.len()) {
            return Err(Refused::Malformed);
        }
        if !self.tokens.contains_key(&token) && self.tokens.len() >= MAX_TOKENS {
            return Err(Refused::Full);
        }
        if self.tokens.insert(token, (today, kind)) != Some((today, kind)) {
            self.dirty = true;
        }
        Ok(())
    }

    pub fn remove(&mut self, token: &[u8]) {
        if self.tokens.remove(token).is_some() {
            self.dirty = true;
        }
    }

    /// Drop tokens not registered for `max_age` days. Returns how many.
    pub fn expire(&mut self, today: u32, max_age: u32) -> usize {
        let before = self.tokens.len();
        self.tokens
            .retain(|_, (day, _)| today.saturating_sub(*day) <= max_age);
        let dropped = before - self.tokens.len();
        self.dirty |= dropped > 0;
        dropped
    }

    pub fn group(&self, kind: Kind, group: u32, bits: u32) -> Vec<Vec<u8>> {
        self.tokens
            .iter()
            .filter(|(_, (_, k))| *k == kind)
            .map(|(token, _)| token)
            .filter(|t| groups::group_of(groups::place(&self.place_key, t), bits) == group)
            .cloned()
            .collect()
    }

    /// Record a tick as sent, on disk, BEFORE it is sent: a crash mid-tick then skips the rest of
    /// it, where recording it afterwards would wake the whole group twice.
    pub fn begin_tick(&mut self, kind: Kind, due: u64) -> Result<()> {
        match kind {
            Kind::Location => self.last_sent = due,
            Kind::Background => self.last_background = due,
        }
        self.dirty = true;
        self.save()
    }

    /// Write the file if anything changed. Replaced atomically, so a crash leaves the old one.
    pub fn save(&mut self) -> Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let state = State {
            last_sent: self.last_sent,
            last_background: self.last_background,
            tokens: self
                .tokens
                .iter()
                .map(|(token, (day, kind))| (token.clone(), *day, *kind))
                .collect(),
        };
        let bytes = encrypt(&self.cipher, &state)?;
        let tmp = self.path.with_extension("tmp");
        let mut file = fs::File::create(&tmp).with_context(|| tmp.display().to_string())?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        if let Some(dir) = self.path.parent() {
            fs::File::open(dir)?.sync_all()?;
        }
        self.dirty = false;
        Ok(())
    }
}

fn encrypt(cipher: &XChaCha20Poly1305, state: &State) -> Result<Vec<u8>> {
    let nonce: [u8; 24] = rand::rng().random();
    let plain = postcard::to_allocvec(state)?;
    let sealed = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &plain,
                aad: MAGIC,
            },
        )
        .map_err(|_| anyhow::anyhow!("encrypting the token file"))?;
    Ok([MAGIC.as_slice(), &nonce, &sealed].concat())
}

fn decrypt(cipher: &XChaCha20Poly1305, bytes: &[u8]) -> Result<State> {
    if bytes.len() < MAGIC.len() + 24 || !bytes.starts_with(MAGIC) {
        bail!("not a token file");
    }
    let (nonce, sealed) = bytes[MAGIC.len()..].split_at(24);
    let plain = cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: sealed,
                aad: MAGIC,
            },
        )
        .map_err(|_| anyhow::anyhow!("it does not decrypt"))?;
    Ok(postcard::from_bytes(&plain)?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct TempDir(pub PathBuf);
    impl TempDir {
        pub(crate) fn new() -> Self {
            let name = format!("sc-wake-{:016x}", rand::rng().random::<u64>());
            let dir = std::env::temp_dir().join(name);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const KEY: [u8; 32] = [3; 32];

    #[test]
    fn survives_a_restart() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        store.register(vec![1; 32], Kind::Location, 100).unwrap();
        store.register(vec![2; 32], Kind::Location, 100).unwrap();
        store.remove(&[2; 32]);
        store.begin_tick(Kind::Location, 7_200).unwrap();
        drop(store);

        let store = Store::open(&dir.0, &KEY).unwrap();
        assert_eq!(store.group(Kind::Location, 0, 0), vec![vec![1u8; 32]]);
        assert_eq!(store.last_sent(Kind::Location), 7_200);
        assert_eq!(store.last_sent(Kind::Background), 0);
    }

    #[test]
    fn the_file_holds_no_readable_token() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        store.register(vec![0xAB; 32], Kind::Location, 100).unwrap();
        store.save().unwrap();
        let bytes = fs::read(dir.0.join(FILE)).unwrap();
        assert!(!bytes.windows(4).any(|w| w == [0xAB; 4]));
    }

    #[test]
    fn the_wrong_key_is_an_error_and_not_an_empty_store() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        store.register(vec![1; 32], Kind::Location, 100).unwrap();
        store.save().unwrap();
        assert!(Store::open(&dir.0, &[4; 32]).is_err());
    }

    #[test]
    fn expires_by_day_and_registering_again_renews() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        store.register(vec![1; 32], Kind::Location, 100).unwrap();
        store.register(vec![2; 32], Kind::Location, 100).unwrap();
        store.register(vec![2; 32], Kind::Location, 120).unwrap();
        assert_eq!(store.expire(130, 30), 0);
        assert_eq!(store.expire(131, 30), 1);
        assert_eq!(store.group(Kind::Location, 0, 0), vec![vec![2u8; 32]]);
    }

    #[test]
    fn refuses_a_malformed_token() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        assert_eq!(
            store.register(vec![1; 8], Kind::Location, 1),
            Err(Refused::Malformed)
        );
        assert_eq!(
            store.register(vec![1; 129], Kind::Location, 1),
            Err(Refused::Malformed)
        );
    }

    #[test]
    fn groups_partition_the_tokens() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        for n in 0..500u32 {
            store
                .register(n.to_be_bytes().repeat(8), Kind::Location, 1)
                .unwrap();
        }
        let total: usize = (0..4)
            .map(|g| store.group(Kind::Location, g, 2).len())
            .sum();
        assert_eq!(total, 500);
    }

    #[test]
    fn the_two_kinds_are_separate_crowds_with_separate_clocks() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.0, &KEY).unwrap();
        store.register(vec![1; 32], Kind::Location, 100).unwrap();
        store.register(vec![2; 32], Kind::Background, 100).unwrap();
        store.register(vec![3; 32], Kind::Background, 100).unwrap();
        store.begin_tick(Kind::Background, 3_600).unwrap();
        drop(store);

        let mut store = Store::open(&dir.0, &KEY).unwrap();
        assert_eq!(store.count(Kind::Location), 1);
        assert_eq!(store.count(Kind::Background), 2);
        assert_eq!(store.group(Kind::Location, 0, 0), vec![vec![1u8; 32]]);
        assert_eq!(store.group(Kind::Background, 0, 0).len(), 2);
        assert_eq!(store.last_sent(Kind::Location), 0);
        assert_eq!(store.last_sent(Kind::Background), 3_600);
        // A token is one kind: registering it as the other moves it.
        store.register(vec![1; 32], Kind::Background, 101).unwrap();
        assert_eq!(store.count(Kind::Location), 0);
        assert_eq!(store.len(), 3);
    }
}
