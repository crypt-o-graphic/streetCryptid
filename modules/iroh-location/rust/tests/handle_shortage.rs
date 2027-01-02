//! A process that has run out of file handles, for real: its limit is lowered and every handle
//! taken. A binary of its own, because that starves everything else in the process.
//!
//! On 2026-12-27 an iPhone spent its 256 on DNS sockets just after a launch, and recovery judged
//! every session it could not open to be damaged. Nothing was: the files were as good as ever.
#![cfg(unix)]

use std::collections::HashMap;
use std::fs::File;

use iroh_location::restart::run_pass;
use iroh_location::session_store::SessionStore;
use iroh_location::sessions::{Health, SessionManager};
use x25519_dalek::StaticSecret;

fn use_every_handle() -> Vec<File> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: one valid pointer each; lowering our own soft limit needs no privilege.
    unsafe {
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        limit.rlim_cur = 64;
        assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &limit), 0);
    }
    let mut taken = Vec::new();
    while let Ok(file) = File::open("/dev/null") {
        taken.push(file);
    }
    taken
}

#[test]
fn running_out_of_handles_is_not_evidence_against_any_session() {
    let now = 1_000;
    let dir = std::env::temp_dir().join(format!("sc-handles-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // One friend we lead and one who leads us: each role recovers in its own way.
    let (us, follower, leader) = ([5u8; 32], [9u8; 32], [1u8; 32]);
    let store = SessionStore::open(&dir, &[3; 32]).unwrap();
    let manager = SessionManager::new(store, us);
    for friend in [follower, leader] {
        let secret = StaticSecret::from([7u8; 32]);
        manager
            .bootstrap_responder(&friend, [1; 16], [2; 32], secret, now)
            .unwrap();
    }
    let prekeys = manager.prekeys_for_publication(now).unwrap();
    let friends = [follower, leader];

    let taken = use_every_handle();
    let short: Vec<_> = friends
        .iter()
        .map(|friend| manager.assess(friend, now).health)
        .collect();
    let desynced = manager.is_desynced(&follower, now);
    let pass = run_pass(&manager, &friends, &[], &HashMap::new(), now);
    let refused = manager.prekeys_for_publication(now).is_err();
    // Everything above ran short; judging it needs handles again.
    drop(taken);

    assert_eq!(short, [Health::Unavailable; 2]);
    assert!(!desynced);
    assert_eq!((pass.desynced, pass.requested, pass.restarted), (0, 0, 0));
    assert!(refused, "no new prekeys over ones that could not be read");
    for friend in friends {
        assert_eq!(manager.assess(&friend, now).health, Health::Healthy);
    }
    assert_eq!(manager.prekeys_for_publication(now).unwrap(), prekeys);
    let _ = std::fs::remove_dir_all(&dir);
}
