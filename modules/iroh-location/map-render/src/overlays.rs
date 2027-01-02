//! Vector line work over the finished dot field, in region-logical px: buildings and
//! aeroways, the exploration lattice and frontier rim, and transit routes.
//!
//! None of this goes through the feature mask. The field quantizes everything it touches to
//! the lattice, which would scatter a building's outline into unrelated dots; these keep
//! their edges.
//!
//! **An outlined area draws tile by tile, clipped to the ground its tile owns.** Neighbouring
//! MVT tiles share a clip buffer, so a polygon near an edge arrives twice, once from each
//! tile, with the copy that runs out of buffer cut off flat. A union fill hides that; an
//! outline strokes the cut as a wall through every house it crosses. Each tile is therefore
//! drawn on a copy of its own rectangle of the picture, which is that clip, and costs the
//! tile's area and not the picture's.

use tiny_skia::{
    Color, FillRule, IntSize, LineCap, LineJoin, Mask, Paint, Path, PathBuilder, Pixmap, PixmapMut,
    Stroke, StrokeDash, Transform,
};

use crate::layout::Layout;
use crate::par;
use crate::request::{Cell, Palette, RegionRequest, RegionSpec, TileInput};
use crate::scg1::Tile;
use crate::style::*;
use crate::textures::{area_path, canvas_bounds, line_path, Bounds, Projection, TilePaths};

fn paint(rgb: [f64; 3], alpha: f64) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(
        Color::from_rgba(
            (rgb[0] / 255.0).clamp(0.0, 1.0) as f32,
            (rgb[1] / 255.0).clamp(0.0, 1.0) as f32,
            (rgb[2] / 255.0).clamp(0.0, 1.0) as f32,
            alpha.clamp(0.0, 1.0) as f32,
        )
        .unwrap_or(Color::TRANSPARENT),
    );
    paint.anti_alias = true;
    paint
}

fn stroke(width: f64, cap: LineCap) -> Stroke {
    Stroke {
        width: width as f32,
        line_cap: cap,
        line_join: LineJoin::Round,
        ..Stroke::default()
    }
}

/// One decimal, as the paths were written when they were SVG text.
fn tenth(v: f64) -> f32 {
    ((v * 10.0).round() / 10.0) as f32
}

/// The picture being drawn over, and how logical px land on it.
pub struct Canvas<'a> {
    pub pixmap: PixmapMut<'a>,
    pub layout: &'a Layout,
    pub spec: &'a RegionSpec,
    /// How many threads the tile-by-tile passes may draw on.
    pub threads: usize,
}

impl Canvas<'_> {
    fn transform(&self) -> Transform {
        let pr = self.layout.pixel_ratio as f32;
        Transform::from_scale(pr, pr)
            .post_translate(self.layout.offset_x as f32, self.layout.offset_y as f32)
    }

    /// The part of the logical plane worth building paths for.
    fn bounds(&self, margin: f64) -> Bounds {
        let pr = self.layout.pixel_ratio;
        canvas_bounds(
            f64::from(self.layout.width) / pr,
            f64::from(self.layout.height) / pr,
            margin + 1.0,
        )
    }

    /// The pixels `tile` owns: the per-tile clip. A clip without anti-aliasing is the
    /// tile's rect rounded to whole pixels, so neighbours share an edge and never a pixel.
    fn window(&self, tile: &TileInput) -> Option<Window> {
        let projection = Projection::logical(self.spec);
        let rect = tile.rect();
        let pr = self.layout.pixel_ratio;
        let edge = |world: f64, origin: f64, offset: f64, max: u32| {
            (((world - origin) * projection.scale * pr + offset)
                .round()
                .clamp(0.0, f64::from(max))) as u32
        };
        let (ox, oy) = (projection.origin[0], projection.origin[1]);
        let (x0, x1) = (
            edge(rect.min_x, ox, self.layout.offset_x, self.layout.width),
            edge(rect.max_x, ox, self.layout.offset_x, self.layout.width),
        );
        let (y0, y1) = (
            edge(rect.min_y, oy, self.layout.offset_y, self.layout.height),
            edge(rect.max_y, oy, self.layout.offset_y, self.layout.height),
        );
        (x1 > x0 && y1 > y0).then_some(Window {
            x0,
            y0,
            w: x1 - x0,
            h: y1 - y0,
        })
    }
}

/// A rectangle of the picture, in its pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Window {
    x0: u32,
    y0: u32,
    w: u32,
    h: u32,
}

impl Window {
    fn meets(&self, other: &Window) -> bool {
        self.x0 < other.x0 + other.w
            && other.x0 < self.x0 + self.w
            && self.y0 < other.y0 + other.h
            && other.y0 < self.y0 + self.h
    }

    /// A copy of this window of a `stride`-wide plane with `bpp` bytes a pixel.
    fn cut(&self, plane: &[u8], stride: usize, bpp: usize) -> Vec<u8> {
        let (w, h) = (self.w as usize * bpp, self.h as usize);
        let mut out = vec![0u8; w * h];
        for row in 0..h {
            let from = (self.y0 as usize + row) * stride * bpp + self.x0 as usize * bpp;
            out[row * w..(row + 1) * w].copy_from_slice(&plane[from..from + w]);
        }
        out
    }

