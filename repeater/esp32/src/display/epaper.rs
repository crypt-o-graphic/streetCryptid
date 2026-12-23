//! The reTerminal E1002's 7.3" Spectra 6 e-paper: 800x480, six colours, an ED2208 controller on
//! SPI2 (shared with the SD slot, whose chip select is held high). The pins and colour indices are
//! Seeed's (Seeed_GFX `Setup521_Seeed_reTerminal_E1002.h`); the init sequence, the clock, the order
//! of a refresh and the windowed refresh are those of the reTerminal dashboard firmware
//! (`unrealJune/reterminal-dashboard`, ESPHome's `epaper_spi` with Spectra 6 partial refresh),
//! which ran on this board.
//!
//! A refresh takes ~20 s and flashes, and the image stays with the power off, so it redraws only
//! when what it says changes ([`Screen::wants`]); then only the parts that changed, each its own
//! window that flashes alone ([`refresh::plan`]), with a whole-panel refresh every
//! [`FULL_EVERY`] to clear what windows leave behind; and not at all after a restart that finds the
//! same picture still on it ([`SHOWN`]). Between refreshes the controller is in deep sleep, and
//! every draw starts with a reset.

use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use embedded_graphics::pixelcolor::PixelColor;
use embedded_graphics::prelude::*;
use esp_idf_svc::hal::gpio::{
    AnyIOPin, Gpio10, Gpio11, Gpio12, Gpio13, Gpio14, Gpio7, Gpio9, Input, Output, PinDriver, Pull,
};
use esp_idf_svc::hal::spi::{
    config::Config as SpiConfig, SpiDeviceDriver, SpiDriver, SpiDriverConfig, SPI2,
};
use esp_idf_svc::hal::units::FromValueType;

use super::draw::{render, Palette, Phase, View, EPAPER_LAYOUT};
use super::refresh::{self, Plan, Window};
use super::{Screen, EPAPER_COUNTS_EVERY};

const WIDTH: u32 = 800;
const HEIGHT: u32 = 480;
/// Two pixels a byte, left in the high nibble.
const FRAME_BYTES: usize = (WIDTH * HEIGHT / 2) as usize;
/// Every this many refreshes, the whole panel (windows leave faint edges and ghosts behind).
const FULL_EVERY: u32 = 20;
/// Windows covering more of the screen than this (percent), and a refresh is a full one.
const MAX_WINDOW_AREA: u32 = 50;
/// One: each window is a refresh of its own (~20 s), so two take twice as long as the whole
/// panel. One window is as quick as a full refresh, and only it flashes.
const MAX_WINDOWS: usize = 1;

/// The panel's colours, by their native index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spectra {
    Black = 0,
    White = 1,
    Yellow = 2,
    Red = 3,
    Blue = 5,
    Green = 6,
}

impl PixelColor for Spectra {
    type Raw = ();
}

const PALETTE: Palette<Spectra> = Palette {
    bg: Spectra::White,
    fg: Spectra::Black,
    muted: Spectra::Black,
    ok: Spectra::Green,
    wait: Spectra::Yellow,
    alert: Spectra::Red,
    alert_fg: Spectra::White,
    setup: Spectra::Blue,
    // The app logo's eyes are amber; the panel has no orange.
    accent: Spectra::Red,
    paper: Spectra::White,
    ink: Spectra::Black,
};

/// A hash of the frame on the panel, kept across a software restart in RAM that is not cleared
/// (like `setup::SETUP_REQUEST`): the panel keeps its picture through one, so a restart that
/// would draw the same picture again (the setup screen drawn before restarting into setup) does
/// not. `[magic, hash]`; anything else is a power-on's noise.
#[unsafe(link_section = ".noinit.sc_epaper")]
static mut SHOWN: [u32; 2] = [0; 2];
const SHOWN_MAGIC: u32 = 0xe9a9_e45e;

fn shown() -> Option<u32> {
    let [magic, hash] = unsafe { core::ptr::read_volatile(&raw const SHOWN) };
    (magic == SHOWN_MAGIC).then_some(hash)
}

fn set_shown(hash: Option<u32>) {
    let value = hash.map_or([0, 0], |h| [SHOWN_MAGIC, h]);
    unsafe { core::ptr::write_volatile(&raw mut SHOWN, value) };
}

/// FNV-1a.
fn hash(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0x811c_9dc5u32, |h, b| {
        (h ^ u32::from(*b)).wrapping_mul(0x0100_0193)
    })
}

