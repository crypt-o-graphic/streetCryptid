//! The streetCryptid repeater on an ESP32-S3.
//!
//! The same node the Docker repeater runs (`trail_stash::node::StashNode`, `node` feature), as a
//! [`Storage::MemoryRepeater`]: the replica and the ciphertext live in PSRAM, and only what makes it
//! the same repeater — `secret.key`, `roster.bin`, `namespaces.json` — lives on the LittleFS
//! partition. A reboot refills from the next phone that syncs, exactly as REPEATERS.md §5.1 says a
//! memory repeater does.
//!
//! Setup is from the phone, over Bluetooth LE (`setup`): a board with no Wi-Fi, or whose Wi-Fi
//! does not answer, or whose setup button was held, advertises until the app has given it a
//! network and claimed it. The serial console can do the same: it asks for Wi-Fi in setup, prints
//! the claim link (and a QR code) while the repeater is unclaimed, and takes `help`, `status`,
//! `name`, `wifi`, `release` and `reboot`. The claim link is printed and never logged, for the
//! reason the Docker binary gives.
//!
//! ## Why the runtime is shaped like this
//! - **One current-thread tokio runtime, on a PSRAM stack; flash on a small internal one.** iroh's
//!   futures are deep (125 KiB of stack measured under a phone's sync), and internal RAM is what
//!   Wi-Fi, lwIP and FreeRTOS need. ESP-IDF asserts when a task whose stack is in PSRAM touches
//!   flash, so the node's file calls (`trail_stash::disk`) run on the `disk` thread, which waits
//!   for them. The phone already runs iroh on a current-thread runtime.
//! - **std's mutexes have PSRAM semaphores** (`psram_sync`).
//! - **eventfd is registered before tokio starts**: mio's waker on ESP-IDF is an eventfd.
//! - **SNTP before the node**: relay TLS checks certificate validity, and claim windows are wall
//!   clock.

use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use esp_idf_svc::eventloop::EspSystemEventLoop;
use esp_idf_svc::hal::peripherals::Peripherals;
use esp_idf_svc::nvs::{EspDefaultNvsPartition, EspNvs, NvsDefault};
use esp_idf_svc::sntp::{EspSntp, SyncStatus};
use esp_idf_svc::sys;
use esp_idf_svc::wifi::{AuthMethod, BlockingWifi, ClientConfiguration, Configuration, EspWifi};
use iroh::SecretKey;
use trail_stash::node::{default_delivery, default_waker, ConnAdmission, StashNode, Storage};

mod board;
mod crashlog;
mod display;
mod dns;
mod heapprof;
mod hwcrypto;
mod psram_sync;
mod setup;
mod telemetry;
mod tls_cache;
mod update;

/// The system allocator, sampled once `heapprof on` has been typed (until then a countdown).
#[global_allocator]
static ALLOC: heapprof::Sampler = heapprof::Sampler;

/// What the runtime thread waits for: identity, name, and the collector if telemetry is on.
type StartArgs = (SecretKey, Option<String>, Option<String>);

const MOUNT: &str = "/data";
const STATE_DIR: &str = "/data/repeater";
const NVS_NAMESPACE: &str = "sc";
/// The NVS partition, for [`factory_reset`] (it can be taken only once, in `main`).
static NVS_PART: std::sync::OnceLock<EspDefaultNvsPartition> = std::sync::OnceLock::new();
/// The runtime thread's stack, in PSRAM. iroh's handshake futures are deep and every one of them
/// is polled on this thread: 125 KiB was measured in use under a phone's sync, with the top-level
/// future already boxed (held inline by `block_on` it took 87 KiB before the node was even up).
/// `status` and the heap report say how much is left.
const RUNTIME_STACK: usize = 192 * 1024;
/// The disk thread runs LittleFS calls, which need little stack, from internal RAM.
const DISK_STACK: usize = 12 * 1024;
const HEAP_REPORT_EVERY: Duration = Duration::from_secs(60);
/// New connections are refused while less PSRAM than this is free, or no block this large is
/// (`admit`). A sync's working set is a few hundred KiB, and an allocation that fails aborts. A
/// handshake not yet started must leave more room than one already paid for.
const ADMIT_MIN_FREE_INCOMING: usize = 2048 * 1024;
const ADMIT_MIN_FREE: usize = 1536 * 1024;
const ADMIT_MIN_BLOCK: usize = 128 * 1024;
/// Connections held at once, both ways.
const MAX_CONNECTIONS: usize = 48;
/// Below this much free PSRAM, or past [`REAP_ABOVE`] connections, quiet connections are closed
/// (`short_of_room`, `StashNode::set_reaper`) before admission has to start refusing new ones
/// ([`ADMIT_MIN_FREE_INCOMING`] is below it). A connection costs ~80 KiB here: on 2026-12-15
/// thirty-four peers held theirs open all night (iroh's pings keep a connection alive whether or
/// not it is used), PSRAM sat near 1 MiB, and ~1000 connections were refused, the owner's phone's
/// among them.
const REAP_BELOW_FREE: usize = 3 * 1024 * 1024;
const REAP_ABOVE: usize = 24;
/// How long a connection must have carried no stream data to be closed for room.
const REAP_IDLE: Duration = Duration::from_secs(45);
/// New incoming handshakes per second, and the burst allowed above it. A handshake is ~100 ms of
/// this core's crypto (X25519 31 ms twice, Ed25519 17 + 25 ms); past the rate the runtime
/// fell seconds behind, peers abandoned handshakes half done and retried, and each abandoned
/// one held noq connection ids until its timeout: 8 MiB were gone in two minutes with fewer
/// than ten connections ever open.
const HANDSHAKES_PER_SEC: f32 = 3.0;
const HANDSHAKE_BURST: f32 = 6.0;

/// Connections refused by `admit` since boot.
static REFUSED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// The worst lateness of a 100 ms timer on the runtime since the last heap line, in ms: how far
/// behind its work the one runtime thread is.
static MAX_LAG_MS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// The running node and the runtime it lives on, for the console.
static NODE: OnceLock<(tokio::runtime::Handle, Arc<StashNode>)> = OnceLock::new();

/// What the last run died of (`crashlog`), read before anything can overwrite it.
static LAST_CRASH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

fn main() {
    sys::link_patches();
    let last = crashlog::take();
    crashlog::install_panic_hook();
    if let Some(last) = &last {
        println!("Last run ended with: {last}");
    }
    let _ = LAST_CRASH.set(last);
    // A repeater nobody is watching must come back by itself: any startup failure (no Wi-Fi
    // answer, no SNTP, an unreadable partition) reboots rather than leaving the board idle.
    if let Err(e) = start() {
        println!("Startup failed: {e:#}. Rebooting in 10 s.");
        std::thread::sleep(Duration::from_secs(10));
        unsafe { sys::esp_restart() };
    }
}

