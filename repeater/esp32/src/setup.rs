//! Bluetooth LE setup: the phone gives the board its Wi-Fi network and takes its claim link
//! (`streetcryptid_repeater::setup` has the protocol and the threat model).
//!
//! Only while the board is in setup: no Wi-Fi saved, saved Wi-Fi that does not answer, or the
//! setup button held ([`SETUP_BUTTON_GPIO`]). Setup ends once the repeater is claimed (or the
//! phone says it is done with a claimed board) or after `SETUP_WINDOW_SECS`, and then the stack
//! is torn down and its memory handed back for good, because internal RAM is what Wi-Fi and lwIP
//! live on: a board that is not in setup never starts Bluetooth at all ([`release_memory`]).
//!
//! Threads: NimBLE calls `on_write` on its host task, which must not block, so every chunk goes
//! to the `ble-setup` worker. Wi-Fi belongs to the main task (it also writes NVS, which a task
//! with a PSRAM stack must not), so the worker asks it through [`WifiCmd`] and waits.

use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use esp32_nimble::utilities::BleUuid;
use esp32_nimble::{BLEAdvertisementData, BLEDevice, NimbleProperties};
use esp_idf_svc::sys;
use streetcryptid_repeater::setup::{
    self, BoardSession, ClaimState, Network, Reassembler, Reply, Request,
};

/// The GPIO whose button, held for [`HOLD_SECS`], resets the board into setup, unless the console
/// chose another (`button`, kept in NVS): the board's own ([`crate::board::SETUP_BUTTON`]: the
/// reTerminal E1002's green button, GPIO3; the dongle's BOOT, GPIO0). `SC_SETUP_BUTTON_GPIO` at
/// build time picks another default, `-1` none.
pub const SETUP_BUTTON_GPIO: i32 = match option_env!("SC_SETUP_BUTTON_GPIO") {
    Some(v) => parse_i32(v),
    None => crate::board::SETUP_BUTTON,
};
const HOLD_SECS: u64 = 5;

const fn parse_i32(s: &str) -> i32 {
    let b = s.as_bytes();
    let (neg, mut i) = if !b.is_empty() && b[0] == b'-' {
        (true, 1)
    } else {
        (false, 0)
    };
    let mut n: i32 = 0;
    while i < b.len() {
        n = n * 10 + (b[i] - b'0') as i32;
        i += 1;
    }
    if neg {
        -n
    } else {
        n
    }
}

/// What the worker asks the main task to do with Wi-Fi.
pub enum WifiCmd {
    Scan(SyncSender<Vec<Network>>),
    /// `Ok` names the address it got.
    Join {
        ssid: String,
        password: String,
        reply: SyncSender<Result<String, String>>,
    },
}

/// What the board knows that a [`Reply::Info`] or [`Reply::Claim`] says. Implemented by `main`.
pub trait Board: Send + Sync + 'static {
    fn endpoint_id(&self) -> [u8; 32];
    fn name(&self) -> Option<String>;
    fn wifi(&self) -> Option<String>;
    fn claim(&self) -> ClaimState;
    /// Keep a new name (`None` clears it); `Ok` is the name as kept, `Err` a reason for a person.
    fn set_name(&self, name: Option<String>) -> Result<Option<String>, String>;
}

/// A reboot into setup asked for by the button, kept across the restart in RAM that is not
/// cleared on a software reset (like `crashlog`).
#[unsafe(link_section = ".noinit.sc_setup")]
static mut SETUP_REQUEST: u32 = 0;
const SETUP_MAGIC: u32 = 0x5e7_0b1e;

/// Whether the last reset was the button asking for setup; clears the request.
pub fn take_setup_request() -> bool {
    unsafe {
        let asked = core::ptr::read_volatile(&raw const SETUP_REQUEST) == SETUP_MAGIC;
        core::ptr::write_volatile(&raw mut SETUP_REQUEST, 0);
        asked
    }
}

/// Reboot into setup, keeping the saved network: the button, or `setup` on the console.
pub fn reboot_into_setup() -> ! {
    // The screen draws the setup screen first: the e-paper's refresh is how a person holding the
    // button knows to let go, and the board wakes up to the screen it needs.
    crate::display::restarting(true, Duration::from_secs(45));
    // Long enough for the LED to say so on a board whose screen had nothing to draw.
    std::thread::sleep(Duration::from_millis(300));
    unsafe {
        core::ptr::write_volatile(&raw mut SETUP_REQUEST, SETUP_MAGIC);
        sys::esp_restart()
    }
}

/// The highest GPIO an ESP32-S3 has.
pub const MAX_GPIO: i32 = 48;