    fn paste(&self, plane: &mut [u8], stride: usize, part: &[u8]) {
        let (w, h) = (self.w as usize * 4, self.h as usize);
        for row in 0..h {
            let to = (self.y0 as usize + row) * stride * 4 + self.x0 as usize * 4;
            plane[to..to + w].copy_from_slice(&part[row * w..(row + 1) * w]);
        }
    }
}

/// Clear the pixels `holes` own (`[z, x, y]` each) to nothing: ground whose tile has not
/// arrived. Whoever shows the picture shows through it there, and what is drawn elsewhere
/// is not held back for it.
pub fn punch(rgba: &mut [u8], layout: &Layout, spec: &RegionSpec, holes: &[[u32; 3]]) {
    let Some(pixmap) = PixmapMut::from_bytes(rgba, layout.width, layout.height) else {
        return;
    };
    let mut canvas = Canvas {
        pixmap,
        layout,
        spec,
        threads: 1,
    };
    let stride = layout.width as usize * 4;
    for &[z, x, y] in holes {
        let tile = TileInput { z, x, y, scg1: &[] };
        let Some(window) = canvas.window(&tile) else {
            continue;
        };
        let data = canvas.pixmap.data_mut();
        for row in window.y0 as usize..(window.y0 + window.h) as usize {
            let from = row * stride + window.x0 as usize * 4;
            data[from..from + window.w as usize * 4].fill(0);
        }
    }
}

/// Draw tile by tile, each on a copy of the pixels it owns (the per-tile clip), on up to
/// `canvas.threads` threads. `prepare` builds what a tile draws (off the picture, so it runs
/// beside the others); a tile it answers `None` for is never copied. `draw` gets the copy,
/// the transform from logical px onto it, the window it is, and what `prepare` made.
///
/// Tiles own disjoint windows, so the order they finish in changes nothing. Windows that
/// overlap (the same tile handed over twice) are drawn one after another instead.
fn each_tile<'t, P>(
    canvas: &mut Canvas,
    tiles: &'t [(TileInput<'t>, Tile<'t>)],
    prepare: impl Fn(&'t TileInput<'t>, &'t Tile<'t>) -> Option<P> + Sync,
    draw: impl Fn(&mut Pixmap, Transform, Window, P) + Sync,
) {
    let windows: Vec<Option<Window>> = tiles.iter().map(|(t, _)| canvas.window(t)).collect();
    let live: Vec<&Window> = windows.iter().flatten().collect();
    let disjoint = live
        .iter()
        .enumerate()
        .all(|(i, a)| live[i + 1..].iter().all(|b| !a.meets(b)));
    let threads = if disjoint {
        canvas.threads.clamp(1, tiles.len().max(1))
    } else {
        1
    };
    let stride = canvas.layout.width as usize;
    let base = canvas.transform();
    let picture = std::sync::Mutex::new(&mut canvas.pixmap);
    let next = std::sync::atomic::AtomicUsize::new(0);
    let work = || loop {
        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let Some((input, tile)) = tiles.get(i) else {
            break;
        };
        let Some(window) = windows[i] else { continue };
        let Some(prepared) = prepare(input, tile) else {
            continue;
        };
        let copy = match picture.lock() {
            Ok(mut picture) => window.cut(picture.data_mut(), stride, 4),
            Err(_) => break,
        };
        let Some(mut part) =
            IntSize::from_wh(window.w, window.h).and_then(|size| Pixmap::from_vec(copy, size))
        else {
            continue;
        };
        let transform = base.post_translate(-(window.x0 as f32), -(window.y0 as f32));
        draw(&mut part, transform, window, prepared);
        if let Ok(mut picture) = picture.lock() {
            window.paste(picture.data_mut(), stride, part.data());
        }
    };
    par::on_threads(threads, work);
}

/// How many bands each thread gets of a pass drawn in bands: enough that a slow core's
/// band does not hold the pass, few enough that walking every path once a band stays small.
const BANDS_PER_THREAD: usize = 3;

/// Rows drawn above and below a band and thrown away. A band is a clip, and a hairline
/// that is cut by a clip ends differently from one that runs on: with this much of it drawn
/// either side, the rows a band keeps are the rows the whole picture would have had.
const BAND_MARGIN: usize = 4;

