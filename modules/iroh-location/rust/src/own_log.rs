//! This device's own published fixes, kept until the app is next around to read them.
//!
//! # Why this exists
//!
//! The durable replica holds ONE entry per author (`docs.rs`, last-write-wins, FORWARD-SECRECY.md
//! §4.4), so it answers "where is this device now" and never "where has it been". That is right
//! for what leaves the phone. It was also, by accident, the only way the app learned about its own
//! publishes: the own trail — and the exploration map drawn from it — was fed by reading the
//! replica back, which yields the latest fix and nothing else.
//!
//! While the JS engine published, it appended every fix to the trail itself. Once publishing moved
//! into the native drain, a stretch with no JS alive (an iOS background relaunch, an Android
//! process the OS killed) contributed exactly one point to the trail however long it lasted, and
//! the exploration map had holes wherever the phone had been in someone's pocket.
//!
//! This log is the local half of that old behaviour: every position envelope the drain puts on the
//! wire is recorded here with its `seq`, and the app drains it into the trail store when it runs.
//! It never leaves the device, and it holds nothing the app's own trail store would not hold anyway.
//!
//! # Bound
//!
//! [`MAX_ITEMS`] is two weeks of the five-minute cadence. A phone that goes longer than that
//! without anyone opening the app loses the OLDEST points, same rule and same reason as the outbox:
//! the recent past is what anyone is going to look at.
//!
//! # Visited hexes
//!
//! Published positions are one per five-minute slot, and a res-9 exploration hex is about 350 m
//! across, so a walk fed only by publishes lights roughly every other hex and a train ride one in
//! ten. On 2026-12-04 an iPhone 14 walking in Japan with the app closed took 14-50 Core Location
//! deliveries per five minutes, published one of them, and the map showed a broken dotted line.
//! The fixes the drain ACCEPTED between slots were thrown away.
//!
//! So every accepted fix also goes through [`OwnLog::record_visited`], which keeps the first fix
//! in each res-9 cell it enters ([`VISITED_RES`], the app's `H3_DISPLAY_RES`) and nothing else, so
//! the log grows with hexes entered, not with time spent. The app drains it into the exploration
//! store (`takeOwnVisited`). It is separate from the published list on purpose: those entries are
//! keyed on the `seq` that went on the wire, and these never went anywhere. Like the published
//! list, it never leaves the device.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::durable::{claim_dir, state_lock, write_atomic, StateGuard, StateLock, WriterClaim};
use crate::{LocationFix, StoredFix};

const OWN_LOG_DIR: &str = "own-log";
const LOG_FILE: &str = "log";
const VISITED_FILE: &str = "visited";

/// Two weeks at one envelope per five minutes.
pub const MAX_ITEMS: usize = 14 * 24 * 12;

/// The exploration map's cell size: the app's `H3_DISPLAY_RES`. Must change with it.
pub const VISITED_RES: h3o::Resolution = h3o::Resolution::Nine;

/// A fix coarser than this cannot place the phone in one cell: the app's
/// `EXPLORATION_ACCURACY_MAX_M`, which would reject it anyway.
pub const VISITED_ACCURACY_MAX_M: f64 = 100.0;

/// Entries kept while nobody takes them: at ~350 m a cell, well over a thousand km of new ground.
/// Each is a few dozen bytes, and the whole list is rewritten only when a new cell is entered.
pub const MAX_VISITED: usize = 4096;

/// How many recently entered cells are remembered (in memory) to stop a phone sitting on a cell
/// edge, or with GPS wandering between two, from recording the same pair over and over. Losing it
/// to a restart costs a duplicate the app's store already ignores.
const RECENT_CELLS: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum OwnLogError {
    /// Another writer in this process already holds this directory (see [`crate::durable`]).
    #[error("an own-fix log is already open for this directory in this process")]
    AlreadyOpen,
    #[error("own-fix log io: {0}")]
    Io(String),
}

impl From<std::io::Error> for OwnLogError {
    fn from(e: std::io::Error) -> Self {
        OwnLogError::Io(e.to_string())
    }
}

