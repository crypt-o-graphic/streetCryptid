//! What the board shows on its screen and its LED: that it is a streetCryptid repeater, its name,
//! and what it is doing. It is not a second setup path: setup is the app's Bluetooth flow, and the
//! screen only says the board is waiting for it (an open padlock), online and carrying, or that
//! its setup button is being held (red, with how long is left).
//!
//! Callers report what happens ([`setup_open`], [`online`], [`holding`], [`restarting`],
//! [`updating`]) and the phase follows from those; the counts (people carried, phones connected) are read from the
//! node by the `stats` function `main` hands to [`start`]. Each board's screen decides how often
//! it can redraw: the dongle's LCD at once, the reTerminal's e-paper (about 20 s a refresh, and a
//! limited number of them) only when the phase, name or claim changes, and for counts at most
//! every [`EPAPER_COUNTS_EVERY`].

use std::sync::Mutex;
use std::time::{Duration, Instant};

use embedded_graphics::mono_font::ascii::FONT_10X20;
use embedded_graphics::mono_font::{MonoFont, MonoTextStyle};
use embedded_graphics::prelude::*;
use embedded_graphics::primitives::{
    Arc, Circle, PrimitiveStyle, PrimitiveStyleBuilder, Rectangle, RoundedRectangle,
};
use embedded_graphics::text::{Baseline, Text};

#[cfg(feature = "reterminal-e1002")]
mod epaper;
#[cfg(feature = "t-dongle-s3-plus")]
mod lcd;
mod led;

/// Counts on the e-paper change at most this often (a refresh flashes the panel for ~20 s).
#[cfg(feature = "reterminal-e1002")]
pub const EPAPER_COUNTS_EVERY: Duration = Duration::from_secs(15 * 60);

/// What the board is doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Booting, joining Wi-Fi.
    Starting,
    /// Bluetooth setup is open, waiting for the app.
    Setup,
    /// On the network, its repeater running.
    Online,
    /// The setup button is held: percent of the hold done.
    Holding(u8),
    /// About to restart, for setup or an update.
    Restarting,
    /// Downloading an update: the version.
    Updating(String),
}

/// What the node says, for the screen.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Stats {
    pub name: Option<String>,
    pub claimed: bool,
    /// People whose trails it carries.
    pub carried: usize,
    /// Connections open now.
    pub connected: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct View {
    phase: Phase,
    stats: Stats,
    /// The endpoint id's first two bytes, hex: the name before it has one.
    short_id: String,
}

#[derive(Default)]
struct State {
    setup_open: bool,
    online: bool,
    /// Percent of a hold of the setup button, while it is held.
    holding: Option<u8>,
    restarting: bool,
    updating: Option<String>,
}

static STATE: Mutex<State> = Mutex::new(State {
    setup_open: false,
    online: false,
    holding: None,
    restarting: false,
    updating: None,
});

fn with(f: impl FnOnce(&mut State)) {
    if let Ok(mut s) = STATE.lock() {
        f(&mut s);
    }
}

/// Bluetooth setup opened or closed.
pub fn setup_open(open: bool) {
    with(|s| s.setup_open = open);
}

/// The repeater is running.
pub fn online() {
    with(|s| s.online = true);
}

/// The setup button is held, `percent` of the way; `None` once it is let go of.
pub fn holding(percent: Option<u8>) {
    with(|s| s.holding = percent.map(|p| p.min(100)));
}

/// The board is about to restart.
pub fn restarting() {
    with(|s| s.restarting = true);
}

/// Downloading firmware `version`; `None` when that is over without a restart.
pub fn updating(version: Option<String>) {
    with(|s| s.updating = version);
}

