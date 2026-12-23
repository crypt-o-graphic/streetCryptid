//! What the board shows on its screen and its LED. Waiting for setup, a QR code that opens the
//! app's Bluetooth setup for this board; once a phone has it, "Continue on your phone" until that
//! is over; then its name, and whether it is online and owned, with what it carries. Holding the
//! setup button turns the screen red with how long is left.
//!
//! Callers report what happens ([`setup_open`], [`phone_started`], [`online`], [`holding`],
//! [`restarting`], [`updating`]) and the phase follows from those; the counts (people carried,
//! phones connected) are read from the node by the `stats` function `main` hands to [`start`].
//! Each board's screen decides how often it can redraw: the dongle's LCD at once, the reTerminal's
//! e-paper (about 20 s a refresh, and a limited number of them) only when what it says changes,
//! and for counts at most every [`EPAPER_COUNTS_EVERY`]. What it looks like is [`draw`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub mod draw;
#[cfg(feature = "reterminal-e1002")]
mod epaper;
#[cfg(feature = "t-dongle-s3-plus")]
mod lcd;
mod led;
#[cfg(feature = "reterminal-e1002")]
mod refresh;

pub use draw::Stats;
use draw::{Phase, View};

/// Counts on the e-paper change at most this often (a refresh flashes the panel for ~20 s).
#[cfg(feature = "reterminal-e1002")]
pub const EPAPER_COUNTS_EVERY: Duration = Duration::from_secs(15 * 60);

/// What the setup QR code opens: the app's Bluetooth setup (`+native-intent.tsx`), for the board
/// whose Bluetooth name ends with `short_id`. A phone without the app gets the setup guide.
pub fn setup_link(short_id: &str) -> String {
    format!("https://streetcrypt.id/repeater/setup#id={short_id}")
}

#[derive(Default)]
struct State {
    setup_open: bool,
    /// A phone connected to setup since it opened: the screen says "continue on your phone" until
    /// setup closes, whatever the phone does in between (it leaves Bluetooth to claim).
    phone: bool,
    online: bool,
    /// Percent of a hold of the setup button, while it is held.
    holding: Option<u8>,
    /// About to restart; `Some(true)` into setup.
    restarting: Option<bool>,
    updating: Option<String>,
}

static STATE: Mutex<State> = Mutex::new(State {
    setup_open: false,
    phone: false,
    online: false,
    holding: None,
    restarting: None,
    updating: None,
});

/// The screen has caught up with a restart (drawn it, or decided not to): see [`restarting`].
static RESTART_SHOWN: AtomicBool = AtomicBool::new(false);
/// The display thread is running; without it nothing would ever catch up.
static RUNNING: AtomicBool = AtomicBool::new(false);

fn with(f: impl FnOnce(&mut State)) {
    if let Ok(mut s) = STATE.lock() {
        f(&mut s);
    }
}

/// Bluetooth setup opened or closed.
pub fn setup_open(open: bool) {
    with(|s| {
        s.setup_open = open;
        s.phone = false;
    });
}

/// A phone connected to setup.
pub fn phone_started() {
    with(|s| {
        if s.setup_open {
            s.phone = true;
        }
    });
}

/// The repeater is running.
pub fn online() {
    with(|s| s.online = true);
}

/// The setup button is held, `percent` of the way; `None` once it is let go of.
pub fn holding(percent: Option<u8>) {
    with(|s| s.holding = percent.map(|p| p.min(100)));
}