/// One published position, as the app's trail store wants it.
#[derive(Debug, Clone, uniffi::Record)]
pub struct OwnPublished {
    pub seq: u64,
    pub fix: LocationFix,
}

/// On disk: [`StoredFix`], frozen independently of the wire type, for the reason that type exists.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    seq: u64,
    fix: StoredFix,
}

/// The first accepted fix in a cell, on disk. Same frozen [`StoredFix`] as [`Entry`].
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Visit {
    cell: u64,
    fix: StoredFix,
}

#[derive(Debug, Default)]
struct Visited {
    items: Vec<Visit>,
    /// Most recent last. See [`RECENT_CELLS`].
    recent: Vec<u64>,
}

#[derive(Debug)]
pub struct OwnLog {
    dir: PathBuf,
    path: PathBuf,
    visited_path: PathBuf,
    items: Mutex<Vec<Entry>>,
    visited: Mutex<Visited>,
    lock: std::sync::Arc<StateLock>,
    _claim: WriterClaim,
}

/// The exploration cell `fix` falls in, or `None` when it cannot honestly name one.
pub fn visited_cell(fix: &LocationFix) -> Option<u64> {
    if !(fix.accuracy_m >= 0.0 && fix.accuracy_m <= VISITED_ACCURACY_MAX_M) {
        return None;
    }
    let ll = h3o::LatLng::new(fix.lat, fix.lon).ok()?;
    Some(u64::from(ll.to_cell(VISITED_RES)))
}

impl OwnLog {
    /// Claim the directory and load anything a previous process recorded and nobody took.
    ///
    /// An unreadable log reads as empty: its contents are a convenience copy of positions that
    /// already went out, and refusing to start the node over them would trade a gap in a trail for
    /// a phone that stops publishing.
    pub fn open(state_dir: &Path) -> Result<Self, OwnLogError> {
        let dir = state_dir.join(OWN_LOG_DIR);
        let claim = claim_dir(dir.clone()).ok_or(OwnLogError::AlreadyOpen)?;
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(LOG_FILE);
        let items: Vec<Entry> = Self::load(&path, "own-log")?;
        let visited_path = dir.join(VISITED_FILE);
        let visits: Vec<Visit> = Self::load(&visited_path, "own-log visited")?;
        let recent = visits
            .iter()
            .rev()
            .take(RECENT_CELLS)
            .rev()
            .map(|v| v.cell)
            .collect();
        Ok(Self {
            dir,
            path,
            visited_path,
            items: Mutex::new(items),
            visited: Mutex::new(Visited {
                items: visits,
                recent,
            }),
            lock: state_lock(state_dir),
            _claim: claim,
        })
    }

    /// The state lock, and the published log as the file has it now. Another process sharing
    /// this state directory may have recorded or taken since this one last looked
    /// (`durable::StateLock`); the copy in memory is kept only when the file cannot be read.
    fn fresh_items(&self) -> (StateGuard<'_>, std::sync::MutexGuard<'_, Vec<Entry>>) {
        let state = self.lock.hold();
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(raw) = std::fs::read(&self.path) {
            if let Ok(on_disk) = postcard::from_bytes::<Vec<Entry>>(&raw) {
                *items = on_disk;
            }
        }
        (state, items)
    }

    /// As [`Self::fresh_items`], for the visited cells. The recent-cell memory is this process's
    /// own and is left alone: it only decides whether a cell is worth recording again.
    fn fresh_visited(&self) -> (StateGuard<'_>, std::sync::MutexGuard<'_, Visited>) {
        let state = self.lock.hold();
        let mut visited = self.visited.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(raw) = std::fs::read(&self.visited_path) {
            if let Ok(on_disk) = postcard::from_bytes::<Vec<Visit>>(&raw) {
                visited.items = on_disk;
            }
        }
        (state, visited)
    }

