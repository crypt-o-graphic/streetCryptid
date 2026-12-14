//! The reTerminal E1002's 7.3" Spectra 6 e-paper: 800x480, six colours, an ED2208 controller on
//! SPI2 (shared with the SD slot, whose chip select is held high). The pins, the init sequence and
//! the colour indices are Seeed's (Seeed_GFX `Setup521_Seeed_reTerminal_E1002.h`,
//! `TFT_Drivers/ED2208_Init.h`), agreeing with Zephyr's board file for the E1002.
//!
//! A refresh takes ~20 s and flashes the panel, and the image stays with the power off, so it
//! redraws only when what it says changes ([`Screen::wants`]). Between refreshes the controller is
//! in deep sleep, and every draw starts with a reset.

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

use super::{Phase, Screen, View, EPAPER_COUNTS_EVERY, EPAPER_LAYOUT};

const WIDTH: u32 = 800;
const HEIGHT: u32 = 480;
/// Two pixels a byte, left in the high nibble.
const FRAME_BYTES: usize = (WIDTH * HEIGHT / 2) as usize;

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

const PALETTE: super::Palette<Spectra> = super::Palette {
    bg: Spectra::White,
    fg: Spectra::Black,
    muted: Spectra::Black,
    ok: Spectra::Green,
    wait: Spectra::Yellow,
    alert: Spectra::Red,
    alert_fg: Spectra::White,
    setup: Spectra::Blue,
};

/// The controller's start-up, in order (`ED2208_Init.h`), ending with power on.
const INIT: &[(u8, &[u8])] = &[
    (0xAA, &[0x49, 0x55, 0x20, 0x08, 0x09, 0x18]),
    (0x01, &[0x3F, 0x00, 0x32, 0x2A, 0x0E, 0x2A]),
    (0x00, &[0x5F, 0x69]),
    (0x03, &[0x00, 0x54, 0x00, 0x44]),
    (0x05, &[0x40, 0x1F, 0x1F, 0x2C]),
    (0x06, &[0x6F, 0x1F, 0x16, 0x25]),
    (0x08, &[0x6F, 0x1F, 0x1F, 0x22]),
    (0x13, &[0x00, 0x04]),
    (0x30, &[0x02]),
    (0x41, &[0x00]),
    (0x50, &[0x3F]),
    (0x60, &[0x02, 0x00]),
    (0x61, &[0x03, 0x20, 0x01, 0xE0]), // 800 x 480
    (0x82, &[0x1E]),
    (0x84, &[0x01]),
    (0x86, &[0x00]),
    (0xE3, &[0x2F]),
    (0xE0, &[0x00]),
    (0xE6, &[0x00]),
];

pub struct Epaper {
    spi: SpiDeviceDriver<'static, SpiDriver<'static>>,
    dc: PinDriver<'static, Output>,
    rst: PinDriver<'static, Output>,
    busy: PinDriver<'static, Input>,
    /// Held high for as long as the screen exists: the SD card shares the bus.
    _sd_cs: PinDriver<'static, Output>,
    frame: Frame,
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
        // 4 MHz: Zephyr's ceiling for this panel.
        let spi =
            SpiDeviceDriver::new(driver, Some(cs), &SpiConfig::new().baudrate(4.MHz().into()))?;
        let busy = PinDriver::input(busy, Pull::Up)?;
        Ok(Self {
            spi,
            dc: PinDriver::output(dc)?,
            rst: PinDriver::output(rst)?,
            busy,
            _sd_cs: sd_cs,
            frame: Frame(vec![0x11; FRAME_BYTES]),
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

    fn push(&mut self) -> Result<()> {
        self.rst.set_low()?;
        std::thread::sleep(Duration::from_millis(20));
        self.rst.set_high()?;
        std::thread::sleep(Duration::from_millis(10));
        self.wait("reset", Duration::from_secs(5))?;
        for (cmd, data) in INIT {
            self.command(*cmd, data)?;
        }
        self.command(0x04, &[])?; // power on
        self.wait("power on", Duration::from_secs(5))?;
        self.command(0x10, &[])?; // the frame
        self.dc.set_high()?;
        let frame = std::mem::take(&mut self.frame.0);
        let sent = frame
            .chunks(4096)
            .try_for_each(|chunk| self.spi.write(chunk));
        self.frame.0 = frame;
        sent?;
        self.command(0x12, &[0x00])?; // refresh
        self.wait("refresh", Duration::from_secs(60))?;
        self.command(0x02, &[0x00])?; // power off
        self.wait("power off", Duration::from_secs(5))?;
        self.command(0x07, &[0xA5])?; // deep sleep until the next reset
        Ok(())
    }
}

impl Screen for Epaper {
    fn wants(&self, view: &View, last: Option<&(View, Instant)>) -> bool {
        // Too slow to follow a hold, and a restart comes before a refresh would finish: the LED
        // says those.
        if matches!(view.phase, Phase::Holding(_) | Phase::Restarting) {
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
        if what(view) != what(drawn) || view.phase != drawn.phase {
            return true;
        }
        view.stats != drawn.stats && at.elapsed() >= EPAPER_COUNTS_EVERY
    }

    fn draw(&mut self, view: &View) -> Result<()> {
        let _ = super::render(&mut self.frame, view, &PALETTE, &EPAPER_LAYOUT);
        self.push()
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
