//! Updating itself from GitHub: a released board checks the latest ESP32 release about once a
//! day and installs a newer one into its other app slot, then reboots into it.
//!
//! - **What it trusts.** The release's `manifest.json` names the version, size and SHA-256 of the
//!   image, signed with the release key (ed25519; the private half is a repository secret, used
//!   only by `release-repeater-esp32.yml`). The board checks that signature against
//!   [`PUBLIC_KEY`] before downloading, and the image against the signed hash before it switches
//!   slots. HTTPS alone would make GitHub, and anyone holding a token that can publish a release,
//!   able to run code on every board; the key keeps that to the release job. It does not lock an
//!   owner out: anything can still be flashed over USB, and `update off` stops this for good.
//!   A fork sets `SC_UPDATE_MANIFEST_URL` and `SC_UPDATE_PUBLIC_KEY` at build time.
//! - **Rollback.** The bootloader is built with `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`: a new
//!   image boots on trial, and is marked good only once its repeater is up. A reboot before that
//!   (a crash, a startup that fails) brings the old image back, and the old image remembers the
//!   version that failed (`upd_bad`) and does not install it again.
//! - **When.** A first look 20-30 minutes after boot (setup, if any, is over by then), then every
//!   22-26 hours, staggered so a release does not restart every board at once. `update now` on
//!   the console looks at once. Builds without `SC_FIRMWARE_VERSION` (a developer's) are off
//!   until `update on`, so the next release does not replace what is being worked on.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use esp_idf_svc::http::client::{Configuration as HttpConfig, EspHttpConnection};
use esp_idf_svc::http::Method;
use esp_idf_svc::nvs::{EspDefaultNvsPartition, EspNvs};
use esp_idf_svc::ota::EspOta;
use esp_idf_svc::sys;
use serde::Deserialize;

/// The version this image is: the release's, or the crate's as a pre-release for a developer
/// build, so that release counts as newer than it.
pub const VERSION: &str = match option_env!("SC_FIRMWARE_VERSION") {
    Some(v) => v,
    None => concat!(env!("CARGO_PKG_VERSION"), "-dev"),
};
/// Whether this is a released build, which updates itself unless told not to.
const RELEASED: bool = option_env!("SC_FIRMWARE_VERSION").is_some();

/// The board this image is built for. Every board has its own image and manifest, and the
/// signature covers the board, so an image for one can never be installed on another.
pub const BOARD: &str = crate::board::BOARD;

/// Where this board's latest release manifest is: on the `esp32-latest` release, which the
/// release workflow points at each new `esp32-v*` one. `manifest-<BOARD>.json`.
const MANIFEST_URL: &str = match option_env!("SC_UPDATE_MANIFEST_URL") {
    Some(url) => url,
    None if cfg!(feature = "t-dongle-s3-plus") => "https://github.com/crypt-o-graphic/streetCryptid/releases/download/esp32-latest/manifest-t-dongle-s3-plus.json",
    None => "https://github.com/crypt-o-graphic/streetCryptid/releases/download/esp32-latest/manifest-reterminal-e1002.json",
};
/// The release key's public half, hex (`openssl pkey -pubout -outform DER | tail -c 32`).
const PUBLIC_KEY: &str = match option_env!("SC_UPDATE_PUBLIC_KEY") {
    Some(key) => key,
    None => "b1fee873b2db35db46be9d789121d1612b490819f6d1c5cff4f785f29aff4a86",
};
/// What the signature covers, before the manifest's own fields; bumping it retires every
/// signature made for the old format.
const SIGNED_PREFIX: &str = "streetcryptid-esp32-firmware v1";

const FIRST_CHECK: Duration = Duration::from_secs(20 * 60);
const CHECK_EVERY: Duration = Duration::from_secs(22 * 3600);
/// Up to this much more, at random, on every wait.
const JITTER_SECS: u32 = 4 * 3600;
const NVS_NAMESPACE: &str = "streetcryptid";

/// `update now` on the console.
static CHECK_NOW: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Deserialize)]
struct Manifest {
    version: String,
    url: String,
    size: usize,
    sha256: String,
    signature: String,
}

impl Manifest {
    /// The bytes the release key signed.
    /// The board is this image's own, not the manifest's: a manifest signed for another board
    /// does not verify here.
    fn signed(&self) -> String {
        format!(
            "{SIGNED_PREFIX}\nboard={BOARD}\nversion={}\nsize={}\nsha256={}\n",
            self.version, self.size, self.sha256
        )
    }
}

/// Whether the board updates itself: `update on|off` on the console, else the build's default.
pub fn enabled(nvs: &EspNvs<esp_idf_svc::nvs::NvsDefault>) -> bool {
    let mut buf = [0u8; 8];
    match nvs.get_str("update", &mut buf).ok().flatten() {
        Some("on") => true,
        Some("off") => false,
        _ => RELEASED,
    }
}

