//! How each durable carrier (a repeater, or the stash) has been doing for this phone, kept for the
//! app to show on its card: did it answer, did it bring friends' fixes, when did it last talk.
//!
//! Telemetry already says all of this (`trail.push.peer`, `peer.contact`, `fix.provenance`), but
//! telemetry is for us and leaves the phone; a person deciding whether their repeater on a shelf is
//! doing anything needs the answer on the phone, and across restarts. So the same moments feed this
//! small book too:
//!
//! - every `trail.push` row for a carrier is an attempt, answered when it `Finished` (an
//!   `Unwaited` row says nothing either way and is not counted), with the entries it took;
//! - every answered or failed `streetcryptid/repeater/1` call is an attempt too;
//! - every replica delivery from a carrier counts the friends' fixes it handed over (one per
//!   author, the way `fix.provenance` counts them) and is a contact.
//!
//! Counts are kept per UTC day for the last [`DAYS`] days, so a rate means "lately" rather than
//! "since the app was installed". Process-wide like `contact`'s `LAST_REPEATER_CONTACT_MS`,
//! because the repeater wire's calls happen far from any node handle; the node attaches its
//! `state_dir` at start, and the book is written at most once a [`WRITE_EVERY_MS`] (losing a
//! minute of counts to a crash is fine; a write per delivery on a phone is not).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const FILE: &str = "carrier_stats.bin";
/// Days of counts kept, today included.
pub const DAYS: u32 = 7;
const DAY_MS: u64 = 86_400_000;
const WRITE_EVERY_MS: u64 = 60_000;
/// A carrier with no counts left and no contact for this long is forgotten.
const FORGET_AFTER_MS: u64 = 30 * DAY_MS;
const VERSION: u8 = 1;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Day {
    day: u32,
    attempts: u32,
    answered: u32,
    fixes: u32,
    carried: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Carrier {
    /// ms since the epoch; 0 = never.
    last_contact_at: u64,
    days: Vec<Day>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Book {
    version: u8,
    carriers: BTreeMap<[u8; 32], Carrier>,
}

/// One carrier's last [`DAYS`] days.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Summary {
    pub peer: [u8; 32],
    /// Pushes and calls that dialled it and waited for an answer.
    pub attempts: u32,
    /// ...of which it answered.
    pub answered: u32,
    /// Friends' fixes it handed this phone.
    pub fixes_delivered: u32,
    /// Entries of this phone's own trail it took.
    pub entries_carried: u32,
    /// When it last exchanged anything with this phone (ms since the epoch), if ever.
    pub last_contact_at: Option<u64>,
}

impl Book {
    fn day_mut(&mut self, peer: [u8; 32], now: u64) -> &mut Day {
        let today = (now / DAY_MS) as u32;
        let carrier = self.carriers.entry(peer).or_default();
        let days = &mut carrier.days;
        days.retain(|d| d.day + DAYS > today && d.day <= today);
        if days.last().map(|d| d.day) != Some(today) {
            days.push(Day {
                day: today,
                ..Day::default()
            });
        }
        days.last_mut().expect("just pushed")
    }

    fn contact(&mut self, peer: [u8; 32], now: u64) {
        let carrier = self.carriers.entry(peer).or_default();
        carrier.last_contact_at = carrier.last_contact_at.max(now);
    }

    fn attempt(&mut self, peer: [u8; 32], answered: bool, carried: u64, now: u64) {
        let day = self.day_mut(peer, now);
        day.attempts = day.attempts.saturating_add(1);
        if answered {
            day.answered = day.answered.saturating_add(1);
            day.carried = day
                .carried
                .saturating_add(carried.min(u32::MAX as u64) as u32);
            self.contact(peer, now);
        }
    }

    fn delivered(&mut self, peer: [u8; 32], fixes: u32, now: u64) {
        let day = self.day_mut(peer, now);
        day.fixes = day.fixes.saturating_add(fixes);
        self.contact(peer, now);
    }

    fn prune(&mut self, now: u64) {
        let today = (now / DAY_MS) as u32;
        self.carriers.retain(|_, c| {
            c.days.retain(|d| d.day + DAYS > today && d.day <= today);
            !c.days.is_empty() || now.saturating_sub(c.last_contact_at) < FORGET_AFTER_MS
        });
    }

    fn summaries(&self, now: u64) -> Vec<Summary> {
        let today = (now / DAY_MS) as u32;
        self.carriers
            .iter()
            .map(|(peer, c)| {
                let mut s = Summary {
                    peer: *peer,
                    attempts: 0,
                    answered: 0,
                    fixes_delivered: 0,
                    entries_carried: 0,
                    last_contact_at: (c.last_contact_at != 0).then_some(c.last_contact_at),
                };
                for d in c
                    .days
                    .iter()
                    .filter(|d| d.day + DAYS > today && d.day <= today)
                {
                    s.attempts = s.attempts.saturating_add(d.attempts);
                    s.answered = s.answered.saturating_add(d.answered);
                    s.fixes_delivered = s.fixes_delivered.saturating_add(d.fixes);
                    s.entries_carried = s.entries_carried.saturating_add(d.carried);
                }
                s
            })
            .collect()
    }

    /// Fold `other` (counts recorded before the file was read) into this one.
    fn merge(&mut self, other: Book) {
        for (peer, theirs) in other.carriers {
            let ours = self.carriers.entry(peer).or_default();
            ours.last_contact_at = ours.last_contact_at.max(theirs.last_contact_at);
            for d in theirs.days {
                match ours.days.iter_mut().find(|o| o.day == d.day) {
                    Some(o) => {
                        o.attempts = o.attempts.saturating_add(d.attempts);
                        o.answered = o.answered.saturating_add(d.answered);
                        o.fixes = o.fixes.saturating_add(d.fixes);
                        o.carried = o.carried.saturating_add(d.carried);
                    }
                    None => ours.days.push(d),
                }
            }
            ours.days.sort_unstable_by_key(|d| d.day);
        }
    }

    fn load(path: &Path) -> Option<Book> {
        let bytes = std::fs::read(path).ok()?;
        let book: Book = postcard::from_bytes(&bytes).ok()?;
        (book.version == VERSION).then_some(book)
    }
}

struct State {
    book: Book,
    dir: Option<PathBuf>,
    dirty: bool,
    written_at: u64,
}

static STATE: Mutex<State> = Mutex::new(State {
    book: Book {
        version: VERSION,
        carriers: BTreeMap::new(),
    },
    dir: None,
    dirty: false,
    written_at: 0,
});

fn with(f: impl FnOnce(&mut Book, u64)) {
    let now = crate::now_ms();
    let Ok(mut state) = STATE.lock() else { return };
    f(&mut state.book, now);
    state.dirty = true;
    if now.saturating_sub(state.written_at) >= WRITE_EVERY_MS {
        write(&mut state, now);
    }
}

fn write(state: &mut State, now: u64) {
    let Some(dir) = state.dir.clone() else { return };
    state.book.prune(now);
    state.book.version = VERSION;
    match postcard::to_allocvec(&state.book) {
        Ok(bytes) => {
            if let Err(e) = crate::durable::write_atomic(&dir, &dir.join(FILE), &bytes) {
                tracing::debug!(error = %e, "carrier stats: write failed");
                return;
            }
            state.dirty = false;
            state.written_at = now;
        }
        Err(e) => tracing::debug!(error = %e, "carrier stats: encode failed"),
    }
}

/// Persist the book under `dir` from now on, folding in what the file already holds. Called by
/// the node at start; a second node in the process (tests) just moves the file.
pub fn attach(dir: &Path) {
    let Ok(mut state) = STATE.lock() else { return };
    if state.dir.as_deref() == Some(dir) {
        return;
    }
    let mut book = Book::load(&dir.join(FILE)).unwrap_or(Book {
        version: VERSION,
        carriers: BTreeMap::new(),
    });
    book.merge(std::mem::take(&mut state.book));
    state.book = book;
    state.dir = Some(dir.to_path_buf());
    let now = crate::now_ms();
    if state.dirty {
        write(&mut state, now);
    }
}

/// Write anything not yet written (node shutdown).
pub fn flush() {
    let now = crate::now_ms();
    if let Ok(mut state) = STATE.lock() {
        if state.dirty {
            write(&mut state, now);
        }
    }
}

/// A push row or a repeater call that waited for `peer`'s answer.
pub fn attempt(peer: &[u8; 32], answered: bool, entries_carried: u64) {
    with(|book, now| book.attempt(*peer, answered, entries_carried, now));
}

/// `peer` handed this phone `fixes` friends' fixes.
pub fn delivered(peer: &[u8; 32], fixes: u32) {
    with(|book, now| book.delivered(*peer, fixes, now));
}

/// Every carrier this phone has a record of, over the last [`DAYS`] days.
pub fn summaries() -> Vec<Summary> {
    let now = crate::now_ms();
    STATE
        .lock()
        .map(|state| state.book.summaries(now))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const R: [u8; 32] = [0x77; 32];
    const S: [u8; 32] = [0x55; 32];
    const T0: u64 = 20_000 * DAY_MS + 1_000;

    #[test]
    fn a_rate_is_answers_over_attempts_with_what_was_carried() {
        let mut book = Book::default();
        book.attempt(R, true, 3, T0);
        book.attempt(R, false, 9, T0 + 1);
        book.attempt(R, true, 2, T0 + 2);
        book.delivered(R, 4, T0 + 3);
        let s = &book.summaries(T0 + 4)[0];
        assert_eq!((s.attempts, s.answered), (3, 2));
        assert_eq!(s.entries_carried, 5, "a failed attempt carried nothing");
        assert_eq!(s.fixes_delivered, 4);
        assert_eq!(s.last_contact_at, Some(T0 + 3));
    }

    #[test]
    fn an_unanswered_attempt_is_not_a_contact() {
        let mut book = Book::default();
        book.attempt(R, false, 0, T0);
        assert_eq!(book.summaries(T0)[0].last_contact_at, None);
    }

    #[test]
    fn counts_older_than_a_week_fall_away_but_the_last_contact_stays() {
        let mut book = Book::default();
        book.attempt(R, true, 1, T0);
        book.attempt(R, false, 0, T0 + 3 * DAY_MS);
        let later = T0 + DAYS as u64 * DAY_MS;
        let s = &book.summaries(later)[0];
        assert_eq!((s.attempts, s.answered), (1, 0));
        assert_eq!(s.last_contact_at, Some(T0));
        book.prune(later);
        assert_eq!(book.carriers[&R].days.len(), 1);
    }

    #[test]
    fn a_silent_carrier_is_forgotten_after_a_month() {
        let mut book = Book::default();
        book.attempt(R, true, 1, T0);
        book.attempt(S, true, 1, T0);
        book.prune(T0 + 10 * DAY_MS);
        assert_eq!(
            book.carriers.len(),
            2,
            "no counts, but heard from 10 days ago"
        );
        book.attempt(S, true, 1, T0 + 31 * DAY_MS);
        book.prune(T0 + 31 * DAY_MS);
        assert_eq!(book.carriers.keys().collect::<Vec<_>>(), vec![&S]);
    }

    #[test]
    fn counts_made_before_the_file_was_read_are_kept() {
        let mut on_disk = Book::default();
        on_disk.attempt(R, true, 1, T0);
        on_disk.delivered(R, 2, T0);
        let mut early = Book::default();
        early.attempt(R, false, 0, T0 + 5);
        early.attempt(S, true, 7, T0 + 5);
        on_disk.merge(early);
        let s = on_disk.summaries(T0 + 6);
        let r = s.iter().find(|s| s.peer == R).unwrap();
        assert_eq!((r.attempts, r.answered, r.fixes_delivered), (2, 1, 2));
        assert_eq!(s.iter().find(|s| s.peer == S).unwrap().entries_carried, 7);
    }

    #[test]
    fn the_book_survives_a_round_trip() {
        let dir = std::env::temp_dir().join(format!("carrier-stats-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut book = Book {
            version: VERSION,
            ..Book::default()
        };
        book.attempt(R, true, 1, T0);
        let bytes = postcard::to_allocvec(&book).unwrap();
        std::fs::write(dir.join(FILE), bytes).unwrap();
        assert_eq!(Book::load(&dir.join(FILE)), Some(book));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