fn start() -> Result<()> {
    esp_idf_svc::log::EspLogger::initialize_default();
    init_tracing();
    pthread_cfg(c"disk", false);
    spawn_disk()?;
    // Every thread spawned from here on, and every thread THEY spawn (iroh-docs' sync actor,
    // tokio's blocking pool, telemetry), gets a PSRAM stack. None of them touches flash: the node's
    // file calls go to the disk thread, and NVS is written from this (internal-stack) main task.
    //
    // Threads that name no size get CONFIG_PTHREAD_TASK_STACK_SIZE_DEFAULT (sdkconfig.defaults),
    // not this cfg's: std passes a pthread attr, and the attr's default wins. Not RUST_MIN_STACK
    // either: `set_var` with other threads running can free environment strings under a reader.
    pthread_cfg_on(c"repeater", true, Some(1));
    let (start_tx, start_rx) = std::sync::mpsc::channel::<StartArgs>();
    spawn_runtime(start_rx)?;

    // mio's waker is an eventfd; without it the first tokio poll fails.
    // Mounted for the life of the process.
    std::mem::forget(esp_idf_svc::io::vfs::MountedEventfs::mount(5).context("register eventfd")?);
    console_init();
    mount_storage().context("mount storage")?;

    println!(
        "\n=== streetCryptid repeater (ESP32-S3), v{} ===\n",
        update::VERSION
    );

    let peripherals = Peripherals::take()?;
    let sysloop = EspSystemEventLoop::take()?;
    let nvs_part = EspDefaultNvsPartition::take()?;
    let _ = NVS_PART.set(nvs_part.clone());
    let mut nvs = EspNvs::new(nvs_part.clone(), NVS_NAMESPACE, true)?;

    let mut wifi = BlockingWifi::wrap(
        EspWifi::new(peripherals.modem, sysloop.clone(), Some(nvs_part.clone()))?,
        sysloop,
    )?;
    // The radio on before the identity is read: a new one is generated from `esp_fill_random`,
    // which is only truly random while a radio runs.
    wifi.set_configuration(&Configuration::Client(ClientConfiguration::default()))?;
    wifi.start()?;
    let secret = load_secret_key(Path::new(STATE_DIR))?;
    let name = nvs_get(&nvs, "name");
    // A screen that fails to start costs the screen, not the repeater.
    let short_id = secret.public().as_bytes()[..2]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Err(e) = display::start(peripherals.spi2, peripherals.pins, short_id, screen_stats) {
        println!("Screen: did not start ({e:#}).");
    }
    let lines = console_lines()?;
    setup::watch_button(
        nvs_get(&nvs, "button")
            .and_then(|pin| pin.parse().ok())
            .unwrap_or(setup::SETUP_BUTTON_GPIO),
        factory_reset,
    )?;
    let board = Arc::new(BoardInfo {
        endpoint_id: *secret.public().as_bytes(),
        name: Mutex::new(name),
        nvs: nvs_part.clone(),
    });
    let setup = connect_wifi(&mut wifi, &mut nvs, &lines, board.clone())?;
    // Latency over power: a repeater is plugged in, and modem sleep delays every inbound packet.
    unsafe { sys::esp_wifi_set_ps(sys::wifi_ps_type_t_WIFI_PS_NONE) };

    let _sntp = sync_clock()?;

    // Off unless someone at this console turned it on (`telemetry on`): diagnostics consent, as
    // on the desktop repeaters.
    let collector = (nvs_get(&nvs, "telemetry").as_deref() == Some("on"))
        .then(|| nvs_get(&nvs, "otel_url").or(telemetry::DEFAULT_ENDPOINT.map(String::from)))
        .flatten();

    start_tx
        // The name as it stands now: setup may have given it one.
        .send((secret, board.saved_name(), collector))
        .map_err(|_| anyhow!("the runtime thread is gone"))?;

    // The Wi-Fi watchdog: reconnect after a drop, and tell iroh its paths changed.
    pthread_cfg(c"wifi-watch", true);
    std::thread::Builder::new()
        .name("wifi-watch".into())
        .stack_size(8 * 1024)
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(10));
            if wifi.is_connected().unwrap_or(false) {
                continue;
            }
            tracing::warn!("wifi: disconnected, reconnecting");
            if wifi.connect().and_then(|_| wifi.wait_netif_up()).is_ok() {
                tracing::info!("wifi: reconnected");
                if let Some((rt, node)) = NODE.get() {
                    let node = node.clone();
                    rt.spawn(async move { node.endpoint().network_change().await });
                }
            }
        })?;

    update::start(nvs_part.clone(), || NODE.get().is_some())?;

    if let Some(setup) = setup {
        // Internal stack: tearing the Bluetooth host down is not something to do from PSRAM.
        pthread_cfg(c"setup-watch", false);
        std::thread::Builder::new()
            .name("setup-watch".into())
            .stack_size(6 * 1024)
            .spawn(move || watch_setup(setup))?;
    }

    console_loop(nvs, lines)
}

/// What the screen shows about the repeater, once it runs.
fn screen_stats() -> Option<display::Stats> {
    let (_, node) = NODE.get()?;
    let repeater = node.repeater()?;
    Some(display::Stats {
        name: repeater.name(),
        claimed: repeater.is_claimed(),
        carried: repeater.carrying_state().map_or(0, |s| s.carried.len()),
        connected: StashNode::live_connections(),
    })
}

/// End Bluetooth setup once it has done its job: claimed (as soon as no phone is connected, or
/// after a minute's grace for the one that is), the phone done with a claimed board, or the
/// window over. A claimed board must not stay open to the next phone that comes along.
fn watch_setup(setup: setup::Setup) {
    let opened = std::time::Instant::now();
    let mut claimed_at: Option<std::time::Instant> = None;
    loop {
        std::thread::sleep(Duration::from_secs(2));
        let claimed = NODE
            .get()
            .and_then(|(_, node)| node.repeater().map(|r| r.is_claimed()))
            .unwrap_or(false);
        if claimed && claimed_at.is_none() {
            claimed_at = Some(std::time::Instant::now());
        }
        let grace_over = claimed_at
            .is_some_and(|at| !setup.phone_connected() || at.elapsed() > Duration::from_secs(60));
        let window_over = opened.elapsed()
            > Duration::from_secs(streetcryptid_repeater::setup::SETUP_WINDOW_SECS);
        if setup.finished() || grace_over || window_over {
            setup.stop();
            return;
        }
    }
}

/// What Bluetooth setup reports about this board.
struct BoardInfo {
    endpoint_id: [u8; 32],
    /// The name kept in NVS, for a node that has not started yet.
    name: Mutex<Option<String>>,
    nvs: EspDefaultNvsPartition,
}

impl BoardInfo {
    fn saved_name(&self) -> Option<String> {
        self.name.lock().ok().and_then(|n| n.clone())
    }
}

impl setup::Board for BoardInfo {
    fn endpoint_id(&self) -> [u8; 32] {
        self.endpoint_id
    }

    fn name(&self) -> Option<String> {
        NODE.get()
            .and_then(|(_, node)| node.repeater().and_then(|r| r.name()))
            .or_else(|| self.saved_name())
    }

