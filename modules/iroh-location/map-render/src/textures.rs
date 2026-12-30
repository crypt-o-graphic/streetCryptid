//! The textures the dot field reads: the feature mask, the ground cover and park edge, the
//! cell state, the elevation and the palette ramps.
//!
//! - **Mask** (R street, G park, B water) is drawn anti-aliased and max-blended: a street's
//!   value is its class, parks and water are coverage. Area fills are non-zero winding,
//!   because area features overlap (neighbouring tiles share a clip buffer, and a park
//!   often arrives twice) and even-odd would cancel the overlap into seams and holes.
//! - **Ground** holds one ground-cover code per pixel in R, drawn without anti-aliasing and
//!   last writer wins, since a blended edge between two classes would decode as a third. G
//!   is the park fill blurred by [`PARK_EDGE_PX`], rasterized past the canvas so that a park
//!   running off the region grows no false edge at the seam.
//! - **Cells** holds each exploration cell's fraction, jitter and reveal order, without
//!   anti-aliasing for the same reason.
//! - **Terrain** is the DEM at its own resolution. Its texels are never filtered: the field
//!   reads sixteen of them and interpolates the heights itself.

use tiny_skia::{BlendMode, Color, FillRule, Mask, Paint, Path, PathBuilder, Pixmap, Transform};

use crate::request::{Cell, Elevation, Palette, RampStop, RegionSpec};
use crate::scg1::{Areas, Lines, Tile};
use crate::style::{
    river_width_for, road_width_for, scale_for, treeline_metres, ALPINE_FADE_M, GROUND_CODE_STEP,
    GROUND_KINDS, HIGHWAY_CLASS, PARK_EDGE_PX, ROAD_VALUES,
};

/// Tile paths are in tile-local units of `1 / TILE_PATH_UNITS` of the world, rounded to
/// whole units: a sixteenth of a logical pixel at the deepest zoom.
pub const TILE_PATH_UNITS: f64 = 1_073_741_824.0;

/// An RGBA8 texture.
pub struct Tex {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

impl Tex {
    /// One black texel: what a sampler sees for "nothing here".
    pub fn empty() -> Self {
        Self {
            width: 1,
            height: 1,
            data: vec![0, 0, 0, 255],
        }
    }

    fn from_pixmap(pixmap: Pixmap) -> Self {
        Self {
            width: pixmap.width() as usize,
            height: pixmap.height() as usize,
            data: pixmap.take(),
        }
    }

    #[inline]
    fn texel(&self, x: isize, y: isize) -> &[u8] {
        let x = x.clamp(0, self.width as isize - 1) as usize;
        let y = y.clamp(0, self.height as isize - 1) as usize;
        let at = (y * self.width + x) * 4;
        &self.data[at..at + 4]
    }

    /// The texel under a point in pixel coordinates, edges clamped.
    #[inline]
    pub fn nearest(&self, x: f32, y: f32) -> [f32; 3] {
        let t = self.texel(x.floor() as isize, y.floor() as isize);
        [
            f32::from(t[0]) / 255.0,
            f32::from(t[1]) / 255.0,
            f32::from(t[2]) / 255.0,
        ]
    }

