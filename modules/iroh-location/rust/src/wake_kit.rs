//! The wake kit: envelopes' worth of ratchet keys the app sets aside, so a process that cannot
//! open the app's stores can still publish one sealed fix per wake.
//!
//! See `docs/social/LOCATION-PUSH-PLAN.md`. The process this is for is an iOS Location Push
//! Service Extension. It runs while the app is suspended with every store claimed and cached in
//! the app's memory, so it can share none of them. Two processes writing ratchet state is key
//! reuse (FORWARD-SECRECY.md §4.2), and the alternative, a cross-process lock on the node, would
//! make the app give its node up before every suspension.
//!
//! So nothing is shared for writing. Each file here has exactly one writer:
//!
//! * `kit.bin`, written and deleted only by the app: a run of **tickets**. A ticket is one reserved
//!   `seq` and one wrap per recipient, minted by [`SessionManager::mint_wraps`], which has
//!   already persisted the ratchet past every position it handed out.
//! * `spent.bin`, written only by the spender: which kit it is working through, how many of its
//!   tickets it has taken, and what it published.
//!
//! # The rules, each with a test in `tests/wake_kit.rs`
//!
//! 1. **A ticket is handed out at most once.** [`KitStore::spend`] writes the new count before it
//!    returns the ticket, so a crash after it burns the ticket instead of repeating it. A
//!    `spent.bin` that cannot be read refuses every spend: starting over would hand a key out
//!    twice.
//! 2. **A ticket is only good until the app publishes.** Tickets are numbered and keyed BEFORE
//!    whatever the app sends next, a reader keeps the highest `seq`, and the ratchet keeps no
//!    skipped keys. So the app deletes the kit before it derives a wrap of its own
//!    ([`KitStore::clear`]), and mints a new one when its work is done.
//! 3. **A stale ticket that is sent anyway is refused, quietly.** The window between a spend and
//!    the app's next publish cannot be closed without a lock. A reader that has already opened
//!    the app's newer envelope answers the ticket's with `Replayed`, which is not a miss and
//!    cannot start a restart. [`KitStore::is_current`] narrows the window; it does not close it.
//! 4. **Lapse and revocation still bind.** Every wrap carries the time its recipient lapses
//!    (§4.5) and is dropped at spend time past it; a kit expires after [`KIT_TTL_MS`]; and the
//!    app deletes the kit when it forgets a session.
//!
//! # What is on disk, and why that is acceptable
//!
//! Message keys for a few future envelopes, sealed like the session store (same construction, its
//! own key context). The ratchet state that derives every future key sits in that store already,
//! under the same identity secret, so a seized phone learns nothing from the kit that it did not
//! already have.

use std::path::{Path, PathBuf};