    fn set_name(&self, name: Option<String>) -> Result<Option<String>, String> {
        let name = match name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            None => None,
            Some(text) => Some(streetcryptid_repeater::roster::repeater_name(text).ok_or(
                "That name can't be used: 40 characters at most, letters and spaces.".to_string(),
            )?),
        };
        // Called from the setup worker, whose stack is in PSRAM: NVS (flash) only from a thread
        // with an internal stack.
        pthread_cfg(c"setup-nvs", false);
        let part = self.nvs.clone();
        let kept = name.clone();
        std::thread::Builder::new()
            .stack_size(8 * 1024)
            .spawn(move || -> Result<(), String> {
                let nvs = EspNvs::new(part, NVS_NAMESPACE, true).map_err(|e| e.to_string())?;
                match &kept {
                    Some(n) => nvs.set_str("name", n).map_err(|e| e.to_string()),
                    None => nvs.remove("name").map(drop).map_err(|e| e.to_string()),
                }
            })
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|_| "Saving the name failed".to_string())??;
        if let Ok(mut saved) = self.name.lock() {
            *saved = name.clone();
        }
        if let Some(repeater) = NODE.get().and_then(|(_, node)| node.repeater()) {
            repeater.set_name(name.as_deref());
        }
        println!("Named {:?} from the phone.", name.as_deref().unwrap_or(""));
        Ok(name)
    }

    fn wifi(&self) -> Option<String> {
        setup::online().map(|(ssid, _)| ssid)
    }

    fn claim(&self) -> streetcryptid_repeater::setup::ClaimState {
        use streetcryptid_repeater::setup::ClaimState;
        let Some((_, node)) = NODE.get() else {
            return ClaimState::Starting;
        };
        let Some(repeater) = node.repeater() else {
            return ClaimState::Starting;
        };
        if repeater.is_claimed() {
            return ClaimState::Claimed;
        }
        // Not before it has a home relay: the phone dials the moment it has the link, and a node
        // only just up named no relay in its ticket and was not yet published to address
        // lookup, so that dial could only time out, and the claim with it.
        if node.endpoint().addr().relay_urls().next().is_none() {
            return ClaimState::Starting;
        }
        match repeater.claim_secret() {
            Some(secret) => ClaimState::Unclaimed {
                url: streetcryptid_repeater::wire::claim_url(&node.node_ticket(), &secret),
            },
            None => ClaimState::Starting,
        }
    }
}

/// Names, and places the stacks of, the threads this one spawns from now on (and, inherited, the
/// threads THEY spawn): the per-task CPU line can then tell them apart, where every Rust thread
/// is otherwise "pthread".
fn pthread_cfg(name: &'static std::ffi::CStr, psram: bool) {
    pthread_cfg_on(name, psram, None)
}

/// [`pthread_cfg`], pinned to `core` when given. The runtime is pinned to core 1, away from
/// Wi-Fi and lwIP on core 0, and so that one core's samples are the runtime's (`prof`).
fn pthread_cfg_on(name: &'static std::ffi::CStr, psram: bool, core: Option<i32>) {
    unsafe {
        let mut cfg = sys::esp_pthread_get_default_config();
        if let Some(core) = core {
            cfg.pin_to_core = core;
        }
        if psram {
            cfg.stack_alloc_caps = sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT;
        }
        cfg.thread_name = name.as_ptr();
        cfg.inherit_cfg = true;
        sys::esp_pthread_set_cfg(&cfg);
    }
}

/// The thread that runs the node's filesystem calls (`trail_stash::disk`), with an internal-RAM
/// stack because flash may only be touched from one. Spawned before the PSRAM stack cfg is set.
fn spawn_disk() -> Result<()> {
    let (tx, rx) = std::sync::mpsc::channel::<trail_stash::disk::Job>();
    std::thread::Builder::new()
        .name("disk".into())
        .stack_size(DISK_STACK)
        .spawn(move || {
            for job in rx {
                job();
            }
        })?;
    trail_stash::disk::set_runner(move |job| {
        tx.send(job).expect("the disk thread is gone");
    });
    Ok(())
}

/// The thread the node lives on (PSRAM stack, see RUNTIME_STACK), handed its identity once Wi-Fi
/// and the clock are ready.
fn spawn_runtime(start_rx: std::sync::mpsc::Receiver<StartArgs>) -> Result<()> {
    std::thread::Builder::new()
        .name("repeater".into())
        .stack_size(RUNTIME_STACK)
        .spawn(move || {
            let Ok((secret, name, collector)) = start_rx.recv() else {
                return;
            };
            // What this thread spawns: tokio's blocking pool, iroh-docs' actor, telemetry.
            pthread_cfg(c"rt-child", true);
            // tokio's blocking threads are kept, never retired. A build that resolved DNS with
            // `getaddrinfo` on `spawn_blocking` hit tokio's `transition_to_running` assertion
            // (`is_notified`) on iroh's remote-state actor ~18 s after every boot, about the
            // default 10 s keep-alive after its first lookups. Retiring threads alone did not
            // reproduce it on a test runtime, so this is a precaution, not a proven fix; DNS no
            // longer uses the pool (dns.rs). 30 days because ESP-IDF turns a condvar timeout into
            // u32 ticks (49 days at 1 kHz); four threads because each is a 128 KiB PSRAM stack.
            // Current-thread. A two-worker runtime (both cores) faulted inside tokio's
            // `worker::create` (LoadProhibited) before the node existed; not yet understood.
            let rt = tokio::runtime::Builder::new_current_thread()
                .thread_keep_alive(Duration::from_secs(30 * 24 * 3600))
                .max_blocking_threads(4)
                .enable_all()
                .build()
                .expect("tokio runtime");
            // Boxed: held inline it is ~87 KiB of this thread's stack.
            if let Err(e) = rt.block_on(Box::pin(run(secret, name, collector))) {
                println!("repeater stopped: {e:#}. Rebooting in 10 s.");
                std::thread::sleep(Duration::from_secs(10));
                unsafe { sys::esp_restart() };
            }
        })?;
    Ok(())
}

