//! The state directory's cross-process lock (`durable::StateLock`, `docs/social/ONE-PATH.md`),
//! tested with real processes: several run the publish counter against ONE directory at once,
//! as the app and an extension would, and no value may be handed out twice.
//!
//! The children are this test binary run again with `SC_STATE_LOCK_DIR` set, which turns
//! `child_worker` from a no-op into the worker.

use std::collections::HashSet;
use std::process::{Command, Stdio};

use iroh_location::seq_store::SeqStore;

const CHILDREN: usize = 4;
const EACH: usize = 150;

#[test]
fn child_worker() {
    let Ok(dir) = std::env::var("SC_STATE_LOCK_DIR") else {
        return;
    };
    let store = SeqStore::open(std::path::Path::new(&dir)).expect("open the shared counter");
    for _ in 0..EACH {
        println!("took {}", store.next().expect("next"));
    }
}

#[test]
fn processes_sharing_a_state_directory_never_take_the_same_value() {
    let dir = std::env::temp_dir().join(format!("sc-state-lock-procs-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let children: Vec<_> = (0..CHILDREN)
        .map(|_| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "child_worker", "--nocapture", "--test-threads=1"])
                .env("SC_STATE_LOCK_DIR", &dir)
                .stdout(Stdio::piped())
                .spawn()
                .expect("spawn a child")
        })
        .collect();

    let mut seen = HashSet::new();
    let mut total = 0;
    for child in children {
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            // libtest prints its own lines around ours, sometimes on the same line.
            let Some(value) = line.split("took ").nth(1) else {
                continue;
            };
            let value: u64 = value.trim().parse().unwrap();
            assert!(seen.insert(value), "{value} was handed out twice");
            total += 1;
        }
    }
    assert_eq!(total, CHILDREN * EACH);
    assert_eq!(
        SeqStore::open(&dir).unwrap().current(),
        (CHILDREN * EACH) as u64,
        "every value from 1 to the total, none skipped"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