/// The controller's start-up, in order: the dashboard firmware's (`models/spectra_e6.py`), which
/// ran on this panel.
const INIT: &[(u8, &[u8])] = &[
    (0xAA, &[0x49, 0x55, 0x20, 0x08, 0x09, 0x18]),
    (0x01, &[0x3F]),
    (0x00, &[0x5F, 0x69]),
    (0x03, &[0x00, 0x54, 0x00, 0x44]),
    (0x05, &[0x40, 0x1F, 0x1F, 0x2C]),
    (0x06, &[0x6F, 0x1F, 0x17, 0x49]),
    (0x08, &[0x6F, 0x1F, 0x1F, 0x22]),
    (0x30, &[0x03]),
    (0x50, &[0x3F]),
    (0x60, &[0x02, 0x00]),
    (0x61, &[0x03, 0x20, 0x01, 0xE0]), // 800 x 480
    (0x84, &[0x01]),
    (0xE3, &[0x2F]),
];

pub struct Epaper {
    spi: SpiDeviceDriver<'static, SpiDriver<'static>>,
    dc: PinDriver<'static, Output>,
    rst: PinDriver<'static, Output>,
    busy: PinDriver<'static, Input>,
    /// Held high for as long as the screen exists: the SD card shares the bus.
    _sd_cs: PinDriver<'static, Output>,
    frame: Frame,
    /// What is on the panel, when this boot drew it: what windows are planned against.
    shown: Option<Vec<u8>>,
    /// Refreshes since the last full one.
    since_full: u32,
}

