//! The map a widget draws, made here once so that an iPhone and an Android phone show the
//! same picture.
//!
//! A widget is not the app's map: no Skia, no JavaScript, about 30 MB of memory on iOS. What
//! it shows is the app's ground as a field of dots, the way the design draws it: streets,
//! water and parks sampled on a grid, the hexes we have walked lit, and pins on top. This
//! module turns map tiles into those pixels (RGBA), and the platform code only puts the
//! bitmap on screen and draws text and markers over it.
//!
//! Three rules, all about where a friend is:
//!
//! - **Tiles are asked for the way the app asks**: one whole z10 bundle (about 40 km across),
//!   never the tile a friend stands in (`config.ts`, "fine child XYZ coordinates never leave
//!   the app"). The server learns a region and nothing finer.
//! - **The tile cache holds the bundles today's positions need and no others.** A bundle
//!   left behind after a friend has moved on is a record of where they were. Every pass
//!   deletes what it did not use ([`TileCache::keep_only`]).
//! - **Stops are computed from the positions in hand and never stored.** Which friends form a
//!   group is decided again on each refresh; nothing remembers a friend's usual place.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use h3o::{CellIndex, LatLng, Resolution};

use crate::mvt::{self, WidgetTiles};

/// The bundles' anchor zoom (`TILE_BUNDLE_ANCHOR_ZOOM` in `tile-bundle.ts`).
const ANCHOR_ZOOM: u32 = 10;
/// Street detail for a frame up to [`WIDE_FRAME_M`] across (minor roads start here).
const NEAR_TILE_ZOOM: u32 = 13;
/// Street detail for a wider frame.
const FAR_TILE_ZOOM: u32 = 12;
const WIDE_FRAME_M: f64 = 6_000.0;
/// A bundle larger than this is not kept or decoded: Seattle's z13 bundle is 3.4 MB.
const MAX_BUNDLE_BYTES: usize = 12 << 20;
/// The app's display hexes (`H3_DISPLAY_RES`).
const HEX_RES: Resolution = Resolution::Nine;
const EARTH_M: f64 = 40_075_016.686;

/// Friends closer than this to someone in a group share its stop.
pub(crate) const GROUP_LINK_M: f64 = 2_500.0;
/// The narrowest a frame gets, in metres across its width.
pub(crate) const MIN_FRAME_M: f64 = 900.0;

pub(crate) fn world_of(lat: f64, lon: f64) -> [f64; 2] {
    let sin = lat.to_radians().sin().clamp(-0.9999, 0.9999);
    [
        (lon + 180.0) / 360.0,
        0.5 - ((1.0 + sin) / (1.0 - sin)).ln() / (4.0 * std::f64::consts::PI),
    ]
}

fn lat_lon_of(world: [f64; 2]) -> (f64, f64) {
    let n = std::f64::consts::PI * (1.0 - 2.0 * world[1]);
    (n.sinh().atan().to_degrees(), world[0] * 360.0 - 180.0)
}

pub(crate) fn distance_m(a: (f64, f64), b: (f64, f64)) -> f64 {
    let (la, lb) = (a.0.to_radians(), b.0.to_radians());
    let dlat = lb - la;
    let dlon = (b.1 - a.1).to_radians();
    let h = (dlat / 2.0).sin().powi(2) + la.cos() * lb.cos() * (dlon / 2.0).sin().powi(2);
    2.0 * 6_371_008.8 * h.sqrt().asin()
}

/// What one map looks at: a centre, how many metres its width covers, and its size in pixels.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Frame {
    pub lat: f64,
    pub lon: f64,
    pub meters: f64,
    pub width: u32,
    pub height: u32,
}

impl Frame {
    fn world_per_px(&self) -> f64 {
        self.meters / (EARTH_M * self.lat.to_radians().cos().max(0.01)) / f64::from(self.width)
    }