use chacha20poly1305::aead::{Aead, KeyInit, Payload as AeadPayload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::crypto::{self, CryptoError, SealWrap};
use crate::durable::{sync_dir, write_atomic};
use crate::ratchet::{BootHeader, MessageKey, RatchetHeader, KEY_LEN, KID_LEN, SESSION_ID_LEN};
use crate::seq_store::{SeqError, SeqStore};
use crate::sessions::{DropReason, SessionError, SessionManager};
use crate::StoredFix;
use iroh::EndpointAddr;

/// Tickets in a full kit: a day of two-hourly wakes.
pub const KIT_TICKETS: usize = 12;
/// How long a kit may be spent from. A day, like `T_lapse`: past it the app has not run for long
/// enough that its sessions are lapsing anyway.
pub const KIT_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// How many publishes `spent.bin` remembers for the app to read back.
const PUBLISHED_KEPT: usize = 32;

const KIT_KEY_CONTEXT: &str = "sc-wake-kit/v1/store";
const KIT_AAD: &[u8] = b"sc-wake-kit/v1/kit";
const SPENT_AAD: &[u8] = b"sc-wake-kit/v1/spent";
const KIT_FILE: &str = "kit.bin";
const SPENT_FILE: &str = "spent.bin";
const NONCE_LEN: usize = 12;
const KIT_ID_LEN: usize = 16;

#[derive(Debug, thiserror::Error)]
pub enum KitError {
    #[error("wake kit io: {0}")]
    Io(String),
    /// A file exists but does not open under this identity, or is not a file this build wrote.
    #[error("wake kit file is unreadable")]
    Unreadable,
    #[error("wake kit sessions: {0}")]
    Session(#[from] SessionError),
    #[error("wake kit seq: {0}")]
    Seq(#[from] SeqError),
}

impl From<std::io::Error> for KitError {
    fn from(e: std::io::Error) -> Self {
        KitError::Io(e.to_string())
    }
}

#[derive(Serialize, Deserialize)]
struct StoredWrap {
    kid: [u8; KID_LEN],
    header: RatchetHeader,
    session_id: [u8; SESSION_ID_LEN],
    key: [u8; KEY_LEN],
    boot: Option<BootHeader>,
    lapses_at_ms: u64,
}

impl Drop for StoredWrap {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
struct StoredTicket {
    seq: u64,
    wraps: Vec<StoredWrap>,
}

/// Everything a publish needs besides the ticket, copied from the app's stores when the kit is
/// minted, because the spender can open none of them (`wake_publish.rs`).
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct WakePlan {
    /// Our trail namespace's secret: what makes an entry in it ours to write.
    pub namespace_secret: [u8; 32],
    /// The iroh-docs author the app signs entries with. The spender signs with the same one, so
    /// its entry replaces the app's in the one slot instead of sitting beside it.
    pub docs_author: [u8; 32],
    /// Who to reconcile with over iroh: the stash and every repeater carrying our trail.
    pub peers: Vec<EndpointAddr>,
    pub relay_urls: Vec<String>,
    pub relay_auth_token: String,
    pub relay_enabled: bool,
    /// The last position the app published, for a wake that gets no fresh fix.
    pub last_fix: Option<StoredFix>,
    /// `FIX_STATE_*` as the app last declared it.
    pub last_state: Option<u8>,
    /// Where a standing `parked` was declared, when `last_state` is parked.
    pub parked_at: Option<StoredFix>,
    /// The app's `LIMIT_*` bits, stamped on every envelope as the drain does.
    pub limits: u8,
}

impl Drop for WakePlan {
    fn drop(&mut self) {
        self.namespace_secret.zeroize();
        self.docs_author.zeroize();
    }
}

impl std::fmt::Debug for WakePlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WakePlan")
            .field("peers", &self.peers.len())
            .field("last_state", &self.last_state)
            .finish()
    }
}

#[derive(Serialize, Deserialize)]
struct KitFile {
    id: [u8; KIT_ID_LEN],
    author: Vec<u8>,
    minted_ms: u64,
    expires_ms: u64,
    tickets: Vec<StoredTicket>,
    plan: WakePlan,
}

/// One envelope the spender published from a ticket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Published {
    pub seq: u64,
    /// The position sealed, with the envelope's signed timestamp.
    pub fix: StoredFix,
    /// `FIX_STATE_*` as stamped.
    pub state: Option<u8>,
    /// Whether `fix` was measured on this wake, or is the app's last one sent again.
    pub fresh: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct SpentFile {
    kit: [u8; KIT_ID_LEN],
    taken: u32,
    published: Vec<Published>,
}

/// One envelope's worth of keys, taken from the kit. Single use: sealing consumes it.
pub struct Ticket {
    kit: [u8; KIT_ID_LEN],
    /// The envelope's `seq`, reserved from the app's counter when the kit was minted.
    pub seq: u64,
    wraps: Vec<SealWrap>,
    /// The envelope author: this device's endpoint id.
    pub author: Vec<u8>,
    pub plan: WakePlan,
    /// Tickets still in the kit after this one.
    pub left: usize,
    /// How long ago the kit was minted, which is how long ago the app last finished a wake.
    pub kit_age_ms: u64,
}

/// Why [`KitStore::spend`] had nothing to give.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Empty {
    /// The app has published since it last minted, or has never minted.
    NoKit,
    Expired,
    UsedUp,
    /// The ticket was taken, and every recipient in it has lapsed.
    AllLapsed,
}

impl Empty {
    pub fn as_str(self) -> &'static str {
        match self {
            Empty::NoKit => "no_kit",
            Empty::Expired => "kit_expired",
            Empty::UsedUp => "kit_used_up",
            Empty::AllLapsed => "all_lapsed",
        }
    }
}