    /// Bilinear between the four texels around a point, edges clamped.
    #[inline]
    pub fn linear(&self, x: f32, y: f32) -> [f32; 3] {
        let (fx, fy) = (x - 0.5, y - 0.5);
        let (x0, y0) = (fx.floor(), fy.floor());
        let (tx, ty) = (fx - x0, fy - y0);
        let (x0, y0) = (x0 as isize, y0 as isize);
        let a = self.texel(x0, y0);
        let b = self.texel(x0 + 1, y0);
        let c = self.texel(x0, y0 + 1);
        let d = self.texel(x0 + 1, y0 + 1);
        let mut out = [0f32; 3];
        for (i, o) in out.iter_mut().enumerate() {
            let top = f32::from(a[i]) + (f32::from(b[i]) - f32::from(a[i])) * tx;
            let bottom = f32::from(c[i]) + (f32::from(d[i]) - f32::from(c[i])) * tx;
            *o = (top + (bottom - top) * ty) / 255.0;
        }
        out
    }
}

/// A canvas whose units are `scale` per world unit, with world point `origin` at (0, 0).
#[derive(Clone, Copy)]
pub struct Projection {
    pub origin: [f64; 2],
    pub scale: f64,
}

impl Projection {
    /// Mask pixels: `maskProjection` in the old `mask-image.ts`.
    pub fn mask(spec: &RegionSpec) -> Self {
        let scale = f64::from(spec.mask_width) / (spec.rect.max_x - spec.rect.min_x);
        let cy = (spec.rect.min_y + spec.rect.max_y) / 2.0;
        Self {
            origin: [
                spec.rect.min_x,
                cy - f64::from(spec.mask_height) / 2.0 / scale,
            ],
            scale,
        }
    }

    /// Region-logical pixels: 0 at the rect's corner.
    pub fn logical(spec: &RegionSpec) -> Self {
        Self {
            origin: [spec.rect.min_x, spec.rect.min_y],
            scale: scale_for(spec.zoom),
        }
    }

    #[inline]
    pub fn world(&self, p: [f64; 2]) -> [f32; 2] {
        [
            ((p[0] - self.origin[0]) * self.scale) as f32,
            ((p[1] - self.origin[1]) * self.scale) as f32,
        ]
    }
}

/// What part of a canvas is worth building paths for: `[min x, min y, max x, max y]` in
/// canvas units. A feature wholly outside it draws nothing, so it is left out of the path;
/// what is kept is kept whole, so nothing changes shape at the edge.
pub type Bounds = [f32; 4];

pub fn canvas_bounds(width: f64, height: f64, margin: f64) -> Bounds {
    [
        -margin as f32,
        -margin as f32,
        (width + margin) as f32,
        (height + margin) as f32,
    ]
}

/// Appends one tile's features to paths in a canvas's units.
pub struct TilePaths<'a> {
    tile: &'a Tile<'a>,
    k: f64,
    tx: f64,
    ty: f64,
    bounds: Bounds,
    scratch: Vec<[f32; 2]>,
}

impl<'a> TilePaths<'a> {
    pub fn new(tile: &'a Tile<'a>, projection: Projection, bounds: Bounds) -> Self {
        Self {
            tile,
            k: projection.scale / TILE_PATH_UNITS,
            tx: (tile.origin_x - projection.origin[0]) * projection.scale,
            ty: (tile.origin_y - projection.origin[1]) * projection.scale,
            bounds,
            scratch: Vec::new(),
        }
    }

    /// Points `from..to` of a pool into `scratch`; whether they reach the canvas.
    fn project(&mut self, coords: crate::scg1::F32s, from: usize, to: usize) -> bool {
        self.scratch.clear();
        let (mut min, mut max) = ([f32::MAX; 2], [f32::MIN; 2]);
        for j in from..to {
            let x = ((f64::from(coords.get(j * 2)) * TILE_PATH_UNITS).round() * self.k + self.tx)
                as f32;
            let y = ((f64::from(coords.get(j * 2 + 1)) * TILE_PATH_UNITS).round() * self.k
                + self.ty) as f32;
            min = [min[0].min(x), min[1].min(y)];
            max = [max[0].max(x), max[1].max(y)];
            self.scratch.push([x, y]);
        }
        let b = self.bounds;
        min[0] <= b[2] && max[0] >= b[0] && min[1] <= b[3] && max[1] >= b[1]
    }

    fn push(&self, out: &mut PathBuilder, close: bool) {
        out.move_to(self.scratch[0][0], self.scratch[0][1]);
        for p in &self.scratch[1..] {
            out.line_to(p[0], p[1]);
        }
        if close {
            out.close();
        }
    }

