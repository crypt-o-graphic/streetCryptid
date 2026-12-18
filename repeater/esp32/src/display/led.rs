//! The board's LED, for what the screen cannot say quickly: the reTerminal's e-paper takes ~20 s
//! to redraw, so a held setup button and a restart show here. The reTerminal has one plain LED
//! (GPIO6, lit low); the dongle an APA102 RGB LED (data 40, clock 39), driven by hand: one LED,
//! a few bytes, ten times a second.
//!
//! | phase                 | plain LED             | RGB LED                 |
//! |-----------------------|-----------------------|-------------------------|
//! | starting              | slow blink            | dim white               |
//! | waiting for setup     | double blink          | blue, breathing         |
//! | online, owned         | off                   | dim green               |
//! | online, no owner      | blink every 2 s       | dim yellow              |
//! | button held           | fast blink            | red, faster as it fills |
//! | restarting            | on                    | red                     |
//! | updating              | slow blink            | purple                  |

use anyhow::Result;
use esp_idf_svc::hal::gpio::{Output, OutputPin, PinDriver};

use super::draw::Phase;

pub enum Led {
    /// Lit when its pin is low.
    Mono(PinDriver<'static, Output>),
    Apa102 {
        data: PinDriver<'static, Output>,
        clock: PinDriver<'static, Output>,
        last: Option<(u8, u8, u8)>,
    },
}

impl Led {
    #[allow(dead_code)]
    pub fn mono(pin: impl OutputPin + 'static) -> Result<Self> {
        let mut pin = PinDriver::output(pin)?;
        pin.set_high()?;
        Ok(Self::Mono(pin))
    }

    #[allow(dead_code)]
    pub fn apa102(data: impl OutputPin + 'static, clock: impl OutputPin + 'static) -> Result<Self> {
        let mut led = Self::Apa102 {
            data: PinDriver::output(data)?,
            clock: PinDriver::output(clock)?,
            last: None,
        };
        led.rgb(0, 0, 0);
        Ok(led)
    }

    /// Show `phase`; `tick` counts tenths of a second.
    pub fn show(&mut self, phase: &Phase, claimed: bool, tick: u32) {
        match self {
            Self::Mono(pin) => {
                let t = tick % 20;
                let on = match phase {
                    Phase::Starting | Phase::Updating(_) => t < 10,
                    Phase::Setup => t < 2 || (4..6).contains(&t),
                    Phase::Continue => t < 2,
                    Phase::Online => !claimed && t < 1,
                    Phase::Holding(_) => tick % 2 == 0,
                    Phase::Restarting { .. } => true,
                };
                let _ = if on { pin.set_low() } else { pin.set_high() };
            }
            Self::Apa102 { .. } => {
                // A triangle wave over 3 s, for breathing.
                let breath = {
                    let t = (tick % 30) as i32;
                    (if t < 15 { t } else { 30 - t }) as u8 * 6 + 8
                };
                let (r, g, b) = match phase {
                    Phase::Starting => (16, 16, 16),
                    Phase::Setup => (0, 0, breath),
                    Phase::Continue => (0, breath / 2, breath),
                    Phase::Online if claimed => (0, 24, 0),
                    Phase::Online => (24, 18, 0),
                    Phase::Holding(pct) => {
                        let period = 10u32.saturating_sub(u32::from(*pct) / 12).max(2);
                        if tick % period < period / 2 {
                            (255, 0, 0)
                        } else {
                            (24, 0, 0)
                        }
                    }
                    Phase::Restarting { .. } => (255, 0, 0),
                    Phase::Updating(_) => (40, 0, 40),
                };
                self.rgb(r, g, b);
            }
        }
    }

    fn rgb(&mut self, r: u8, g: u8, b: u8) {
        let Self::Apa102 { data, clock, last } = self else {
            return;
        };
        if *last == Some((r, g, b)) {
            return;
        }
        *last = Some((r, g, b));
        // Start frame, one LED (full global brightness; the colour carries the level), end frame.
        let frame = [0, 0, 0, 0, 0xFF, b, g, r, 0xFF, 0xFF, 0xFF, 0xFF];
        for byte in frame {
            for bit in (0..8).rev() {
                let _ = if byte >> bit & 1 == 1 {
                    data.set_high()
                } else {
                    data.set_low()
                };
                let _ = clock.set_high();
                let _ = clock.set_low();
            }
        }
    }
}
