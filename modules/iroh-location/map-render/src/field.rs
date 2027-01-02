//! The dot field: what was the app's two SkSL shaders (`dot-field-sksl.ts`), on the CPU.
//!
//! Material is evaluated once per lattice site ([`material`]), and every output pixel
//! composites the four sites around it ([`shade`]). Terrain and noise are never recalculated
//! for each pixel a dot touches.
//!
//! The picture is camera-independent: the whole region rect, in region-local logical
//! coordinates (0 at the rect's corner). The map positions and scales that one bitmap for the
//! camera, so a pan or a zoom inside a region is an image transform. Noise and the lattice
//! are anchored to the world, so two regions agree where they overlap.
//!
//! The mask records every feature that covers a point, so a dot that is both park and water
//! has to pick one. Precedence is street > water > park > ground cover > ground. Water
//! outranks park because protected areas routinely cover open water, and lakes sit inside
//! national parks.
//!
//! An area's tone is its wash and nothing else, at every zoom. Grain sits on top of the wash.
//! Do not put zoom into how much ink a park or water lays down: dots that grew with the level
//! of detail made one forest more than twice as dark in a z12 region as in the z14 region over
//! it.
//!
//! Everything here is f32 and written in the order the shaders computed it, because the
//! pictures are compared with theirs. A site's material is rounded to 8 bits before it is
//! composited, as it was when it went through a texture.

use crate::layout::Uniforms;
use crate::style::{DOT_HASH_PERIOD, DOT_STEP, GROUND_CODE_STEP, ROAD_DILATE_MIN, ROAD_MASK_FLOOR};
use crate::textures::{Lut, Terrain, Tex};

/// Wash is stored below this in a dot's metrics; above it, the dot is a road.
const DOT_WASH_SCALE: f32 = 0.9;

// Ink under a whole area, explored and in fog, and its grain.
const WASH_WATER: f32 = 0.80;
const WASH_WATER_FOG: f32 = 0.30;
const WASH_PARK: f32 = 0.72;
const WASH_PARK_FOG: f32 = 0.26;
const WASH_ROCK: f32 = 0.42;
const WASH_ROCK_FOG: f32 = 0.16;
const WASH_ICE: f32 = 0.60;
const WASH_ICE_FOG: f32 = 0.22;
const GRAIN: f32 = 0.46;
const GRAIN_FOG: f32 = 0.20;
/// Per step.
const GRAIN_RADIUS: f32 = 0.34;

// Fog-of-war muting of undiscovered dots: pull toward grey, then toward the background.
const FOG_DESAT: f32 = 0.40;
const FOG_DIM: f32 = 0.12;

type V2 = [f32; 2];
type V3 = [f32; 3];

#[inline]
fn fract(x: f32) -> f32 {
    x - x.floor()
}
#[inline]
fn modulo(x: f32, y: f32) -> f32 {
    x - y * (x / y).floor()
}
#[inline]
fn mix(a: f32, b: f32, t: f32) -> f32 {
    a * (1.0 - t) + b * t
}
#[inline]
fn mix3(a: V3, b: V3, t: f32) -> V3 {
    [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
}
#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
#[inline]
fn lum(c: V3) -> f32 {
    c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114
}

/// Site randomness, kept away from large, quantized f32 sine arguments.
#[inline]
pub(crate) fn site_hash(id: V2) -> f32 {
    let period = DOT_HASH_PERIOD as f32;
    let p = [modulo(id[0], period), modulo(id[1], period)];
    let mut q = [
        fract(p[0] * 0.1031),
        fract(p[1] * 0.1030),
        fract(p[0] * 0.0973),
    ];
    let d = q[0] * (q[1] + 33.33) + q[1] * (q[2] + 33.33) + q[2] * (q[0] + 33.33);
    q = [q[0] + d, q[1] + d, q[2] + d];
    fract((q[0] + q[1]) * q[2])
}

fn vnoise(p: V2) -> f32 {
    let i = [p[0].floor(), p[1].floor()];
    let f = [p[0] - i[0], p[1] - i[1]];
    let u = [
        f[0] * f[0] * (3.0 - 2.0 * f[0]),
        f[1] * f[1] * (3.0 - 2.0 * f[1]),
    ];
    mix(
        mix(site_hash(i), site_hash([i[0] + 1.0, i[1]]), u[0]),
        mix(
            site_hash([i[0], i[1] + 1.0]),
            site_hash([i[0] + 1.0, i[1] + 1.0]),
            u[0],
        ),
        u[1],
    )
}

/// Value noise lives on a square grid and shows it. Turning every octave off the axes (by
/// about 37 degrees, scale 2.03) keeps the cost and loses the grid.
fn next_octave(p: V2) -> V2 {
    [
        1.62 * p[0] - 1.22 * p[1] + 17.1,
        1.22 * p[0] + 1.62 * p[1] + 9.2,
    ]
}

fn fbm(p: V2, weights: [f32; 4]) -> f32 {
    if weights[0] == 0.0 {
        return 0.5;
    }
    let mut p = [0.8 * p[0] - 0.6 * p[1], 0.6 * p[0] + 0.8 * p[1]];
    let mut v = 0.5 + weights[0] * (vnoise(p) - 0.5);
    for w in &weights[1..] {
        if *w == 0.0 {
            return v;
        }
        p = next_octave(p);
        v += w * (vnoise(p) - 0.5);
    }
    v
}

/// Everything a site's material reads.
pub struct Inputs<'a> {
    pub u: &'a Uniforms,
    pub mask: &'a Tex,
    /// `None` reads as no cell anywhere: unexplored, revealed first.
    pub cells: Option<&'a Tex>,
    pub ground: &'a Tex,
    pub terrain: Option<&'a Terrain>,
    pub lut: &'a Lut,
}