    /// Every line feature that `keep` accepts, as open polylines.
    pub fn lines(&mut self, out: &mut PathBuilder, lines: &Lines, keep: impl Fn(usize) -> bool) {
        for i in 0..lines.count {
            if !keep(i) {
                continue;
            }
            let (from, to) = (lines.point_off.get(i), lines.point_off.get(i + 1));
            if to < from + 2 || to > lines.coords.points() {
                continue;
            }
            if self.project(lines.coords, from, to) {
                self.push(out, false);
            }
        }
    }

    /// Every ring of every area feature that `keep` accepts, closed, in decoded order: the
    /// fill relies on it (exterior rings clockwise, holes counter-clockwise).
    pub fn areas(&mut self, out: &mut PathBuilder, areas: &Areas, keep: impl Fn(usize) -> bool) {
        for i in 0..areas.count {
            if !keep(i) {
                continue;
            }
            for r in areas.ring_off.get(i)..areas.ring_off.get(i + 1) {
                self.ring(out, areas, r);
            }
        }
    }

    /// Ring `r` of an area pool, closed, when it reaches the canvas.
    pub fn ring(&mut self, out: &mut PathBuilder, areas: &Areas, r: usize) {
        let (from, to) = (areas.point_off.get(r), areas.point_off.get(r + 1));
        if to < from + 2 || to > areas.coords.points() {
            return;
        }
        if self.project(areas.coords, from, to) {
            self.push(out, true);
        }
    }

    pub fn tile(&self) -> &'a Tile<'a> {
        self.tile
    }
}

fn kind_is(kinds: &[u8], want: usize) -> impl Fn(usize) -> bool + '_ {
    move |i| kinds.get(i).is_some_and(|k| usize::from(*k) == want)
}

pub fn line_path<'a>(
    tiles: &mut TilePaths<'a>,
    pick: impl Fn(&Tile<'a>) -> Lines<'a>,
    kind: Option<usize>,
) -> Option<Path> {
    let lines = pick(tiles.tile());
    let mut out = PathBuilder::new();
    match kind {
        Some(kind) => tiles.lines(&mut out, &lines, kind_is(lines.kind, kind)),
        None => tiles.lines(&mut out, &lines, |_| true),
    }
    out.finish()
}

pub fn area_path<'a>(
    tiles: &mut TilePaths<'a>,
    pick: impl Fn(&Tile<'a>) -> Areas<'a>,
    kind: Option<usize>,
) -> Option<Path> {
    let areas = pick(tiles.tile());
    let mut out = PathBuilder::new();
    match kind {
        Some(kind) => tiles.areas(&mut out, &areas, kind_is(areas.kind, kind)),
        None => tiles.areas(&mut out, &areas, |_| true),
    }
    out.finish()
}

fn solid(r: u8, g: u8, b: u8, blend: BlendMode, anti_alias: bool) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(Color::from_rgba8(r, g, b, 255));
    paint.blend_mode = blend;
    paint.anti_alias = anti_alias;
    paint
}

/// Polylines stroked with round caps and joins, lightened into one channel.
///
/// A round-capped, round-joined stroke is every point within half a width of the line, so
/// its coverage is worked out from each pixel's distance to the nearest segment, and the
/// path is never outlined: outlining a city's streets makes a join and two caps per vertex
/// and was most of the mask's time. Coverage is gathered for the whole path first (the
/// most any segment gives a pixel) and blended once, as one stroked path is.
struct RoundLines {
    width: usize,
    height: usize,
    cover: Vec<u8>,
}

impl RoundLines {
    fn new(width: u32, height: u32) -> Self {
        let (width, height) = (width as usize, height as usize);
        Self {
            width,
            height,
            cover: vec![0; width * height],
        }
    }