    pub(crate) fn px(&self, world: [f64; 2]) -> [f32; 2] {
        let centre = world_of(self.lat, self.lon);
        let k = self.world_per_px();
        [
            (f64::from(self.width) / 2.0 + (world[0] - centre[0]) / k) as f32,
            (f64::from(self.height) / 2.0 + (world[1] - centre[1]) / k) as f32,
        ]
    }

    pub(crate) fn px_of(&self, lat: f64, lon: f64) -> [f32; 2] {
        self.px(world_of(lat, lon))
    }

    fn world_at(&self, x: f32, y: f32) -> [f64; 2] {
        let centre = world_of(self.lat, self.lon);
        let k = self.world_per_px();
        [
            centre[0] + (f64::from(x) - f64::from(self.width) / 2.0) * k,
            centre[1] + (f64::from(y) - f64::from(self.height) / 2.0) * k,
        ]
    }

    fn tile_zoom(&self) -> u32 {
        if self.meters <= WIDE_FRAME_M {
            NEAR_TILE_ZOOM
        } else {
            FAR_TILE_ZOOM
        }
    }

    /// The frame's corners in tile coordinates at `zoom`, padded by `pad` tiles.
    fn tile_rect(&self, zoom: u32, pad: f64) -> (u32, u32, u32, u32) {
        let n = f64::from(1u32 << zoom);
        let a = self.world_at(0.0, 0.0);
        let b = self.world_at(self.width as f32, self.height as f32);
        let at = |v: f64| (v * n).clamp(0.0, n - 1.0) as u32;
        (
            at(a[0] - pad / n),
            at(a[1] - pad / n),
            at(b[0] + pad / n),
            at(b[1] + pad / n),
        )
    }

    /// The bundles this frame is drawn from: `(tile zoom, anchor x, anchor y)`.
    pub(crate) fn bundles(&self) -> Vec<(u32, u32, u32)> {
        let (x0, y0, x1, y1) = self.tile_rect(ANCHOR_ZOOM, 0.0);
        let mut out = Vec::new();
        for y in y0..=y1 {
            for x in x0..=x1 {
                out.push((self.tile_zoom(), x, y));
            }
        }
        out
    }
}

/// The bundles on disk. One directory, one file per bundle, and nothing kept that the
/// current positions do not need.
pub(crate) struct TileCache {
    dir: PathBuf,
    base_url: String,
    used: HashSet<String>,
}

impl TileCache {
    pub(crate) fn new(dir: &Path, base_url: &str) -> Self {
        Self {
            dir: dir.to_path_buf(),
            base_url: base_url.trim_end_matches('/').to_owned(),
            used: HashSet::new(),
        }
    }

    fn name(tile_zoom: u32, x: u32, y: u32) -> String {
        format!("{tile_zoom}-{x}-{y}.scb1")
    }

    /// The bundle's bytes, from disk or the network. `None` when it cannot be had in `wait`.
    pub(crate) async fn bundle(
        &mut self,
        tile_zoom: u32,
        x: u32,
        y: u32,
        wait: Duration,
    ) -> Option<Vec<u8>> {
        let name = Self::name(tile_zoom, x, y);
        self.used.insert(name.clone());
        let path = self.dir.join(&name);
        if let Ok(bytes) = std::fs::read(&path) {
            if mvt::bundle_header(&bytes) == Some((ANCHOR_ZOOM, x, y, tile_zoom)) {
                return Some(bytes);
            }
        }
        if self.base_url.is_empty() || wait.is_zero() {
            return None;
        }
        let url = format!("{}/bundle/v1/{x}/{y}/{tile_zoom}", self.base_url);
        let fetch = async {
            let response = reqwest::Client::new()
                .get(&url)
                .header("Accept", "application/vnd.streetcryptid.tile-bundle")
                .send()
                .await
                .ok()?;
            if !response.status().is_success() {
                return None;
            }
            if response
                .content_length()
                .is_some_and(|n| n as usize > MAX_BUNDLE_BYTES)
            {
                return None;
            }
            let bytes = response.bytes().await.ok()?;
            (bytes.len() <= MAX_BUNDLE_BYTES).then(|| bytes.to_vec())
        };
        let bytes = tokio::time::timeout(wait, fetch).await.ok()??;
        if mvt::bundle_header(&bytes) != Some((ANCHOR_ZOOM, x, y, tile_zoom)) {
            return None;
        }
        if std::fs::create_dir_all(&self.dir).is_ok() {
            let part = self.dir.join(format!("{name}.part"));
            if std::fs::write(&part, &bytes).is_ok() {
                let _ = std::fs::rename(&part, &path);
            }
        }
        Some(bytes)
    }