/// Draw across the whole picture, in horizontal bands on up to `canvas.threads` threads.
/// `draw` gets a bitmap and the transform from logical px onto it, and must draw the same
/// thing whichever it is given. Each band is drawn on a copy that reaches [`BAND_MARGIN`]
/// rows past it (never past the picture), and only its own rows are kept.
fn each_band(canvas: &mut Canvas, draw: impl Fn(&mut PixmapMut, Transform) + Sync) {
    let base = canvas.transform();
    let threads = canvas.threads.max(1);
    if threads == 1 {
        draw(&mut canvas.pixmap, base);
        return;
    }
    let (width, height) = (canvas.layout.width as usize, canvas.layout.height as usize);
    let rows = height.div_ceil(threads * BANDS_PER_THREAD).max(16);
    par::bands(
        canvas.pixmap.data_mut(),
        width,
        rows,
        threads,
        |first, pixels| {
            let own = pixels.len() / (width * 4);
            let above = BAND_MARGIN.min(first);
            let below = BAND_MARGIN.min(height - (first + own));
            let mut copy = vec![0u8; (above + own + below) * width * 4];
            let kept = above * width * 4..(above + own) * width * 4;
            copy[kept.clone()].copy_from_slice(pixels);
            let Some(mut part) =
                PixmapMut::from_bytes(&mut copy, width as u32, (above + own + below) as u32)
            else {
                return;
            };
            draw(
                &mut part,
                base.post_translate(0.0, -((first - above) as f32)),
            );
            pixels.copy_from_slice(&copy[kept]);
        },
    );
}

/// A stroke ready to be drawn in bands: a wide one is outlined once, here, so a band only
/// fills; one a device pixel wide or less stays a stroke, which is drawn as a hairline.
enum Line {
    Outline(Path),
    Hair(Path, Stroke),
}

impl Line {
    fn new(path: Path, stroke: Stroke, transform: Transform) -> Option<Self> {
        if stroke.width * transform.sx <= 1.0 {
            return Some(Self::Hair(path, stroke));
        }
        let scale = tiny_skia::PathStroker::compute_resolution_scale(&transform);
        let path = match &stroke.dash {
            Some(dash) => path.dash(dash, scale)?,
            None => path,
        };
        path.stroke(&stroke, scale).map(Self::Outline)
    }

    fn draw(&self, part: &mut PixmapMut, rgb: [f64; 3], alpha: f64, transform: Transform) {
        let paint = paint(rgb, alpha);
        match self {
            Self::Outline(path) => part.fill_path(path, &paint, FillRule::Winding, transform, None),
            Self::Hair(path, stroke) => part.stroke_path(path, &paint, stroke, transform, None),
        }
    }
}

/// `make` for every tile, in tile order, built on up to `threads` threads.
fn per_tile<'t, T: Send>(
    tiles: &'t [(TileInput<'t>, Tile<'t>)],
    threads: usize,
    make: impl Fn(&'t Tile<'t>) -> T + Sync,
) -> Vec<T> {
    let slots: Vec<std::sync::Mutex<Option<T>>> =
        tiles.iter().map(|_| std::sync::Mutex::new(None)).collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    par::on_threads(threads.clamp(1, tiles.len().max(1)), || loop {
        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let Some((_, tile)) = tiles.get(i) else { break };
        let made = make(tile);
        if let Ok(mut slot) = slots[i].lock() {
            *slot = Some(made);
        }
    });
    slots
        .into_iter()
        .filter_map(|slot| slot.into_inner().ok().flatten())
        .collect()
}

/// Closed rings of the cells `keep` accepts, in logical px.
fn cell_rings(cells: &[Cell], spec: &RegionSpec, keep: impl Fn(&Cell) -> bool) -> Option<Path> {
    let projection = Projection::logical(spec);
    let mut out = PathBuilder::new();
    for cell in cells.iter().filter(|c| keep(c)) {
        if cell.boundary.len() < 2 {
            continue;
        }
        for (i, p) in cell.boundary.iter().enumerate() {
            let x = tenth((p[0] - projection.origin[0]) * projection.scale);
            let y = tenth((p[1] - projection.origin[1]) * projection.scale);
            if i == 0 {
                out.move_to(x, y);
            } else {
                out.line_to(x, y);
            }
        }
        out.close();
    }
    out.finish()
}

/// Ghost lattice and frontier rim. During the reveal wipe both fade with `reveal`.
pub fn cell_overlays(canvas: &mut Canvas, cells: &[Cell], palette: &Palette, reveal: f64) {
    let lod = lod_for_zoom(canvas.spec.zoom);
    let lattice_alpha = LATTICE_ALPHA * (1.0 - lod * 0.7) * reveal;
    let rim_alpha = RIM_ALPHA * reveal;
    let lattice = (lattice_alpha > 0.0)
        // A fully explored neighbourhood draws no lattice.
        .then(|| cell_rings(cells, canvas.spec, |c| c.fraction < 1.0))
        .flatten();
    let rim = (rim_alpha > 0.0)
        .then(|| cell_rings(cells, canvas.spec, |c| c.frontier))
        .flatten();
    if lattice.is_none() && rim.is_none() {
        return;
    }
    let base = canvas.transform();
    let lattice =
        lattice.and_then(|path| Line::new(path, stroke(GHOST_LATTICE_WIDTH, LineCap::Butt), base));
    let rim = rim.and_then(|path| Line::new(path, stroke(RIM_WIDTH, LineCap::Butt), base));
    each_band(canvas, |part, transform| {
        if let Some(line) = &lattice {
            line.draw(part, palette.street_label, lattice_alpha, transform);
        }
        if let Some(line) = &rim {
            line.draw(part, palette.accent, rim_alpha, transform);
        }
    });
}

