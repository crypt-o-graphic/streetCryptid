//! The filesystem calls the node makes, which a host may run on a thread of its choosing.
//!
//! The ESP32 repeater runs the node on a thread whose stack is in PSRAM, and ESP-IDF asserts when
//! such a task writes flash (the cache is off during the write, and the stack is behind it). It
//! installs a runner that does the work on a small internal-RAM thread and waits for the answer.
//! Everywhere else nothing is installed and these are `std::fs`.

use std::io;
use std::path::Path;
use std::sync::OnceLock;

/// One unit of filesystem work, handed to the runner.
pub type Job = Box<dyn FnOnce() + Send>;

static RUNNER: OnceLock<Box<dyn Fn(Job) + Send + Sync>> = OnceLock::new();

/// Route every call below through `runner`, which must run each job exactly once. First call wins.
pub fn set_runner(runner: impl Fn(Job) + Send + Sync + 'static) {
    let _ = RUNNER.set(Box::new(runner));
}

fn run<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    let Some(runner) = RUNNER.get() else {
        return f();
    };
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    runner(Box::new(move || {
        let _ = tx.send(f());
    }));
    rx.recv().expect("the disk runner dropped a job")
}

pub fn read(path: &Path) -> io::Result<Vec<u8>> {
    let path = path.to_owned();
    run(move || std::fs::read(path))
}

pub fn write(path: &Path, bytes: Vec<u8>) -> io::Result<()> {
    let path = path.to_owned();
    run(move || std::fs::write(path, bytes))
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (from.to_owned(), to.to_owned());
    run(move || std::fs::rename(from, to))
}

pub fn remove_file(path: &Path) -> io::Result<()> {
    let path = path.to_owned();
    run(move || std::fs::remove_file(path))
}

pub fn create_dir_all(path: &Path) -> io::Result<()> {
    let path = path.to_owned();
    run(move || std::fs::create_dir_all(path))
}