/// Watch the setup button on `pin` (negative: none); held for [`HOLD_SECS`], call `reset` (which
/// does not return: `main`'s factory reset, ending in [`reboot_into_setup`]).
pub fn watch_button(pin: i32, reset: fn() -> !) -> Result<()> {
    if !(0..=MAX_GPIO).contains(&pin) {
        println!("No setup button (`button <gpio>` on this console sets one).");
        return Ok(());
    }
    unsafe {
        sys::esp!(sys::gpio_reset_pin(pin))?;
        sys::esp!(sys::gpio_set_direction(
            pin,
            sys::gpio_mode_t_GPIO_MODE_INPUT
        ))?;
        sys::esp!(sys::gpio_set_pull_mode(
            pin,
            sys::gpio_pull_mode_t_GPIO_PULLUP_ONLY
        ))?;
    }
    std::thread::Builder::new()
        .name("setup-button".into())
        .stack_size(4 * 1024)
        .spawn(move || {
            let mut held = 0u64;
            loop {
                std::thread::sleep(Duration::from_millis(100));
                let down = unsafe { sys::gpio_get_level(pin) } == 0;
                if !down && held > 0 {
                    crate::display::holding(None);
                }
                held = if down { held + 1 } else { 0 };
                // Shown from half a second in: a tap is not the start of a hold.
                if held >= 5 {
                    crate::display::holding(Some((held * 100 / (HOLD_SECS * 10)) as u8));
                }
                if held == HOLD_SECS * 10 {
                    println!("Setup button held: resetting the repeater.");
                    reset();
                }
            }
        })?;
    println!(
        "Setup button: GPIO{pin}; hold it for {HOLD_SECS} seconds to reset the board and set it up \
         again."
    );
    Ok(())
}

/// Hand Bluetooth's reserved memory back to the heap. For a board that will not run setup this
/// boot; afterwards Bluetooth cannot start again until a reboot.
pub fn release_memory() {
    unsafe {
        let rc = sys::esp_bt_mem_release(sys::esp_bt_mode_t_ESP_BT_MODE_BTDM);
        if rc != 0 {
            tracing::debug!(rc, "setup: bluetooth memory release");
        }
    }
}

/// Running setup. Dropping it does nothing; call [`Setup::stop`].
pub struct Setup {
    stopped: Arc<AtomicBool>,
    phone: Arc<AtomicBool>,
}

fn uuid(s: &str) -> BleUuid {
    BleUuid::from_uuid128_string(s).expect("a valid UUID constant")
}

fn random32() -> [u8; 32] {
    let mut out = [0u8; 32];
    // Truly random while a radio is on, and Bluetooth is.
    unsafe { sys::esp_fill_random(out.as_mut_ptr().cast(), out.len()) };
    out
}

