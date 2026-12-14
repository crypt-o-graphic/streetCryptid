//! Where a memory repeater's heap goes under load, call site by call site:
//! `cargo run -p trail-stash --features live --release --example repeater_profile -- [seconds]`,
//! then point `examples/repeater_load.rs` at the endpoint id it prints. On exit it writes
//! `dhat-heap.json` (open it in dhat's viewer, or sort its `tgmax` / `mb` columns) for the moment
//! the heap peaked. The ESP32 repeater has 8 MiB for all of it, so this is how its budget is
//! found and cut.

use std::time::Duration;

use trail_stash::node::{default_delivery, default_waker, StashNode, Storage};

#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let secs: u64 = std::env::args()
        .nth(1)
        .map(|s| s.parse())
        .transpose()?
        .unwrap_or(120);
    let dir = std::env::temp_dir().join(format!("repeater-profile-{}", std::process::id()));
    let profiler = dhat::Profiler::new_heap();
    let config = trail_stash::config::StashConfig::from_env(|_| None);
    let node = StashNode::spawn_with(
        Storage::MemoryRepeater(dir.clone()),
        iroh::SecretKey::generate(),
        config.retention,
        &[],
        None,
        default_delivery(),
        default_waker(),
    )
    .await?;
    println!(
        "repeater {} up; profiling for {secs}s",
        node.endpoint().id()
    );
    let start = std::time::Instant::now();
    while start.elapsed().as_secs() < secs {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let stats = dhat::HeapStats::get();
        println!(
            "{:>4}s  live {} KiB in {} blocks (peak {} KiB)",
            start.elapsed().as_secs(),
            stats.curr_bytes / 1024,
            stats.curr_blocks,
            stats.max_bytes / 1024
        );
    }
    drop(profiler);
    let _ = std::fs::remove_dir_all(dir);
    Ok(())
}