/// A tile's footprints big enough to draw at `zoom`: a building appears at the zoom where
/// its longer side reaches [`BUILDING_MIN_PX`], in steps of [`BUILDING_BIN`].
///
/// Size is judged footprint by footprint, never feature by feature: the bake merges a tile's
/// buildings into a few features of thousands of polygons each, and a feature that stood or
/// fell with its first polygon drew one tile's whole city and left the next tile bare.
fn buildings_path(paths: &mut TilePaths, zoom: f64) -> Option<Path> {
    let b = paths.tile().buildings;
    let mut out = PathBuilder::new();
    for i in 0..b.count {
        // A polygon is an outer ring and the holes after it, which wind the other way. The
        // feature's first ring is an outer one, and says which way that is.
        let (mut outer, mut shown) = (0.0, false);
        for r in b.ring_off.get(i)..b.ring_off.get(i + 1) {
            let (from, to) = (b.point_off.get(r), b.point_off.get(r + 1));
            if to < from + 3 || to > b.coords.points() {
                continue;
            }
            let at = |j: usize| {
                [
                    f64::from(b.coords.get(j * 2)),
                    f64::from(b.coords.get(j * 2 + 1)),
                ]
            };
            let (mut min, mut max, mut area) = ([f64::MAX; 2], [f64::MIN; 2], 0.0);
            let mut last = at(to - 1);
            for j in from..to {
                let p = at(j);
                min = [min[0].min(p[0]), min[1].min(p[1])];
                max = [max[0].max(p[0]), max[1].max(p[1])];
                area += last[0] * p[1] - p[0] * last[1];
                last = p;
            }
            if outer == 0.0 || area * outer >= 0.0 {
                if outer == 0.0 {
                    outer = area;
                }
                shown = footprint_shows((max[0] - min[0]).max(max[1] - min[1]), zoom);
            }
            if shown {
                paths.ring(&mut out, &b, r);
            }
        }
    }
    out.finish()
}

/// Whether a footprint whose longer side is `extent` (in tiles) is drawn at `zoom`.
fn footprint_shows(extent: f64, zoom: f64) -> bool {
    if !(extent > 0.0) {
        return false;
    }
    let appears = (BUILDING_MIN_PX / (extent * TILE_SIZE)).log2();
    BUILDING_MIN_ZOOM.max((appears / BUILDING_BIN).ceil() * BUILDING_BIN) <= zoom
}