impl Setup {
    /// Start advertising and serving the setup service. Call from the main task (NimBLE's init
    /// touches NVS).
    pub fn start(board: Arc<dyn Board>, wifi: mpsc::Sender<WifiCmd>) -> Result<Self> {
        let device = BLEDevice::take();
        device
            .set_preferred_mtu(256)
            .map_err(|e| anyhow!("ble mtu: {e:?}"))?;
        let server = device.get_server();
        let service = server.create_service(uuid(setup::SERVICE_UUID));
        let tx = service
            .lock()
            .create_characteristic(uuid(setup::TX_UUID), NimbleProperties::NOTIFY);
        let rx = service
            .lock()
            .create_characteristic(uuid(setup::RX_UUID), NimbleProperties::WRITE);

        // The connection being served; a second phone is refused while one is (MAX_CONNECTIONS
        // is 1, and this is the belt to that).
        let current = Arc::new(AtomicU16::new(u16::MAX));
        let phone = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let (chunks_tx, chunks_rx) = mpsc::sync_channel::<Event>(32);
        {
            let chunks_tx = chunks_tx.clone();
            let current = current.clone();
            let phone = phone.clone();
            let stopped = stopped.clone();
            server.on_connect(move |server, desc| {
                // Setup is over: nobody gets a conversation, whatever the stack is still doing.
                if stopped.load(Ordering::Relaxed) {
                    let _ = server.disconnect(desc.conn_handle());
                    return;
                }
                current.store(desc.conn_handle(), Ordering::Relaxed);
                phone.store(true, Ordering::Relaxed);
                crate::display::phone_started();
                let _ = chunks_tx.try_send(Event::Connected);
            });
        }
        {
            let chunks_tx = chunks_tx.clone();
            let phone = phone.clone();
            server.on_disconnect(move |_desc, _reason| {
                phone.store(false, Ordering::Relaxed);
                let _ = chunks_tx.try_send(Event::Disconnected);
            });
        }
        server.advertise_on_disconnect(true);
        {
            let current = current.clone();
            rx.lock().on_write(move |args| {
                let conn = args.desc().conn_handle();
                if conn != current.load(Ordering::Relaxed) {
                    args.reject();
                    return;
                }
                let mtu = args.desc().mtu();
                if chunks_tx
                    .try_send(Event::Chunk {
                        conn,
                        mtu,
                        data: args.recv_data().to_vec(),
                    })
                    .is_err()
                {
                    args.reject();
                }
            });
        }

        let short = streetcryptid_hex(&board.endpoint_id()[..2]);
        let name = format!("{} {short}", setup::ADVERTISED_NAME);
        let advertising = device.get_advertising();
        advertising
            .lock()
            .scan_response(true)
            .set_data(BLEAdvertisementData::new().add_service_uuid(uuid(setup::SERVICE_UUID)))
            .map_err(|e| anyhow!("ble advertising data: {e:?}"))?;
        // The name rides in the scan response: the 128-bit service id fills most of the 31-byte
        // advertisement on its own.
        let mut scan = Vec::with_capacity(2 + name.len());
        scan.push((name.len() + 1) as u8);
        scan.push(0x09); // complete local name
        scan.extend_from_slice(name.as_bytes());
        advertising
            .lock()
            .set_raw_scan_response_data(&scan)
            .map_err(|e| anyhow!("ble scan response: {e:?}"))?;
        advertising
            .lock()
            .start()
            .map_err(|e| anyhow!("ble advertising: {e:?}"))?;
        println!("Bluetooth setup is on: add this board from streetCryptid (Settings > Repeaters > Add a repeater) as \"{name}\".");

        let worker = Worker {
            board,
            wifi,
            tx,
            session: None,
            reassembler: Reassembler::default(),
            stopped: stopped.clone(),
        };
        std::thread::Builder::new()
            .name("ble-setup".into())
            .stack_size(16 * 1024)
            .spawn(move || worker.run(chunks_rx))?;
        crate::display::setup_open(true);
        Ok(Self { stopped, phone })
    }

    /// Whether a phone is connected. The main task does not try the saved network under one: a
    /// join takes the Wi-Fi radio for seconds, and the phone's own join would queue behind it.
    pub fn phone_connected(&self) -> bool {
        self.phone.load(Ordering::Relaxed)
    }

    /// Whether the worker has asked setup to end (a claimed board's phone said it was done).
    pub fn finished(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }

    /// Tear the stack down and hand its memory back. Bluetooth cannot start again this boot.
    pub fn stop(self) {
        self.stopped.store(true, Ordering::Relaxed);
        crate::display::setup_open(false);
        let device = BLEDevice::take();
        let server = device.get_server();
        // First, or disconnecting the phone below starts advertising again (NimBLE's default),
        // and a board whose teardown then failed went on advertising setup to anyone.
        server.advertise_on_disconnect(false);
        let _ = device.get_advertising().lock().stop();
        for desc in server.connections().collect::<Vec<_>>() {
            let _ = server.disconnect(desc.conn_handle());
        }
        std::thread::sleep(Duration::from_millis(300));
        let _ = device.get_advertising().lock().stop();
        if let Err(e) = BLEDevice::deinit_full() {
            // Not advertising, and refusing connections; its memory stays reserved until reboot.
            println!("Bluetooth setup is off (its memory is held until a reboot: {e}).");
            return;
        }
        release_memory();
        println!("Bluetooth setup is off.");
    }
}

fn streetcryptid_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

enum Event {
    Connected,
    Disconnected,
    Chunk { conn: u16, mtu: u16, data: Vec<u8> },
}

struct Worker {
    board: Arc<dyn Board>,
    wifi: mpsc::Sender<WifiCmd>,
    tx: Arc<esp32_nimble::utilities::mutex::Mutex<esp32_nimble::BLECharacteristic>>,
    session: Option<BoardSession>,
    reassembler: Reassembler,
    stopped: Arc<AtomicBool>,
}

impl Worker {
    fn run(mut self, events: Receiver<Event>) {
        while let Ok(event) = events.recv() {
            if self.stopped.load(Ordering::Relaxed) {
                return;
            }
            match event {
                // A new connection starts a new conversation.
                Event::Connected | Event::Disconnected => {
                    self.session = None;
                    self.reassembler = Reassembler::default();
                }
                Event::Chunk { conn, mtu, data } => {
                    let message = match self.reassembler.push(&data) {
                        Ok(Some(message)) => message,
                        Ok(None) => continue,
                        Err(e) => {
                            tracing::debug!(error = %e, "setup: bad chunk");
                            continue;
                        }
                    };
                    if let Some(out) = self.handle(&message) {
                        self.send(conn, mtu, &out);
                    }
                }
            }
        }
    }

