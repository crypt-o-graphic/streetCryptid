//! The T-Dongle-S3 Plus's 0.96" LCD: an ST7735, 80x160 drawn landscape at 160x80, RGB565 over
//! SPI2, backlight on GPIO38 (active low). The init sequence, the offsets (1, 26), inversion and
//! BGR order are LilyGO's (`examples/factory_screen`, `esp_lcd_st7735.c`). Untested on hardware:
//! if the picture is shifted or mirrored, `MADCTL` and `GAP` are what to change.
//!
//! It redraws whenever what it shows changes, which is cheap: 25 KB at 20 MHz is ~10 ms.

use std::time::{Duration, Instant};

use anyhow::Result;
use embedded_graphics::pixelcolor::raw::RawU16;
use embedded_graphics::pixelcolor::Rgb565;
use embedded_graphics::prelude::*;
use esp_idf_svc::hal::gpio::{
    AnyIOPin, Gpio1, Gpio2, Gpio3, Gpio38, Gpio4, Gpio5, Output, PinDriver,
};
use esp_idf_svc::hal::spi::{
    config::Config as SpiConfig, SpiDeviceDriver, SpiDriver, SpiDriverConfig, SPI2,
};
use esp_idf_svc::hal::units::FromValueType;

use super::draw::{render, Palette, View, LCD_LAYOUT};
use super::Screen;

const WIDTH: u32 = 160;
const HEIGHT: u32 = 80;
/// Where the visible 160x80 starts in the controller's memory: columns, rows.
const GAP: (u16, u16) = (1, 26);
/// Row/column exchange (landscape), rows mirrored, BGR.
const MADCTL: u8 = 0x20 | 0x80 | 0x08;

const PALETTE: Palette<Rgb565> = Palette {
    bg: Rgb565::BLACK,
    fg: Rgb565::WHITE,
    muted: Rgb565::new(18, 36, 18),
    ok: Rgb565::GREEN,
    wait: Rgb565::YELLOW,
    alert: Rgb565::RED,
    alert_fg: Rgb565::WHITE,
    setup: Rgb565::new(6, 40, 31),
    // The app logo's amber (#C6791A).
    accent: Rgb565::new(24, 30, 3),
    paper: Rgb565::WHITE,
    ink: Rgb565::BLACK,
};

/// LilyGO's start-up, then our orientation and 16-bit colour.
const INIT: &[(u8, &[u8], u64)] = &[
    (0x01, &[], 150),               // software reset
    (0x11, &[], 255),               // out of sleep
    (0xB1, &[0x05, 0x3A, 0x3A], 0), // frame rate
    (0xB2, &[0x05, 0x3A, 0x3A], 0),
    (0xB3, &[0x05, 0x3A, 0x3A, 0x05, 0x3A, 0x3A], 0),
    (0xB4, &[0x03], 0),             // inversion control
    (0xC0, &[0x62, 0x02, 0x04], 0), // power
    (0xC1, &[0xC0], 0),
    (0xC2, &[0x0D, 0x00], 0),
    (0xC3, &[0x8D, 0x6A], 0),
    (0xC4, &[0x8D, 0xEE], 0),
    (0xC5, &[0x0E], 0), // VCOM
    (0x21, &[], 0),     // inversion on
    (0x3A, &[0x05], 0), // 16 bits a pixel
    (0x36, &[MADCTL], 0),
    (
        0xE0,
        &[
            0x10, 0x0E, 0x02, 0x03, 0x0E, 0x07, 0x02, 0x07, 0x0A, 0x12, 0x27, 0x37, 0x00, 0x0D,
            0x0E, 0x10,
        ],
        0,
    ),
    (
        0xE1,
        &[
            0x10, 0x0E, 0x03, 0x03, 0x0F, 0x06, 0x02, 0x08, 0x0A, 0x13, 0x26, 0x36, 0x00, 0x0D,
            0x0E, 0x10,
        ],
        0,
    ),
    (0x13, &[], 10),  // normal display
    (0x29, &[], 100), // display on
];

