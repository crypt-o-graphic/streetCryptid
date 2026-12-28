//! How many file handles this process may hold, and how close it has come to all of them.
//!
//! iOS gives an app 256 (sockets included). On 2026-12-27 an iPhone used every one, twice: 1.4 s
//! after a launch, `Too many open files` on the ratchet sessions, the prekeys and the gate, and
//! `NoMemory` from every DNS query. Two iPhones on builds a month older had logged the same DNS
//! failures at the same point after a launch. The handles went to iroh's DNS lookups, which each
//! held a socket (see [`crate::system_dns`], where that is fixed). This is the margin, and the
//! measurement: [`raise_limit`] once per process, and [`snapshot`] on `process.footprint`.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

/// What the soft limit is raised to. Not higher: `select()` cannot take a descriptor of
/// `FD_SETSIZE` (1024) or above, and we do not choose every library in the app's process.
#[cfg(any(target_os = "android", target_vendor = "apple"))]
const WANTED: u64 = 1024;

/// `ENFILE` and `EMFILE`, the same numbers on every platform this runs on.
const SHORTAGE_ERRNOS: [i32; 2] = [23, 24];

static REFUSED: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU32 = AtomicU32::new(0);

/// Whether `err` says the process (or the phone) is out of handles: nothing about the file, and
/// gone as soon as something closes one.
pub(crate) fn is_shortage(err: &std::io::Error) -> bool {
    err.raw_os_error()
        .is_some_and(|errno| SHORTAGE_ERRNOS.contains(&errno))
}

/// Something could not open a handle because there were none left.
pub(crate) fn note_refused() {
    REFUSED.fetch_add(1, Ordering::Relaxed);
}

/// A descriptor just opened. The kernel hands out the lowest free number, so `fd` means every
/// number below it was taken: the high-water mark, without counting anything.
#[cfg(any(target_os = "android", target_vendor = "apple"))]
pub(crate) fn note_opened(fd: std::os::fd::RawFd) {
    if let Ok(fd) = u32::try_from(fd) {
        PEAK.fetch_max(fd.saturating_add(1), Ordering::Relaxed);
    }
}

/// Handles since the process started, except `open` and `limit`, which are now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub open: Option<u32>,
    pub limit: Option<u64>,
    /// The most seen in use at once, sampled at every DNS query and every snapshot.
    pub peak: u32,
    /// Opens refused for want of a handle, where we see them (sessions and DNS).
    pub refused: u64,
}

pub(crate) fn snapshot() -> Snapshot {
    let limit = limit();
    let open = limit.map(count_open);
    if let Some(open) = open {
        PEAK.fetch_max(open, Ordering::Relaxed);
    }
    Snapshot {
        open,
        limit,
        peak: PEAK.load(Ordering::Relaxed),
        refused: REFUSED.load(Ordering::Relaxed),
    }
}

#[cfg(any(target_os = "android", target_vendor = "apple"))]
fn rlimit() -> Option<libc::rlimit> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: one valid out-pointer.
    (unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } == 0).then_some(limit)
}

/// `rlim_t` is 32 bits wide on 32-bit Android, so this is a widening there and nothing elsewhere.
#[cfg(any(target_os = "android", target_vendor = "apple"))]
#[allow(clippy::unnecessary_cast)]
fn u64_of(limit: libc::rlim_t) -> u64 {
    limit as u64
}

#[cfg(any(target_os = "android", target_vendor = "apple"))]
fn limit() -> Option<u64> {
    rlimit().map(|limit| u64_of(limit.rlim_cur))
}

/// Only descriptors we could have been given below `WANTED`: a desktop's limit can be in the
/// millions, and this asks the kernel about each one.
#[cfg(any(target_os = "android", target_vendor = "apple"))]
fn count_open(limit: u64) -> u32 {
    (0..limit.min(WANTED) as i32)
        // SAFETY: F_GETFD reads a flag and touches nothing, whether or not the number is open.
        .filter(|fd| unsafe { libc::fcntl(*fd, libc::F_GETFD) } != -1)
        .count() as u32
}

#[cfg(not(any(target_os = "android", target_vendor = "apple")))]
fn limit() -> Option<u64> {
    None
}

#[cfg(not(any(target_os = "android", target_vendor = "apple")))]
fn count_open(_limit: u64) -> u32 {
    0
}

/// Raise the soft limit to [`WANTED`], once per process. Never lowers it.
#[cfg(any(target_os = "android", target_vendor = "apple"))]
pub(crate) fn raise_limit() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Some(mut limit) = rlimit() else { return };
        let before = u64_of(limit.rlim_cur);
        let wanted = WANTED.min(u64_of(limit.rlim_max));
        if before >= wanted {
            return;
        }
        limit.rlim_cur = wanted as libc::rlim_t;
        // SAFETY: one valid pointer; a soft limit within the hard one needs no privilege.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } == 0 {
            tracing::info!("file handles: limit raised from {before} to {wanted}");
        } else {
            let err = std::io::Error::last_os_error();
            tracing::warn!("file handles: limit stays at {before}: {err}");
        }
    });
}

#[cfg(not(any(target_os = "android", target_vendor = "apple")))]
pub(crate) fn raise_limit() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_running_out_counts_as_a_shortage() {
        let os = std::io::Error::from_raw_os_error;
        assert!(is_shortage(&os(24)) && is_shortage(&os(23)));
        assert!(!is_shortage(&os(2)) && !is_shortage(&os(13)));
        assert!(!is_shortage(&std::io::Error::other("no errno")));
    }

    #[cfg(target_vendor = "apple")]
    #[test]
    fn counts_what_is_open_and_remembers_the_most() {
        raise_limit();
        assert!(limit().unwrap() >= WANTED);
        let files: Vec<_> = (0..40)
            .map(|_| std::fs::File::open("/dev/null").unwrap())
            .collect();
        let held = snapshot();
        assert!(held.open.unwrap() > 40);
        drop(files);
        assert!(snapshot().peak >= held.open.unwrap());
    }
}
