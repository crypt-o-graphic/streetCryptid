//! The streetCryptid repeater on an ESP32-S3.
//!
//! The same node the Docker repeater runs (`trail_stash::node::StashNode`, `node` feature), as a
//! [`Storage::MemoryRepeater`]: the replica and the ciphertext live in PSRAM, and only what makes it
//! the same repeater — `secret.key`, `roster.bin`, `namespaces.json` — lives on the LittleFS
//! partition. A reboot refills from the next phone that syncs, exactly as REPEATERS.md §5.1 says a
//! memory repeater does.
//!
//! The console is the serial port. It asks for Wi-Fi on first boot, prints the claim link (and a QR
//! code) while the repeater is unclaimed, and takes `help`, `status`, `name`, `wifi`, `release` and
//! `reboot`. The claim link is printed and never logged, for the reason the Docker binary gives.
//!
//! ## Why the runtime is shaped like this
//! - **One current-thread tokio runtime, on a thread with an internal-RAM stack.** ESP-IDF asserts
//!   when a task whose stack is in PSRAM writes flash, and the grant book and roster are saved from
//!   inside async calls. The phone already runs iroh on a current-thread runtime.
//! - **eventfd is registered before tokio starts**: mio's waker on ESP-IDF is an eventfd.
//! - **SNTP before the node**: relay TLS checks certificate validity, and claim windows are wall
//!   clock.

use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use esp_idf_svc::eventloop::EspSystemEventLoop;
use esp_idf_svc::hal::peripherals::Peripherals;
use esp_idf_svc::nvs::{EspDefaultNvsPartition, EspNvs, NvsDefault};
use esp_idf_svc::sntp::{EspSntp, SyncStatus};
use esp_idf_svc::sys;
use esp_idf_svc::wifi::{AuthMethod, BlockingWifi, ClientConfiguration, Configuration, EspWifi};
use iroh::SecretKey;
use trail_stash::node::{default_delivery, default_waker, StashNode, Storage};

mod telemetry;

/// What the runtime thread waits for: identity, name, and the collector if telemetry is on.
type StartArgs = (SecretKey, Option<String>, Option<String>);

const MOUNT: &str = "/data";
const STATE_DIR: &str = "/data/repeater";
const NVS_NAMESPACE: &str = "sc";
/// The runtime thread's stack. Internal RAM (see the module docs); iroh's handshake futures are
/// deep, and every one of them is polled on this thread. The top-level future is boxed (`main`):
/// held inline by `block_on` it took 87 KiB of stack before the node was even up. Even boxed, a
/// 64 KiB stack overran once the network tasks started, into lwIP's and newlib's locks. `status` and the heap report say how much is left.
const RUNTIME_STACK: usize = 128 * 1024;
const HEAP_REPORT_EVERY: Duration = Duration::from_secs(60);

/// The running node and the runtime it lives on, for the console.
static NODE: OnceLock<(tokio::runtime::Handle, Arc<StashNode>)> = OnceLock::new();

fn main() {
    sys::link_patches();
    // A repeater nobody is watching must come back by itself: any startup failure (no Wi-Fi
    // answer, no SNTP, an unreadable partition) reboots rather than leaving the board idle.
    if let Err(e) = start() {
        println!("Startup failed: {e:#}. Rebooting in 10 s.");
        std::thread::sleep(Duration::from_secs(10));
        unsafe { sys::esp_restart() };
    }
}

fn start() -> Result<()> {
    spawn_heap_watch();
    esp_idf_svc::log::EspLogger::initialize_default();
    init_tracing();
    // First, while internal RAM is still one region: by the time Wi-Fi is up its largest free
    // block is ~127 KiB, too small for RUNTIME_STACK. The thread waits for its identity.
    let (start_tx, start_rx) = std::sync::mpsc::channel::<StartArgs>();
    spawn_runtime(start_rx)?;

    // mio's waker is an eventfd; without it the first tokio poll fails.
    // Mounted for the life of the process.
    std::mem::forget(esp_idf_svc::io::vfs::MountedEventfs::mount(5).context("register eventfd")?);
    console_init();
    mount_storage().context("mount storage")?;

    println!(
        "\n=== streetCryptid repeater (ESP32-S3), v{} ===\n",
        env!("CARGO_PKG_VERSION")
    );

    let peripherals = Peripherals::take()?;
    let sysloop = EspSystemEventLoop::take()?;
    let nvs_part = EspDefaultNvsPartition::take()?;
    let mut nvs = EspNvs::new(nvs_part.clone(), NVS_NAMESPACE, true)?;

    let mut wifi = BlockingWifi::wrap(
        EspWifi::new(peripherals.modem, sysloop.clone(), Some(nvs_part))?,
        sysloop,
    )?;
    connect_wifi(&mut wifi, &mut nvs)?;
    // Latency over power: a repeater is plugged in, and modem sleep delays every inbound packet.
    unsafe { sys::esp_wifi_set_ps(sys::wifi_ps_type_t_WIFI_PS_NONE) };

    let _sntp = sync_clock()?;

    let secret = load_secret_key(Path::new(STATE_DIR))?;
    let name = nvs_get(&nvs, "name");
    // Off unless someone at this console turned it on (`telemetry on`): diagnostics consent, as
    // on the desktop repeaters.
    let collector = (nvs_get(&nvs, "telemetry").as_deref() == Some("on"))
        .then(|| nvs_get(&nvs, "otel_url").or(telemetry::DEFAULT_ENDPOINT.map(String::from)))
        .flatten();

    start_tx
        .send((secret, name, collector))
        .map_err(|_| anyhow!("the runtime thread is gone"))?;

    // The Wi-Fi watchdog: reconnect after a drop, and tell iroh its paths changed.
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

    console_loop(nvs)
}