    fn lighten(&mut self, pixmap: &mut Pixmap, path: &Path, width: f64, channel: usize, value: u8) {
        let half = (width / 2.0) as f32;
        // The rows and columns any segment touched.
        let mut dirty = [usize::MAX, usize::MAX, 0usize, 0usize];
        let mut last = [0f32; 2];
        for segment in path.segments() {
            match segment {
                tiny_skia::PathSegment::MoveTo(p) => last = [p.x, p.y],
                tiny_skia::PathSegment::LineTo(p)
                | tiny_skia::PathSegment::QuadTo(_, p)
                | tiny_skia::PathSegment::CubicTo(_, _, p) => {
                    let next = [p.x, p.y];
                    self.segment(last, next, half, &mut dirty);
                    last = next;
                }
                tiny_skia::PathSegment::Close => {}
            }
        }
        if dirty[0] == usize::MAX {
            return;
        }
        let data = pixmap.data_mut();
        for y in dirty[1]..=dirty[3] {
            let row = y * self.width;
            for x in dirty[0]..=dirty[2] {
                let cover = std::mem::take(&mut self.cover[row + x]);
                if cover == 0 {
                    continue;
                }
                let at = (row + x) * 4 + channel;
                let below = data[at];
                if value > below {
                    let gain = u32::from(value - below) * u32::from(cover);
                    data[at] = below + ((gain + 127) / 255) as u8;
                }
            }
        }
    }