/// The 45 degree hatch that gives footprints a material of their own, drawn where `clip`
/// is set. The lines run down-right along `x - y = c` (logical px) on one spacing for the
/// whole region, so they carry on unbroken across a tile boundary.
///
/// Blitted here and not stroked: the line is under a pixel wide at most sizes, which Skia
/// draws as a hairline (one pixel of coverage per row, shared between the two pixels its
/// centre lies between, scaled by the width), and tiny-skia draws a hairline that crosses
/// the bitmap edge at full coverage on whole pixels.
fn hatch(
    part: &mut Pixmap,
    clip: &Mask,
    also: Option<&Mask>,
    spec: &RegionSpec,
    transform: Transform,
    ink: [f64; 3],
    alpha: f64,
) {
    let scale = scale_for(spec.zoom);
    let width = (spec.rect.max_x - spec.rect.min_x) * scale;
    let height = (spec.rect.max_y - spec.rect.min_y) * scale;
    if width <= 0.0 || height <= 0.0 || alpha <= 0.0 {
        return;
    }
    let (pr, tx, ty) = (
        f64::from(transform.sx),
        f64::from(transform.tx),
        f64::from(transform.ty),
    );
    let (w, h) = (part.width() as usize, part.height() as usize);
    if BUILDING_HATCH_WIDTH * pr > 1.0 {
        // Wide enough to be a stroke: the lines that cross this bitmap, cut to it.
        let (x0, y0) = ((-2.0 - tx) / pr, (-2.0 - ty) / pr);
        let (x1, y1) = ((w as f64 + 2.0 - tx) / pr, (h as f64 + 2.0 - ty) / pr);
        let mut lines = PathBuilder::new();
        let mut n = (((x0 - y1) + height) / BUILDING_HATCH_SPACING)
            .ceil()
            .max(0.0);
        loop {
            let c = n * BUILDING_HATCH_SPACING - height;
            n += 1.0;
            if c > width || c > x1 - y0 {
                break;
            }
            let c = f64::from(tenth(c));
            let (from, to) = (x0.max(y0 + c).max(c), x1.min(y1 + c).min(c + height));
            if to > from {
                lines.move_to(from as f32, (from - c) as f32);
                lines.line_to(to as f32, (to - c) as f32);
            }
        }
        let Some(lines) = lines.finish() else { return };
        let both;
        let clip = match also {
            Some(also) => {
                let mut mask = clip.clone();
                for (m, a) in mask.data_mut().iter_mut().zip(also.data()) {
                    *m = ((u16::from(*m) * u16::from(*a) + 127) / 255) as u8;
                }
                both = mask;
                &both
            }
            None => clip,
        };
        part.stroke_path(
            &lines,
            &paint(ink, alpha),
            &stroke(BUILDING_HATCH_WIDTH, LineCap::Butt),
            transform,
            Some(clip),
        );
        return;
    }
    let alpha = alpha.min(1.0) * (BUILDING_HATCH_WIDTH * pr).min(1.0);
    let src = [ink[0] / 255.0, ink[1] / 255.0, ink[2] / 255.0];
    let mask = clip.data();
    let also = also.map(Mask::data);
    let data = part.data_mut();
    // Rows of the bitmap the region's own height covers (the path ran from y = 0 to height).
    let top = ty.floor().max(0.0) as usize;
    let bottom = ((height * pr + ty).ceil().max(0.0) as usize).min(h);
    let mut blend = |x: i64, y: usize, share: f64| {
        if x < 0 || x >= w as i64 || share <= 0.0 {
            return;
        }
        let at = y * w + x as usize;
        let mut cover = f64::from(mask[at]) / 255.0;
        if let Some(also) = also {
            cover *= f64::from(also[at]) / 255.0;
        }
        if cover <= 0.0 {
            return;
        }
        let a = alpha * share * cover;
        let px = &mut data[at * 4..at * 4 + 4];
        for c in 0..3 {
            px[c] = (src[c] * a * 255.0 + f64::from(px[c]) * (1.0 - a)).round() as u8;
        }
        px[3] = (a * 255.0 + f64::from(px[3]) * (1.0 - a)).round() as u8;
    };
    // Line n is `c = n * spacing - height`; in the bitmap it is `x = y + k`.
    let k_of = |c: f64| f64::from(tenth(c)) * pr + tx - ty;
    let first = ((-(h as f64) - (tx - ty)) / pr + height) / BUILDING_HATCH_SPACING;
    let mut n = (first.floor() - 1.0).max(0.0);
    loop {
        let c = n * BUILDING_HATCH_SPACING - height;
        n += 1.0;
        if c > width {
            break;
        }
        let k = k_of(c);
        if k > w as f64 + 1.0 {
            break;
        }
        if k + (h as f64) < -1.0 {
            continue;
        }
        for y in top..bottom {
            // Where the line crosses this row's centre, as a pixel index plus a fraction.
            let centre = y as f64 + 0.5 + k - 0.5;
            let left = centre.floor();
            let share = centre - left;
            blend(left as i64, y, 1.0 - share);
            blend(left as i64 + 1, y, share);
        }
    }
}

fn mask_of(pixmap: &Pixmap, path: &Path, transform: Transform) -> Option<Mask> {
    let mut mask = Mask::new(pixmap.width(), pixmap.height())?;
    mask.fill_path(path, FillRule::Winding, true, transform);
    Some(mask)
}