async fn run(secret: SecretKey, name: Option<String>, collector: Option<String>) -> Result<()> {
    let boot_started = std::time::SystemTime::now();
    // The desktop repeaters' compiled-in relay defaults, by the same names; unset means iroh's.
    let config = trail_stash::config::StashConfig::from_env(|key| match key {
        "TRAIL_STASH_RELAY_URLS" => option_env!("SC_REPEATER_RELAY_URLS").map(String::from),
        "TRAIL_STASH_RELAY_TOKEN" => option_env!("SC_REPEATER_RELAY_TOKEN").map(String::from),
        _ => None,
    });
    report_heap("before node");
    StashNode::set_dns_resolver(dns::resolver());
    StashNode::set_admission(admit);
    StashNode::set_reaper(short_of_room, REAP_IDLE);
    StashNode::set_crypto_provider(hwcrypto::provider());
    StashNode::set_ca_tls_config(tls_cache::ca_tls_config());
    tokio::spawn(async {
        loop {
            let t = tokio::time::Instant::now();
            tokio::time::sleep(Duration::from_millis(100)).await;
            let late = t.elapsed().as_millis().saturating_sub(100) as usize;
            MAX_LAG_MS.fetch_max(late, std::sync::atomic::Ordering::Relaxed);
        }
    });
    let node = StashNode::spawn_with(
        Storage::MemoryRepeater(PathBuf::from(STATE_DIR)),
        secret,
        config.retention,
        &config.relay_urls,
        config.relay_token.as_deref(),
        default_delivery(),
        default_waker(),
    )
    .await
    .context("spawn repeater node")?;
    report_heap("node up");

    let repeater = node
        .repeater()
        .cloned()
        .ok_or_else(|| anyhow!("a MemoryRepeater node always has a repeater"))?;
    if let Some(name) = name {
        repeater.set_name(Some(&name));
    }
    println!(
        "Repeater {} is up{}.",
        node.endpoint().id(),
        repeater
            .name()
            .map(|n| format!(", named \"{n}\""))
            .unwrap_or_default()
    );
    let _ = NODE.set((tokio::runtime::Handle::current(), node.clone()));
    display::online();

    tokio::spawn(node.clone().run_prune_loop(config.prune_interval_min));
    tokio::spawn(trail_stash::repeater::run_sibling_loop(
        node.clone(),
        Vec::new(),
        Duration::from_secs(config.peer_sync_interval_min * 60),
    ));
    tokio::spawn(print_claim_links(node.clone()));

    if let Some(endpoint) = collector {
        pthread_cfg(c"otlp", true);
        telemetry::start(
            endpoint,
            trail_stash::telemetry::instance_id(&node.endpoint().id()),
        );
        pthread_cfg(c"rt-child", true);
        let up_ms = (unsafe { sys::esp_timer_get_time() } / 1000) as i64;
        telemetry::span(
            "repeater.boot",
            boot_started,
            vec![
                // How the LAST run ended: `panic` / `*_wdt` / `brownout` is a crash.
                telemetry::kv("reset.reason", telemetry::reset_reason()),
                // The record behind a `panic`: the message, or the failed allocation and its
                // call sites (symbolize against this build's ELF).
                telemetry::kv(
                    "reset.detail",
                    LAST_CRASH.get().cloned().flatten().unwrap_or_default(),
                ),
                telemetry::kv("boot.node_up_ms", up_ms),
                telemetry::kv("repeater.claimed", repeater.is_claimed()),
            ],
        );
        println!("Telemetry on: logs and a health span a minute go to the collector.");
    }

    loop {
        let window = std::time::SystemTime::now();
        // A heap line on the console every 10 s (serial only, never exported): how a load test
        // reads the curve between the minute reports.
        for _ in 0..HEAP_REPORT_EVERY.as_secs() / 10 - 1 {
            tokio::time::sleep(Duration::from_secs(10)).await;
            heap_line();
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
        let (missing, tracked) = node.content_stats();
        let mut attrs = report_heap(&format!("content {tracked} tracked, {missing} missing"));
        if telemetry::enabled() {
            attrs.extend([
                telemetry::kv("content.tracked", tracked),
                telemetry::kv("content.missing", missing),
                telemetry::kv("repeater.claimed", repeater.is_claimed()),
                telemetry::kv(
                    "uptime_s",
                    (unsafe { sys::esp_timer_get_time() } / 1_000_000) as i64,
                ),
                telemetry::kv("reset.reason", telemetry::reset_reason()),
            ]);
            if let Some(rssi) = telemetry::wifi_rssi() {
                attrs.push(telemetry::kv("wifi.rssi", rssi));
            }
            telemetry::span("repeater.health", window, attrs);
        }
    }
}

/// While unclaimed, print the claim link and its QR code, and a fresh one whenever the last
/// expires. Printed, never logged: the link is for whoever is at this serial console.
async fn print_claim_links(node: Arc<StashNode>) {
    let Some(repeater) = node.repeater().cloned() else {
        return;
    };
    let mut last = None;
    loop {
        match repeater.claim_secret() {
            None => last = None,
            Some(secret) if Some(secret) != last => {
                let url = streetcryptid_repeater::wire::claim_url(&node.node_ticket(), &secret);
                let qr = qrcode::QrCode::new(url.as_bytes())
                    .map(|code| {
                        code.render::<qrcode::render::unicode::Dense1x2>()
                            .quiet_zone(true)
                            .build()
                    })
                    .unwrap_or_default();
                println!(
                    "\nUnclaimed repeater. Within {} minutes, scan this with your phone's camera, \
                     or paste the link in streetCryptid (Settings > Repeaters):\n\n{qr}\n\n  {url}\n",
                    trail_stash::repeater::CLAIM_WINDOW_MS / 60_000,
                );
                last = Some(secret);
            }
            Some(_) => {}
        }
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

// ── console ─────────────────────────────────────────────────────────────────────────────────────

/// Blocking, line-buffered stdin on the console: the UART behind the board's USB serial chip, or
/// on a board with none (the T-Dongle-S3 Plus) the S3's own USB.
#[cfg(feature = "t-dongle-s3-plus")]
fn console_init() {
    unsafe {
        let mut conf = sys::usb_serial_jtag_driver_config_t {
            tx_buffer_size: 16 * 1024,
            rx_buffer_size: 1024,
        };
        sys::usb_serial_jtag_driver_install(&mut conf);
        sys::esp_vfs_usb_serial_jtag_use_driver();
    }
}

#[cfg(not(feature = "t-dongle-s3-plus"))]
fn console_init() {
    unsafe {
        // A transmit ring, so a log line costs a copy instead of the runtime thread waiting out
        // 115200 baud (~20 ms a line; with none, every iroh warning under load stalled it).
        sys::uart_driver_install(0, 1024, 16 * 1024, 0, std::ptr::null_mut(), 0);
        sys::esp_vfs_dev_uart_use_driver(0);
    }
}

/// Console lines, read by one thread for the whole run: Wi-Fi setup and the command loop both take
/// from it, so neither leaves the other a half-read line.
fn console_lines() -> Result<std::sync::mpsc::Receiver<String>> {
    let (tx, rx) = std::sync::mpsc::channel();
    pthread_cfg(c"console", true);
    std::thread::Builder::new()
        .name("console".into())
        .stack_size(6 * 1024)
        .spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let line = line.unwrap_or_default();
                if tx
                    .send(line.trim_end_matches(['\r', '\n']).to_string())
                    .is_err()
                {
                    return;
                }
            }
        })?;
    Ok(rx)
}

fn prompt(text: &str) {
    use std::io::Write;
    print!("{text}");
    let _ = std::io::stdout().flush();
}