impl Epaper {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        spi2: SPI2<'static>,
        sclk: Gpio7<'static>,
        mosi: Gpio9<'static>,
        cs: Gpio10<'static>,
        dc: Gpio11<'static>,
        rst: Gpio12<'static>,
        busy: Gpio13<'static>,
        sd_cs: Gpio14<'static>,
    ) -> Result<Self> {
        let mut sd_cs = PinDriver::output(sd_cs)?;
        sd_cs.set_high()?;
        let driver = SpiDriver::new(
            spi2,
            sclk,
            mosi,
            None::<AnyIOPin<'static>>,
            &SpiDriverConfig::new(),
        )?;
        // The dashboard firmware's clock for this panel.
        let spi = SpiDeviceDriver::new(
            driver,
            Some(cs),
            &SpiConfig::new().baudrate(20.MHz().into()),
        )?;
        let busy = PinDriver::input(busy, Pull::Up)?;
        Ok(Self {
            spi,
            dc: PinDriver::output(dc)?,
            rst: PinDriver::output(rst)?,
            busy,
            _sd_cs: sd_cs,
            frame: Frame(vec![0x11; FRAME_BYTES]),
            shown: None,
            since_full: 0,
        })
    }

    fn command(&mut self, cmd: u8, data: &[u8]) -> Result<()> {
        self.dc.set_low()?;
        self.spi.write(&[cmd])?;
        if !data.is_empty() {
            self.dc.set_high()?;
            self.spi.write(data)?;
        }
        Ok(())
    }

    /// BUSY is low while the controller works.
    fn wait(&mut self, what: &str, limit: Duration) -> Result<()> {
        std::thread::sleep(Duration::from_millis(10));
        let start = Instant::now();
        while self.busy.is_low() {
            if start.elapsed() > limit {
                bail!("e-paper: {what} did not finish in {} s", limit.as_secs());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    /// Refresh `window` of the panel from the frame already sent, or the whole of it.
    fn refresh(&mut self, window: Option<Window>) -> Result<()> {
        let w = window.unwrap_or(Window {
            x: 0,
            y: 0,
            w: WIDTH as u16,
            h: HEIGHT as u16,
        });
        // The x end is the last column, the y end one past the last row (as GxEPD2 has it).
        let (xe, ye) = (w.x + w.w - 1, w.y + w.h);
        let [x0, x1] = w.x.to_be_bytes();
        let [xe0, xe1] = xe.to_be_bytes();
        let [y0, y1] = w.y.to_be_bytes();
        let [ye0, ye1] = ye.to_be_bytes();
        self.command(0x83, &[x0, x1, xe0, xe1, y0, y1, ye0, ye1, 0x01])?;
        self.command(0x50, &[if window.is_some() { 0xFF } else { 0x3F }])?;
        self.command(0x12, &[0x00])?;
        self.wait("refresh", Duration::from_secs(60))
    }

    /// Send the frame and refresh `windows` of it, or all of it (`None`).
    fn push(&mut self, windows: Option<&[Window]>) -> Result<()> {
        self.rst.set_low()?;
        std::thread::sleep(Duration::from_millis(20));
        self.rst.set_high()?;
        std::thread::sleep(Duration::from_millis(10));
        self.wait("reset", Duration::from_secs(5))?;
        for (cmd, data) in INIT {
            self.command(*cmd, data)?;
        }
        self.command(0x10, &[])?; // the frame, all of it: a window refreshes from it
        self.dc.set_high()?;
        let frame = std::mem::take(&mut self.frame.0);
        let sent = frame
            .chunks(4096)
            .try_for_each(|chunk| self.spi.write(chunk));
        self.frame.0 = frame;
        sent?;
        self.command(0x04, &[])?; // power on
        self.wait("power on", Duration::from_secs(5))?;
        match windows {
            Some(windows) => {
                for window in windows {
                    self.refresh(Some(*window))?;
                }
            }
            None => self.refresh(None)?,
        }
        self.command(0x02, &[0x00])?; // power off
        self.wait("power off", Duration::from_secs(5))?;
        self.command(0x07, &[0xA5])?; // deep sleep until the next reset
        Ok(())
    }
}

impl Screen for Epaper {
    fn wants(&self, view: &View, last: Option<&(View, Instant)>) -> bool {
        // Too slow to follow a hold (the LED does), and an update's restart is not worth a
        // refresh. A restart into setup is: it draws the setup screen it will wake up to, and the
        // flash is how a person holding the button knows they can let go.
        if matches!(
            view.phase,
            Phase::Holding(_) | Phase::Restarting { into_setup: false }
        ) {
            return false;
        }
        let Some((drawn, at)) = last else {
            // Not until the board knows what it is doing: a first refresh of "Starting" would
            // only delay the one that matters by 20 s.
            return view.phase != Phase::Starting;
        };
        let what = |v: &View| {
            (
                std::mem::discriminant(&v.phase),
                v.stats.name.clone(),
                v.stats.claimed,
            )
        };
        if view.phase != drawn.phase {
            return true;
        }
        // Setup is in the phone's hands: not one refresh (a name, a claim, the board coming
        // online) until it is over.
        if view.phase == Phase::Continue {
            return false;
        }
        if what(view) != what(drawn) {
            return true;
        }
        view.stats != drawn.stats && at.elapsed() >= EPAPER_COUNTS_EVERY
    }

    fn draw(&mut self, view: &View) -> Result<()> {
        let _ = render(&mut self.frame, view, &PALETTE, &EPAPER_LAYOUT);
        let drawn = hash(&self.frame.0);
        if shown() == Some(drawn) {
            return Ok(());
        }
        let plan = match &self.shown {
            // Nothing to plan against on a fresh boot, and time to clear up after windows.
            None => Plan::Full,
            Some(_) if self.since_full + 1 >= FULL_EVERY => Plan::Full,
            Some(shown) => refresh::plan(
                &self.frame.0,
                shown,
                WIDTH as u16,
                HEIGHT as u16,
                MAX_WINDOW_AREA,
                MAX_WINDOWS,
            ),
        };
        // Unknown until the refresh is through: one cut short leaves anything on the panel.
        set_shown(None);
        self.shown = None;
        match &plan {
            Plan::Same => {}
            Plan::Full => {
                self.push(None)?;
                self.since_full = 0;
            }
            Plan::Windows(windows) => {
                tracing::debug!(windows = windows.len(), "e-paper: partial refresh");
                self.push(Some(windows))?;
                self.since_full += 1;
            }
        }
        set_shown(Some(drawn));
        self.shown = Some(self.frame.0.clone());
        Ok(())
    }
}

/// The frame, packed as the controller takes it.
struct Frame(Vec<u8>);

impl OriginDimensions for Frame {
    fn size(&self) -> Size {
        Size::new(WIDTH, HEIGHT)
    }
}

impl DrawTarget for Frame {
    type Color = Spectra;
    type Error = core::convert::Infallible;

    fn draw_iter<I: IntoIterator<Item = Pixel<Spectra>>>(
        &mut self,
        pixels: I,
    ) -> Result<(), Self::Error> {
        for Pixel(p, c) in pixels {
            if p.x < 0 || p.y < 0 || p.x >= WIDTH as i32 || p.y >= HEIGHT as i32 {
                continue;
            }
            let i = (p.y as u32 * WIDTH + p.x as u32) as usize;
            let byte = &mut self.0[i / 2];
            let v = c as u8;
            *byte = if i % 2 == 0 {
                (*byte & 0x0F) | (v << 4)
            } else {
                (*byte & 0xF0) | v
            };
        }
        Ok(())
    }

    fn clear(&mut self, color: Spectra) -> Result<(), Self::Error> {
        let v = color as u8;
        self.0.fill((v << 4) | v);
        Ok(())
    }
}