/// Building footprints and aeroway surfaces. Drawn back to front: apron fill, aerodrome
/// boundary, taxiways, runways, then buildings, so the ground reads first and a terminal
/// sits on the apron it stands on.
pub fn structures(
    canvas: &mut Canvas,
    tiles: &[(TileInput, Tile)],
    cells: &[Cell],
    request: &RegionRequest,
) {
    let reveal = request.reveal;
    if reveal <= 0.0 {
        return;
    }
    let spec = canvas.spec;
    let zoom = spec.zoom;
    let ink = request.palette.building_ink();
    let projection = Projection::logical(spec);
    let bounds = canvas.bounds(3.0);

    // The paved ground goes down first so the property boundary's dashes stay on top of it.
    for kind in [AERO_APRON, AERO_AERODROME] {
        let style = &AERO_AREA_STYLE[kind];
        if zoom < style.min_zoom {
            continue;
        }
        each_tile(
            canvas,
            tiles,
            |_, tile| {
                let mut paths = TilePaths::new(tile, projection, bounds);
                area_path(&mut paths, |t| t.aero_areas, Some(kind))
            },
            |part, transform, _, path| {
                if style.fill_alpha > 0.0 {
                    part.fill_path(
                        &path,
                        &paint(ink, style.fill_alpha * reveal),
                        FillRule::Winding,
                        transform,
                        None,
                    );
                }
                if style.stroke_alpha > 0.0 {
                    let mut line = stroke(AERODROME_STROKE_WIDTH, LineCap::Butt);
                    // The aerodrome boundary is a limit, not a wall: dashed, so it never
                    // reads as another building edge.
                    if kind == AERO_AERODROME {
                        line.dash = StrokeDash::new(
                            vec![AERODROME_DASH[0] as f32, AERODROME_DASH[1] as f32],
                            0.0,
                        );
                    }
                    part.stroke_path(
                        &path,
                        &paint(ink, style.stroke_alpha * reveal),
                        &line,
                        transform,
                        None,
                    );
                }
            },
        );
    }

    // Taxiways under runways: a runway is the landmark and must never be crossed out by the
    // taxiway network that feeds it. Both are plain solid strokes: a runway is a road that
    // happens to be very straight.
    let transform = canvas.transform();
    let threads = canvas.threads;
    for kind in [AERO_TAXIWAY, AERO_RUNWAY] {
        let Some(width) = aero_line_width_for(kind, zoom) else {
            continue;
        };
        let alpha = AERO_LINE_ALPHA[kind] * reveal;
        let lines: Vec<Line> = per_tile(tiles, threads, |tile| {
            let mut paths = TilePaths::new(tile, projection, bounds);
            line_path(&mut paths, |t| t.aero_lines, Some(kind))
                .and_then(|path| Line::new(path, stroke(width, LineCap::Round), transform))
        })
        .into_iter()
        .flatten()
        .collect();
        if lines.is_empty() {
            continue;
        }
        each_band(canvas, |part, transform| {
            for line in &lines {
                line.draw(part, ink, alpha, transform);
            }
        });
    }

    let style = if spec.tile_zoom >= BUILDING_TILE_ZOOM {
        building_style_for(zoom)
    } else {
        None
    };
    let Some(style) = style else { return };
    // Detail must not escape the fog: unexplored ground shows a building's ghost. The
    // explored ground is rasterized once for the whole picture, and each tile reads its
    // own window of it.
    let explored = if request.exploration {
        cell_rings(cells, spec, |c| c.fraction >= 0.5).and_then(|path| {
            let mut mask = Mask::new(canvas.layout.width, canvas.layout.height)?;
            mask.fill_path(&path, FillRule::Winding, true, canvas.transform());
            Some(mask)
        })
    } else {
        None
    };
    let explored = explored.as_ref();
    let stride = canvas.layout.width as usize;
    let ghost = building_ghost_ink(ink, request.palette.bg);
    each_tile(
        canvas,
        tiles,
        |input, tile| {
            // A region still loading can hold a z13 overview tile beside finished z14
            // ones. Its buildings are block-sized unions, never footprints.
            if input.z < BUILDING_TILE_ZOOM {
                return None;
            }
            let mut paths = TilePaths::new(tile, projection, bounds);
            buildings_path(&mut paths, zoom)
        },
        |part, transform, window, path| {
            // The footprints are rasterized once: the same coverage fills them, clips the
            // hatch, and (split by what has been explored) draws the ghosts.
            let Some(shape) = mask_of(part, &path, transform) else {
                return;
            };
            let seen = explored.and_then(|explored| {
                Mask::from_vec(
                    window.cut(explored.data(), stride, 1),
                    IntSize::from_wh(window.w, window.h)?,
                )
            });
            if request.exploration {
                let unseen = seen.clone().map(|mut mask| {
                    mask.invert();
                    mask
                });
                tint(
                    part,
                    &shape,
                    unseen.as_ref(),
                    ghost,
                    style.fill_alpha * BUILDING_GHOST_ALPHA * reveal,
                );
                outline(
                    &mut part.as_mut(),
                    &path,
                    transform,
                    ghost,
                    BUILDING_STROKE_ALPHA * BUILDING_GHOST_ALPHA * reveal,
                    style.stroke_width,
                    unseen.as_ref(),
                );
                if seen.is_none() {
                    return;
                }
            }
            tint(part, &shape, seen.as_ref(), ink, style.fill_alpha * reveal);
            // Between the fill and the outline, so the outline stays the crispest edge.
            if style.hatch {
                hatch(
                    part,
                    &shape,
                    seen.as_ref(),
                    spec,
                    transform,
                    ink,
                    BUILDING_HATCH_ALPHA * reveal,
                );
            }
            outline(
                &mut part.as_mut(),
                &path,
                transform,
                ink,
                BUILDING_STROKE_ALPHA * reveal,
                style.stroke_width,
                seen.as_ref(),
            );
        },
    );
}