/// Ask the updater to look now.
pub fn check_now() {
    CHECK_NOW.store(true, Ordering::Relaxed);
}

/// Settle the last update attempt, and start the updater. From the main task, after Wi-Fi: it
/// reads NVS. `ready` says the repeater is up, which is what marks a new image good.
pub fn start(
    part: EspDefaultNvsPartition,
    ready: impl Fn() -> bool + Send + 'static,
) -> Result<()> {
    let nvs = EspNvs::new(part.clone(), NVS_NAMESPACE, true)?;
    let mut buf = [0u8; 32];
    if let Some(tried) = nvs
        .get_str("upd_try", &mut buf)
        .ok()
        .flatten()
        .map(String::from)
    {
        if tried != VERSION {
            // The image we installed did not last until its repeater came up: the bootloader
            // brought this one back.
            println!("Update to {tried} failed and was rolled back; not trying it again.");
            nvs.set_str("upd_bad", &tried)?;
            let _ = nvs.remove("upd_try");
        }
    }
    let on = enabled(&nvs);
    println!(
        "Firmware {VERSION}; updates from GitHub {} (`update` on the console).",
        if on { "on" } else { "off" }
    );
    drop(nvs);

    // Internal stack: it writes NVS and marks the OTA slot, both flash.
    crate::pthread_cfg(c"update", false);
    std::thread::Builder::new()
        .name("update".into())
        .stack_size(6 * 1024)
        .spawn(move || run(part, ready))?;
    Ok(())
}

fn run(part: EspDefaultNvsPartition, ready: impl Fn() -> bool) {
    // Prove this image good, or leave it on trial for the bootloader to undo.
    let booted = Instant::now();
    while !ready() {
        std::thread::sleep(Duration::from_secs(5));
    }
    if let Ok(mut ota) = EspOta::new() {
        if let Err(e) = ota.mark_running_slot_valid() {
            tracing::warn!(error = %e, "update: could not mark this image good");
        }
    }
    if let Ok(nvs) = EspNvs::new(part.clone(), NVS_NAMESPACE, true) {
        let mut buf = [0u8; 32];
        if nvs.get_str("upd_try", &mut buf).ok().flatten() == Some(VERSION) {
            let _ = nvs.remove("upd_try");
            println!("Updated to {VERSION}.");
        }
    }

    let mut next = booted + FIRST_CHECK + jitter();
    loop {
        std::thread::sleep(Duration::from_secs(10));
        let asked = CHECK_NOW.swap(false, Ordering::Relaxed);
        if !asked && Instant::now() < next {
            continue;
        }
        next = Instant::now() + CHECK_EVERY + jitter();
        let on = EspNvs::new(part.clone(), NVS_NAMESPACE, false)
            .map(|nvs| enabled(&nvs))
            .unwrap_or(false);
        if !on && !asked {
            continue;
        }
        // Its own thread with a larger internal stack (TLS, flash writes), gone afterwards.
        crate::pthread_cfg(c"update-fetch", false);
        let part = part.clone();
        let outcome = std::thread::Builder::new()
            .name("update-fetch".into())
            .stack_size(16 * 1024)
            .spawn(move || check(&part))
            .map_err(anyhow::Error::from)
            .and_then(|h| {
                h.join()
                    .map_err(|_| anyhow!("the update thread panicked"))?
            });
        match outcome {
            Ok(Some(version)) => {
                println!("Installed firmware {version}; rebooting into it.");
                tracing::info!(from = VERSION, to = %version, "update: installed, rebooting");
                crate::display::restarting(false, Duration::from_secs(1));
                std::thread::sleep(Duration::from_secs(2));
                unsafe { sys::esp_restart() };
            }
            Ok(None) => {
                if asked {
                    println!("Firmware {VERSION} is the latest.");
                }
            }
            Err(e) => {
                println!("Update check failed: {e:#}");
                tracing::warn!(error = %format!("{e:#}"), "update: check failed");
            }
        }
    }
}

fn jitter() -> Duration {
    Duration::from_secs((unsafe { sys::esp_random() } % JITTER_SECS) as u64)
}

/// Look at the latest release; install it if it is newer. `Some` names what was installed.
fn check(part: &EspDefaultNvsPartition) -> Result<Option<String>> {
    let body = get(MANIFEST_URL, 8 * 1024).context("manifest")?;
    let manifest: Manifest = serde_json::from_slice(&body).context("manifest")?;
    verify(&manifest)?;
    if !newer(&manifest.version, VERSION) {
        return Ok(None);
    }
    let nvs = EspNvs::new(part.clone(), NVS_NAMESPACE, true)?;
    let mut buf = [0u8; 32];
    if nvs.get_str("upd_bad", &mut buf).ok().flatten() == Some(manifest.version.as_str()) {
        tracing::info!(version = %manifest.version, "update: skipping a version that failed here");
        return Ok(None);
    }
    println!("Firmware {} is out; downloading it.", manifest.version);
    install(&manifest)?;
    nvs.set_str("upd_try", &manifest.version)?;
    Ok(Some(manifest.version))
}

