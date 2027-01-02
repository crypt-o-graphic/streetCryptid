//! Measures one widget-style peek (`friend_peek.rs`) in a process of its own, because the number
//! that decides whether it fits a widget extension is this process's peak memory, and a test
//! binary full of other nodes cannot give it.
//!
//! `peek-probe <carrier endpoint ticket> <budget ms> <rounds> <namespace hex>...`
//!
//! Each round builds a runtime, pulls, and tears the runtime down, as a widget refresh in a
//! reused extension process would. It prints the sealed envelopes of the LAST round as hex on
//! lines starting `sealed`, and one `round` line per round with the timings, the peak resident
//! size so far, and on Apple the physical footprint and its lifetime peak, which is what iOS
//! judges an extension's limit by.

use std::time::Duration;

use iroh_location::friend_peek::{pull_sealed, PeekPlan};
use iroh_tickets::endpoint::EndpointTicket;

fn peak_rss_bytes() -> i64 {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
    // SAFETY: `getrusage` fills the struct it is handed.
    unsafe {
        libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr());
        let max = usage.assume_init().ru_maxrss;
        if cfg!(target_vendor = "apple") {
            max
        } else {
            max * 1024
        }
    }
}

/// `(phys_footprint, lifetime peak)`: the number iOS judges an extension's memory limit by.
#[cfg(target_vendor = "apple")]
fn footprint_bytes() -> (u64, u64) {
    let mut info = std::mem::MaybeUninit::<libc::rusage_info_v4>::zeroed();
    // SAFETY: flavor 4 fills a `rusage_info_v4`.
    unsafe {
        libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V4,
            info.as_mut_ptr() as *mut libc::rusage_info_t,
        );
        let info = info.assume_init();
        (info.ri_phys_footprint, info.ri_lifetime_max_phys_footprint)
    }
}

#[cfg(not(target_vendor = "apple"))]
fn footprint_bytes() -> (u64, u64) {
    (0, 0)
}

fn unhex(text: &str) -> Option<[u8; 32]> {
    let bytes: Vec<u8> = (0..text.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect();
    bytes.try_into().ok()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 4 {
        eprintln!("usage: peek-probe <carrier ticket> <budget ms> <rounds> <namespace hex>...");
        std::process::exit(2);
    }
    // `none` dials nobody: what the replicas alone cost.
    let carrier: Option<EndpointTicket> =
        (args[0] != "none").then(|| args[0].parse().expect("carrier ticket"));
    let budget = Duration::from_millis(args[1].parse().expect("budget ms"));
    let rounds: u32 = args[2].parse().expect("rounds");
    let plan = PeekPlan {
        namespaces: args[3..].iter().filter_map(|hex| unhex(hex)).collect(),
        peers: carrier
            .iter()
            .map(|ticket| ticket.endpoint_addr().clone())
            .collect(),
        relay_enabled: false,
        batch: std::env::var("PEEK_BATCH")
            .ok()
            .and_then(|n| n.parse().ok())
            .unwrap_or(0),
        ..PeekPlan::default()
    };
    println!(
        "start peak_rss={} footprint={}",
        peak_rss_bytes(),
        footprint_bytes().0
    );
    let mut last = Vec::new();
    for round in 0..rounds {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("runtime");
        let (sealed, report) = runtime.block_on(pull_sealed(&plan, budget));
        runtime.shutdown_timeout(Duration::from_millis(500));
        println!(
            "round n={round} total_ms={} bind_ms={} sync_ms={} namespaces={} content_ready={} deadline={} no_answer={} sealed={} peak_rss={} footprint={} footprint_peak={} live_bound={} live_imported={} live_synced={} live_end={} error={:?}",
            report.total_ms,
            report.bind_ms,
            report.sync_ms,
            report.namespaces,
            report.ns_content_ready,
            report.ns_deadline,
            report.ns_no_answer,
            report.sealed,
            peak_rss_bytes(),
            footprint_bytes().0,
            footprint_bytes().1,
            report.live_bound,
            report.live_imported,
            report.live_synced,
            iroh_location::friend_peek::rust_live_bytes(),
            report.error,
        );
        last = sealed;
    }
    for bytes in last {
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        println!("sealed {hex}");
    }
}