struct TerrainSample {
    height: f32,
    alpine: f32,
    inside: bool,
    slope: V2,
}

impl Inputs<'_> {
    /// Region-logical px to mask pixels.
    #[inline]
    fn mask_px(&self, s: V2) -> V2 {
        let u = self.u;
        [
            s[0] / u.scale / u.rect_size[0] * u.mask_size[0],
            s[1] / u.scale / u.rect_size[1] * u.mask_size[1],
        ]
    }

    #[inline]
    fn mask_at(&self, s: V2) -> V3 {
        let p = self.mask_px(s);
        self.mask.linear(p[0], p[1])
    }

    /// A road's mask value is its class, which a blend between two texels would forge.
    #[inline]
    fn street_at(&self, s: V2) -> f32 {
        let p = self.mask_px(s);
        self.mask.nearest(p[0], p[1])[0] * 255.0
    }

    /// Cell state (fraction, jitter, reveal order) at a region-logical point.
    #[inline]
    fn cell_at(&self, s: V2) -> V3 {
        match self.cells {
            Some(cells) => {
                let p = self.mask_px(s);
                cells.nearest(p[0], p[1])
            }
            None => [0.0; 3],
        }
    }

    /// Ground-cover kind: 0 none, otherwise the kind's index plus one. Never blended.
    #[inline]
    fn ground_at(&self, s: V2) -> f32 {
        let p = self.mask_px(s);
        (self.ground.nearest(p[0], p[1])[0] * 255.0 / f32::from(GROUND_CODE_STEP) + 0.5).floor()
    }

    /// Cubic B-spline over the sixteen DEM texels around a point, and its exact derivative
    /// (metres per DEM px). A street view stretches a DEM pixel over a hundred screen px, and
    /// a bilinear surface's creases along those pixels drew contours as polygons and
    /// hillshade as square tiles.
    fn terrain_at(&self, s: V2) -> TerrainSample {
        let none = TerrainSample {
            height: 0.0,
            alpine: 0.0,
            inside: false,
            slope: [0.0; 2],
        };
        let (u, Some(terrain)) = (self.u, self.terrain) else {
            return none;
        };
        if !u.has_elev {
            return none;
        }
        let p = [
            (s[0] - u.elev_origin[0]) / u.elev_step[0],
            (s[1] - u.elev_origin[1]) / u.elev_step[1],
        ];
        let inside = p[0] >= 0.5
            && p[1] >= 0.5
            && p[0] <= u.elev_size[0] - 0.5
            && p[1] <= u.elev_size[1] - 0.5;
        let q = [p[0] - 0.5, p[1] - 0.5];
        let i = [q[0].floor(), q[1].floor()];
        let weights = |f: f32| -> ([f32; 4], [f32; 4]) {
            let f2 = f * f;
            let f3 = f2 * f;
            let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
            let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
            let w3 = f3 / 6.0;
            let d0 = -0.5 + f - 0.5 * f2;
            let d1 = f * (1.5 * f - 2.0);
            let d3 = 0.5 * f2;
            (
                [w0, w1, 1.0 - w0 - w1 - w3, w3],
                [d0, d1, -d0 - d1 - d3, d3],
            )
        };
        let (wx, dx) = weights(q[0] - i[0]);
        let (wy, dy) = weights(q[1] - i[1]);
        let (ix, iy) = (i[0] as isize, i[1] as isize);
        let mut out = TerrainSample { inside, ..none };
        for y in 0..4 {
            for x in 0..4 {
                let (m, alpine) = terrain.texel(ix + x as isize - 1, iy + y as isize - 1);
                let w = wx[x] * wy[y];
                out.height += w * m;
                out.alpine += w * alpine;
                out.slope[0] += dx[x] * wy[y] * m;
                out.slope[1] += wx[x] * dy[y] * m;
            }
        }
        out
    }

    /// Hillshade 0..1 from the elevation slope, lit from the upper left.
    #[inline]
    fn shade_at(&self, slope: V2) -> f32 {
        (0.5 + (slope[0] + slope[1]) * self.u.shade_gain).clamp(0.0, 1.0)
    }

    /// One contour family as ink 0..1, measured in logical px from the line and not in
    /// metres, so a flat valley's line is as thin as a ridge's. Lines packed tighter than the
    /// lattice can draw them fade out.
    fn contour_band(&self, h: f32, interval: f32, px_per_metre: f32) -> f32 {
        let step = self.u.step;
        let px = (fract(h / interval + 0.5) - 0.5).abs() * interval * px_per_metre;
        (1.0 - smoothstep(0.5 * step, step, px))
            * smoothstep(3.0 * step, 6.0 * step, interval * px_per_metre)
    }

    fn contour_at(&self, h: f32, slope: V2) -> f32 {
        if h < 1.0 {
            return 0.0;
        }
        let u = self.u;
        let grade = [slope[0] / u.elev_step[0], slope[1] / u.elev_step[1]];
        let px_per_metre = 1.0
            / (grade[0] * grade[0] + grade[1] * grade[1])
                .sqrt()
                .max(0.001);
        mix(
            self.contour_band(h, u.contour_interval * 2.0, px_per_metre),
            self.contour_band(h, u.contour_interval, px_per_metre),
            u.contour_detail,
        )
    }

    /// `shade` is the hillshade, 1 on a slope facing the light.
    fn contour_ink(&self, shade: f32) -> V3 {
        self.lut.at(0.5 + 0.2 * self.lut.toward_light(shade, 0), 0)
    }

    fn rock_ink(&self, shade: f32, n: f32, line: f32) -> V3 {
        mix3(
            self.lut
                .at(0.30 + 0.40 * self.lut.toward_light(shade, 0) + 0.06 * n, 0),
            self.contour_ink(shade),
            line * 0.65,
        )
    }

    fn apply_fog(&self, color: V3, fog: f32, area: bool) -> V3 {
        let fg = if area { fog.min(0.5) } else { fog };
        let l = lum(color);
        mix3(mix3(color, [l; 3], fg * FOG_DESAT), self.u.bg, fg * FOG_DIM)
    }
}