    /// Delete every bundle this pass did not ask for. Returns how many went.
    pub(crate) fn keep_only(&self) -> u32 {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return 0;
        };
        let mut removed = 0;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !self.used.contains(&name) && std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }

    /// The geometry a frame is drawn from, and the place labels around it.
    pub(crate) async fn tiles_for(&mut self, frame: &Frame, wait: Duration) -> WidgetTiles {
        let mut tiles = WidgetTiles::default();
        let zoom = frame.tile_zoom();
        // One tile of margin: a street that starts off the edge, and the nearest place label.
        let (x0, y0, x1, y1) = frame.tile_rect(zoom, 1.0);
        for (tile_zoom, ax, ay) in frame.bundles() {
            let Some(bundle) = self.bundle(tile_zoom, ax, ay, wait).await else {
                continue;
            };
            let want = |x: u32, y: u32| x >= x0 && x <= x1 && y >= y0 && y <= y1;
            let _ = mvt::widget_tiles(&bundle, &want, &mut tiles);
        }
        tiles
    }
}

/// Kinds that answer "where is this", most local first (`LOCALITY_KINDS` in `readout.ts`).
const LOCALITY: [&str; 6] = [
    "neighbourhood",
    "suburb",
    "quarter",
    "village",
    "town",
    "city",
];

/// The nearest locality label to a point, the answer the app's own headline gives.
pub(crate) fn place_name(tiles: &WidgetTiles, lat: f64, lon: f64) -> Option<String> {
    let at = world_of(lat, lon);
    tiles
        .places
        .iter()
        .filter(|(_, kind, _)| kind.is_empty() || LOCALITY.contains(&kind.as_str()))
        .min_by(|a, b| {
            let d = |p: &[f64; 2]| (p[0] - at[0]).powi(2) + (p[1] - at[1]).powi(2);
            d(&a.2).total_cmp(&d(&b.2))
        })
        .map(|(name, _, _)| name.clone())
}

/// The colours of the dot field, light and dark, from the design.
struct Palette {
    ground: [u8; 3],
    water: [u8; 3],
    major: [u8; 3],
    minor: [u8; 3],
    park: [u8; 3],
    path: [u8; 3],
    blank: [u8; 3],
    unlit: [u8; 3],
    lattice: [u8; 3],
    rim: [u8; 3],
}

const fn rgb(hex: u32) -> [u8; 3] {
    [(hex >> 16) as u8, (hex >> 8) as u8, hex as u8]
}

const LIGHT: Palette = Palette {
    ground: rgb(0xECF0F4),
    water: rgb(0x4A8CC4),
    major: rgb(0x142C40),
    minor: rgb(0x34546A),
    park: rgb(0x50A46E),
    path: rgb(0x8397A5),
    blank: rgb(0xC3CDD5),
    unlit: rgb(0xCBD4DA),
    lattice: rgb(0xBCC8D0),
    rim: rgb(0xC6791A),
};

const DARK: Palette = Palette {
    ground: rgb(0x09121E),
    water: rgb(0x56A8E8),
    major: rgb(0xD4ECEA),
    minor: rgb(0x78C4C6),
    park: rgb(0x54A06A),
    path: rgb(0x2E7882),
    blank: rgb(0x1D3A48),
    unlit: rgb(0x22343F),
    lattice: rgb(0x2B4352),
    rim: rgb(0xEDA23C),
};

