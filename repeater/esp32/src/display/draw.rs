//! What each screen looks like, apart from any hardware: a [`View`] drawn on any
//! `embedded-graphics` target, at the dongle's 160x80 or the e-paper's 800x480 ([`Layout`]). Kept
//! free of the rest of the firmware so it can be drawn on a computer to look at.

use embedded_graphics::mono_font::{MonoFont, MonoTextStyle};
use embedded_graphics::prelude::*;
use embedded_graphics::primitives::{
    Arc, Circle, Line, PrimitiveStyle, PrimitiveStyleBuilder, Rectangle, RoundedRectangle,
};
use embedded_graphics::text::{Baseline, Text};

/// What the board is doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Booting, joining Wi-Fi.
    Starting,
    /// Bluetooth setup is open, waiting for a phone: the QR code.
    Setup,
    /// A phone has started setting it up; nothing changes on the screen until it is done.
    Continue,
    /// On the network, its repeater running.
    Online,
    /// The setup button is held: percent of the hold done.
    Holding(u8),
    /// About to restart; `into_setup` when the button (or the console) asked for setup, which the
    /// screen shows already, so it is what the board wakes up to.
    Restarting { into_setup: bool },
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
pub struct View {
    pub phase: Phase,
    pub stats: Stats,
    /// The endpoint id's first two bytes, hex: the name before it has one, and the one its
    /// Bluetooth name ends with.
    pub short_id: String,
    /// What the setup QR code opens: the app's Bluetooth setup, for this board.
    pub setup_link: String,
    /// The small print at the bottom of a large screen: firmware and board.
    pub footer: String,
}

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
    /// The logo's eyes.
    pub accent: C,
    /// Light and dark whatever the background: a QR code is dark on light to be read.
    pub paper: C,
    pub ink: C,
}

/// Where things go: the dongle's 160x80 and the e-paper's 800x480 share one design at two scales.
pub struct Layout {
    /// Text sizes (font, integer scale): the wordmark, the name, status lines, small print.
    pub brand: (&'static MonoFont<'static>, u32),
    pub title: (&'static MonoFont<'static>, u32),
    pub line: (&'static MonoFont<'static>, u32),
    pub small: (&'static MonoFont<'static>, u32),
    pub margin: i32,
    /// Room for sentences, and a footer (the e-paper); the LCD has room for words.
    pub verbose: bool,
}

/// The dongle's 160x80 LCD.
#[allow(dead_code)]
pub const LCD_LAYOUT: Layout = Layout {
    brand: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    title: (&embedded_graphics::mono_font::ascii::FONT_10X20, 1),
    line: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    small: (&embedded_graphics::mono_font::ascii::FONT_6X10, 1),
    margin: 4,
    verbose: false,
};

/// The reTerminal's 800x480 e-paper.
#[allow(dead_code)]
pub const EPAPER_LAYOUT: Layout = Layout {
    brand: (&embedded_graphics::mono_font::ascii::FONT_10X20, 2),
    title: (&embedded_graphics::mono_font::ascii::FONT_10X20, 4),
    line: (&embedded_graphics::mono_font::ascii::FONT_7X13_BOLD, 3),
    small: (&embedded_graphics::mono_font::ascii::FONT_10X20, 1),
    margin: 40,
    verbose: true,
};

fn line_height(t: (&MonoFont, u32)) -> i32 {
    (t.0.character_size.height * t.1) as i32
}