/// The outline of straight-edged shapes, under one device pixel wide: one pixel of
/// coverage per step along each edge's longer axis, shared between the two pixels the
/// edge passes between, as Skia draws a hairline. tiny-skia does the same two pixels at a
/// time through its whole pipeline (most of a second for a city's buildings) and draws an
/// edge that leaves the bitmap at full coverage on whole pixels.
fn thin_outline(
    part: &mut PixmapMut,
    path: &Path,
    transform: Transform,
    rgb: [f64; 3],
    alpha: f64,
    also: Option<&Mask>,
) {
    let alpha = alpha.clamp(0.0, 1.0);
    if alpha <= 0.0 {
        return;
    }
    let (w, h) = (part.width() as i64, part.height() as i64);
    let also = also.map(Mask::data);
    let data = part.data_mut();
    let mut blend = |x: i64, y: i64, share: f64| {
        if x < 0 || y < 0 || x >= w || y >= h || share <= 0.0 {
            return;
        }
        let at = (y * w + x) as usize;
        let mut a = alpha * share;
        if let Some(also) = also {
            a *= f64::from(also[at]) / 255.0;
        }
        let px = &mut data[at * 4..at * 4 + 4];
        for c in 0..3 {
            px[c] = (rgb[c] * a + f64::from(px[c]) * (1.0 - a)).round() as u8;
        }
        px[3] = (255.0 * a + f64::from(px[3]) * (1.0 - a)).round() as u8;
    };
    let (sx, sy, tx, ty) = (
        f64::from(transform.sx),
        f64::from(transform.sy),
        f64::from(transform.tx),
        f64::from(transform.ty),
    );
    let device = |p: tiny_skia::Point| [f64::from(p.x) * sx + tx, f64::from(p.y) * sy + ty];
    let mut edge = |a: [f64; 2], b: [f64; 2]| {
        let flat = (b[0] - a[0]).abs() >= (b[1] - a[1]).abs();
        // `u` runs along the longer axis, `v` across it.
        let (mut a, mut b) = if flat {
            (a, b)
        } else {
            ([a[1], a[0]], [b[1], b[0]])
        };
        if a[0] > b[0] {
            std::mem::swap(&mut a, &mut b);
        }
        let (limit, across) = if flat { (w, h) } else { (h, w) };
        let length = b[0] - a[0];
        if length <= 0.0 || b[0] < 0.0 || a[0] > limit as f64 {
            return;
        }
        if a[1].max(b[1]) < -1.0 || a[1].min(b[1]) > across as f64 + 1.0 {
            return;
        }
        let slope = (b[1] - a[1]) / length;
        let first = (a[0].floor() as i64).max(0);
        let last = (b[0].floor() as i64).min(limit - 1);
        for u in first..=last {
            let (from, to) = ((u as f64).max(a[0]), (u as f64 + 1.0).min(b[0]));
            let span = to - from;
            if span <= 0.0 {
                continue;
            }
            let v = a[1] + ((from + to) / 2.0 - a[0]) * slope - 0.5;
            let near = v.floor();
            let share = v - near;
            let near = near as i64;
            if flat {
                blend(u, near, (1.0 - share) * span);
                blend(u, near + 1, share * span);
            } else {
                blend(near, u, (1.0 - share) * span);
                blend(near + 1, u, share * span);
            }
        }
    };
    let (mut start, mut last) = ([0.0; 2], [0.0; 2]);
    for segment in path.segments() {
        match segment {
            tiny_skia::PathSegment::MoveTo(p) => {
                start = device(p);
                last = start;
            }
            tiny_skia::PathSegment::LineTo(p) => {
                let next = device(p);
                edge(last, next);
                last = next;
            }
            tiny_skia::PathSegment::Close => {
                edge(last, start);
                last = start;
            }
            // Footprints have straight edges only.
            tiny_skia::PathSegment::QuadTo(_, p) | tiny_skia::PathSegment::CubicTo(_, _, p) => {
                let next = device(p);
                edge(last, next);
                last = next;
            }
        }
    }
}

/// A footprint outline: a blitted hairline when it is under a device pixel wide, a stroke
/// otherwise.
fn outline(
    part: &mut PixmapMut,
    path: &Path,
    transform: Transform,
    rgb: [f64; 3],
    alpha: f64,
    width: f64,
    also: Option<&Mask>,
) {
    let device = width * f64::from(transform.sx);
    if device <= 1.0 {
        thin_outline(part, path, transform, rgb, alpha * device, also);
    } else {
        part.stroke_path(
            path,
            &paint(rgb, alpha),
            &stroke(width, LineCap::Butt),
            transform,
            also,
        );
    }
}

/// Source-over `rgb` at `alpha` wherever `shape` (and `also`, when given) is set.
fn tint(part: &mut Pixmap, shape: &Mask, also: Option<&Mask>, rgb: [f64; 3], alpha: f64) {
    let alpha = alpha.clamp(0.0, 1.0);
    if alpha <= 0.0 {
        return;
    }
    let src = [
        rgb[0] * alpha,
        rgb[1] * alpha,
        rgb[2] * alpha,
        255.0 * alpha,
    ];
    let also = also.map(Mask::data);
    for (at, (px, &cover)) in part
        .data_mut()
        .chunks_exact_mut(4)
        .zip(shape.data())
        .enumerate()
    {
        if cover == 0 {
            continue;
        }
        let mut cover = f64::from(cover) / 255.0;
        if let Some(also) = also {
            cover *= f64::from(also[at]) / 255.0;
        }
        let keep = 1.0 - alpha * cover;
        for c in 0..4 {
            px[c] = (src[c] * cover + f64::from(px[c]) * keep).round() as u8;
        }
    }
}