    /// One whole message in; the message to send back, if any.
    fn handle(&mut self, message: &[u8]) -> Option<Vec<u8>> {
        let Some(session) = self.session.as_mut() else {
            return match BoardSession::accept(message, random32()) {
                Ok((session, welcome)) => {
                    self.session = Some(session);
                    Some(welcome)
                }
                Err(e) => {
                    tracing::debug!(error = %e, "setup: bad hello");
                    None
                }
            };
        };
        let request = match session.open(message) {
            Ok(request) => request,
            Err(e) => {
                // Out of step (a replay, or a phone that started over without reconnecting):
                // forget the session so its next hello starts a fresh one.
                tracing::debug!(error = %e, "setup: could not open a request");
                self.session = None;
                return None;
            }
        };
        let reply = self.serve(request);
        Some(self.session.as_mut()?.seal(&reply))
    }

    fn serve(&mut self, request: Request) -> Reply {
        match request {
            Request::Info => Reply::Info {
                endpoint_id: self.board.endpoint_id(),
                name: self.board.name(),
                firmware: crate::update::VERSION.to_string(),
                wifi: self.board.wifi(),
                claimed: matches!(self.board.claim(), ClaimState::Claimed),
            },
            Request::Scan => {
                let (reply, answer) = mpsc::sync_channel(1);
                // The main task stops taking Wi-Fi commands once the board has joined.
                if self.wifi.send(WifiCmd::Scan(reply)).is_err() {
                    return Reply::Error(ALREADY_ONLINE.into());
                }
                match answer.recv_timeout(Duration::from_secs(15)) {
                    Ok(networks) => Reply::Networks(networks),
                    Err(_) => Reply::Error("The Wi-Fi scan did not finish".into()),
                }
            }
            Request::Join { ssid, password } => {
                let (reply, answer) = mpsc::sync_channel(1);
                let cmd = WifiCmd::Join {
                    ssid: ssid.clone(),
                    password,
                    reply,
                };
                // The main task drops its Wi-Fi commands, this one included, once the board is
                // online, which can happen by another way first (the console, or the saved network
                // answering again). Then the answer is what the board is on now.
                let result = if self.wifi.send(cmd).is_err() {
                    None
                } else {
                    match answer.recv_timeout(Duration::from_secs(55)) {
                        Ok(result) => Some(result),
                        Err(RecvTimeoutError::Disconnected) => None,
                        Err(RecvTimeoutError::Timeout) => Some(Err("Joining took too long".into())),
                    }
                };
                Reply::Joined(result.unwrap_or_else(|| joined_already(&ssid)))
            }
            Request::Claim => Reply::Claim(self.board.claim()),
            Request::Name { name } => Reply::Named(self.board.set_name(name)),
            Request::Done => {
                if matches!(self.board.claim(), ClaimState::Claimed) {
                    self.stopped.store(true, Ordering::Relaxed);
                }
                Reply::Bye
            }
        }
    }

    fn send(&self, conn: u16, mtu: u16, message: &[u8]) {
        let size = (mtu as usize).saturating_sub(3).max(20);
        let Ok(chunks) = setup::chunks(message, size) else {
            return;
        };
        for chunk in chunks {
            // The host's buffers can run out mid-message; give them a moment.
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                let sent = self.tx.lock().notify_with(&chunk, conn);
                match sent {
                    Ok(()) => break,
                    Err(_) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(20))
                    }
                    Err(e) => {
                        tracing::debug!(error = ?e, "setup: notify failed");
                        return;
                    }
                }
            }
        }
    }
}

/// The answer to a join the main task did not take: success if the board is already on that
/// network, so the phone carries on to the claim.
fn joined_already(ssid: &str) -> Result<String, String> {
    match online() {
        Some((on, address)) if on == ssid => Ok(address),
        Some((on, _)) => Err(format!(
            "The repeater is already online on {on:?}. Hold its setup button for 5 seconds to change its Wi-Fi."
        )),
        None => Err("The repeater stopped taking Wi-Fi settings. Restart it and try again.".into()),
    }
}

const ALREADY_ONLINE: &str =
    "The repeater is already online. Hold its setup button for 5 seconds to change its Wi-Fi.";

/// The network the board is on and the address it got there, for [`Reply::Info`] and for a join
/// whose answer the main task never gave (it got online another way first).
pub static WIFI: Mutex<Option<(String, String)>> = Mutex::new(None);

/// The network the board is on, and its address there.
pub fn online() -> Option<(String, String)> {
    WIFI.lock().ok().and_then(|w| w.clone())
}