/// An RGBA picture, opaque, row-major.
pub(crate) struct Canvas {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl Canvas {
    fn new(width: u32, height: u32, ground: [u8; 3]) -> Self {
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for _ in 0..width * height {
            rgba.extend_from_slice(&[ground[0], ground[1], ground[2], 255]);
        }
        Self {
            width,
            height,
            rgba,
        }
    }

    fn blend(&mut self, x: i32, y: i32, colour: [u8; 3], alpha: f32) {
        if x < 0 || y < 0 || x >= self.width as i32 || y >= self.height as i32 || alpha <= 0.0 {
            return;
        }
        let at = ((y as u32 * self.width + x as u32) * 4) as usize;
        let a = alpha.min(1.0);
        for c in 0..3 {
            let under = f32::from(self.rgba[at + c]);
            self.rgba[at + c] = (under + (f32::from(colour[c]) - under) * a).round() as u8;
        }
    }

    /// A filled circle, edges softened over one pixel.
    fn dot(&mut self, cx: f32, cy: f32, radius: f32, colour: [u8; 3]) {
        let (x0, x1) = (
            (cx - radius - 1.0).floor() as i32,
            (cx + radius + 1.0).ceil() as i32,
        );
        let (y0, y1) = (
            (cy - radius - 1.0).floor() as i32,
            (cy + radius + 1.0).ceil() as i32,
        );
        for y in y0..=y1 {
            for x in x0..=x1 {
                let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
                self.blend(x, y, colour, radius + 0.5 - d);
            }
        }
    }

    /// A line with round ends.
    fn line(&mut self, a: [f32; 2], b: [f32; 2], width: f32, colour: [u8; 3], alpha: f32) {
        let half = width / 2.0;
        let x0 = (a[0].min(b[0]) - half - 1.0).floor() as i32;
        let x1 = (a[0].max(b[0]) + half + 1.0).ceil() as i32;
        let y0 = (a[1].min(b[1]) - half - 1.0).floor() as i32;
        let y1 = (a[1].max(b[1]) + half + 1.0).ceil() as i32;
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let len2 = (dx * dx + dy * dy).max(1e-6);
        for y in y0.max(0)..=y1.min(self.height as i32 - 1) {
            for x in x0.max(0)..=x1.min(self.width as i32 - 1) {
                let (px, py) = (x as f32 + 0.5 - a[0], y as f32 + 0.5 - a[1]);
                let t = ((px * dx + py * dy) / len2).clamp(0.0, 1.0);
                let d = ((px - t * dx).powi(2) + (py - t * dy).powi(2)).sqrt();
                self.blend(x, y, colour, (half + 0.5 - d).min(1.0) * alpha);
            }
        }
    }
}

/// How a map is drawn.
pub(crate) struct Style {
    pub dark: bool,
    /// Pixels per point: the dot grid is 3.2 points, whatever the screen.
    pub scale: f32,
    /// The ground widget: only the hexes we have walked are lit. A friend's map is lit
    /// everywhere, because the fog is about our own ground.
    pub fog: bool,
}

/// What a drawn map can say about itself.
pub(crate) struct Drawn {
    pub canvas: Canvas,
    /// Hexes whose centre is in the frame, and how many of them we have walked.
    pub hexes: u32,
    pub hexes_lit: u32,
}

fn inside(rings: &[Vec<[f32; 2]>], x: f32, y: f32) -> bool {
    let mut odd = false;
    for ring in rings {
        let mut j = ring.len().wrapping_sub(1);
        for i in 0..ring.len() {
            let (a, b) = (ring[i], ring[j]);
            if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
                odd = !odd;
            }
            j = i;
        }
    }
    odd
}