fn text_width(s: &str, t: (&MonoFont, u32)) -> i32 {
    (s.len() as u32 * t.0.character_size.width * t.1) as i32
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

/// [`text`], centred on `cx`.
fn centred<D: DrawTarget>(
    d: &mut D,
    s: &str,
    cx: i32,
    y: i32,
    t: (&'static MonoFont<'static>, u32),
    color: D::Color,
) -> Result<(), D::Error> {
    text(d, s, Point::new(cx - text_width(s, t) / 2, y), t, color)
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

/// A padlock `size` tall with its top-left at `at`: closed once the board is owned.
fn padlock<D: DrawTarget>(
    d: &mut D,
    at: Point,
    size: u32,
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
    // The shackle: an arch over the body.
    let arch = (size * 60 / 100) as i32;
    let left = at.x + (s - arch) / 2;
    let style = PrimitiveStyleBuilder::new()
        .stroke_color(color)
        .stroke_width(stroke)
        .build();
    Arc::new(
        Point::new(left, at.y),
        arch as u32,
        180.0.deg(),
        180.0.deg(),
    )
    .into_styled(style)
    .draw(d)?;
    let leg_top = at.y + arch / 2;
    let right = left + arch - stroke as i32 / 2 - 1;
    for x in [left + stroke as i32 / 2, right] {
        Line::new(Point::new(x, leg_top), Point::new(x, body_top))
            .into_styled(style)
            .draw(d)?;
    }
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

// ── the logo ────────────────────────────────────────────────────────────────────────────────────

/// One stroke of the mothman sigil, in the 1024-unit space of `assets/images/mothman-logo.svg`.
enum Stroke {
    Line([f32; 4]),
    /// Quadratic: start, control, end.
    Quad([f32; 6]),
    /// Cubic: start, two controls, end.
    Cubic([f32; 8]),
    /// A filled dot: centre, radius, whether it is an eye (the one accent colour).
    Dot([f32; 3], bool),
}

/// The app's logo (`mothman-logo.svg`, from the `mothman` cryptid preset), stroke for stroke.
const SIGIL: &[Stroke] = &[
    Stroke::Line([261.12, 275.12, 314.88, 370.88]),
    Stroke::Dot([352.0, 323.0, 16.74], false),
    Stroke::Dot([672.0, 323.0, 16.74], false),
    Stroke::Line([709.12, 370.88, 762.88, 275.12]),
    Stroke::Line([325.12, 401.12, 378.88, 496.88]),
    Stroke::Quad([428.8, 401.12, 387.84, 449.0, 428.8, 496.88]),
    Stroke::Dot([480.0, 441.44, 17.28], true),
    Stroke::Dot([544.0, 441.44, 17.28], true),
    Stroke::Quad([595.2, 401.12, 636.16, 449.0, 595.2, 496.88]),
    Stroke::Line([645.12, 496.88, 698.88, 401.12]),
    Stroke::Quad([403.2, 527.12, 444.16, 575.0, 403.2, 622.88]),
    Stroke::Cubic([449.28, 575.0, 463.36, 555.0, 472.32, 555.0, 480.0, 575.0]),
    Stroke::Cubic([480.0, 575.0, 487.68, 595.0, 496.64, 595.0, 510.72, 575.0]),
    Stroke::Cubic([513.28, 575.0, 527.36, 555.0, 536.32, 555.0, 544.0, 575.0]),
    Stroke::Cubic([544.0, 575.0, 551.68, 595.0, 560.64, 595.0, 574.72, 575.0]),
    Stroke::Quad([620.8, 527.12, 579.84, 575.0, 620.8, 622.88]),
    Stroke::Line([325.12, 748.88, 378.88, 653.12]),
    Stroke::Line([386.0, 748.88, 446.0, 748.88]),
    Stroke::Line([480.0, 653.12, 480.0, 748.88]),
    Stroke::Line([544.0, 653.12, 544.0, 748.88]),
    Stroke::Line([578.0, 748.88, 638.0, 748.88]),
    Stroke::Line([645.12, 653.12, 698.88, 748.88]),
];
const SIGIL_STROKE: f32 = 27.0;
/// The sigil's extent, strokes included: x 247..777, y 261..763, centred on (512, 512).
const SIGIL_SPAN: f32 = 530.0;

/// The sigil `size` across, centred on `centre`.
fn sigil<D: DrawTarget>(
    d: &mut D,
    centre: Point,
    size: u32,
    ink: D::Color,
    accent: D::Color,
) -> Result<(), D::Error>
where
    D::Color: Copy,
{
    let k = size as f32 / SIGIL_SPAN;
    let at = |x: f32, y: f32| {
        Point::new(
            centre.x + ((x - 512.0) * k).round() as i32,
            centre.y + ((y - 512.0) * k).round() as i32,
        )
    };
    let width = ((SIGIL_STROKE * k).round() as u32).max(1);
    // Round caps and joins: a dot at every point of the polyline.
    let poly = |d: &mut D, pts: &[Point]| -> Result<(), D::Error> {
        for pair in pts.windows(2) {
            Line::new(pair[0], pair[1])
                .into_styled(PrimitiveStyle::with_stroke(ink, width))
                .draw(d)?;
        }
        if width > 2 {
            for p in pts {
                Circle::with_center(*p, width)
                    .into_styled(PrimitiveStyle::with_fill(ink))
                    .draw(d)?;
            }
        }
        Ok(())
    };
    const STEPS: usize = 8;
    for stroke in SIGIL {
        match *stroke {
            Stroke::Line([x1, y1, x2, y2]) => poly(d, &[at(x1, y1), at(x2, y2)])?,
            Stroke::Quad([x0, y0, cx, cy, x1, y1]) => {
                let pts: Vec<Point> = (0..=STEPS)
                    .map(|i| {
                        let t = i as f32 / STEPS as f32;
                        let u = 1.0 - t;
                        at(
                            u * u * x0 + 2.0 * u * t * cx + t * t * x1,
                            u * u * y0 + 2.0 * u * t * cy + t * t * y1,
                        )
                    })
                    .collect();
                poly(d, &pts)?;
            }
            Stroke::Cubic([x0, y0, ax, ay, bx, by, x1, y1]) => {
                let pts: Vec<Point> = (0..=STEPS)
                    .map(|i| {
                        let t = i as f32 / STEPS as f32;
                        let u = 1.0 - t;
                        let (a, b, c, e) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
                        at(
                            a * x0 + b * ax + c * bx + e * x1,
                            a * y0 + b * ay + c * by + e * y1,
                        )
                    })
                    .collect();
                poly(d, &pts)?;
            }
            Stroke::Dot([x, y, r], eye) => {
                let diameter = ((2.0 * r * k).round() as u32).max(2);
                Circle::with_center(at(x, y), diameter)
                    .into_styled(PrimitiveStyle::with_fill(if eye { accent } else { ink }))
                    .draw(d)?;
            }
        }
    }
    Ok(())
}

/// A phone's outline `size` wide (twice as tall), top-left at `at`, with the logo on its screen.
fn phone<D: DrawTarget>(
    d: &mut D,
    at: Point,
    width: u32,
    p: &Palette<D::Color>,
) -> Result<(), D::Error>
where
    D::Color: Copy,
{
    let height = width * 2;
    let stroke = (width / 22).max(1);
    let body = Rectangle::new(at, Size::new(width, height));
    RoundedRectangle::with_equal_corners(body, Size::new_equal(width / 6))
        .into_styled(
            PrimitiveStyleBuilder::new()
                .stroke_color(p.fg)
                .stroke_width(stroke)
                .build(),
        )
        .draw(d)?;
    let w = width as i32;
    let h = height as i32;
    // The earpiece, and the home bar.
    if width >= 40 {
        let slot = |d: &mut D, y: i32, len: i32| {
            RoundedRectangle::with_equal_corners(
                Rectangle::new(
                    Point::new(at.x + (w - len) / 2, y),
                    Size::new(len as u32, stroke.max(2)),
                ),
                Size::new_equal(stroke),
            )
            .into_styled(PrimitiveStyle::with_fill(p.fg))
            .draw(d)
        };
        slot(d, at.y + h / 18, w / 4)?;
        slot(d, at.y + h - h / 18 - stroke as i32, w / 3)?;
    }
    sigil(
        d,
        Point::new(at.x + w / 2, at.y + h / 2),
        width * 17 / 20,
        p.fg,
        p.accent,
    )
}

/// The QR code for `data`, as large as fits a `side` square at `at`, on a light quiet zone.
/// Returns the square actually used.
fn qr<D: DrawTarget>(
    d: &mut D,
    data: &str,
    at: Point,
    side: u32,
    p: &Palette<D::Color>,
) -> Result<Rectangle, D::Error>
where
    D::Color: Copy,
{
    let Ok(code) = qrcode::QrCode::with_error_correction_level(data, qrcode::EcLevel::L) else {
        return Ok(Rectangle::new(at, Size::zero()));
    };
    let modules = code.width() as u32;
    // Two modules of quiet zone: the light paper around it is what a camera finds it by.
    let quiet = 2;
    let px = (side / (modules + 2 * quiet)).max(1);
    let total = px * (modules + 2 * quiet);
    let origin = at + Point::new_equal(((side - total.min(side)) / 2) as i32);
    let square = Rectangle::new(origin, Size::new_equal(total));
    d.fill_solid(&square, p.paper)?;
    for (i, c) in code.to_colors().iter().enumerate() {
        if *c == qrcode::Color::Dark {
            let (x, y) = (i as u32 % modules, i as u32 / modules);
            d.fill_solid(
                &Rectangle::new(
                    origin + Point::new(((x + quiet) * px) as i32, ((y + quiet) * px) as i32),
                    Size::new_equal(px),
                ),
                p.ink,
            )?;
        }
    }
    Ok(square)
}

// ── screens ─────────────────────────────────────────────────────────────────────────────────────

/// Draw `view` on a whole screen.
pub fn render<D: DrawTarget>(
    d: &mut D,
    view: &View,
    p: &Palette<D::Color>,
    l: &Layout,
) -> Result<(), D::Error>
where
    D::Color: Copy,
{
    match &view.phase {
        // Holding the button takes the whole screen, in red: hard to miss.
        Phase::Holding(pct) => holding(d, *pct, p, l),
        Phase::Restarting { into_setup: false } => {
            d.clear(p.alert)?;
            text(
                d,
                "Restarting",
                Point::new(l.margin, l.margin),
                l.title,
                p.alert_fg,
            )
        }
        // What it restarts into, so the screen is already right when it wakes.
        Phase::Setup | Phase::Restarting { into_setup: true } => setup(d, view, p, l),
        Phase::Continue => continue_on_phone(d, view, p, l),
        Phase::Starting | Phase::Online | Phase::Updating(_) => status(d, view, p, l),
    }
}

fn holding<D: DrawTarget>(
    d: &mut D,
    pct: u8,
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
    let done = (inner as u32 * u32::from(pct) / 100).max(1);
    Rectangle::new(bar.top_left, Size::new(done, bar_h as u32))
        .into_styled(PrimitiveStyle::with_fill(p.alert_fg))
        .draw(d)?;
    Ok(())
}

/// Waiting for a phone: the logo in a phone, and the QR code that opens setup in the app.
fn setup<D: DrawTarget>(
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
    d.clear(p.bg)?;
    let id = format!("Repeater {}", view.short_id);
    if l.verbose {
        // Phone on the left third, QR code with its words on the right.
        let phone_w = ((h - 2 * m) / 2) as u32;
        phone(d, Point::new(m + 40, m), phone_w, p)?;
        let words = line_height(l.line) + line_height(l.small) + m;
        let side = (h - 2 * m - words) as u32;
        let qx = w - m - 40 - side as i32;
        let square = qr(d, &view.setup_link, Point::new(qx, m), side, p)?;
        let cx = square.center().x;
        let mut y = square.bottom_right().map_or(m, |b| b.y) + m / 2;
        centred(d, "Scan to set up", cx, y, l.line, p.fg)?;
        y += line_height(l.line) + m / 4;
        centred(d, &id, cx, y, l.small, p.muted)?;
    } else {
        // Phone, QR code, and the words beside them.
        let phone_w = ((h - 2 * m) / 2) as u32;
        phone(d, Point::new(m, m), phone_w, p)?;
        let side = h as u32;
        let qx = m + phone_w as i32 + m;
        let square = qr(d, &view.setup_link, Point::new(qx, 0), side, p)?;
        let x = square.bottom_right().map_or(qx, |b| b.x) + m;
        let lh = line_height(l.small);
        let mut y = (h - 4 * lh) / 2;
        for s in ["Scan", "to set", "up"] {
            text(d, s, Point::new(x, y), l.small, p.fg)?;
            y += lh;
        }
        text(
            d,
            &view.short_id,
            Point::new(x, y + lh / 2),
            l.small,
            p.muted,
        )?;
    }
    Ok(())
}

/// A phone has the board: everything happens there now.
fn continue_on_phone<D: DrawTarget>(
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
    d.clear(p.bg)?;
    let phone_w = ((h - 2 * m) / 2) as u32;
    let left = if l.verbose { m + 40 } else { m };
    phone(d, Point::new(left, m), phone_w, p)?;
    let x = left + phone_w as i32 + if l.verbose { 80 } else { m * 2 };
    let room = w - x - m;
    if l.verbose {
        // A size down from the name's, to fit beside the phone.
        let big = (l.title.0, (l.title.1 - 1).max(1));
        let th = line_height(big);
        let mut y = h / 2 - th - m / 2;
        text(d, "Continue on", Point::new(x, y), big, p.fg)?;
        y += th;
        text(d, "your phone", Point::new(x, y), big, p.fg)?;
        y += th + m / 2;
        text(
            d,
            &clip(&format!("Repeater {}", view.short_id), fits(l.small, room)),
            Point::new(x, y),
            l.small,
            p.muted,
        )?;
    } else {
        let lh = line_height(l.line);
        let mut y = (h - 4 * lh) / 2;
        for s in ["Continue", "on your", "phone"] {
            text(d, s, Point::new(x, y), l.line, p.fg)?;
            y += lh;
        }
        text(
            d,
            &view.short_id,
            Point::new(x, y + lh / 2),
            l.small,
            p.muted,
        )?;
    }
    Ok(())
}

/// Starting, online (owned or not), updating: the wordmark, its name, and a status line.
fn status<D: DrawTarget>(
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
        Phase::Online if !view.stats.claimed => {
            status(d, y, p.wait, "Online, no owner yet")?;
        }
        Phase::Online => {
            padlock(
                d,
                Point::new(m, y + line_h / 8),
                (line_h * 9 / 10) as u32,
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
        _ => {
            status(d, y, p.muted, "Starting")?;
        }
    }

    if l.verbose {
        text(
            d,
            &format!("{} - {}", view.short_id, view.footer),
            Point::new(m, h - m - line_height(l.small)),
            l.small,
            p.muted,
        )?;
    }
    Ok(())
}