/// Contour ink is close to rock's own, so on bare ground a line has to add ink too.
fn rock_wash(e: f32, line: f32) -> f32 {
    mix(WASH_ROCK_FOG, WASH_ROCK, e) * (1.0 + 0.8 * line)
}

/// One lattice site's dot, as the composite reads it: ink, and the metrics radius / step,
/// opacity and area wash (above [`DOT_WASH_SCALE`]: a road, on its unperturbed site, with no
/// wash). Each is 8 bits.
#[derive(Clone, Copy, Default)]
pub struct Site {
    pub ink: [u8; 3],
    pub metrics: [u8; 3],
}

#[inline]
fn unorm(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
}

enum Kind {
    Street,
    /// A wash and grain.
    Area,
    /// Stippled ground.
    Ground,
}

/// The material at lattice site (`ix`, `iy`), counted from the region's first site. `None`
/// where there is no dot.
pub fn material(inp: &Inputs, ix: f32, iy: f32) -> Option<Site> {
    let u = inp.u;
    let step = u.step;
    let id = [u.grid_origin[0] + ix, u.grid_origin[1] + iy];
    let center = [ix * step + u.grid_phase[0], iy * step + u.grid_phase[1]];
    let dot_scale = step / DOT_STEP as f32;

    // Explored occupancy of this dot's cell.
    let e = if u.exploration {
        inp.cell_at(center)[0]
    } else {
        1.0
    };
    let coarse = e < 0.5;

    // Areas read the filtered mask, so a shoreline follows the coverage instead of
    // stair-stepping across its texels. Roads keep their exact class values.
    let m = inp.mask_at(center);
    let wv = m[2] * 255.0;
    let pv = m[1] * 255.0;
    // A road may only claim a dot it does not cover if it is big enough to be worth the lie.
    // Ungated, the six hundred service roads in a downtown tile each grow to a full dot and
    // the network becomes a field.
    let o = step * 0.4;
    let here = inp.street_at(center);
    let near = inp
        .street_at([center[0] + o, center[1]])
        .max(inp.street_at([center[0] - o, center[1]]))
        .max(inp.street_at([center[0], center[1] + o]))
        .max(inp.street_at([center[0], center[1] - o]));
    let sv = if near >= ROAD_DILATE_MIN {
        here.max(near)
    } else {
        here
    };

    let n = site_hash(id);
    let np = [
        u.noise_origin[0] + center[0] * u.noise_scale,
        u.noise_origin[1] + center[1] * u.noise_scale,
    ];
    // Independent thinning: one-per-block still patterns overlaps at block edges.
    let sparse = e > 0.5 || site_hash([id[0] + 17.0, id[1] + 89.0]) < 0.25;

    let color: V3;
    let mut val = 0.0f32;
    let kind: Kind;
    // A branch may override the kind's alpha floor and ceiling.
    let mut floor_a = -1.0f32;
    let mut max_a = -1.0f32;
    let mut wash = 0.0f32;
    let gk = if sv <= ROAD_MASK_FLOOR && wv <= 110.0 && pv <= 110.0 {
        inp.ground_at(center)
    } else {
        0.0
    };
    if sv > ROAD_MASK_FLOOR {
        val = (sv / 255.0).clamp(0.0, 1.0);
        color = inp.lut.at(val, 0);
        kind = Kind::Street;
    } else if wv > 110.0 {
        // Calm: the tone drifts slowly instead of per dot.
        let f = fbm([np[0] * 0.03 + 2.0, np[1] * 0.03 + 2.0], u.water_weights);
        color = inp.lut.at(0.50 + 0.30 * f, 1);
        wash = mix(WASH_WATER_FOG, WASH_WATER, e);
        kind = Kind::Area;
    } else if pv > 110.0 {
        // Full strength within about 9 px of the park's edge, so a small city park still
        // reads; its interior is the quiet part.
        let p = inp.mask_px(center);
        let edge = inp.ground.linear(p[0], p[1])[1];
        let mut band = 1.0 - smoothstep(0.58, 0.76, edge);
        // Clustered canopy ink, not missing dots.
        let f = fbm([np[0] * 0.045, np[1] * 0.045], u.canopy_weights);
        let canopy = smoothstep(0.40, 0.70, f);
        let t = inp.terrain_at(center);
        let park_wash = mix(WASH_PARK_FOG, WASH_PARK, e);
        let mut c: V3;
        if t.inside {
            // Terrain: hillshade tone, dotted contours, thinning above the treeline.
            let sh = inp.shade_at(t.slope);
            let alp = t.alpine;
            band *= 1.0 - alp;
            let line = inp.contour_at(t.height, t.slope);
            let lit = inp.lut.toward_light(sh, 2);
            c = inp.lut.at((0.32 + 0.42 * lit + 0.18 * canopy).min(0.96), 2);
            c = mix3(c, inp.lut.at(0.96, 2), line * 0.75);
            c = mix3(c, inp.rock_ink(sh, n, line), alp);
            wash = mix(park_wash, rock_wash(e, line), alp);
        } else {
            // Canopy: the same calm without elevation to shade.
            c = inp.lut.at((0.40 + 0.46 * f + 0.14 * canopy).min(0.96), 2);
            wash = park_wash;
        }
        color = mix3(c, inp.lut.at(0.88, 2), band);
        wash = mix(wash, wash * 1.15, band);
        kind = Kind::Area;
    } else if gk > 3.5 {
        // Rock and ice carry the alpine ground on from a park's treeline: same wash.
        let (mut sh, mut line) = (0.5f32, 0.0f32);
        let t = inp.terrain_at(center);
        if t.inside {
            sh = inp.shade_at(t.slope);
            line = inp.contour_at(t.height, t.slope);
        }
        if gk < 4.5 {
            color = inp.rock_ink(sh, n, line);
            wash = rock_wash(e, line);
        } else {
            let k = 0.85 + 0.3 * sh;
            let ice = mix3(inp.lut.at(0.85, 1), [1.0; 3], 0.45);
            color = mix3(
                [ice[0] * k, ice[1] * k, ice[2] * k],
                inp.contour_ink(sh),
                line * 0.65,
            );
            wash = mix(WASH_ICE_FOG, WASH_ICE, e) * (1.0 + 0.5 * line);
        }
        kind = Kind::Area;
    } else if gk > 0.5 {
        // Ground cover: each class its own stipple.
        if !sparse {
            return None;
        }
        kind = Kind::Ground;
        floor_a = 0.18;
        max_a = 0.42;
        if gk < 1.5 {
            // Farmland: dots in rows.
            if modulo(id[1], 3.0) > 0.5 {
                return None;
            }
            color = mix3(inp.lut.at(0.28 + 0.20 * n, 2), inp.lut.at(0.42, 0), 0.45);
            val = 0.40;
        } else if gk < 2.5 {
            // Wetland: park and water dots interleaved.
            if n < 0.30 {
                return None;
            }
            color = if modulo(id[0] + id[1], 2.0) > 0.5 {
                inp.lut.at(0.45 + 0.3 * n, 1)
            } else {
                inp.lut.at(0.35 + 0.3 * n, 2)
            };
            val = 0.34;
        } else {
            // Sand: dense, small, warm.
            if n < 0.10 {
                return None;
            }
            color = mix3(inp.lut.at(0.55 + 0.20 * n, 0), [0.93, 0.84, 0.60], 0.35);
            val = 0.26;
        }
    } else {
        // Background noise thins out as the map zooms out, so a city reads calm instead of
        // a wall of dots. Zoomed out, where parks are a small share of the land, the same
        // ground carries the relief: the darker slopes keep more ink, the lighter ones
        // thin, and contours stay dotted.
        if !sparse {
            return None;
        }
        let t = inp.terrain_at(center);
        let relief = if t.inside { u.lod.max(t.alpine) } else { 0.0 };
        let (mut sh, mut line) = (0.5f32, 0.0f32);
        if relief > 0.001 {
            sh = inp.shade_at(t.slope);
            line = inp.contour_at(t.height, t.slope);
        }
        // More ink where the slope should read darker: in shadow when ink is darker than
        // the paper, facing the light when it is the lighter of the two.
        let shade = if inp.lut.ink_lightens(0) {
            (sh - 0.5) * relief
        } else {
            (0.5 - sh) * relief
        };
        let thin = 0.2 + (1.0 - e) * 0.16 + u.lod * 0.35 - shade * 0.9 - line * relief * 0.5;
        if n < thin {
            return None;
        }
        val = (0.24 + 0.13 * n + shade * 0.5 + line * relief * 0.18).clamp(0.0, 1.0);
        color = inp.lut.at((val + shade * 0.6).clamp(0.0, 1.0), 0);
        kind = Kind::Ground;
    }

    let area = matches!(kind, Kind::Area);
    let street = matches!(kind, Kind::Street);
    let fogged = inp.apply_fog(color, 1.0 - e, area);
    let ink = [unorm(fogged[0]), unorm(fogged[1]), unorm(fogged[2])];
    if area {
        let grain = mix(GRAIN_FOG, GRAIN, e) * (0.4 + 1.2 * n);
        return Some(Site {
            ink,
            metrics: [
                unorm(GRAIN_RADIUS),
                unorm(grain),
                unorm(wash.min(1.0) * DOT_WASH_SCALE),
            ],
        });
    }
    // Bare ground is the map's paper, and it covers more of it than anything else: quiet
    // enough that a road or a shoreline is what you see first.
    let mut fl = if street { 0.46 } else { 0.08 };
    let mut mx = if street { 1.00 } else { 0.26 };
    if floor_a >= 0.0 {
        fl = floor_a;
    }
    if max_a >= 0.0 {
        mx = max_a;
    }
    let mut alpha = fl + (mx - fl) * e;
    let mut radius;
    if coarse {
        alpha *= if street { 0.125 } else { 0.4 };
        radius = 0.55 + 0.72 * val;
    } else {
        radius = (0.3 + 0.85 * val) * (0.6 + 0.55 * e);
    }
    radius *= dot_scale;
    Some(Site {
        ink,
        metrics: [
            unorm(radius / step),
            unorm(alpha),
            if street { 255 } else { 0 },
        ],
    })
}