fn phase() -> Phase {
    let Ok(s) = STATE.lock() else {
        return Phase::Starting;
    };
    if s.restarting {
        Phase::Restarting
    } else if let Some(pct) = s.holding {
        Phase::Holding(pct)
    } else if let Some(v) = &s.updating {
        Phase::Updating(v.clone())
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
        .stack_size(8 * 1024)
        .spawn(move || run(screen, led, short_id, stats))?;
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
        };
        led.show(&view.phase, view.stats.claimed, tick);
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
        std::thread::sleep(Duration::from_millis(100));
    }
}

// ── drawing ─────────────────────────────────────────────────────────────────────────────────────

/// The colours a screen draws with, by role.
pub struct Palette<C> {
    pub bg: C,
    pub fg: C,
    pub muted: C,
    pub ok: C,
    pub wait: C,
    pub alert: C,
    pub alert_fg: C,
    pub setup: C,
}

/// Where things go: the dongle's 160x80 and the e-paper's 800x480 share one design at two scales.
pub struct Layout {
    /// Text sizes (font, integer scale): the wordmark, the name, status lines, small print.
    pub brand: (&'static MonoFont<'static>, u32),
    pub title: (&'static MonoFont<'static>, u32),
    pub line: (&'static MonoFont<'static>, u32),
    pub small: (&'static MonoFont<'static>, u32),
    pub margin: i32,
    /// Lines of setup instructions (the LCD has room for one).
    pub verbose: bool,
}

#[cfg(feature = "t-dongle-s3-plus")]
pub const LCD_LAYOUT: Layout = Layout {
    brand: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    title: (&FONT_10X20, 1),
    line: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    small: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    margin: 4,
    verbose: false,
};

#[cfg(feature = "reterminal-e1002")]
pub const EPAPER_LAYOUT: Layout = Layout {
    brand: (&FONT_10X20, 2),
    title: (&FONT_10X20, 4),
    line: (&embedded_graphics::mono_font::ascii::FONT_7X13_BOLD, 3),
    small: (&FONT_10X20, 1),
    margin: 40,
    verbose: true,
};

fn line_height(t: (&MonoFont, u32)) -> i32 {
    (t.0.character_size.height * t.1) as i32
}

fn fits(t: (&MonoFont, u32), width: i32) -> usize {
    (width / (t.0.character_size.width * t.1) as i32).max(1) as usize
}

/// `s`, cut to `max` characters with an ellipsis (ASCII: the fonts have nothing else).
fn clip(s: &str, max: usize) -> String {
    let ascii: String = s
        .chars()
        .map(|c| if c.is_ascii() { c } else { '?' })
        .collect();
    if ascii.len() <= max {
        ascii
    } else {
        format!("{}...", &ascii[..max.saturating_sub(3)])
    }
}

/// Draw `s` with its top-left at `at`, `t.1` times the font's size.
fn text<D: DrawTarget>(
    d: &mut D,
    s: &str,
    at: Point,
    t: (&'static MonoFont<'static>, u32),
    color: D::Color,
) -> Result<(), D::Error> {
    let mut scaled = Scaled {
        inner: d,
        k: t.1,
        origin: at,
    };
    Text::with_baseline(
        s,
        Point::zero(),
        MonoTextStyle::new(t.0, color),
        Baseline::Top,
    )
    .draw(&mut scaled)?;
    Ok(())
}

/// A draw target `k` times larger: each pixel a `k` by `k` square. Text larger than the fonts.
struct Scaled<'a, D> {
    inner: &'a mut D,
    k: u32,
    origin: Point,
}

impl<D: DrawTarget> DrawTarget for Scaled<'_, D> {
    type Color = D::Color;
    type Error = D::Error;

    fn draw_iter<I: IntoIterator<Item = Pixel<Self::Color>>>(
        &mut self,
        pixels: I,
    ) -> Result<(), D::Error> {
        let k = self.k as i32;
        for Pixel(p, c) in pixels {
            let at = self.origin + Point::new(p.x * k, p.y * k);
            self.inner
                .fill_solid(&Rectangle::new(at, Size::new_equal(self.k)), c)?;
        }
        Ok(())
    }
}

