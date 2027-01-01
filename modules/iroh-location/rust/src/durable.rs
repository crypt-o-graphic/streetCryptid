//! Crash-safety and single-writer primitives shared by everything that persists publish state.
//!
//! Three stores now depend on the same two properties, and they depend on them for the same
//! reason: [`session_store`](crate::session_store) holds sequential ratchet state,
//! [`seq_store`](crate::seq_store) holds the publish counter, and [`outbox`](crate::outbox) holds
//! fixes that have been captured but not yet sealed. In all three a torn write is not a stale
//! value but an unreadable one, and a second writer is not a clobber but a correctness failure.
//!
//! # Why the writer claim is process-wide and lives in Rust
//!
//! expo-task-manager hands every headless callback a **fresh JS context**. Each gets its own copy
//! of every JS module, so a guard written in JS is duplicated along with the thing it guards and
//! two contexts each conclude they are the only writer — while the native node they all talk to is
//! process-wide. The claim therefore lives in the one place they genuinely share: a static here.
//!
//! Scope, so it is not mistaken for more than it is: this is process-wide, and both platforms run
//! headless callbacks in the app process today. An Android task service configured into a separate
//! process would need a file lock as well.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Directories with a live writer in this process.
fn claimed() -> &'static Mutex<HashSet<PathBuf>> {
    static CLAIMED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    CLAIMED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Releases the process-wide claim when the store is dropped, so a legitimate re-open after a
/// clean shutdown succeeds.
#[derive(Debug)]
pub(crate) struct WriterClaim(PathBuf);

impl Drop for WriterClaim {
    fn drop(&mut self) {
        if let Ok(mut set) = claimed().lock() {
            set.remove(&self.0);
        }
    }
}

/// Take the process-wide writer claim on `dir`, or `None` when one is already held.
///
/// ONE registry across every store, deliberately: two registries would let two stores rooted at
/// the same directory each conclude they were the only writer, which is the failure this exists
/// to prevent rather than a detail of how it is implemented.
pub(crate) fn claim_dir(dir: PathBuf) -> Option<WriterClaim> {
    let mut set = claimed().lock().ok()?;
    if !set.insert(dir.clone()) {
        return None;
    }
    Some(WriterClaim(dir))
}

/// fsync a directory, so a `rename` into it is durable and not just visible.
///
/// POSIX only. On Windows a directory handle is not something `File::open` will give us, and
/// NTFS orders the metadata write itself; the mobile targets this actually protects are both
/// POSIX, and desktop Windows is a development host rather than a device holding real state.
pub(crate) fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(dir)?.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

/// Write `bytes` to `path` so that a crash leaves either the previous contents or the new ones,
/// never a prefix of the new ones.
///
/// Write-then-rename with both halves fsynced. Skipping the file sync can leave the rename
/// pointing at a file whose data never landed; skipping the directory sync can lose the rename
/// after the data is safe, which silently rolls back to the previous contents. Every caller here
/// treats a rollback as a correctness failure, not merely a stale read, so both are required.
pub(crate) fn write_atomic(dir: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        // The data, before anything points at it.
        file.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    // The rename itself.
    sync_dir(dir)
}

/// The cross-process lock on a node's state directory (`docs/social/ONE-PATH.md`).
///
/// The app, an extension and anything else that opens the same state directory all run the same
/// send and receive against it. [`claim_dir`] makes a store the only writer in its process; this
/// makes one process at a time the writer, for the length of one **load → change → persist**.
///
/// Rules, each load-bearing:
///
/// * **Held only inside synchronous code.** A [`StateGuard`] is not `Send`, so a future that
///   holds one across an `await` does not compile where it has to be `Send`. iOS ends a process
///   that is suspended while holding a file lock in a shared container, and a lock held across
///   the network would stop every other process for as long as a relay took.
/// * **Re-entrant on one thread.** The session manager holds it across its whole critical
///   section and the stores it calls take it again.
/// * **Never a reason to stop.** If the file cannot be opened or locked (a filesystem without
///   locks) the in-process half still serializes this process, and the failure is logged once.
#[derive(Debug)]
pub(crate) struct StateLock {
    file: Option<std::fs::File>,
    owner: Mutex<Owner>,
    freed: std::sync::Condvar,
}

#[derive(Debug, Default)]
struct Owner {
    thread: Option<std::thread::ThreadId>,
    depth: u32,
}