/// A site ready to composite: its 8-bit material as numbers, and where its dot sits.
#[derive(Clone, Copy, Default)]
struct Dot {
    /// Zero opacity: nothing here.
    present: bool,
    ink: V3,
    /// Area wash 0..1; a road has none.
    wash: f32,
    opacity: f32,
    /// Logical px.
    radius: f32,
    /// The dot's centre, logical px: the site, nudged unless it is a road. Jittering thin
    /// roads breaks them.
    center: V2,
}

fn dot(u: &Uniforms, site: Option<Site>, ix: f32, iy: f32) -> Dot {
    let Some(site) = site else {
        return Dot::default();
    };
    let metrics = site.metrics.map(|v| f32::from(v) / 255.0);
    if metrics[1] == 0.0 {
        return Dot::default();
    }
    let road = if metrics[2] > DOT_WASH_SCALE {
        1.0
    } else {
        0.0
    };
    let id = [u.grid_origin[0] + ix, u.grid_origin[1] + iy];
    let k = u.step * 0.2 * (1.0 - road);
    let jitter = [
        (site_hash([id[0] + 43.0, id[1] + 71.0]) - 0.5) * k,
        (site_hash([id[0] + 5.0, id[1] + 29.0]) - 0.5) * k,
    ];
    Dot {
        present: true,
        ink: site.ink.map(|v| f32::from(v) / 255.0),
        wash: (1.0 - road) * metrics[2] / DOT_WASH_SCALE,
        opacity: metrics[1],
        radius: metrics[0] * u.step,
        center: [
            ix * u.step + u.grid_phase[0] + jitter[0],
            iy * u.step + u.grid_phase[1] + jitter[1],
        ],
    }
}