fn console_loop(nvs: EspNvs<NvsDefault>, lines: std::sync::mpsc::Receiver<String>) -> Result<()> {
    println!("Console ready; type `help`.");
    for line in lines {
        let line = line.trim();
        let (cmd, arg) = line.split_once(' ').unwrap_or((line, ""));
        match cmd {
            "" => {}
            "help" => println!(
                "status         identity, claim and memory\n\
                 name <name>    the name friends' apps show (40 characters at most)\n\
                 name           clear the name\n\
                 wifi           forget the Wi-Fi network and reboot into setup\n\
                 setup          reboot into Bluetooth setup, keeping the network and owner\n\
                 reset          forget the owner, everyone carried, the name and the network, and\n\
                                reboot into setup (as holding the button); keeps the identity\n\
                 update         firmware version and updates; `update on|off|now`\n\
                 button         which GPIO is the setup button; `button <gpio>|off|default` (reboots)\n\
                 release        forget the owner and everyone carried; prints a new claim link\n\
                 telemetry      whether logs and health go to the collector, and where\n\
                 telemetry on   send them (reboots); `telemetry off` stops (reboots)\n\
                 telemetry url <https://…>  use another collector (empty: the build's)\n\
                 reboot         restart"
            ),
            "status" => status(),
            // A sampling heap profile (heapprof.rs): `heapprof on`, then `heapprof [n]`.
            "heapprof" => match arg.trim() {
                "on" => {
                    if !heapprof::start() {
                        println!("heapprof: no PSRAM for the tables");
                    }
                }
                n => heapprof::dump(n.parse().unwrap_or(30)),
            },
            // Development: die on purpose, to check the next boot reports it (`crashlog`).
            "crash" => match arg.trim() {
                "oom" => drop(std::hint::black_box(Vec::<u8>::with_capacity(64 << 20))),
                "panic" => panic!("crash requested on the console"),
                _ => println!("crash oom|panic"),
            },
            // Samples what core 1 (the runtime) is executing; see `profile`.
            "prof" => {
                let secs = arg.trim().parse().unwrap_or(30);
                pthread_cfg_on(c"prof", false, Some(0));
                let _ = std::thread::Builder::new()
                    .stack_size(4 * 1024)
                    .spawn(move || profile(secs));
            }
            // Its own thread: ring's C needs more stack than this console task's 16 KiB (an
            // overflow here trashed the heap's free list and Wi-Fi faulted on its next malloc).
            "bench" => {
                let which = arg.to_string();
                let _ = std::thread::Builder::new()
                    .stack_size(64 * 1024)
                    .spawn(move || crypto_bench(&which))
                    .map(|h| h.join());
            }
            "name" => {
                let name = arg.trim();
                match NODE.get() {
                    Some((_, node)) => {
                        let repeater = node.repeater().expect("repeater");
                        repeater.set_name((!name.is_empty()).then_some(name));
                        if !name.is_empty() && repeater.name().is_none() {
                            println!("Not a usable name (40 characters at most).");
                            continue;
                        }
                        if name.is_empty() {
                            let _ = nvs.remove("name");
                        } else {
                            nvs.set_str("name", name)?;
                        }
                        println!(
                            "Named {:?}. Friends' apps pick it up the next time the owner's \
                             phone talks to this repeater.",
                            repeater.name().unwrap_or_default()
                        );
                    }
                    None => println!("The repeater is still starting."),
                }
            }
            "wifi" => {
                let _ = nvs.remove("ssid");
                let _ = nvs.remove("pass");
                println!("Forgot the Wi-Fi network. Rebooting.");
                std::thread::sleep(Duration::from_millis(200));
                unsafe { sys::esp_restart() };
            }
            "reset" => factory_reset(),
            "setup" => {
                println!("Rebooting into Bluetooth setup.");
                std::thread::sleep(Duration::from_millis(200));
                setup::reboot_into_setup();
            }
            "update" => match arg.trim() {
                "" => println!("{}", update::describe(update::enabled(&nvs))),
                "on" | "off" => {
                    nvs.set_str("update", arg.trim())?;
                    println!("Updates from GitHub {}.", arg.trim());
                }
                "now" => {
                    println!("Looking for a newer release.");
                    update::check_now();
                }
                _ => println!("update [on|off|now]"),
            },
            "button" => {
                let saved = nvs_get(&nvs, "button").and_then(|pin| pin.parse::<i32>().ok());
                let wanted = match arg.trim() {
                    "" => {
                        match saved.unwrap_or(setup::SETUP_BUTTON_GPIO) {
                            pin if pin < 0 => println!("No setup button."),
                            pin => println!(
                                "Setup button: GPIO{pin}{}.",
                                if saved.is_some() { "" } else { " (the build's default)" }
                            ),
                        }
                        continue;
                    }
                    "off" => Some(-1),
                    "default" => None,
                    n => match n.parse::<i32>() {
                        Ok(pin) if (0..=setup::MAX_GPIO).contains(&pin) => Some(pin),
                        _ => {
                            println!("button <gpio 0-{}>|off|default", setup::MAX_GPIO);
                            continue;
                        }
                    },
                };
                match wanted {
                    Some(pin) => nvs.set_str("button", &pin.to_string())?,
                    None => {
                        let _ = nvs.remove("button");
                    }
                }
                println!("Saved. Rebooting to use it.");
                std::thread::sleep(Duration::from_millis(200));
                unsafe { sys::esp_restart() };
            }
            "release" => match NODE.get() {
                Some((rt, node)) => {
                    // On the runtime's own thread: it is the one that drives timers and sockets.
                    let node = node.clone();
                    let (tx, rx) = std::sync::mpsc::channel();
                    rt.spawn(async move {
                        let _ = tx.send(node.repeater().expect("repeater").release().await);
                    });
                    match rx
                        .recv()
                        .unwrap_or_else(|_| Err(anyhow!("runtime stopped")))
                    {
                        Ok(true) => println!("Released. A new claim link follows shortly."),
                        Ok(false) => println!("Not claimed; nothing to release."),
                        Err(e) => println!("Release failed: {e:#}"),
                    }
                }
                None => println!("The repeater is still starting."),
            },
            "telemetry" => {
                let (sub, rest) = arg.split_once(' ').unwrap_or((arg, ""));
                match sub {
                    "" => {
                        let on = nvs_get(&nvs, "telemetry").as_deref() == Some("on");
                        let url = nvs_get(&nvs, "otel_url")
                            .or(telemetry::DEFAULT_ENDPOINT.map(String::from));
                        println!(
                            "telemetry {} (collector: {})",
                            if on { "on" } else { "off" },
                            url.as_deref()
                                .unwrap_or("none in this build; set `telemetry url`")
                        );
                    }
                    "on" | "off" => {
                        nvs.set_str("telemetry", sub)?;
                        println!("Telemetry {sub}. Rebooting to apply.");
                        std::thread::sleep(Duration::from_millis(200));
                        unsafe { sys::esp_restart() };
                    }
                    "url" => {
                        let url = rest.trim();
                        if url.is_empty() {
                            let _ = nvs.remove("otel_url");
                            println!("Using the build's collector. Reboot to apply.");
                        } else if url.starts_with("https://") || url.starts_with("http://") {
                            nvs.set_str("otel_url", url)?;
                            println!("Collector set. Reboot to apply.");
                        } else {
                            println!("A collector is an http(s):// base URL, e.g. https://collector.example/otlp");
                        }
                    }
                    _ => println!("telemetry [on|off|url <url>]"),
                }
            }
            "reboot" => unsafe { sys::esp_restart() },
            other => println!("Unknown command {other:?}; type `help`."),
        }
    }
    Ok(())
}

/// How fast ring's crypto runs on this core: what every QUIC handshake and packet costs. Checks
/// every heap's integrity after each step, since this is also how a memory-unsafe primitive on
/// this target would show itself.
fn crypto_bench(which: &str) {
    use ring::{aead, agreement, digest, rand, signature};
    let check = |what: &str| {
        let ok = unsafe { sys::heap_caps_check_integrity_all(true) };
        println!(
            "bench heap after {what}: {}",
            if ok { "ok" } else { "CORRUPT" }
        );
    };
    check("start");
    let rng = rand::SystemRandom::new();
    if which.is_empty() || which == "kx" {
        let t = std::time::Instant::now();
        for _ in 0..10 {
            let k = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &rng).unwrap();
            let p = k.compute_public_key().unwrap();
            let k2 = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &rng).unwrap();
            agreement::agree_ephemeral(
                k2,
                &agreement::UnparsedPublicKey::new(&agreement::X25519, p.as_ref()),
                |_| (),
            )
            .unwrap();
        }
        println!(
            "bench x25519 keygen+agree x10 pairs: {:?} each",
            t.elapsed() / 10
        );
        check("x25519");
        let pkcs8 = signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let t = std::time::Instant::now();
        let mut sig = kp.sign(b"x");
        for _ in 0..10 {
            sig = kp.sign(b"handshake transcript hash");
        }
        println!("bench ed25519 sign: {:?}", t.elapsed() / 10);
        use signature::KeyPair;
        let pk = signature::UnparsedPublicKey::new(
            &signature::ED25519,
            kp.public_key().as_ref().to_vec(),
        );
        let t = std::time::Instant::now();
        for _ in 0..10 {
            let _ = pk.verify(b"handshake transcript hash", sig.as_ref());
        }
        println!("bench ed25519 verify: {:?}", t.elapsed() / 10);
        check("ed25519");
    }
    for (name, alg) in [
        ("chacha20poly1305", &aead::CHACHA20_POLY1305),
        ("aes128gcm", &aead::AES_128_GCM),
    ] {
        if !which.is_empty() && !name.starts_with(which) {
            continue;
        }
        for len in [1200usize, 16 * 1024] {
            let mut buf = vec![0u8; len];
            let key = aead::LessSafeKey::new(
                aead::UnboundKey::new(alg, &vec![7u8; alg.key_len()]).unwrap(),
            );
            let rounds = (256 * 1024 / len).max(1) as u32;
            let t = std::time::Instant::now();
            for i in 0..rounds {
                let mut n = [0u8; 12];
                n[..4].copy_from_slice(&i.to_be_bytes());
                let _ = key.seal_in_place_separate_tag(
                    aead::Nonce::assume_unique_for_key(n),
                    aead::Aad::empty(),
                    &mut buf,
                );
                if i < 3 {
                    check(&format!("{name} {len} seal #{i}"));
                }
            }
            let el = t.elapsed();
            println!(
                "bench {name} {len} B: {:.2} MB/s",
                (rounds as usize * len) as f64 / 1e6 / el.as_secs_f64()
            );
            check(&format!("{name} {len}"));
        }
    }
    for len in [1200usize, 16 * 1024] {
        println!(
            "bench mbedtls aes128gcm {len} B: {:.2} MB/s",
            hwcrypto::bench(len)
        );
        check(&format!("mbedtls {len}"));
    }
    if hwcrypto::self_test().is_ok() {
        println!("bench mbedtls self-test: ok");
    }
    let buf = vec![0u8; 64 * 1024];
    let t = std::time::Instant::now();
    for _ in 0..4 {
        let _ = digest::digest(&digest::SHA256, &buf);
    }
    println!(
        "bench sha256: {:.2} MB/s",
        0.25 / t.elapsed().as_secs_f64() * 1.048576
    );
    check("sha256");
}