/// Draw one frame: the dot field, the hex lattice, and an amber rim around walked ground.
pub(crate) fn draw(
    frame: &Frame,
    tiles: &WidgetTiles,
    explored: &HashSet<CellIndex>,
    style: &Style,
) -> Drawn {
    let palette = if style.dark { &DARK } else { &LIGHT };
    let mut canvas = Canvas::new(frame.width, frame.height, palette.ground);
    let step = 3.2 * style.scale;
    let nx = (frame.width as f32 / step).ceil() as usize + 1;
    let ny = (frame.height as f32 / step).ceil() as usize + 1;
    // Per grid point: the best road class through it (-1 none), and 2 water / 1 park.
    let mut road = vec![-1i8; nx * ny];
    let mut area = vec![0u8; nx * ny];

    let mut fill = |rings: &[Vec<[f64; 2]>], kind: u8| {
        let rings: Vec<Vec<[f32; 2]>> = rings
            .iter()
            .map(|ring| ring.iter().map(|p| frame.px(*p)).collect())
            .collect();
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for p in rings.iter().flatten() {
            x0 = x0.min(p[0]);
            y0 = y0.min(p[1]);
            x1 = x1.max(p[0]);
            y1 = y1.max(p[1]);
        }
        if x1 < 0.0 || y1 < 0.0 || x0 > frame.width as f32 || y0 > frame.height as f32 {
            return;
        }
        let i0 = (x0 / step).floor().max(0.0) as usize;
        let j0 = (y0 / step).floor().max(0.0) as usize;
        let i1 = ((x1 / step).ceil().max(0.0) as usize).min(nx - 1);
        let j1 = ((y1 / step).ceil().max(0.0) as usize).min(ny - 1);
        for j in j0..=j1 {
            for i in i0..=i1 {
                if area[j * nx + i] < kind && inside(&rings, i as f32 * step, j as f32 * step) {
                    area[j * nx + i] = kind;
                }
            }
        }
    };
    for rings in &tiles.parks {
        fill(rings, 1);
    }
    for rings in &tiles.water {
        // A river is a line: it has no inside, and is drawn as a road of water below.
        if rings.len() != 1 || rings[0].first() == rings[0].last() {
            fill(rings, 2);
        }
    }

    let walk = |points: &[[f64; 2]], mark: &mut dyn FnMut(usize)| {
        let px: Vec<[f32; 2]> = points.iter().map(|p| frame.px(*p)).collect();
        for pair in px.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            let pad = 20.0;
            if (a[0] < -pad && b[0] < -pad)
                || (a[1] < -pad && b[1] < -pad)
                || (a[0] > frame.width as f32 + pad && b[0] > frame.width as f32 + pad)
                || (a[1] > frame.height as f32 + pad && b[1] > frame.height as f32 + pad)
            {
                continue;
            }
            let length = ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)).sqrt();
            let n = ((length / (step / 2.0)).ceil() as usize).clamp(1, 4096);
            for t in 0..=n {
                let k = t as f32 / n as f32;
                let i = ((a[0] + (b[0] - a[0]) * k) / step).round();
                let j = ((a[1] + (b[1] - a[1]) * k) / step).round();
                if i >= 0.0 && j >= 0.0 && (i as usize) < nx && (j as usize) < ny {
                    mark(j as usize * nx + i as usize);
                }
            }
        }
    };
    for (class, points) in &tiles.streets {
        // The design has three weights: paths, streets, arterials.
        let weight = (*class).min(2) as i8;
        walk(points, &mut |at| road[at] = road[at].max(weight));
    }
    for rings in &tiles.water {
        if rings.len() == 1 && rings[0].first() != rings[0].last() {
            walk(&rings[0], &mut |at| area[at] = 2);
        }
    }

    // Which hex each grid point is in. A hex narrower than a few dots is not worth drawing.
    let hex_px = 174.4 / frame.meters * f64::from(frame.width);
    let hexes_drawn = hex_px >= f64::from(step) * 2.5;
    let cell_at = |x: f32, y: f32| -> Option<CellIndex> {
        let (lat, lon) = lat_lon_of(frame.world_at(x, y));
        LatLng::new(lat, lon).ok().map(|at| at.to_cell(HEX_RES))
    };
    let mut cells: HashSet<CellIndex> = HashSet::new();
    for j in 0..ny {
        for i in 0..nx {
            let (x, y) = (i as f32 * step, j as f32 * step);
            let cell = if hexes_drawn || style.fog {
                cell_at(x, y)
            } else {
                None
            };
            if let Some(cell) = cell {
                cells.insert(cell);
            }
            let lit = !style.fog || cell.is_some_and(|cell| explored.contains(&cell));
            let (class, kind) = (road[j * nx + i], area[j * nx + i]);
            let (colour, size) = if !lit {
                let size = if class >= 1 {
                    0.62
                } else if class >= 0 || kind > 0 {
                    0.46
                } else {
                    0.26
                };
                (palette.unlit, size)
            } else if kind == 2 {
                (palette.water, 0.72)
            } else if class >= 2 {
                (palette.major, 0.92)
            } else if class >= 1 {
                (palette.minor, 0.76)
            } else if kind == 1 {
                (palette.park, 0.70)
            } else if class >= 0 {
                (palette.path, 0.50)
            } else {
                (palette.blank, 0.32)
            };
            canvas.dot(x, y, step * size / 2.0, colour);
        }
    }

    let (mut hexes, mut hexes_lit) = (0, 0);
    for cell in &cells {
        let centre = LatLng::from(*cell);
        let c = frame.px_of(centre.lat(), centre.lng());
        let on = explored.contains(cell);
        if c[0] >= 0.0 && c[1] >= 0.0 && c[0] <= frame.width as f32 && c[1] <= frame.height as f32 {
            hexes += 1;
            hexes_lit += u32::from(on);
        }
        if !hexes_drawn {
            continue;
        }
        let corners: Vec<[f32; 2]> = cell
            .boundary()
            .iter()
            .map(|v| frame.px_of(v.lat(), v.lng()))
            .collect();
        for i in 0..corners.len() {
            let (a, b) = (corners[i], corners[(i + 1) % corners.len()]);
            let mid = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
            // The hex on the other side of this edge.
            let beyond = cell_at(
                mid[0] + (mid[0] - c[0]) * 0.2,
                mid[1] + (mid[1] - c[1]) * 0.2,
            );
            let beyond_on = beyond.is_some_and(|other| explored.contains(&other));
            if on && !beyond_on {
                canvas.line(a, b, 1.4 * style.scale, palette.rim, 1.0);
            } else if !on && style.fog && beyond.is_some_and(|other| other > *cell || beyond_on) {
                // Each shared edge once.
                canvas.line(a, b, 0.6 * style.scale, palette.lattice, 0.7);
            }
        }
    }
    Drawn {
        canvas,
        hexes,
        hexes_lit,
    }
}