/// Holds [`StateLock`] until dropped. Not `Send`: see the rules on the lock.
#[must_use = "the state lock is released when this is dropped"]
pub(crate) struct StateGuard<'a> {
    lock: &'a StateLock,
    _not_send: std::marker::PhantomData<*const ()>,
}

const STATE_LOCK_FILE: &str = ".state-lock";

fn state_locks() -> &'static Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<StateLock>>> {
    static LOCKS: OnceLock<Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<StateLock>>>> =
        OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// The lock for `state_dir`: one per directory per process, however many stores ask.
pub(crate) fn state_lock(state_dir: &Path) -> std::sync::Arc<StateLock> {
    let mut locks = state_locks().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(lock) = locks.get(state_dir) {
        return lock.clone();
    }
    let file = std::fs::create_dir_all(state_dir)
        .and_then(|()| {
            std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(state_dir.join(STATE_LOCK_FILE))
        })
        .map_err(|error| {
            tracing::warn!(%error, "state lock: no lock file; this process is serialized alone");
        })
        .ok();
    let lock = std::sync::Arc::new(StateLock {
        file,
        owner: Mutex::new(Owner::default()),
        freed: std::sync::Condvar::new(),
    });
    locks.insert(state_dir.to_path_buf(), lock.clone());
    lock
}

impl StateLock {
    /// Take the lock, waiting for another thread or another process to let go.
    pub(crate) fn hold(&self) -> StateGuard<'_> {
        let me = std::thread::current().id();
        let mut owner = self.owner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match owner.thread {
                None => break,
                Some(thread) if thread == me => {
                    owner.depth += 1;
                    return self.guard();
                }
                Some(_) => owner = self.freed.wait(owner).unwrap_or_else(|e| e.into_inner()),
            }
        }
        owner.thread = Some(me);
        owner.depth = 1;
        drop(owner);
        if let Some(file) = &self.file {
            if let Err(error) = file.lock() {
                static WARNED: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    tracing::warn!(%error, "state lock: file lock refused; serialized in-process only");
                }
            }
        }
        self.guard()
    }

    fn guard(&self) -> StateGuard<'_> {
        StateGuard {
            lock: self,
            _not_send: std::marker::PhantomData,
        }
    }
}

impl Drop for StateGuard<'_> {
    fn drop(&mut self) {
        let mut owner = self.lock.owner.lock().unwrap_or_else(|e| e.into_inner());
        owner.depth = owner.depth.saturating_sub(1);
        if owner.depth > 0 {
            return;
        }
        if let Some(file) = &self.lock.file {
            let _ = file.unlock();
        }
        owner.thread = None;
        drop(owner);
        self.lock.freed.notify_one();
    }
}

#[cfg(test)]
mod state_lock_tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "sc-state-lock-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ))
    }

    #[test]
    fn one_thread_may_take_it_again() {
        let dir = scratch("reentrant");
        let lock = state_lock(&dir);
        let outer = lock.hold();
        let inner = lock.hold();
        drop(inner);
        drop(outer);
        let _again = lock.hold();
    }

    #[test]
    fn threads_take_turns() {
        let dir = scratch("threads");
        let lock = state_lock(&dir);
        let inside = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let lock = lock.clone();
                let inside = inside.clone();
                std::thread::spawn(move || {
                    for _ in 0..50 {
                        let _guard = lock.hold();
                        assert_eq!(inside.fetch_add(1, std::sync::atomic::Ordering::SeqCst), 0);
                        std::thread::yield_now();
                        inside.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
    }

    /// Another open of the same file stands in for another process: `flock` is per open file.
    #[test]
    fn another_holder_of_the_file_waits() {
        let dir = scratch("file");
        let lock = state_lock(&dir);
        let other = std::fs::OpenOptions::new()
            .write(true)
            .open(dir.join(STATE_LOCK_FILE))
            .unwrap();
        let guard = lock.hold();
        assert!(other.try_lock().is_err(), "held by us");
        drop(guard);
        other.try_lock().expect("free once we let go");
        other.unlock().unwrap();
    }

    #[test]
    fn one_lock_per_directory() {
        let dir = scratch("same");
        assert!(std::sync::Arc::ptr_eq(&state_lock(&dir), &state_lock(&dir)));
    }
}