fn status() {
    match NODE.get() {
        Some((_, node)) => {
            let repeater = node.repeater().expect("repeater");
            let (missing, tracked) = node.content_stats();
            println!(
                "id       {}\nname     {}\nclaimed  {}\ncontent  {tracked} tracked, {missing} missing",
                node.endpoint().id(),
                repeater.name().unwrap_or_else(|| "(none)".into()),
                repeater.is_claimed(),
            );
            // Which protocols hold the open connections, and how long the quietest have been.
            let quiet = StashNode::connection_quiet_times();
            let mut by_alpn: std::collections::BTreeMap<String, (usize, u64)> = Default::default();
            for (alpn, q) in &quiet {
                let e = by_alpn.entry(alpn.clone()).or_default();
                e.0 += 1;
                e.1 = e.1.max(q.as_secs());
            }
            println!("conns    {} open", quiet.len());
            for (alpn, (n, longest)) in by_alpn {
                println!("         {n:>3} {alpn} (quiet up to {longest}s)");
            }
        }
        None => println!("The repeater is still starting."),
    }
    report_heap("status");
}

// ── platform ────────────────────────────────────────────────────────────────────────────────────

/// Join the saved network, or run setup until someone gives the board one (from the phone over
/// Bluetooth, or here at the console). Returns the running setup, which outlives the join so the
/// phone can take the claim link, or `None` when the saved network answered and setup never ran.
fn connect_wifi(
    wifi: &mut BlockingWifi<EspWifi<'static>>,
    nvs: &mut EspNvs<NvsDefault>,
    lines: &std::sync::mpsc::Receiver<String>,
    board: Arc<BoardInfo>,
) -> Result<Option<setup::Setup>> {
    let saved = nvs_get(nvs, "ssid").zip(nvs_get(nvs, "pass"));
    let asked = setup::take_setup_request();
    if let (Some((ssid, pass)), false) = (&saved, asked) {
        if join(wifi, ssid, pass, 3).is_ok() {
            // Not in setup this boot: Bluetooth's reserved RAM goes back to Wi-Fi and lwIP.
            setup::release_memory();
            return Ok(None);
        }
        println!("Could not join {ssid:?}; starting setup, and trying it again every minute.");
    }

    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
    pthread_cfg(c"ble-setup", true);
    let running = setup::Setup::start(board, cmd_tx)?;
    println!(
        "Or set it up here: type the Wi-Fi network name, then its password (typing is not echoed)."
    );
    prompt("Wi-Fi network name: ");
    let mut typed_ssid: Option<String> = None;
    // The saved network is tried again every minute in case it was only down, but not while a
    // phone is connected (its own join would wait behind ours, and ours answering first left the
    // phone with a failed join on a board that was online), and not for the first 10 minutes
    // after someone asked for setup to move the board to another network.
    let mut last_retry = std::time::Instant::now();
    let mut retry_after = Duration::from_secs(if asked { 600 } else { 60 });
    loop {
        // From the phone.
        match cmd_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(setup::WifiCmd::Scan(reply)) => {
                let _ = reply.send(scan(wifi));
            }
            Ok(setup::WifiCmd::Join {
                ssid,
                password,
                reply,
            }) => {
                let result = join(wifi, &ssid, &password, 2);
                let joined = result.is_ok();
                if joined {
                    nvs.set_str("ssid", &ssid)?;
                    nvs.set_str("pass", &password)?;
                }
                let _ = reply.send(result);
                if joined {
                    return Ok(Some(running));
                }
            }
            Err(_) => {}
        }
        // From the console.
        if let Ok(line) = lines.try_recv() {
            match typed_ssid.take() {
                None => {
                    println!("{line}");
                    typed_ssid = Some(line);
                    prompt("Wi-Fi password (empty for an open network): ");
                }
                Some(ssid) => {
                    println!();
                    if join(wifi, &ssid, &line, 3).is_ok() {
                        nvs.set_str("ssid", &ssid)?;
                        nvs.set_str("pass", &line)?;
                        return Ok(Some(running));
                    }
                    prompt("Wi-Fi network name: ");
                }
            }
        }
        // The saved network, in case it was only down.
        if let Some((ssid, pass)) = &saved {
            if running.phone_connected() {
                last_retry = std::time::Instant::now();
            } else if last_retry.elapsed() > retry_after {
                last_retry = std::time::Instant::now();
                retry_after = Duration::from_secs(60);
                if join(wifi, ssid, pass, 1).is_ok() {
                    return Ok(Some(running));
                }
            }
        }
    }
}

/// Join a network; `Ok` names the address. Errors are for a person.
fn join(
    wifi: &mut BlockingWifi<EspWifi<'static>>,
    ssid: &str,
    pass: &str,
    attempts: u32,
) -> std::result::Result<String, String> {
    let config = Configuration::Client(ClientConfiguration {
        ssid: ssid
            .try_into()
            .map_err(|_| "That network name is too long".to_string())?,
        password: pass
            .try_into()
            .map_err(|_| "That password is too long".to_string())?,
        auth_method: if pass.is_empty() {
            AuthMethod::None
        } else {
            AuthMethod::WPA2Personal
        },
        ..Default::default()
    });
    let _ = wifi.disconnect();
    wifi.set_configuration(&config)
        .map_err(|e| format!("Wi-Fi: {e}"))?;
    println!("Joining {ssid:?}…");
    let mut last = String::new();
    for attempt in 1..=attempts {
        match wifi.connect().and_then(|_| wifi.wait_netif_up()) {
            Ok(()) => {
                let ip = wifi
                    .wifi()
                    .sta_netif()
                    .get_ip_info()
                    .map(|info| info.ip.to_string())
                    .unwrap_or_default();
                println!("On {ssid:?} as {ip}.");
                if let Ok(mut current) = setup::WIFI.lock() {
                    *current = Some((ssid.to_string(), ip.clone()));
                }
                return Ok(ip);
            }
            Err(e) => {
                println!("  attempt {attempt}: {e}");
                last = e.to_string();
            }
        }
    }
    let _ = wifi.disconnect();
    Err(format!(
        "Could not join {ssid:?} (check the password): {last}"
    ))
}