/// The thread the node lives on, with an internal-RAM stack (see RUNTIME_STACK). Spawned before
/// anything else allocates, then handed its identity once Wi-Fi and the clock are ready.
fn spawn_runtime(start_rx: std::sync::mpsc::Receiver<StartArgs>) -> Result<()> {
    std::thread::Builder::new()
        .name("repeater".into())
        .stack_size(RUNTIME_STACK)
        .spawn(move || {
            let Ok((secret, name, collector)) = start_rx.recv() else {
                return;
            };
            // Threads created FROM this one get PSRAM stacks: there is no 32 KiB internal block
            // left once the endpoint is bound. They are iroh-docs' sync actor (in-memory redb)
            // and tokio's blocking pool, and neither writes flash, which is what forbids a PSRAM
            // stack; this thread, which saves the book and roster, keeps its internal one.
            //
            // Their SIZE is CONFIG_PTHREAD_TASK_STACK_SIZE_DEFAULT (sdkconfig.defaults), not
            // `stack_size` here: std passes a pthread attr, and the attr's default wins. Not
            // RUST_MIN_STACK either: `set_var` with other threads running can free environment
            // strings under a reader.
            unsafe {
                let mut cfg = sys::esp_pthread_get_default_config();
                cfg.stack_alloc_caps = sys::MALLOC_CAP_SPIRAM | sys::MALLOC_CAP_8BIT;
                cfg.inherit_cfg = true;
                sys::esp_pthread_set_cfg(&cfg);
            }
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            // Boxed: its state lives in PSRAM, not on this internal-RAM stack (RUNTIME_STACK).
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

    tokio::spawn(node.clone().run_prune_loop(config.prune_interval_min));
    tokio::spawn(trail_stash::repeater::run_sibling_loop(
        node.clone(),
        Vec::new(),
        Duration::from_secs(config.peer_sync_interval_min * 60),
    ));
    tokio::spawn(print_claim_links(node.clone()));

    // Spawned from this thread, so its stack is PSRAM (it never writes flash).
    if let Some(endpoint) = collector {
        telemetry::start(endpoint, trail_stash::telemetry::instance_id(&node.endpoint().id()));
        let up_ms = (unsafe { sys::esp_timer_get_time() } / 1000) as i64;
        telemetry::span(
            "repeater.boot",
            boot_started,
            vec![
                // How the LAST run ended: `panic` / `*_wdt` / `brownout` is a crash.
                telemetry::kv("reset.reason", telemetry::reset_reason()),
                telemetry::kv("boot.node_up_ms", up_ms),
                telemetry::kv("repeater.claimed", repeater.is_claimed()),
            ],
        );
        println!("Telemetry on: logs and a health span a minute go to the collector.");
    }

    loop {
        let window = std::time::SystemTime::now();
        tokio::time::sleep(HEAP_REPORT_EVERY).await;
        let (missing, tracked) = node.content_stats();
        let mut attrs = report_heap(&format!("content {tracked} tracked, {missing} missing"));
        if telemetry::enabled() {
            attrs.extend([
                telemetry::kv("content.tracked", tracked),
                telemetry::kv("content.missing", missing),
                telemetry::kv("repeater.claimed", repeater.is_claimed()),
                telemetry::kv("uptime_s", (unsafe { sys::esp_timer_get_time() } / 1_000_000) as i64),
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

/// Blocking, line-buffered stdin on the console UART (the USB serial port).
fn console_init() {
    unsafe {
        sys::uart_driver_install(0, 1024, 0, 0, std::ptr::null_mut(), 0);
        sys::esp_vfs_dev_uart_use_driver(0);
    }
}

fn read_line(prompt: &str) -> String {
    use std::io::Write;
    print!("{prompt}");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    let _ = std::io::stdin().lock().read_line(&mut line);
    line.trim_end_matches(['\r', '\n']).to_string()
}

fn console_loop(nvs: EspNvs<NvsDefault>) -> Result<()> {
    let stdin = std::io::stdin();
    println!("Console ready; type `help`.");
    for line in stdin.lock().lines() {
        let line = line.unwrap_or_default();
        let line = line.trim();
        let (cmd, arg) = line.split_once(' ').unwrap_or((line, ""));
        match cmd {
            "" => {}
            "help" => println!(
                "status         identity, claim and memory\n\
                 name <name>    the name friends' apps show (40 characters at most)\n\
                 name           clear the name\n\
                 wifi           forget the Wi-Fi network and ask again (reboots)\n\
                 release        forget the owner and everyone carried; prints a new claim link\n\
                 telemetry      whether logs and health go to the collector, and where\n\
                 telemetry on   send them (reboots); `telemetry off` stops (reboots)\n\
                 telemetry url <https://…>  use another collector (empty: the build's)\n\
                 reboot         restart"
            ),
            "status" => status(),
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
            "release" => match NODE.get() {
                Some((rt, node)) => {
                    // On the runtime's own thread: it is the one that drives timers and sockets.
                    let node = node.clone();
                    let (tx, rx) = std::sync::mpsc::channel();
                    rt.spawn(async move {
                        let _ = tx.send(node.repeater().expect("repeater").release().await);
                    });
                    match rx.recv().unwrap_or_else(|_| Err(anyhow!("runtime stopped"))) {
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
                            url.as_deref().unwrap_or("none in this build; set `telemetry url`")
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
        }
        None => println!("The repeater is still starting."),
    }
    report_heap("status");
}

// ── platform ────────────────────────────────────────────────────────────────────────────────────

fn connect_wifi(wifi: &mut BlockingWifi<EspWifi<'static>>, nvs: &mut EspNvs<NvsDefault>) -> Result<()> {
    loop {
        let (ssid, pass) = match (nvs_get(nvs, "ssid"), nvs_get(nvs, "pass")) {
            (Some(ssid), Some(pass)) => (ssid, pass),
            _ => {
                println!("No Wi-Fi network saved. (Typing is not echoed.)");
                let ssid = read_line("Wi-Fi network name: ");
                println!("{ssid}");
                let pass = read_line("Wi-Fi password (empty for an open network): ");
                println!();
                (ssid, pass)
            }
        };
        let config = Configuration::Client(ClientConfiguration {
            ssid: ssid.as_str().try_into().map_err(|_| anyhow!("network name too long"))?,
            password: pass.as_str().try_into().map_err(|_| anyhow!("password too long"))?,
            auth_method: if pass.is_empty() { AuthMethod::None } else { AuthMethod::WPA2Personal },
            ..Default::default()
        });
        wifi.set_configuration(&config)?;
        if !wifi.is_started()? {
            wifi.start()?;
        }
        println!("Joining {ssid:?}…");
        let mut joined = false;
        for attempt in 1..=3 {
            match wifi.connect().and_then(|_| wifi.wait_netif_up()) {
                Ok(()) => {
                    joined = true;
                    break;
                }
                Err(e) => println!("  attempt {attempt}: {e}"),
            }
        }
        if joined {
            let ip = wifi.wifi().sta_netif().get_ip_info()?;
            println!("On {ssid:?} as {}.", ip.ip);
            nvs.set_str("ssid", &ssid)?;
            nvs.set_str("pass", &pass)?;
            return Ok(());
        }
        println!("Could not join {ssid:?}.");
        let _ = nvs.remove("ssid");
        let _ = nvs.remove("pass");
        let _ = wifi.disconnect();
    }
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
    Err(anyhow!("no SNTP answer in 60 s; relay TLS and claim windows need the time"))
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
            let hex: String = secret.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
            std::fs::write(&path, hex).with_context(|| format!("write {}", path.display()))?;
            println!("Generated a new repeater identity.");
            Ok(secret)
        }
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

fn nvs_get(nvs: &EspNvs<NvsDefault>, key: &str) -> Option<String> {
    let mut buf = [0u8; 128];
    nvs.get_str(key, &mut buf).ok().flatten().map(str::to_string)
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
    tracing::info!(
        "heap ({when}): internal {} KiB free (min {}, largest {}), psram {} KiB free (min {}), \
         stack {} KiB never used",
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
    ]
}

/// Checks every heap's integrity (heap poisoning's canaries) every 50 ms and reports the first
/// failure with how long after boot it was, so a wild write is caught near the moment it happens
/// instead of when a FreeRTOS object it destroyed is next used.
fn spawn_heap_watch() {
    let _ = std::thread::Builder::new()
        .name("heap-watch".into())
        .stack_size(8192)
        .spawn(|| loop {
            std::thread::sleep(Duration::from_millis(50));
            if !unsafe { sys::heap_caps_check_integrity_all(true) } {
                let ms = unsafe { sys::esp_timer_get_time() } / 1000;
                println!("HEAP CORRUPTION detected at {ms} ms after boot (details above)");
                std::thread::sleep(Duration::from_secs(3600));
            }
        });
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