    fn segment(&mut self, a: [f32; 2], b: [f32; 2], half: f32, dirty: &mut [usize; 4]) {
        let reach = half + 0.5;
        let x0 = (a[0].min(b[0]) - reach).floor().max(0.0);
        let y0 = (a[1].min(b[1]) - reach).floor().max(0.0);
        let x1 = (a[0].max(b[0]) + reach).ceil().min(self.width as f32 - 1.0);
        let y1 = (a[1].max(b[1]) + reach)
            .ceil()
            .min(self.height as f32 - 1.0);
        if x1 < x0 || y1 < y0 {
            return;
        }
        let (x0, y0, x1, y1) = (x0 as usize, y0 as usize, x1 as usize, y1 as usize);
        dirty[0] = dirty[0].min(x0);
        dirty[1] = dirty[1].min(y0);
        dirty[2] = dirty[2].max(x1);
        dirty[3] = dirty[3].max(y1);
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let length2 = dx * dx + dy * dy;
        for y in y0..=y1 {
            let py = y as f32 + 0.5 - a[1];
            let row = y * self.width;
            for x in x0..=x1 {
                let px = x as f32 + 0.5 - a[0];
                let along = if length2 > 0.0 {
                    ((px * dx + py * dy) / length2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let (ox, oy) = (px - along * dx, py - along * dy);
                let distance = (ox * ox + oy * oy).sqrt();
                // How much of a pixel-wide box at this distance lies inside the stroke.
                let cover = (distance + 0.5).min(half) - (distance - 0.5).max(-half);
                if cover > 0.0 {
                    let cover = (cover.min(1.0) * 255.0 + 0.5) as u8;
                    let slot = &mut self.cover[row + x];
                    *slot = (*slot).max(cover);
                }
            }
        }
    }
}

fn black(width: u32, height: u32) -> Option<Pixmap> {
    let mut pixmap = Pixmap::new(width.max(1), height.max(1))?;
    pixmap.fill(Color::BLACK);
    Some(pixmap)
}

/// The feature mask: R = street brightness by road class, G = parks, B = water and rivers.
pub fn mask(tiles: &[Tile], spec: &RegionSpec, highways: bool) -> Option<Tex> {
    let mut pixmap = black(spec.mask_width, spec.mask_height)?;
    let projection = Projection::mask(spec);
    let widths: Vec<Option<f64>> = (0..5)
        .map(|class| {
            (highways || class != HIGHWAY_CLASS)
                .then(|| road_width_for(class, spec.zoom))
                .flatten()
        })
        .collect();
    let river_width = river_width_for(spec.zoom);
    // The widest stroke's half width, and room for its soft edge.
    let bounds = canvas_bounds(f64::from(spec.mask_width), f64::from(spec.mask_height), 4.0);
    let park = solid(0, 255, 0, BlendMode::Lighten, true);
    let water = solid(0, 0, 255, BlendMode::Lighten, true);
    let identity = Transform::identity();
    let mut lines = RoundLines::new(spec.mask_width.max(1), spec.mask_height.max(1));
    for tile in tiles {
        let mut paths = TilePaths::new(tile, projection, bounds);
        for (class, width) in widths.iter().enumerate() {
            let Some(width) = width else { continue };
            if let Some(path) = line_path(&mut paths, |t| t.streets, Some(class)) {
                lines.lighten(&mut pixmap, &path, *width, 0, ROAD_VALUES[class]);
            }
        }
        if let Some(path) = area_path(&mut paths, |t| t.parks, None) {
            pixmap.fill_path(&path, &park, FillRule::Winding, identity, None);
        }
        if let Some(path) = area_path(&mut paths, |t| t.water, None) {
            pixmap.fill_path(&path, &water, FillRule::Winding, identity, None);
        }
        if let Some(path) = line_path(&mut paths, |t| t.rivers, None) {
            lines.lighten(&mut pixmap, &path, river_width, 2, 255);
        }
    }
    Some(Tex::from_pixmap(pixmap))
}

/// Gaussian weights out to three sigma, normalized.
fn gaussian(sigma: f64) -> Vec<f32> {
    let radius = (sigma * 3.0).ceil().max(1.0) as usize;
    let mut kernel: Vec<f64> = (0..=2 * radius)
        .map(|i| {
            let d = i as f64 - radius as f64;
            (-d * d / (2.0 * sigma * sigma)).exp()
        })
        .collect();
    let sum: f64 = kernel.iter().sum();
    for w in &mut kernel {
        *w /= sum;
    }
    kernel.into_iter().map(|w| w as f32).collect()
}

/// Blur an 8-bit plane in place, edges repeated.
fn blur(plane: &mut [u8], width: usize, height: usize, sigma: f64) {
    let kernel = gaussian(sigma);
    let radius = (kernel.len() / 2) as isize;
    let mut rows = vec![0f32; width * height];
    for y in 0..height {
        let row = &plane[y * width..(y + 1) * width];
        for x in 0..width {
            let mut sum = 0f32;
            for (i, w) in kernel.iter().enumerate() {
                let at = (x as isize + i as isize - radius).clamp(0, width as isize - 1);
                sum += w * f32::from(row[at as usize]);
            }
            rows[y * width + x] = sum;
        }
    }
    for y in 0..height {
        for x in 0..width {
            let mut sum = 0f32;
            for (i, w) in kernel.iter().enumerate() {
                let at = (y as isize + i as isize - radius).clamp(0, height as isize - 1);
                sum += w * rows[at as usize * width + x];
            }
            plane[y * width + x] = (sum + 0.5).clamp(0.0, 255.0) as u8;
        }
    }
}

/// The ground texture: R = ground-cover code, G = the park fill blurred into an edge band.
pub fn ground(tiles: &[Tile], spec: &RegionSpec) -> Option<Tex> {
    let projection = Projection::mask(spec);
    let (width, height) = (spec.mask_width.max(1), spec.mask_height.max(1));
    let logical_per_mask =
        ((spec.rect.max_x - spec.rect.min_x) * scale_for(spec.zoom)) / f64::from(spec.mask_width);
    let sigma = PARK_EDGE_PX / logical_per_mask;
    let pad = (sigma * 3.0).ceil() as u32 + 1;
    let any_park = tiles.iter().any(|t| t.parks.count > 0);
    let any_ground = tiles.iter().any(|t| t.ground.count > 0);
    if !any_park && !any_ground {
        return Some(Tex::empty());
    }

    let mut pixmap = black(width, height)?;
    if any_ground {
        let bounds = canvas_bounds(f64::from(width), f64::from(height), 1.0);
        // Kind by kind across every tile, so the later kind wins an overlap wherever it falls.
        for kind in 0..GROUND_KINDS {
            let code = (kind as u8 + 1) * GROUND_CODE_STEP;
            let paint = solid(code, 0, 0, BlendMode::Source, false);
            for tile in tiles {
                let mut paths = TilePaths::new(tile, projection, bounds);
                if let Some(path) = area_path(&mut paths, |t| t.ground, Some(kind)) {
                    pixmap.fill_path(
                        &path,
                        &paint,
                        FillRule::Winding,
                        Transform::identity(),
                        None,
                    );
                }
            }
        }
    }
    let mut tex = Tex::from_pixmap(pixmap);
    if any_park {
        // One path for the whole region: blurred tile by tile, every seam would be an edge.
        let (pw, ph) = (width + 2 * pad, height + 2 * pad);
        let bounds = canvas_bounds(f64::from(width), f64::from(height), f64::from(pad));
        let mut all = PathBuilder::new();
        for tile in tiles {
            let mut paths = TilePaths::new(tile, projection, bounds);
            let parks = tile.parks;
            paths.areas(&mut all, &parks, |_| true);
        }
        if let Some(path) = all.finish() {
            let mut edge = Mask::new(pw, ph)?;
            edge.fill_path(
                &path,
                FillRule::Winding,
                true,
                Transform::from_translate(pad as f32, pad as f32),
            );
            blur(edge.data_mut(), pw as usize, ph as usize, sigma);
            let plane = edge.data();
            for y in 0..height as usize {
                let from = (y + pad as usize) * pw as usize + pad as usize;
                for x in 0..width as usize {
                    let at = (y * width as usize + x) * 4 + 1;
                    tex.data[at] = tex.data[at].max(plane[from + x]);
                }
            }
        }
    }
    Some(tex)
}

fn to255(v: f64) -> u8 {
    (v * 255.0).round().clamp(0.0, 255.0) as u8
}

/// The cell state texture: R = explored fraction, G = per-cell jitter, B = reveal order.
pub fn cells(cells: &[Cell], spec: &RegionSpec) -> Option<Tex> {
    let mut pixmap = black(spec.mask_width, spec.mask_height)?;
    let projection = Projection::mask(spec);
    for cell in cells {
        if cell.boundary.len() < 3 {
            continue;
        }
        let mut out = PathBuilder::new();
        for (i, p) in cell.boundary.iter().enumerate() {
            let [x, y] = projection.world(*p);
            if i == 0 {
                out.move_to(x, y);
            } else {
                out.line_to(x, y);
            }
        }
        out.close();
        let Some(path) = out.finish() else { continue };
        let paint = solid(
            to255(cell.fraction),
            to255(cell.jitter),
            to255(cell.order),
            BlendMode::Source,
            false,
        );
        pixmap.fill_path(
            &path,
            &paint,
            FillRule::Winding,
            Transform::identity(),
            None,
        );
    }
    Some(Tex::from_pixmap(pixmap))
}

/// The DEM as the field reads it: whole metres, 0 to 65535, and the alpine weight 0 to 255
/// (how far above the treeline at the row's own latitude, across [`ALPINE_FADE_M`]).
pub struct Terrain {
    pub width: usize,
    pub height: usize,
    pub metres: Vec<u16>,
    pub alpine: Vec<u8>,
}

impl Terrain {
    pub fn new(elevation: &Elevation) -> Option<Self> {
        let (width, height) = (elevation.width as usize, elevation.height as usize);
        if width == 0 || height == 0 || elevation.metres.len() < width * height {
            return None;
        }
        let mut metres = Vec::with_capacity(width * height);
        let mut alpine = Vec::with_capacity(width * height);
        let dy = (elevation.rect.max_y - elevation.rect.min_y) / height as f64;
        for y in 0..height {
            let world_y = elevation.rect.min_y + (y as f64 + 0.5) * dy;
            let lat = (std::f64::consts::PI * (1.0 - 2.0 * world_y))
                .sinh()
                .atan()
                .to_degrees();
            let alpine_lo = treeline_metres(lat) - ALPINE_FADE_M / 2.0;
            for m in &elevation.metres[y * width..(y + 1) * width] {
                let m = (f64::from(*m) + 0.5).floor().clamp(0.0, 65535.0);
                metres.push(m as u16);
                let t = (m - alpine_lo) / ALPINE_FADE_M;
                alpine.push(if t <= 0.0 {
                    0
                } else if t >= 1.0 {
                    255
                } else {
                    (t * t * (3.0 - 2.0 * t) * 255.0 + 0.5) as u8
                });
            }
        }
        Some(Self {
            width,
            height,
            metres,
            alpine,
        })
    }

    /// Height in metres and alpine weight 0..1 of a texel, edges clamped.
    #[inline]
    pub fn texel(&self, x: isize, y: isize) -> (f32, f32) {
        let x = x.clamp(0, self.width as isize - 1) as usize;
        let y = y.clamp(0, self.height as isize - 1) as usize;
        let at = y * self.width + x;
        (
            f32::from(self.metres[at]),
            f32::from(self.alpine[at]) / 255.0,
        )
    }
}

/// The palette's three ramps (terrain, water, park), 256 steps each, as 0..1 colours.
pub struct Lut {
    rows: [Vec<[f32; 3]>; 3],
    /// Per ramp: whether it gets lighter towards 1. The dark themes' do; the light ones' run
    /// from pale to ink.
    rises: [bool; 3],
}

fn ramp(stops: &[RampStop], t: f64) -> [f64; 3] {
    let Some(last) = stops.last() else {
        return [0.0; 3];
    };
    let t = t.clamp(0.0, 1.0);
    for pair in stops.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        if t <= b.t {
            let span = b.t - a.t;
            let k = (t - a.t) / if span == 0.0 { 1.0 } else { span };
            return [0, 1, 2].map(|i| a.rgb[i] + (b.rgb[i] - a.rgb[i]) * k);
        }
    }
    last.rgb
}

impl Lut {
    pub fn new(palette: &Palette) -> Self {
        let row = |stops: &[RampStop]| -> Vec<[f32; 3]> {
            (0..256)
                .map(|i| {
                    ramp(stops, f64::from(i) / 255.0)
                        .map(|c| ((c + 0.5).floor().clamp(0.0, 255.0) / 255.0) as f32)
                })
                .collect()
        };
        let rows = [row(&palette.terr), row(&palette.water), row(&palette.park)];
        let luma = |c: [f32; 3]| 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        let rises = [0, 1, 2].map(|i| luma(rows[i][255]) > luma(rows[i][0]));
        Self { rows, rises }
    }