/// What [`KitStore::spend`] did.
#[derive(Debug)]
pub enum Spend {
    Ticket(Box<Ticket>),
    Empty(Empty),
}

impl Spend {
    pub fn ticket(self) -> Option<Ticket> {
        match self {
            Spend::Ticket(ticket) => Some(*ticket),
            Spend::Empty(_) => None,
        }
    }
}

impl std::fmt::Debug for Ticket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ticket")
            .field("seq", &self.seq)
            .field("wraps", &self.wraps.len())
            .finish()
    }
}

impl Ticket {
    /// How many recipients this ticket reaches.
    pub fn recipients(&self) -> usize {
        self.wraps.len()
    }

    /// Seal `payload` under this ticket: the same [`crypto::seal_v3`] the app's own publish
    /// calls, with the ticket's reserved `seq` and its minted wraps. Once: the wraps are consumed,
    /// and a second call seals for nobody.
    pub fn seal(
        &mut self,
        signing_seed: &[u8],
        author: &[u8],
        ts: u64,
        payload: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        crypto::seal_v3(
            signing_seed,
            author,
            self.seq,
            ts,
            crate::DOCS_MESH_EPOCH,
            payload,
            std::mem::take(&mut self.wraps),
        )
    }
}

/// What [`mint`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintReport {
    /// Tickets written. Zero means no kit: nobody could be wrapped for.
    pub tickets: usize,
    /// Recipients in every ticket.
    pub recipients: usize,
    /// `(peer endpoint id, reason)` for every recipient left out.
    pub dropped: Vec<(Vec<u8>, DropReason)>,
}

/// The kit's two files. Holds nothing open and caches nothing: every call reads the disk, because
/// the other file's writer is another process.
pub struct KitStore {
    dir: PathBuf,
    key: [u8; KEY_LEN],
}

impl Drop for KitStore {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

impl std::fmt::Debug for KitStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KitStore").field("dir", &self.dir).finish()
    }
}

impl KitStore {
    /// `dir` is the kit's own directory; it is created on first write.
    pub fn new(dir: &Path, identity_secret: &[u8]) -> Self {
        let mut hasher = blake3::Hasher::new_derive_key(KIT_KEY_CONTEXT);
        hasher.update(identity_secret);
        Self {
            dir: dir.to_path_buf(),
            key: *hasher.finalize().as_bytes(),
        }
    }

    fn kit_path(&self) -> PathBuf {
        self.dir.join(KIT_FILE)
    }

    fn spent_path(&self) -> PathBuf {
        self.dir.join(SPENT_FILE)
    }

