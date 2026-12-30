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

    /// Draw on a copy of the pixels `tile` owns and put it back: the per-tile clip. `draw`
    /// gets the copy, the transform from logical px onto it, and the tile's logical rect.
    fn in_tile(&mut self, tile: &TileInput, draw: impl FnOnce(&mut Pixmap, Transform, [f64; 4])) {
        let projection = Projection::logical(self.spec);
        let rect = tile.rect();
        let pr = self.layout.pixel_ratio;
        let logical = [
            (rect.min_x - projection.origin[0]) * projection.scale,
            (rect.min_y - projection.origin[1]) * projection.scale,
            (rect.max_x - projection.origin[0]) * projection.scale,
            (rect.max_y - projection.origin[1]) * projection.scale,
        ];
        // A clip without anti-aliasing is the rect rounded to whole pixels.
        let edge = |v: f64, offset: f64, max: u32| {
            ((v * pr + offset).round().clamp(0.0, f64::from(max))) as u32
        };
        let (x0, x1) = (
            edge(logical[0], self.layout.offset_x, self.layout.width),
            edge(logical[2], self.layout.offset_x, self.layout.width),
        );
        let (y0, y1) = (
            edge(logical[1], self.layout.offset_y, self.layout.height),
            edge(logical[3], self.layout.offset_y, self.layout.height),
        );
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let (w, h) = ((x1 - x0) as usize, (y1 - y0) as usize);
        let stride = self.layout.width as usize * 4;
        let mut copy = vec![0u8; w * h * 4];
        let data = self.pixmap.data_mut();
        for row in 0..h {
            let from = (y0 as usize + row) * stride + x0 as usize * 4;
            copy[row * w * 4..(row + 1) * w * 4].copy_from_slice(&data[from..from + w * 4]);
        }
        let Some(size) = IntSize::from_wh(w as u32, h as u32) else {
            return;
        };
        let Some(mut part) = Pixmap::from_vec(copy, size) else {
            return;
        };
        let transform = self.transform().post_translate(-(x0 as f32), -(y0 as f32));
        draw(&mut part, transform, logical);
        let copy = part.take();
        let data = self.pixmap.data_mut();
        for row in 0..h {
            let to = (y0 as usize + row) * stride + x0 as usize * 4;
            data[to..to + w * 4].copy_from_slice(&copy[row * w * 4..(row + 1) * w * 4]);
        }
    }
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
    let transform = canvas.transform();
    if lattice_alpha > 0.0 {
        // A fully explored neighbourhood draws no lattice.
        if let Some(path) = cell_rings(cells, canvas.spec, |c| c.fraction < 1.0) {
            canvas.pixmap.stroke_path(
                &path,
                &paint(palette.street_label, lattice_alpha),
                &stroke(GHOST_LATTICE_WIDTH, LineCap::Butt),
                transform,
                None,
            );
        }
    }
    if rim_alpha > 0.0 {
        if let Some(path) = cell_rings(cells, canvas.spec, |c| c.frontier) {
            canvas.pixmap.stroke_path(
                &path,
                &paint(palette.accent, rim_alpha),
                &stroke(RIM_WIDTH, LineCap::Butt),
                transform,
                None,
            );
        }
    }
}