    /// Where a tone sits on a ramp: `light` is 0 for the ramp's dark end and 1 for its light
    /// one, whichever way the ramp runs.
    ///
    /// Hillshade used to index the ramps directly, lit slopes towards 1. That is lighter on
    /// a dark theme and darker on a light one, where every lit slope was drawn as the shaded
    /// one: with the light coming from the lower right a peak reads as a pit, and Rainier
    /// looked like a crater.
    #[inline]
    pub fn toward_light(&self, light: f32, row: usize) -> f32 {
        if self.rises[row] {
            light
        } else {
            1.0 - light
        }
    }

    /// Whether ink from `row` is lighter than the paper it is laid on: more of it lightens
    /// the ground rather than darkening it.
    #[inline]
    pub fn ink_lightens(&self, row: usize) -> bool {
        self.rises[row]
    }

    /// A ramp's colour at `t`, between its two nearest steps.
    #[inline]
    pub fn at(&self, t: f32, row: usize) -> [f32; 3] {
        let u = t.clamp(0.0, 1.0) * 255.0;
        let i = u.floor();
        let f = u - i;
        let i = i as usize;
        let a = self.rows[row][i];
        let b = self.rows[row][(i + 1).min(255)];
        [
            a[0] + (b[0] - a[0]) * f,
            a[1] + (b[1] - a[1]) * f,
            a[2] + (b[2] - a[2]) * f,
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_texture_filters_between_texel_centres_and_clamps_at_its_edges() {
        let tex = Tex {
            width: 2,
            height: 1,
            data: vec![0, 0, 0, 255, 255, 0, 0, 255],
        };
        assert_eq!(tex.nearest(0.9, 0.5)[0], 0.0);
        assert_eq!(tex.nearest(1.1, 0.5)[0], 1.0);
        assert_eq!(tex.linear(1.0, 0.5)[0], 0.5);
        assert_eq!(tex.linear(-3.0, 0.5)[0], 0.0);
        assert_eq!(tex.linear(9.0, 7.0)[0], 1.0);
    }

    #[test]
    fn a_blur_keeps_a_flat_plane_flat_and_softens_an_edge() {
        let mut plane = vec![200u8; 40 * 8];
        blur(&mut plane, 40, 8, 3.6);
        assert!(plane.iter().all(|v| *v == 200));
        let mut edge: Vec<u8> = (0..40 * 8)
            .map(|i| if i % 40 < 20 { 0 } else { 255 })
            .collect();
        blur(&mut edge, 40, 8, 3.6);
        assert!(edge[0] == 0 && edge[39] == 255);
        assert!((i32::from(edge[19]) + i32::from(edge[20]) - 255).abs() <= 1);
        assert!(edge[16] > 0 && edge[16] < edge[19]);
    }

    #[test]
    fn the_ramp_table_holds_the_stops_and_blends_between_steps() {
        let palette: Palette = serde_json::from_str(
            r#"{"bg":[0,0,0],"accent":[0,0,0],
                "terr":[{"t":0,"rgb":[0,0,0]},{"t":1,"rgb":[255,51,0]}],
                "water":[{"t":0,"rgb":[10,10,10]},{"t":0.5,"rgb":[10,10,10]}],
                "park":[],"transit":[0,0,0],"streetLabel":[0,0,0]}"#,
        )
        .unwrap();
        let lut = Lut::new(&palette);
        assert_eq!(lut.at(1.0, 0), [1.0, 0.2, 0.0]);
        assert!((lut.at(0.5, 0)[0] - 0.5).abs() < 0.003);
        // Past a ramp's last stop is its last colour, and past the table's end is clamped.
        assert!((lut.at(0.9, 1)[0] - 10.0 / 255.0).abs() < 1e-6);
        assert_eq!(lut.at(7.0, 0), lut.at(1.0, 0));
    }

    #[test]
    fn alpine_weight_rises_across_the_treeline_at_the_rows_own_latitude() {
        // Kyoto's latitude: the treeline is near 3035 m.
        let y = 0.5 - (35.0f64.to_radians().tan().asinh()) / (2.0 * std::f64::consts::PI);
        let metres = [100.0f32, 2885.0, 3035.0, 3200.0, -40.0, 70000.0];
        let terrain = Terrain::new(&Elevation {
            width: 6,
            height: 1,
            rect: crate::request::WorldRect {
                min_x: 0.0,
                min_y: y - 1e-6,
                max_x: 1.0,
                max_y: y + 1e-6,
            },
            metres: &metres,
        })
        .unwrap();
        assert_eq!(terrain.alpine[0], 0);
        assert!(terrain.alpine[1] <= 1);
        assert!((i32::from(terrain.alpine[2]) - 128).abs() <= 2);
        assert_eq!(terrain.alpine[3], 255);
        assert_eq!(terrain.metres[4], 0);
        assert_eq!(terrain.metres[5], 65535);
    }
}