pub struct Lcd {
    spi: SpiDeviceDriver<'static, SpiDriver<'static>>,
    dc: PinDriver<'static, Output>,
    _rst: PinDriver<'static, Output>,
    _backlight: PinDriver<'static, Output>,
    frame: Frame,
}

impl Lcd {
    pub fn new(
        spi2: SPI2<'static>,
        sclk: Gpio5<'static>,
        mosi: Gpio3<'static>,
        cs: Gpio4<'static>,
        dc: Gpio2<'static>,
        rst: Gpio1<'static>,
        backlight: Gpio38<'static>,
    ) -> Result<Self> {
        let driver = SpiDriver::new(
            spi2,
            sclk,
            mosi,
            None::<AnyIOPin<'static>>,
            &SpiDriverConfig::new(),
        )?;
        let spi = SpiDeviceDriver::new(
            driver,
            Some(cs),
            &SpiConfig::new().baudrate(20.MHz().into()),
        )?;
        let mut rst = PinDriver::output(rst)?;
        rst.set_low()?;
        std::thread::sleep(Duration::from_millis(20));
        rst.set_high()?;
        std::thread::sleep(Duration::from_millis(120));
        let mut lcd = Self {
            spi,
            dc: PinDriver::output(dc)?,
            _rst: rst,
            _backlight: PinDriver::output(backlight)?,
            frame: Frame(vec![0; (WIDTH * HEIGHT * 2) as usize]),
        };
        for (cmd, data, delay) in INIT {
            lcd.command(*cmd, data)?;
            if *delay > 0 {
                std::thread::sleep(Duration::from_millis(*delay));
            }
        }
        lcd.push()?;
        lcd._backlight.set_low()?; // on
        Ok(lcd)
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

    fn push(&mut self) -> Result<()> {
        let (x0, y0) = GAP;
        let (x1, y1) = (x0 + WIDTH as u16 - 1, y0 + HEIGHT as u16 - 1);
        self.command(
            0x2A,
            &[(x0 >> 8) as u8, x0 as u8, (x1 >> 8) as u8, x1 as u8],
        )?;
        self.command(
            0x2B,
            &[(y0 >> 8) as u8, y0 as u8, (y1 >> 8) as u8, y1 as u8],
        )?;
        self.command(0x2C, &[])?;
        self.dc.set_high()?;
        let frame = std::mem::take(&mut self.frame.0);
        let sent = frame
            .chunks(4096)
            .try_for_each(|chunk| self.spi.write(chunk));
        self.frame.0 = frame;
        sent?;
        Ok(())
    }
}

impl Screen for Lcd {
    fn wants(&self, view: &View, last: Option<&(View, Instant)>) -> bool {
        last.is_none_or(|(drawn, _)| drawn != view)
    }

    fn draw(&mut self, view: &View) -> Result<()> {
        let _ = render(&mut self.frame, view, &PALETTE, &LCD_LAYOUT);
        self.push()
    }
}

/// The frame, big-endian RGB565 as the controller takes it.
struct Frame(Vec<u8>);

impl OriginDimensions for Frame {
    fn size(&self) -> Size {
        Size::new(WIDTH, HEIGHT)
    }
}

impl DrawTarget for Frame {
    type Color = Rgb565;
    type Error = core::convert::Infallible;

    fn draw_iter<I: IntoIterator<Item = Pixel<Rgb565>>>(
        &mut self,
        pixels: I,
    ) -> Result<(), Self::Error> {
        for Pixel(p, c) in pixels {
            if p.x < 0 || p.y < 0 || p.x >= WIDTH as i32 || p.y >= HEIGHT as i32 {
                continue;
            }
            let i = 2 * (p.y as usize * WIDTH as usize + p.x as usize);
            self.0[i..i + 2].copy_from_slice(&RawU16::from(c).into_inner().to_be_bytes());
        }
        Ok(())
    }

    fn clear(&mut self, color: Rgb565) -> Result<(), Self::Error> {
        let px = RawU16::from(color).into_inner().to_be_bytes();
        for chunk in self.0.chunks_exact_mut(2) {
            chunk.copy_from_slice(&px);
        }
        Ok(())
    }
}