/// A tile's footprints big enough to draw at `zoom`: a building appears at the zoom where
/// its longer side reaches [`BUILDING_MIN_PX`], in steps of [`BUILDING_BIN`].
fn buildings_path(paths: &mut TilePaths, zoom: f64) -> Option<Path> {
    let b = paths.tile().buildings;
    let mut out = PathBuilder::new();
    paths.areas(&mut out, &b, |i| {
        let ring = b.ring_off.get(i);
        if ring >= b.ring_off.get(i + 1) {
            return false;
        }
        let (from, to) = (b.point_off.get(ring), b.point_off.get(ring + 1));
        if to < from + 3 || to > b.coords.points() {
            return false;
        }
        let (mut min, mut max) = ([f32::MAX; 2], [f32::MIN; 2]);
        for j in from..to {
            let (x, y) = (b.coords.get(j * 2), b.coords.get(j * 2 + 1));
            min = [min[0].min(x), min[1].min(y)];
            max = [max[0].max(x), max[1].max(y)];
        }
        let extent = f64::from((max[0] - min[0]).max(max[1] - min[1]));
        if !(extent > 0.0) {
            return false;
        }
        let appears = (BUILDING_MIN_PX / (extent * TILE_SIZE)).log2();
        let min_zoom = BUILDING_MIN_ZOOM.max((appears / BUILDING_BIN).ceil() * BUILDING_BIN);
        min_zoom <= zoom
    });
    out.finish()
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
        for (input, tile) in tiles {
            let mut paths = TilePaths::new(tile, projection, bounds);
            let Some(path) = area_path(&mut paths, |t| t.aero_areas, Some(kind)) else {
                continue;
            };
            canvas.in_tile(input, |part, transform, _| {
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
            });
        }
    }

    // Taxiways under runways: a runway is the landmark and must never be crossed out by the
    // taxiway network that feeds it. Both are plain solid strokes: a runway is a road that
    // happens to be very straight.
    let transform = canvas.transform();
    for kind in [AERO_TAXIWAY, AERO_RUNWAY] {
        let Some(width) = aero_line_width_for(kind, zoom) else {
            continue;
        };
        let ink = paint(ink, AERO_LINE_ALPHA[kind] * reveal);
        for (_, tile) in tiles {
            let mut paths = TilePaths::new(tile, projection, bounds);
            if let Some(path) = line_path(&mut paths, |t| t.aero_lines, Some(kind)) {
                canvas.pixmap.stroke_path(
                    &path,
                    &ink,
                    &stroke(width, LineCap::Round),
                    transform,
                    None,
                );
            }
        }
    }

    let style = if spec.tile_zoom >= BUILDING_TILE_ZOOM {
        building_style_for(zoom)
    } else {
        None
    };
    let Some(style) = style else { return };
    // Detail must not escape the fog: unexplored ground shows a building's ghost.
    let explored = if request.exploration {
        cell_rings(cells, spec, |c| c.fraction >= 0.5)
    } else {
        None
    };
    let ghost = building_ghost_ink(ink, request.palette.bg);
    for (input, tile) in tiles {
        let mut paths = TilePaths::new(tile, projection, bounds);
        let Some(path) = buildings_path(&mut paths, zoom) else {
            continue;
        };
        canvas.in_tile(input, |part, transform, _| {
            // The footprints are rasterized once: the same coverage fills them, clips the
            // hatch, and (split by what has been explored) draws the ghosts.
            let Some(shape) = mask_of(part, &path, transform) else {
                return;
            };
            let seen = explored
                .as_ref()
                .and_then(|explored| mask_of(part, explored, transform));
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
                    part,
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
                part,
                &path,
                transform,
                ink,
                BUILDING_STROKE_ALPHA * reveal,
                style.stroke_width,
                seen.as_ref(),
            );
        });
    }
}

/// The outline of straight-edged shapes, under one device pixel wide: one pixel of
/// coverage per step along each edge's longer axis, shared between the two pixels the
/// edge passes between, as Skia draws a hairline. tiny-skia does the same two pixels at a
/// time through its whole pipeline (most of a second for a city's buildings) and draws an
/// edge that leaves the bitmap at full coverage on whole pixels.
fn thin_outline(
    part: &mut Pixmap,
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
    part: &mut Pixmap,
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
    let ink = request.palette.transit;
    for mode in 0..TRANSIT_MODES {
        let Some(width) = transit_width_for(mode, spec.zoom) else {
            continue;
        };
        let alpha = TRANSIT_ALPHA[mode] * reveal;
        let casing = paint(ink, alpha * TRANSIT_CASING_ALPHA);
        let dots = paint(ink, alpha);
        let solid = stroke(width, LineCap::Round);
        let mut dotted = stroke(width, LineCap::Round);
        let [on, off] = line_dot_intervals(width);
        dotted.dash = StrokeDash::new(vec![on as f32, off as f32], 0.0);
        for (_, tile) in tiles {
            let mut paths = TilePaths::new(tile, projection, bounds);
            let Some(path) = line_path(&mut paths, |t| t.transit, Some(mode)) else {
                continue;
            };
            canvas
                .pixmap
                .stroke_path(&path, &casing, &solid, transform, None);
            if dotted.dash.is_some() {
                canvas
                    .pixmap
                    .stroke_path(&path, &dots, &dotted, transform, None);
            }
        }
    }
}