impl<D: DrawTarget> OriginDimensions for Scaled<'_, D> {
    fn size(&self) -> Size {
        self.inner.bounding_box().size / self.k
    }
}

/// A padlock `size` tall with its top-left at `at`: open while the board waits for setup.
fn padlock<D: DrawTarget>(
    d: &mut D,
    at: Point,
    size: u32,
    open: bool,
    color: D::Color,
    bg: D::Color,
) -> Result<(), D::Error> {
    let s = size as i32;
    let stroke = (size / 8).max(2);
    let body_top = at.y + s * 45 / 100;
    let body = Rectangle::new(Point::new(at.x, body_top), Size::new(size, size * 55 / 100));
    RoundedRectangle::with_equal_corners(body, Size::new_equal((size / 10).max(1)))
        .into_styled(PrimitiveStyle::with_fill(color))
        .draw(d)?;
    // The shackle: an arch over the body, lifted and swung off one side when open.
    let arch = (size * 60 / 100) as i32;
    let left = at.x + (s - arch) / 2;
    let lift = if open { s * 18 / 100 } else { 0 };
    let top = at.y - lift;
    let style = PrimitiveStyleBuilder::new()
        .stroke_color(color)
        .stroke_width(stroke)
        .build();
    Arc::new(Point::new(left, top), arch as u32, 180.0.deg(), 180.0.deg())
        .into_styled(style)
        .draw(d)?;
    let leg_top = Point::new(left + stroke as i32 / 2, top + arch / 2);
    embedded_graphics::primitives::Line::new(leg_top, Point::new(leg_top.x, body_top))
        .into_styled(style)
        .draw(d)?;
    let right = left + arch - stroke as i32 / 2 - 1;
    let right_end = if open {
        top + arch / 2 + s * 8 / 100
    } else {
        body_top
    };
    embedded_graphics::primitives::Line::new(
        Point::new(right, top + arch / 2),
        Point::new(right, right_end),
    )
    .into_styled(style)
    .draw(d)?;
    // The keyhole.
    let hole = (size / 7).max(2);
    Circle::new(
        Point::new(at.x + (s - hole as i32) / 2, body_top + s * 15 / 100),
        hole,
    )
    .into_styled(PrimitiveStyle::with_fill(bg))
    .draw(d)?;
    Ok(())
}