    fn seal(&self, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, KitError> {
        let mut nonce = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce);
        let cipher =
            ChaCha20Poly1305::new_from_slice(&self.key).map_err(|_| KitError::Unreadable)?;
        let sealed = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                AeadPayload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| KitError::Unreadable)?;
        let mut blob = Vec::with_capacity(NONCE_LEN + sealed.len());
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&sealed);
        Ok(blob)
    }

    /// `Ok(None)` when the file is absent; an error when it is there and does not open.
    fn read<T: for<'de> Deserialize<'de>>(
        &self,
        path: &Path,
        aad: &[u8],
    ) -> Result<Option<T>, KitError> {
        let raw = match std::fs::read(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if raw.len() <= NONCE_LEN {
            return Err(KitError::Unreadable);
        }
        let (nonce, ct) = raw.split_at(NONCE_LEN);
        let cipher =
            ChaCha20Poly1305::new_from_slice(&self.key).map_err(|_| KitError::Unreadable)?;
        let mut plaintext = cipher
            .decrypt(Nonce::from_slice(nonce), AeadPayload { msg: ct, aad })
            .map_err(|_| KitError::Unreadable)?;
        let decoded = postcard::from_bytes::<T>(&plaintext).map_err(|_| KitError::Unreadable);
        plaintext.zeroize();
        decoded.map(Some)
    }

    fn write<T: Serialize>(&self, path: &Path, aad: &[u8], value: &T) -> Result<(), KitError> {
        let mut plaintext = postcard::to_allocvec(value).map_err(|_| KitError::Unreadable)?;
        let sealed = self.seal(&plaintext, aad);
        plaintext.zeroize();
        std::fs::create_dir_all(&self.dir)?;
        write_atomic(&self.dir, path, &sealed?)?;
        Ok(())
    }

    // ── the app's side ──────────────────────────────────────────────────────────────────────

    /// Delete the kit. Returns whether there was one.
    ///
    /// The app calls this before it derives a wrap of its own (rule 2), so it is one `unlink`
    /// that usually finds nothing; the directory is synced only when a kit was actually removed.
    pub fn clear(&self) -> Result<bool, KitError> {
        match std::fs::remove_file(self.kit_path()) {
            Ok(()) => {
                sync_dir(&self.dir)?;
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// What is left of the kit on disk: `(tickets not yet taken, age)`, or `None` with no usable
    /// kit (absent, unreadable or expired). Read-only, so the app may ask.
    pub fn remaining(&self, now_ms: u64) -> Option<(usize, u64)> {
        let kit = self.read::<KitFile>(&self.kit_path(), KIT_AAD).ok()??;
        if now_ms >= kit.expires_ms {
            return None;
        }
        let taken = match self.read::<SpentFile>(&self.spent_path(), SPENT_AAD) {
            Ok(Some(spent)) if spent.kit == kit.id => spent.taken as usize,
            _ => 0,
        };
        Some((
            kit.tickets.len().saturating_sub(taken),
            now_ms.saturating_sub(kit.minted_ms),
        ))
    }

    /// Whether a kit is on disk (readable or not).
    pub fn exists(&self) -> bool {
        self.kit_path().exists()
    }

    /// What the spender has published, oldest first, at most the last [`PUBLISHED_KEPT`].
    pub fn published(&self) -> Result<Vec<Published>, KitError> {
        Ok(self
            .read::<SpentFile>(&self.spent_path(), SPENT_AAD)?
            .map(|spent| spent.published)
            .unwrap_or_default())
    }

    // ── the spender's side ──────────────────────────────────────────────────────────────────

    /// Take the next ticket, or say why there is none.
    ///
    /// The ticket is marked taken on disk before this returns (rule 1), whatever becomes of it.
    pub fn spend(&self, now_ms: u64) -> Result<Spend, KitError> {
        let Some(mut kit) = self.read::<KitFile>(&self.kit_path(), KIT_AAD)? else {
            return Ok(Spend::Empty(Empty::NoKit));
        };
        if now_ms >= kit.expires_ms {
            return Ok(Spend::Empty(Empty::Expired));
        }
        let mut spent = self
            .read::<SpentFile>(&self.spent_path(), SPENT_AAD)?
            .unwrap_or_default();
        if spent.kit != kit.id {
            // A new kit: start at its first ticket. What was published from older kits stays for
            // the app to read.
            spent.kit = kit.id;
            spent.taken = 0;
        }
        let index = spent.taken as usize;
        let mut tickets = std::mem::take(&mut kit.tickets);
        if index >= tickets.len() {
            return Ok(Spend::Empty(Empty::UsedUp));
        }
        let left = tickets.len() - index - 1;
        spent.taken += 1;
        self.write(&self.spent_path(), SPENT_AAD, &spent)?;

        let stored = tickets.swap_remove(index);
        let wraps: Vec<SealWrap> = stored
            .wraps
            .iter()
            .filter(|wrap| now_ms < wrap.lapses_at_ms)
            .map(|wrap| SealWrap {
                kid: wrap.kid,
                header: wrap.header,
                session_id: wrap.session_id,
                key: MessageKey::from_ticket(wrap.key),
                boot: wrap.boot,
            })
            .collect();
        if wraps.is_empty() {
            return Ok(Spend::Empty(Empty::AllLapsed));
        }
        Ok(Spend::Ticket(Box::new(Ticket {
            kit: kit.id,
            seq: stored.seq,
            wraps,
            author: std::mem::take(&mut kit.author),
            plan: std::mem::take(&mut kit.plan),
            left,
            kit_age_ms: now_ms.saturating_sub(kit.minted_ms),
        })))
    }

    /// Whether the kit `ticket` came from is still the one on disk. Checked just before sending:
    /// `false` means the app has published since, and the ticket should be dropped (rule 3).
    pub fn is_current(&self, ticket: &Ticket) -> bool {
        matches!(
            self.read::<KitFile>(&self.kit_path(), KIT_AAD),
            Ok(Some(kit)) if kit.id == ticket.kit
        )
    }

    /// Note an envelope that went out, for the app to read back with [`Self::published`].
    pub fn record_published(&self, published: Published) -> Result<(), KitError> {
        let mut spent = self
            .read::<SpentFile>(&self.spent_path(), SPENT_AAD)?
            .unwrap_or_default();
        spent.published.push(published);
        let excess = spent.published.len().saturating_sub(PUBLISHED_KEPT);
        spent.published.drain(..excess);
        self.write(&self.spent_path(), SPENT_AAD, &spent)
    }
}

/// Replace the kit with [`KIT_TICKETS`] fresh tickets for `peers`.
///
/// The caller must hold whatever serializes it against the app's own publish: a publish that ran
/// between the mint and the write would leave tickets on disk that are already stale (rule 2).
/// `LocationNode` holds its kit gate across both.
///
/// The old kit goes first, then the ratchet positions, then the `seq` values, then the file. A
/// crash anywhere leaves no kit and some burned positions, which the next publish steps past.
pub fn mint(
    store: &KitStore,
    sessions: &SessionManager,
    seq: &SeqStore,
    author: &[u8],
    peers: &[Vec<u8>],
    plan: WakePlan,
    now_ms: u64,
) -> Result<MintReport, KitError> {
    store.clear()?;
    let minted = sessions.mint_wraps(peers, KIT_TICKETS, now_ms)?;
    let recipients = minted.sets.first().map_or(0, Vec::len);
    if recipients == 0 {
        return Ok(MintReport {
            tickets: 0,
            recipients: 0,
            dropped: minted.dropped,
        });
    }
    let first_seq = seq.reserve(minted.sets.len() as u64)?;

    let mut id = [0u8; KIT_ID_LEN];
    OsRng.fill_bytes(&mut id);
    let tickets: Vec<StoredTicket> = minted
        .sets
        .into_iter()
        .enumerate()
        .map(|(index, set)| StoredTicket {
            seq: first_seq + index as u64,
            wraps: set
                .into_iter()
                .map(|minted| StoredWrap {
                    kid: minted.wrap.kid,
                    header: minted.wrap.header,
                    session_id: minted.wrap.session_id,
                    // The key's one use moves into the ticket here; see `MessageKey::from_ticket`.
                    key: minted.wrap.key.use_once(|key| *key),
                    boot: minted.wrap.boot,
                    lapses_at_ms: minted.lapses_at_ms,
                })
                .collect(),
        })
        .collect();
    let kit = KitFile {
        id,
        author: author.to_vec(),
        minted_ms: now_ms,
        expires_ms: now_ms.saturating_add(KIT_TTL_MS),
        tickets,
        plan,
    };
    store.write(&store.kit_path(), KIT_AAD, &kit)?;
    Ok(MintReport {
        tickets: kit.tickets.len(),
        recipients,
        dropped: minted.dropped,
    })
}