/// A place the friends map stops at: one friend, or several near each other.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Stop {
    /// Indexes into the positions the stops were made from.
    pub members: Vec<usize>,
    pub lat: f64,
    pub lon: f64,
    /// How many metres the frame's width must cover to hold every member.
    pub meters: f64,
    /// The members' spread, east to west and north to south, in metres.
    wide: f64,
    tall: f64,
}

impl Stop {
    /// The frame for this stop in a picture whose bottom `pad` pixels will be covered (by the
    /// list of who is there): the members are fitted to, and centred in, what is left.
    pub(crate) fn frame(&self, width: u32, height: u32, pad: u32) -> Frame {
        let open = height.saturating_sub(pad).max(height / 3).max(1);
        let aspect = f64::from(width) / f64::from(open);
        let meters = (self.wide * 1.7)
            .max(self.tall * aspect * 1.9)
            .max(MIN_FRAME_M);
        let mut frame = Frame {
            lat: self.lat,
            lon: self.lon,
            meters,
            width,
            height,
        };
        let shift = f64::from(height - open) / 2.0 * frame.world_per_px();
        let centre = world_of(self.lat, self.lon);
        (frame.lat, frame.lon) = lat_lon_of([centre[0], centre[1] + shift]);
        frame
    }
}

/// Group the positions in hand into stops: friends within [`GROUP_LINK_M`] of anyone in a
/// group join it, and everyone else is a stop of their own, however far away. Groups come
/// first, largest first; then the lone, in the order given (the caller sorts by recency).
///
/// `aspect` is the frame's width over its height, so a group that is tall fits a wide frame.
pub(crate) fn stops(at: &[(f64, f64)], aspect: f64) -> Vec<Stop> {
    let mut group: Vec<usize> = (0..at.len()).collect();
    fn root(group: &mut [usize], mut i: usize) -> usize {
        while group[i] != i {
            group[i] = group[group[i]];
            i = group[i];
        }
        i
    }
    for i in 0..at.len() {
        for j in i + 1..at.len() {
            if distance_m(at[i], at[j]) <= GROUP_LINK_M {
                let (a, b) = (root(&mut group, i), root(&mut group, j));
                group[a.max(b)] = a.min(b);
            }
        }
    }
    let mut out: Vec<Stop> = Vec::new();
    for first in 0..at.len() {
        if root(&mut group, first) != first {
            continue;
        }
        let members: Vec<usize> = (0..at.len())
            .filter(|i| root(&mut group, *i) == first)
            .collect();
        let (mut s, mut n, mut w, mut e) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
        for &i in &members {
            s = s.min(at[i].0);
            n = n.max(at[i].0);
            w = w.min(at[i].1);
            e = e.max(at[i].1);
        }
        let (lat, lon) = ((s + n) / 2.0, (w + e) / 2.0);
        let wide = distance_m((lat, w), (lat, e));
        let tall = distance_m((s, lon), (n, lon));
        // Room around the outermost pins for their markers.
        let meters = (wide * 1.7).max(tall * aspect * 1.9).max(MIN_FRAME_M);
        out.push(Stop {
            members,
            lat,
            lon,
            meters,
            wide,
            tall,
        });
    }
    out.sort_by_key(|stop| {
        (
            std::cmp::Reverse(stop.members.len().min(2)),
            stop.members[0],
        )
    });
    out
}