/// The networks in range, strongest first, one row per name.
fn scan(wifi: &mut BlockingWifi<EspWifi<'static>>) -> Vec<streetcryptid_repeater::setup::Network> {
    let found = match wifi.scan() {
        Ok(found) => found,
        Err(e) => {
            tracing::warn!(error = %e, "wifi: scan failed");
            return Vec::new();
        }
    };
    let mut best: std::collections::BTreeMap<String, streetcryptid_repeater::setup::Network> =
        std::collections::BTreeMap::new();
    for ap in found {
        let ssid = ap.ssid.to_string();
        if ssid.is_empty() {
            continue;
        }
        let row = streetcryptid_repeater::setup::Network {
            ssid: ssid.clone(),
            rssi: ap.signal_strength,
            open: matches!(ap.auth_method, Some(AuthMethod::None) | None),
        };
        match best.get(&ssid) {
            Some(old) if old.rssi >= row.rssi => {}
            _ => {
                best.insert(ssid, row);
            }
        }
    }
    let mut rows: Vec<_> = best.into_values().collect();
    rows.sort_by(|a, b| b.rssi.cmp(&a.rssi));
    rows.truncate(30);
    rows
}

fn sync_clock() -> Result<EspSntp<'static>> {
    let sntp = EspSntp::new_default()?;
    print!("Setting the clock");
    for _ in 0..120 {
        if sntp.get_sync_status() == SyncStatus::Completed {
            println!(" done.");
            return Ok(sntp);
        }
        print!(".");
        std::thread::sleep(Duration::from_millis(500));
    }
    Err(anyhow!(
        "no SNTP answer in 60 s; relay TLS and claim windows need the time"
    ))
}

fn mount_storage() -> Result<()> {
    let base = std::ffi::CString::new(MOUNT)?;
    let label = std::ffi::CString::new("storage")?;
    let mut conf: sys::esp_vfs_littlefs_conf_t = unsafe { std::mem::zeroed() };
    conf.base_path = base.as_ptr();
    conf.partition_label = label.as_ptr();
    conf.set_format_if_mount_failed(1);
    sys::esp!(unsafe { sys::esp_vfs_littlefs_register(&conf) })?;
    // LittleFS keeps the pointers; they must outlive the mount, which is the process.
    std::mem::forget(base);
    std::mem::forget(label);
    std::fs::create_dir_all(STATE_DIR).with_context(|| format!("create {STATE_DIR}"))?;
    Ok(())
}