/// Where the picture sits on its canvas: the size in pixels and the translation from
/// data-region coordinates.
#[derive(Clone, Copy)]
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub offset: V2,
}

/// The lattice column or row under a pixel centre, and how far into it the centre is.
#[inline]
fn lattice(u: &Uniforms, pixel: usize, offset: f32, phase: f32) -> (f32, f32, f32) {
    let frag = (pixel as f32 + 0.5 - offset) / u.pixel_ratio;
    let l = (frag - phase) / u.step;
    let base = l.floor();
    (frag, base, l - base)
}

/// Shade rows `rows` of the picture into `out` (premultiplied RGBA, `frame.width` wide).
///
/// A row of the picture reads two rows of sites, and the next row usually the same two, so
/// two are kept and a site's material is worked out once for the rows that share it.
pub fn shade(inp: &Inputs, frame: Frame, rows: std::ops::Range<usize>, out: &mut [u8]) {
    let u = inp.u;
    if frame.width == 0 {
        return;
    }
    let first = lattice(u, 0, frame.offset[0], u.grid_phase[0]).1;
    let last = lattice(u, frame.width - 1, frame.offset[0], u.grid_phase[0]).1 + 1.0;
    let columns = (last - first) as usize + 1;
    let mut held: [(f32, Vec<Dot>); 2] = [
        (f32::NAN, vec![Dot::default(); columns]),
        (f32::NAN, vec![Dot::default(); columns]),
    ];
    let fill = |row: &mut (f32, Vec<Dot>), iy: f32| {
        row.0 = iy;
        for (c, slot) in row.1.iter_mut().enumerate() {
            let ix = first + c as f32;
            *slot = dot(u, material(inp, ix, iy), ix, iy);
        }
    };
    let neon = u.neon_glow > 0.001;
    let scan = u.scanlines > 0.001;
    let reveal = u.reveal < 1.0 || inp.cells.is_some();

    for (line, y) in rows.enumerate() {
        let (frag_y, base_y, fy) = lattice(u, y, frame.offset[1], u.grid_phase[1]);
        // Keep row `base_y` in slot 0 and `base_y + 1` in slot 1, reusing what is held.
        if held[0].0 != base_y {
            if held[1].0 == base_y {
                held.swap(0, 1);
            } else {
                fill(&mut held[0], base_y);
            }
        }
        if held[1].0 != base_y + 1.0 {
            fill(&mut held[1], base_y + 1.0);
        }
        let row = &mut out[line * frame.width * 4..(line + 1) * frame.width * 4];
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            let (frag_x, base_x, fx) = lattice(u, x, frame.offset[0], u.grid_phase[0]);
            let column = (base_x - first) as usize;
            let mut wash_a = 0.0f32; // area wash, bilinear between the sites
            let mut wash_ink = [0.0f32; 3];
            let mut dot_a = 0.0f32; // the sites' dots, premultiplied, composited over it
            let mut dot_ink = [0.0f32; 3];
            for dy in 0..2 {
                for dx in 0..2 {
                    let d = &held[dy].1[column + dx];
                    if !d.present {
                        continue;
                    }
                    let w = (if dx == 0 { 1.0 - fx } else { fx })
                        * (if dy == 0 { 1.0 - fy } else { fy });
                    let ww = w * d.wash;
                    wash_a += ww;
                    let (ddx, ddy) = (frag_x - d.center[0], frag_y - d.center[1]);
                    let dist = (ddx * ddx + ddy * ddy).sqrt();
                    // A dot's edge is one bitmap pixel wide.
                    let cov = ((d.radius - dist) * u.pixel_ratio + 0.5).clamp(0.0, 1.0);
                    let a = cov * d.opacity;
                    for c in 0..3 {
                        wash_ink[c] += ww * d.ink[c];
                        dot_ink[c] = dot_ink[c] * (1.0 - a) + d.ink[c] * a;
                    }
                    dot_a += a - dot_a * a;
                }
            }
            let mut col = [0.0f32; 3];
            for c in 0..3 {
                col[c] = (u.bg[c] * (1.0 - wash_a) + wash_ink[c]) * (1.0 - dot_a) + dot_ink[c];
            }
            let frag = [frag_x, frag_y];

            if neon {
                let street = inp.mask_at(frag)[0];
                let mut near_street = 0.0f32;
                for d in [3.0f32, 6.0] {
                    for o in [[d, 0.0], [-d, 0.0], [0.0, d], [0.0, -d]] {
                        near_street =
                            near_street.max(inp.mask_at([frag[0] + o[0], frag[1] + o[1]])[0]);
                    }
                }
                let halo = (near_street - street * 0.72).clamp(0.0, 1.0) * u.neon_glow;
                let glow = inp.lut.at(near_street, 0);
                for c in 0..3 {
                    col[c] = 1.0 - (1.0 - col[c]) * (1.0 - glow[c] * halo * 0.28);
                }
            }
            if scan {
                let line = 0.5
                    + 0.5
                        * ((u.noise_origin[1] + frag[1] * u.noise_scale) * 3.141_592_7 / 2.0).sin();
                let k = 1.0 - u.scanlines * (0.018 + line * 0.045);
                col = [col[0] * k, col[1] * k, col[2] * k];
            }

            // Cell-by-cell load reveal: cells reveal centre-out (the baked order, staggered
            // by the baked jitter). A cell not yet revealed stays fully transparent.
            let reveal_a = if reveal {
                let cell = inp.cell_at(frag);
                let order = (0.85 * cell[2] + (cell[1] - 0.5) * 0.06).clamp(0.0, 0.9);
                smoothstep(order, order + 0.12, u.reveal)
            } else {
                1.0
            };
            px[0] = unorm(col[0] * reveal_a);
            px[1] = unorm(col[1] * reveal_a);
            px[2] = unorm(col[2] * reveal_a);
            px[3] = unorm(reveal_a);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_site_hash_is_in_range_and_wraps_at_its_period() {
        for i in 0..2000 {
            let id = [i as f32 * 7.0, (i * 13 % 977) as f32];
            let h = site_hash(id);
            assert!((0.0..1.0).contains(&h), "{h}");
            assert_eq!(h, site_hash([id[0] + 12288.0, id[1] + 12288.0]));
        }
        // Not constant, and not the same along a row.
        assert_ne!(site_hash([1.0, 1.0]), site_hash([2.0, 1.0]));
    }

    #[test]
    fn noise_with_no_resolved_octave_is_its_mean() {
        assert_eq!(fbm([3.3, 9.1], [0.0; 4]), 0.5);
        let v = fbm([3.3, 9.1], [0.5, 0.25, 0.125, 0.0625]);
        assert!(v > 0.0 && v < 1.0);
    }
}