/// The manifest is the release key's.
fn verify(manifest: &Manifest) -> Result<()> {
    let key = hex(PUBLIC_KEY)
        .filter(|k| k.len() == 32)
        .context("the public key")?;
    let sig = hex(&manifest.signature)
        .filter(|s| s.len() == 64)
        .context("the signature")?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
        .verify(manifest.signed().as_bytes(), &sig)
        .map_err(|_| anyhow!("the manifest is not signed by the release key"))?;
    if hex(&manifest.sha256).is_none_or(|h| h.len() != 32) {
        bail!("the manifest's hash is malformed");
    }
    Ok(())
}

/// Stream the image into the other slot, check it against the signed hash and size, and make it
/// the one the bootloader starts next. Nothing switches unless every byte matched.
fn install(manifest: &Manifest) -> Result<()> {
    crate::display::updating(Some(manifest.version.clone()));
    let result = download(manifest);
    if result.is_err() {
        crate::display::updating(None);
    }
    result
}

fn download(manifest: &Manifest) -> Result<()> {
    let mut conn = connect()?;
    conn.initiate_request(Method::Get, &manifest.url, &[])?;
    conn.initiate_response()?;
    let status = conn.status();
    if status != 200 {
        bail!("the image: HTTP {status}");
    }
    let mut ota = EspOta::new()?;
    // Sequential: erase each sector as it is reached, not the whole slot first (seconds with the
    // flash cache off).
    let mut update =
        ota.initiate_update_with_known_size(sys::OTA_WITH_SEQUENTIAL_WRITES as usize)?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 4096];
    let mut total = 0usize;
    let result = (|| -> Result<()> {
        loop {
            let n = conn.read(&mut buf)?;
            if n == 0 {
                break;
            }
            total += n;
            if total > manifest.size {
                bail!("the image is larger than the manifest says");
            }
            hash.update(&buf[..n]);
            update.write(&buf[..n])?;
        }
        if total != manifest.size {
            bail!("the image ended at {total} of {} bytes", manifest.size);
        }
        if hash.finish().as_ref() != hex(&manifest.sha256).unwrap_or_default().as_slice() {
            bail!("the image does not match the signed hash");
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            update.complete()?;
            Ok(())
        }
        Err(e) => {
            let _ = update.abort();
            Err(e)
        }
    }
}

fn connect() -> Result<EspHttpConnection> {
    Ok(EspHttpConnection::new(&HttpConfig {
        timeout: Some(Duration::from_secs(30)),
        crt_bundle_attach: Some(sys::esp_crt_bundle_attach),
        // GitHub answers a release download with a redirect to a signed URL of ~1 KB.
        buffer_size: Some(4096),
        buffer_size_tx: Some(4096),
        ..Default::default()
    })?)
}

fn get(url: &str, limit: usize) -> Result<Vec<u8>> {
    let mut conn = connect()?;
    conn.initiate_request(Method::Get, url, &[])?;
    conn.initiate_response()?;
    let status = conn.status();
    if status != 200 {
        bail!("HTTP {status}");
    }
    let mut body = Vec::new();
    let mut buf = [0u8; 512];
    loop {
        let n = conn.read(&mut buf)?;
        if n == 0 {
            return Ok(body);
        }
        if body.len() + n > limit {
            bail!("larger than {limit} bytes");
        }
        body.extend_from_slice(&buf[..n]);
    }
}

/// Whether `candidate` is a later release than `current` (`MAJOR.MINOR.PATCH`; a pre-release
/// is older than its release, and pre-releases of one version are equal). Anything unreadable is
/// not newer.
fn newer(candidate: &str, current: &str) -> bool {
    fn parse(v: &str) -> Option<(u32, u32, u32, bool)> {
        let core = v.split('+').next()?;
        let (core, pre) = match core.split_once('-') {
            Some((core, _)) => (core, true),
            None => (core, false),
        };
        let mut it = core.split('.').map(|p| p.parse::<u32>().ok());
        let parsed = (it.next()??, it.next()??, it.next()??, !pre);
        it.next().is_none().then_some(parsed)
    }
    match (parse(candidate), parse(current)) {
        (Some(c), Some(r)) => c > r,
        _ => false,
    }
}

fn hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// What the console's `update` prints.
pub fn describe(on: bool) -> String {
    let slot = EspOta::new()
        .and_then(|ota| ota.get_running_slot())
        .map(|s| s.label.to_string())
        .unwrap_or_else(|_| "?".into());
    format!(
        "Firmware {VERSION} (slot {slot}); updates from GitHub {}{}.",
        if on { "on" } else { "off" },
        if RELEASED {
            ""
        } else {
            " (a developer build: off unless `update on`)"
        }
    )
}