/// The repeater's identity, in the Docker repeater's format (`secret.key`, 64 lowercase hex). It
/// IS the repeater: written once, and an unreadable one fails the start rather than being replaced.
fn load_secret_key(dir: &Path) -> Result<SecretKey> {
    let path = dir.join("secret.key");
    match std::fs::read_to_string(&path) {
        Ok(hex) => {
            let hex = hex.trim();
            let mut bytes = [0u8; 32];
            if hex.len() != 64 {
                return Err(anyhow!("{} is not 64 hex chars", path.display()));
            }
            for (i, b) in bytes.iter_mut().enumerate() {
                *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
                    .map_err(|_| anyhow!("{} is not hex", path.display()))?;
            }
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let secret = SecretKey::generate();
            let hex: String = secret
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            std::fs::write(&path, hex).with_context(|| format!("write {}", path.display()))?;
            println!("Generated a new repeater identity.");
            Ok(secret)
        }
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

/// Reset the board, as holding its setup button does: forget its owner (the roster), everyone it
/// carried, its name and its Wi-Fi network, then reboot into setup. It keeps its identity
/// (`secret.key`), and that is how the reset reaches the owner: the next time their phone dials
/// this machine it answers as belonging to nobody, and the phone takes it off the roster, which
/// tells their friends and the roster's other machines (the app's `repeater::forget_reset`).
///
/// The roster goes from disk, not through the running node, so a node that is wedged or still
/// starting cannot stop a reset; the node releases every namespace it carried at its next start,
/// as an unclaimed repeater does.
///
/// The forgetting runs on a thread of its own with an internal-RAM stack: writing flash turns the
/// cache off, and with it PSRAM, so a caller on a PSRAM stack (the button's thread) would trip
/// `esp_task_stack_is_sane_cache_disabled` and crash with nothing forgotten.
fn factory_reset() -> ! {
    pthread_cfg(c"reset", false);
    let forgot = std::thread::Builder::new()
        .name("reset".into())
        .stack_size(8 * 1024)
        .spawn(forget_everything)
        .map(|t| t.join().is_ok())
        .unwrap_or(false);
    if !forgot {
        println!("Reset: could not run; restarting into setup without it.");
    }
    setup::reboot_into_setup()
}

/// [`factory_reset`]'s flash writes.
fn forget_everything() {
    match trail_stash::repeater::Repeater::release_offline(Path::new(STATE_DIR)) {
        Ok(true) => println!("Reset: forgot the owner."),
        Ok(false) => {}
        Err(e) => println!("Reset: could not forget the owner ({e:#})."),
    }
    match NVS_PART
        .get()
        .and_then(|part| EspNvs::new(part.clone(), NVS_NAMESPACE, true).ok())
    {
        Some(nvs) => {
            for key in ["ssid", "pass", "name"] {
                let _ = nvs.remove(key);
            }
            println!("Reset: forgot the name and the Wi-Fi network.");
        }
        None => println!("Reset: could not open settings to forget the network."),
    }
}

fn nvs_get(nvs: &EspNvs<NvsDefault>, key: &str) -> Option<String> {
    let mut buf = [0u8; 128];
    nvs.get_str(key, &mut buf)
        .ok()
        .flatten()
        .map(str::to_string)
}

/// Whether the node may take on another connection: enough PSRAM, in a big enough piece.
fn admit(at: ConnAdmission, live: usize) -> bool {
    let caps = sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT;
    let (free, block) = unsafe {
        (
            sys::heap_caps_get_free_size(caps),
            sys::heap_caps_get_largest_free_block(caps),
        )
    };
    let floor = if at == ConnAdmission::Incoming {
        ADMIT_MIN_FREE_INCOMING
    } else {
        ADMIT_MIN_FREE
    };
    let ok = live < MAX_CONNECTIONS
        && free >= floor
        && block >= ADMIT_MIN_BLOCK
        && (at != ConnAdmission::Incoming || take_handshake_token());
    if !ok {
        REFUSED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    ok
}

/// Whether the node should close a quiet connection to make room: see [`REAP_BELOW_FREE`].
fn short_of_room(live: usize) -> bool {
    let free =
        unsafe { sys::heap_caps_get_free_size(sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT) };
    live > 0 && (free < REAP_BELOW_FREE || live > REAP_ABOVE)
}

/// The handshake token bucket (`HANDSHAKES_PER_SEC`, `HANDSHAKE_BURST`).
fn take_handshake_token() -> bool {
    static BUCKET: std::sync::Mutex<Option<(f32, std::time::Instant)>> =
        std::sync::Mutex::new(None);
    let mut b = BUCKET.lock().unwrap();
    let now = std::time::Instant::now();
    let (tokens, at) = b.get_or_insert((HANDSHAKE_BURST, now));
    *tokens =
        (*tokens + now.duration_since(*at).as_secs_f32() * HANDSHAKES_PER_SEC).min(HANDSHAKE_BURST);
    *at = now;
    if *tokens >= 1.0 {
        *tokens -= 1.0;
        true
    } else {
        false
    }
}

/// A sampling profile of core 1: five times a second, a cross-core interrupt makes it print the
/// backtrace of whatever it is running (`esp_backtrace_print`, the task watchdog's own path), for
/// `secs` seconds. The console runs at 921600 baud meanwhile so a sample costs core 1 ~25 ms,
/// not 200; "prof: start"/"prof: end" bracket it, and the host symbolizes the addresses.
fn profile(secs: u64) {
    extern "C" {
        fn esp_crosscore_int_send_print_backtrace(core_id: i32);
    }
    println!("prof: {secs} s at 921600 baud");
    std::thread::sleep(Duration::from_millis(100));
    // A USB console (the dongle) has no baud rate, and is fast already.
    #[cfg(not(feature = "t-dongle-s3-plus"))]
    unsafe {
        sys::uart_set_baudrate(0, 921_600)
    };
    std::thread::sleep(Duration::from_millis(500));
    println!("prof: start");
    let end = std::time::Instant::now() + Duration::from_secs(secs);
    while std::time::Instant::now() < end {
        unsafe { esp_crosscore_int_send_print_backtrace(1) };
        std::thread::sleep(Duration::from_millis(200));
    }
    println!("prof: end");
    std::thread::sleep(Duration::from_millis(200));
    #[cfg(not(feature = "t-dongle-s3-plus"))]
    unsafe {
        sys::uart_set_baudrate(0, 115_200)
    };
}

/// CPU share of every FreeRTOS task since the last call, busiest first, as "name pct%" pairs.
fn task_cpu() -> String {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static LAST: Mutex<Option<(HashMap<usize, (String, u32)>, u32)>> = Mutex::new(None);
    let n = unsafe { sys::uxTaskGetNumberOfTasks() } as usize + 4;
    let mut tasks: Vec<sys::TaskStatus_t> = vec![unsafe { std::mem::zeroed() }; n];
    let mut total: u32 = 0;
    let got =
        unsafe { sys::uxTaskGetSystemState(tasks.as_mut_ptr(), n as u32, &mut total) } as usize;
    let now: HashMap<usize, (String, u32)> = tasks[..got]
        .iter()
        .map(|t| {
            let name = unsafe { std::ffi::CStr::from_ptr(t.pcTaskName) }
                .to_string_lossy()
                .into_owned();
            (t.xHandle as usize, (name, t.ulRunTimeCounter))
        })
        .collect();
    let mut last = LAST.lock().unwrap();
    let (prev, prev_total) = last.take().unwrap_or_default();
    // Two cores: the run-time counter advances on both, so 200% is everything.
    let span = total.wrapping_sub(prev_total).max(1) as u64;
    let mut shares: Vec<(String, u64)> = now
        .iter()
        .map(|(h, (name, v))| {
            let before = prev.get(h).map_or(0, |p| p.1);
            (name.clone(), v.wrapping_sub(before) as u64 * 100 / span)
        })
        .filter(|(_, pct)| *pct > 0)
        .collect();
    shares.sort_by(|a, b| b.1.cmp(&a.1));
    *last = Some((now, total));
    shares
        .iter()
        .take(8)
        .map(|(k, p)| format!("{k} {p}%"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// One console line of heap, for the 10-second curve.
fn heap_line() {
    let (internal, psram, psram_min) = unsafe {
        (
            sys::heap_caps_get_free_size(sys::MALLOC_CAP_INTERNAL),
            sys::heap_caps_get_free_size(sys::MALLOC_CAP_SPIRAM),
            sys::heap_caps_get_minimum_free_size(sys::MALLOC_CAP_SPIRAM),
        )
    };
    let up = unsafe { sys::esp_timer_get_time() } / 1_000_000;
    println!(
        "[{up}s] internal {} KiB, psram {} KiB (min {}), {} mutexes, lag {} ms, {} conns, {} refused, tls {}+{} cached",
        internal / 1024,
        psram / 1024,
        psram_min / 1024,
        psram_sync::stats().0,
        MAX_LAG_MS.swap(0, std::sync::atomic::Ordering::Relaxed),
        StashNode::live_connections(),
        REFUSED.load(std::sync::atomic::Ordering::Relaxed),
        tls_cache::MISSES.load(std::sync::atomic::Ordering::Relaxed),
        tls_cache::HITS.load(std::sync::atomic::Ordering::Relaxed),
    );
    println!("[{up}s] cpu: {}", task_cpu());
}

/// Logs memory and this thread's stack headroom, and returns them as OTLP attributes.
fn report_heap(when: &str) -> Vec<serde_json::Value> {
    let (internal, internal_min, internal_block, psram, psram_min) = unsafe {
        (
            sys::heap_caps_get_free_size(sys::MALLOC_CAP_INTERNAL),
            sys::heap_caps_get_minimum_free_size(sys::MALLOC_CAP_INTERNAL),
            sys::heap_caps_get_largest_free_block(sys::MALLOC_CAP_INTERNAL),
            sys::heap_caps_get_free_size(sys::MALLOC_CAP_SPIRAM),
            sys::heap_caps_get_minimum_free_size(sys::MALLOC_CAP_SPIRAM),
        )
    };
    // Bytes of THIS thread's stack never touched; meaningful when called from the runtime thread.
    let stack_left = unsafe { sys::uxTaskGetStackHighWaterMark(std::ptr::null_mut()) } as usize;
    let (mutexes, mutex_fallbacks) = psram_sync::stats();
    tracing::info!(
        "heap ({when}): internal {} KiB free (min {}, largest {}), psram {} KiB free (min {}), \
         stack {} KiB never used, {mutexes} mutexes in psram ({mutex_fallbacks} fell back)",
        internal / 1024,
        internal_min / 1024,
        internal_block / 1024,
        psram / 1024,
        psram_min / 1024,
        stack_left / 1024,
    );
    vec![
        telemetry::kv("heap.internal_free", internal),
        telemetry::kv("heap.internal_min", internal_min),
        telemetry::kv("heap.internal_largest", internal_block),
        telemetry::kv("heap.psram_free", psram),
        telemetry::kv("heap.psram_min", psram_min),
        telemetry::kv("stack.unused", stack_left),
        telemetry::kv("sync.psram_mutexes", mutexes),
        telemetry::kv("sync.mutex_fallbacks", mutex_fallbacks),
        telemetry::kv("conn.live", StashNode::live_connections()),
        telemetry::kv(
            "conn.refused",
            REFUSED.load(std::sync::atomic::Ordering::Relaxed),
        ),
    ]
}

fn init_tracing() {
    use tracing_subscriber::filter::{LevelFilter, Targets};
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;
    // iroh at info narrates every path probe; the repeater's own decisions are what matter here.
    let filter = Targets::new()
        .with_default(LevelFilter::WARN)
        .with_target("trail_stash", LevelFilter::INFO)
        .with_target("streetcryptid_repeater_esp32", LevelFilter::INFO);
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_ansi(false))
        .with(telemetry::OtlpLogLayer)
        .with(filter)
        .init();
}