/// Draw `view` on a whole screen.
fn render<D: DrawTarget>(
    d: &mut D,
    view: &View,
    p: &Palette<D::Color>,
    l: &Layout,
) -> Result<(), D::Error>
where
    D::Color: Copy,
{
    let size = d.bounding_box().size;
    let (w, h) = (size.width as i32, size.height as i32);
    let m = l.margin;
    let inner = w - 2 * m;

    // Holding the button and restarting take the whole screen, in red: hard to miss.
    match &view.phase {
        Phase::Holding(pct) => {
            d.clear(p.alert)?;
            text(d, "Keep holding", Point::new(m, m), l.title, p.alert_fg)?;
            let sub = if l.verbose {
                "to set this repeater up again"
            } else {
                "to set up again"
            };
            text(
                d,
                sub,
                Point::new(m, m + line_height(l.title) + m / 2),
                l.line,
                p.alert_fg,
            )?;
            let bar_h = (h / 10).max(6);
            let bar = Rectangle::new(
                Point::new(m, h - m - bar_h),
                Size::new(inner as u32, bar_h as u32),
            );
            bar.into_styled(
                PrimitiveStyleBuilder::new()
                    .stroke_color(p.alert_fg)
                    .stroke_width(1)
                    .build(),
            )
            .draw(d)?;
            let done = (inner as u32 * u32::from(*pct) / 100).max(1);
            Rectangle::new(bar.top_left, Size::new(done, bar_h as u32))
                .into_styled(PrimitiveStyle::with_fill(p.alert_fg))
                .draw(d)?;
            return Ok(());
        }
        Phase::Restarting => {
            d.clear(p.alert)?;
            text(d, "Restarting", Point::new(m, m), l.title, p.alert_fg)?;
            return Ok(());
        }
        _ => {}
    }

    d.clear(p.bg)?;
    let mut y = m;
    text(d, "streetCryptid", Point::new(m, y), l.brand, p.muted)?;
    y += line_height(l.brand) + m / 2;

    let name = view
        .stats
        .name
        .clone()
        .unwrap_or_else(|| format!("Repeater {}", view.short_id));
    text(
        d,
        &clip(&name, fits(l.title, inner)),
        Point::new(m, y),
        l.title,
        p.fg,
    )?;
    y += line_height(l.title) + m / 2;

    let line_h = line_height(l.line);
    let dot = (line_h * 6 / 10).max(4);
    let status = |d: &mut D, y: i32, color: D::Color, s: &str| -> Result<(), D::Error> {
        Circle::new(Point::new(m, y + (line_h - dot) / 2), dot as u32)
            .into_styled(PrimitiveStyle::with_fill(color))
            .draw(d)?;
        let x = m + dot + dot / 2;
        text(
            d,
            &clip(s, fits(l.line, w - m - x)),
            Point::new(x, y),
            l.line,
            p.fg,
        )
    };

    match &view.phase {
        Phase::Starting => {
            status(d, y, p.muted, "Starting")?;
        }
        Phase::Setup => {
            let icon = if l.verbose {
                line_h * 2
            } else {
                line_h + line_h / 2
            };
            padlock(
                d,
                Point::new(m, y + icon / 5),
                icon as u32,
                true,
                p.setup,
                p.bg,
            )?;
            let x = m + icon + icon / 3;
            text(d, "Ready to set up", Point::new(x, y), l.line, p.fg)?;
            if l.verbose {
                for (i, s) in [
                    "In the streetCryptid app: Settings > Repeaters",
                    "> Add a repeater > New board over Bluetooth",
                ]
                .iter()
                .enumerate()
                {
                    let ty = y + line_h + m / 3 + i as i32 * line_height(l.small) * 3 / 2;
                    text(d, s, Point::new(x, ty), l.small, p.muted)?;
                }
            } else {
                text(
                    d,
                    "in the app",
                    Point::new(x, y + line_h + 2),
                    l.small,
                    p.muted,
                )?;
            }
        }
        Phase::Online if !view.stats.claimed => {
            status(d, y, p.wait, "Online, no owner yet")?;
        }
        Phase::Online => {
            // A closed padlock: owned, where setup showed an open one.
            padlock(
                d,
                Point::new(m, y + line_h / 8),
                (line_h * 9 / 10) as u32,
                false,
                p.ok,
                p.bg,
            )?;
            let x = m + line_h + line_h / 3;
            text(d, "Online", Point::new(x, y), l.line, p.fg)?;
            let s = &view.stats;
            let counts = format!(
                "{} {} carried, {} connected",
                s.carried,
                if s.carried == 1 { "person" } else { "people" },
                s.connected
            );
            let short = format!("{} carried, {} conn.", s.carried, s.connected);
            let cy = y + line_h + m / 2;
            let fit = fits(l.line, inner);
            text(
                d,
                if counts.len() <= fit { &counts } else { &short },
                Point::new(m, cy),
                l.line,
                p.muted,
            )?;
        }
        Phase::Updating(version) => {
            status(d, y, p.setup, &format!("Updating to {version}"))?;
        }
        Phase::Holding(_) | Phase::Restarting => unreachable!("drawn above"),
    }

    if l.verbose {
        let foot = format!(
            "{} - firmware {} - {}",
            view.short_id,
            crate::update::VERSION,
            crate::board::NAME
        );
        text(
            d,
            &foot,
            Point::new(m, h - m - line_height(l.small)),
            l.small,
            p.muted,
        )?;
    }
    Ok(())
}