/// Parse the hexes the app says we have walked. Anything unreadable is skipped.
pub(crate) fn explored_cells(cells: &[String]) -> HashSet<CellIndex> {
    cells.iter().filter_map(|cell| cell.parse().ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEATTLE: (f64, f64) = (47.6245, -122.3175);

    fn frame() -> Frame {
        Frame {
            lat: SEATTLE.0,
            lon: SEATTLE.1,
            meters: 1000.0,
            width: 316,
            height: 212,
        }
    }

    #[test]
    fn a_frame_puts_its_centre_in_the_middle_and_its_width_in_metres() {
        let f = frame();
        assert_eq!(f.px_of(f.lat, f.lon), [158.0, 106.0]);
        // 500 m east is the right edge.
        let east = f.lon + 500.0 / (111_320.0 * f.lat.to_radians().cos());
        let x = f.px_of(f.lat, east)[0];
        assert!((x - 316.0).abs() < 1.5, "{x}");
        let (lat, lon) = lat_lon_of(f.world_at(158.0, 106.0));
        assert!((lat - f.lat).abs() < 1e-9 && (lon - f.lon).abs() < 1e-9);
    }

    #[test]
    fn a_frame_asks_for_whole_z10_bundles_only() {
        // Seattle is in z10 tile 164/357, and a kilometre does not leave it.
        assert_eq!(frame().bundles(), vec![(13, 164, 357)]);
        let wide = Frame {
            meters: 20_000.0,
            ..frame()
        };
        assert!(wide.bundles().iter().all(|b| b.0 == 12));
    }

    #[test]
    fn friends_near_each_other_share_a_stop_and_the_far_get_their_own() {
        let near = (SEATTLE.0 + 0.004, SEATTLE.1 + 0.003);
        let montlake = (47.6400, -122.3040);
        let kyoto = (35.0116, 135.7681);
        let all = [kyoto, SEATTLE, near, montlake];
        let found = stops(&all, 338.0 / 158.0);
        // Montlake is 2 km from the pair: within reach of one of them, so one group of three.
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].members, vec![1, 2, 3]);
        assert_eq!(found[1].members, vec![0]);
        assert_eq!(found[1].meters, MIN_FRAME_M);
        // Every member is inside the frame its stop asks for.
        let f = Frame {
            lat: found[0].lat,
            lon: found[0].lon,
            meters: found[0].meters,
            width: 338,
            height: 158,
        };
        for &i in &found[0].members {
            let p = f.px_of(all[i].0, all[i].1);
            assert!(
                p[0] > 20.0 && p[0] < 318.0 && p[1] > 20.0 && p[1] < 138.0,
                "{p:?}"
            );
        }
    }

    #[test]
    fn nobody_makes_no_stops_and_one_friend_makes_one() {
        assert!(stops(&[], 1.0).is_empty());
        assert_eq!(stops(&[SEATTLE], 1.0).len(), 1);
    }

    #[test]
    fn a_street_lights_the_dots_it_passes_and_fog_dims_ground_not_walked() {
        let f = frame();
        let a = world_of(f.lat, f.lon - 0.004);
        let b = world_of(f.lat, f.lon + 0.004);
        let tiles = WidgetTiles {
            streets: vec![(3, vec![a, b])],
            ..WidgetTiles::default()
        };
        let here = LatLng::new(f.lat, f.lon).unwrap().to_cell(HEX_RES);
        let walked: HashSet<CellIndex> = [here].into_iter().collect();
        let style = Style {
            dark: false,
            scale: 2.0,
            fog: true,
        };
        let drawn = draw(&f, &tiles, &walked, &style);
        assert_eq!(drawn.canvas.rgba.len(), 316 * 212 * 4);
        assert!(drawn.hexes >= 1 && drawn.hexes_lit == 1);
        let at = |x: u32, y: u32| {
            let i = ((y * 316 + x) * 4) as usize;
            [
                drawn.canvas.rgba[i],
                drawn.canvas.rgba[i + 1],
                drawn.canvas.rgba[i + 2],
            ]
        };
        // The centre is on the street and in the walked hex: arterial ink.
        assert_eq!(at(160, 108), LIGHT.major);
        // Far along the same street, outside the walked hex: the unlit grey.
        let far = at(70, 108);
        assert!(far != LIGHT.major, "{far:?}");
        // With no fog the whole street is ink.
        let open = draw(
            &f,
            &tiles,
            &walked,
            &Style {
                fog: false,
                ..style
            },
        );
        let i = ((108 * 316 + 70) * 4) as usize;
        assert_eq!(&open.canvas.rgba[i..i + 3], &LIGHT.major);
    }

    #[test]
    fn the_cache_keeps_only_what_a_pass_used() {
        let dir = std::env::temp_dir().join(format!("sc-widget-tiles-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("13-1-1.scb1"), b"old").unwrap();
        std::fs::write(dir.join("13-2-2.scb1"), b"kept").unwrap();
        let mut cache = TileCache::new(&dir, "");
        cache.used.insert(TileCache::name(13, 2, 2));
        assert_eq!(cache.keep_only(), 1);
        assert!(!dir.join("13-1-1.scb1").exists());
        assert!(dir.join("13-2-2.scb1").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_nearest_locality_names_a_point_and_other_kinds_do_not() {
        let tiles = WidgetTiles {
            places: vec![
                (
                    "Capitol Hill".into(),
                    "neighbourhood".into(),
                    world_of(47.623, -122.318),
                ),
                (
                    "Washington".into(),
                    "state".into(),
                    world_of(47.6245, -122.3175),
                ),
                (
                    "Montlake".into(),
                    "neighbourhood".into(),
                    world_of(47.640, -122.304),
                ),
            ],
            ..WidgetTiles::default()
        };
        assert_eq!(
            place_name(&tiles, SEATTLE.0, SEATTLE.1).as_deref(),
            Some("Capitol Hill")
        );
        assert_eq!(place_name(&WidgetTiles::default(), 0.0, 0.0), None);
    }
}