/// The board is about to restart, into setup or not. Returns once the screen shows it, so the
/// restart does not cut a refresh short (for the e-paper, the refresh is also what tells a person
/// holding the button that they can let go), or after `limit`.
pub fn restarting(into_setup: bool, limit: Duration) {
    RESTART_SHOWN.store(false, Ordering::Relaxed);
    with(|s| s.restarting = Some(into_setup));
    let start = Instant::now();
    while RUNNING.load(Ordering::Relaxed)
        && !RESTART_SHOWN.load(Ordering::Relaxed)
        && start.elapsed() < limit
    {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Downloading firmware `version`; `None` when that is over without a restart.
pub fn updating(version: Option<String>) {
    with(|s| s.updating = version);
}

fn phase() -> Phase {
    let Ok(s) = STATE.lock() else {
        return Phase::Starting;
    };
    if let Some(into_setup) = s.restarting {
        Phase::Restarting { into_setup }
    } else if let Some(pct) = s.holding {
        Phase::Holding(pct)
    } else if let Some(v) = &s.updating {
        Phase::Updating(v.clone())
    } else if s.phone {
        Phase::Continue
    } else if s.setup_open {
        Phase::Setup
    } else if s.online {
        Phase::Online
    } else {
        Phase::Starting
    }
}

/// Start the screen and LED. `stats` is called about once a second, from their thread.
pub fn start(
    spi2: esp_idf_svc::hal::spi::SPI2<'static>,
    pins: esp_idf_svc::hal::gpio::Pins,
    short_id: String,
    stats: fn() -> Option<Stats>,
) -> anyhow::Result<()> {
    let (screen, led) = attach(spi2, pins)?;
    // Internal stack: SPI and GPIO drivers, nothing that needs much of it.
    crate::pthread_cfg(c"display", false);
    std::thread::Builder::new()
        .name("display".into())
        // The QR code is built on it.
        .stack_size(12 * 1024)
        .spawn(move || run(screen, led, short_id, stats))?;
    RUNNING.store(true, Ordering::Relaxed);
    Ok(())
}

#[cfg(feature = "reterminal-e1002")]
fn attach(
    spi2: esp_idf_svc::hal::spi::SPI2<'static>,
    pins: esp_idf_svc::hal::gpio::Pins,
) -> anyhow::Result<(Box<dyn Screen>, led::Led)> {
    let screen = epaper::Epaper::new(
        spi2,
        pins.gpio7,
        pins.gpio9,
        pins.gpio10,
        pins.gpio11,
        pins.gpio12,
        pins.gpio13,
        pins.gpio14,
    )?;
    Ok((Box::new(screen), led::Led::mono(pins.gpio6)?))
}

#[cfg(feature = "t-dongle-s3-plus")]
fn attach(
    spi2: esp_idf_svc::hal::spi::SPI2<'static>,
    pins: esp_idf_svc::hal::gpio::Pins,
) -> anyhow::Result<(Box<dyn Screen>, led::Led)> {
    let screen = lcd::Lcd::new(
        spi2,
        pins.gpio5,
        pins.gpio3,
        pins.gpio4,
        pins.gpio2,
        pins.gpio1,
        pins.gpio38,
    )?;
    Ok((
        Box::new(screen),
        led::Led::apa102(pins.gpio40, pins.gpio39)?,
    ))
}

/// A board's screen.
trait Screen: Send {
    /// Whether this view should be drawn now, given the last one drawn and when.
    fn wants(&self, view: &View, last: Option<&(View, Instant)>) -> bool;
    fn draw(&mut self, view: &View) -> anyhow::Result<()>;
}

fn run(
    mut screen: Box<dyn Screen>,
    mut led: led::Led,
    short_id: String,
    stats: fn() -> Option<Stats>,
) {
    let mut last: Option<(View, Instant)> = None;
    let mut counts = Stats::default();
    let mut counts_at = Instant::now() - Duration::from_secs(60);
    let mut tick = 0u32;
    let setup_link = setup_link(&short_id);
    let footer = format!(
        "firmware {} - {}",
        crate::update::VERSION,
        crate::board::NAME
    );
    loop {
        tick = tick.wrapping_add(1);
        if counts_at.elapsed() >= Duration::from_secs(1) {
            counts = stats().unwrap_or_default();
            counts_at = Instant::now();
        }
        let view = View {
            phase: phase(),
            stats: counts.clone(),
            short_id: short_id.clone(),
            setup_link: setup_link.clone(),
            footer: footer.clone(),
        };
        led.show(&view.phase, view.stats.claimed, tick);
        let restart = matches!(view.phase, Phase::Restarting { .. });
        if screen.wants(&view, last.as_ref()) {
            match screen.draw(&view) {
                Ok(()) => last = Some((view, Instant::now())),
                Err(e) => {
                    tracing::warn!(error = %format!("{e:#}"), "display: draw failed");
                    // Not again for a while, or a dead panel would be retried every tick.
                    last = Some((view, Instant::now()));
                }
            }
        }
        if restart {
            RESTART_SHOWN.store(true, Ordering::Relaxed);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