    fn load<T: serde::de::DeserializeOwned>(
        path: &Path,
        what: &'static str,
    ) -> Result<Vec<T>, OwnLogError> {
        match std::fs::read(path) {
            Ok(raw) => Ok(postcard::from_bytes::<Vec<T>>(&raw).unwrap_or_else(|err| {
                tracing::warn!(error = %err, log = what, "own-log: unreadable, starting empty");
                Vec::new()
            })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.into()),
        }
    }

    /// Remember an accepted fix if it is the first in a cell the phone has not just been in.
    /// Returns whether it was kept. Best-effort, like [`Self::record`]: it must never fail a drain.
    pub fn record_visited(&self, fix: &LocationFix) -> bool {
        let Some(cell) = visited_cell(fix) else {
            return false;
        };
        let (_state, mut visited) = self.fresh_visited();
        if visited.recent.contains(&cell) {
            return false;
        }
        if visited.recent.len() >= RECENT_CELLS {
            visited.recent.remove(0);
        }
        visited.recent.push(cell);
        visited.items.push(Visit {
            cell,
            fix: StoredFix::from(fix),
        });
        let over = visited.items.len().saturating_sub(MAX_VISITED);
        if over > 0 {
            visited.items.drain(..over);
        }
        if let Err(err) = Self::persist(&self.dir, &self.visited_path, &visited.items) {
            tracing::warn!(error = %err, "own-log: could not persist visited cells");
        }
        true
    }

    /// Hand every visited-cell fix to the caller and forget it, oldest first. Same durability rule
    /// as [`Self::take`]; a repeat is harmless, the exploration store is keyed on the cell. The
    /// recent-cell memory is kept, so standing in the same cell does not record it again.
    pub fn take_visited(&self) -> Result<Vec<LocationFix>, OwnLogError> {
        let (_state, mut visited) = self.fresh_visited();
        if visited.items.is_empty() {
            return Ok(Vec::new());
        }
        Self::persist::<Visit>(&self.dir, &self.visited_path, &[])?;
        Ok(std::mem::take(&mut visited.items)
            .into_iter()
            .map(|v| LocationFix::from(&v.fix))
            .collect())
    }

    /// How many visited-cell fixes are waiting to be taken.
    pub fn visited_pending(&self) -> u32 {
        self.fresh_visited().1.items.len() as u32
    }

    /// Record one published position. Best-effort by contract: the envelope is already on the
    /// wire, and failing to remember it locally must never fail the publish.
    pub fn record(&self, seq: u64, fix: &LocationFix) {
        let (_state, mut items) = self.fresh_items();
        items.push(Entry {
            seq,
            fix: StoredFix::from(fix),
        });
        let over = items.len().saturating_sub(MAX_ITEMS);
        if over > 0 {
            items.drain(..over);
        }
        if let Err(err) = Self::persist(&self.dir, &self.path, &items) {
            tracing::warn!(error = %err, "own-log: could not persist");
        }
    }

    /// Hand everything recorded to the caller and forget it, oldest first.
    ///
    /// Cleared only once the empty log is durable, so a crash between the two leaves the entries
    /// to be taken again — a repeat is harmless, the trail store is keyed on `seq`.
    pub fn take(&self) -> Result<Vec<OwnPublished>, OwnLogError> {
        let (_state, mut items) = self.fresh_items();
        if items.is_empty() {
            return Ok(Vec::new());
        }
        Self::persist::<Entry>(&self.dir, &self.path, &[])?;
        Ok(std::mem::take(&mut *items)
            .into_iter()
            .map(|e| OwnPublished {
                seq: e.seq,
                fix: LocationFix::from(&e.fix),
            })
            .collect())
    }

    /// How many positions are waiting to be taken.
    pub fn pending(&self) -> u32 {
        self.fresh_items().1.len() as u32
    }

    fn persist<T: Serialize>(dir: &Path, path: &Path, items: &[T]) -> Result<(), OwnLogError> {
        let bytes = postcard::to_allocvec(items).map_err(|e| OwnLogError::Io(e.to_string()))?;
        write_atomic(dir, path, &bytes)?;
        Ok(())
    }
}