/// Transit lines. Each mode draws twice from one path: a continuous casing, then round dots
/// over it. Dots alone are texture, not a route; the casing is what makes it a line.
pub fn transit(canvas: &mut Canvas, tiles: &[(TileInput, Tile)], request: &RegionRequest) {
    let reveal = request.reveal;
    if reveal <= 0.0 {
        return;
    }
    let spec = canvas.spec;
    let projection = Projection::logical(spec);
    let bounds = canvas.bounds(3.0);
    let transform = canvas.transform();
    let threads = canvas.threads;
    let ink = request.palette.transit;
    // Every mode's strokes, outlined tile by tile off the picture, in the order they draw.
    let mut strokes: Vec<(Line, f64)> = Vec::new();
    for mode in 0..TRANSIT_MODES {
        let Some(width) = transit_width_for(mode, spec.zoom) else {
            continue;
        };
        let alpha = TRANSIT_ALPHA[mode] * reveal;
        let solid = stroke(width, LineCap::Round);
        let mut dotted = stroke(width, LineCap::Round);
        let [on, off] = line_dot_intervals(width);
        dotted.dash = StrokeDash::new(vec![on as f32, off as f32], 0.0);
        let made = per_tile(tiles, threads, |tile| {
            let mut paths = TilePaths::new(tile, projection, bounds);
            let path = line_path(&mut paths, |t| t.transit, Some(mode))?;
            let over = dotted
                .dash
                .is_some()
                .then(|| Line::new(path.clone(), dotted.clone(), transform))
                .flatten();
            Some((Line::new(path, solid.clone(), transform), over))
        });
        for (under, over) in made.into_iter().flatten() {
            strokes.extend(under.map(|line| (line, alpha * TRANSIT_CASING_ALPHA)));
            strokes.extend(over.map(|line| (line, alpha)));
        }
    }
    if strokes.is_empty() {
        return;
    }
    each_band(canvas, |part, transform| {
        for (line, alpha) in &strokes {
            line.draw(part, ink, *alpha, transform);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scg1::{Areas, F32s, U32s};

    /// A square of side `size` at `x`, wound one way or the other.
    fn square(x: f32, size: f32, reversed: bool) -> Vec<[f32; 2]> {
        let mut ring = vec![[x, 0.0], [x + size, 0.0], [x + size, size], [x, size]];
        if reversed {
            ring.reverse();
        }
        ring
    }

    /// How many rings of `features` (each a list of rings) are drawn at `zoom`.
    fn drawn(features: &[Vec<Vec<[f32; 2]>>], zoom: f64) -> usize {
        let (mut ring_off, mut point_off, mut coords) = (vec![0u32], vec![0u32], Vec::new());
        for feature in features {
            for ring in feature {
                coords.extend(ring.iter().flatten().copied());
                point_off.push(coords.len() as u32 / 2);
            }
            ring_off.push(point_off.len() as u32 - 1);
        }
        let bytes = |v: &[u32]| v.iter().flat_map(|n| n.to_le_bytes()).collect::<Vec<u8>>();
        let (ring_off, point_off) = (bytes(&ring_off), bytes(&point_off));
        let coords: Vec<u8> = coords.iter().flat_map(|n| n.to_le_bytes()).collect();
        let tile = Tile {
            buildings: Areas {
                count: features.len(),
                kind: &[],
                ring_off: U32s::of(&ring_off),
                point_off: U32s::of(&point_off),
                coords: F32s::of(&coords),
            },
            ..Tile::default()
        };
        let projection = Projection {
            origin: [0.0, 0.0],
            scale: 1e7,
        };
        let mut paths = TilePaths::new(&tile, projection, [-1e9, -1e9, 1e9, 1e9]);
        buildings_path(&mut paths, zoom).map_or(0, |path| {
            path.segments()
                .filter(|s| matches!(s, tiny_skia::PathSegment::MoveTo(_)))
                .count()
        })
    }

    // 400 m and 4 m across, in world units: one shows from the first building zoom, the
    // other not until past 16.
    const BLOCK: f32 = 1e-5;
    const SHED: f32 = 1e-7;

    #[test]
    fn a_merged_feature_shows_each_footprint_by_its_own_size() {
        // The bake hands over thousands of footprints as one feature. Whichever comes first,
        // the block is drawn and the shed is not.
        let shed_first = vec![square(0.0, SHED, false), square(0.001, BLOCK, false)];
        let block_first = vec![square(0.001, BLOCK, false), square(0.0, SHED, false)];
        assert_eq!(drawn(&[shed_first.clone()], 15.0), 1);
        assert_eq!(drawn(&[block_first.clone()], 15.0), 1);
        assert_eq!(drawn(&[shed_first], 17.0), 2);
        assert_eq!(drawn(&[block_first], 17.0), 2);
    }

    #[test]
    fn a_hole_stands_or_falls_with_the_footprint_it_is_cut_from() {
        // A courtyard is small enough to be dropped by its own size, and is kept with its
        // building; the courtyard of a building too small to draw goes with it.
        let block = vec![
            square(0.001, BLOCK, false),
            square(0.001 + BLOCK / 4.0, SHED, true),
        ];
        let shed = vec![
            square(0.0, SHED, false),
            square(SHED / 4.0, SHED / 2.0, true),
        ];
        assert_eq!(drawn(&[block.clone()], 15.0), 2);
        assert_eq!(drawn(&[shed.clone()], 15.0), 0);
        let mut both = shed;
        both.extend(block);
        assert_eq!(drawn(&[both], 15.0), 2);
    }
}
