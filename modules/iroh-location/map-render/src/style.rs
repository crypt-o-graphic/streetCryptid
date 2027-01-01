//! Widths, cutoffs and alphas: how each layer thins as the map zooms out. These were
//! `core/road-lod.ts`, `water-lod.ts`, `transit-lod.ts`, `structure-lod.ts`, `terrain.ts`
//! and `dot-style.ts`; the reasoning behind each number is in the git history of those files
//! and in `docs/` (search for the constant's name).

pub const TILE_SIZE: f64 = 256.0;

/// Logical pixels per world unit at a zoom.
pub fn scale_for(zoom: f64) -> f64 {
    TILE_SIZE * 2f64.powf(zoom)
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

// ---- the dot lattice -----------------------------------------------------------------

/// Base pitch: bitmap pixels for the field, logical pixels for line overlays.
pub const DOT_STEP: f64 = 2.0;
/// Procedural material coordinates never follow the region's build zoom.
pub fn noise_world_scale() -> f64 {
    scale_for(12.0)
}
/// The hash wraps here, so crossing a wrap cannot change the pattern.
pub const DOT_HASH_PERIOD: f64 = 12288.0;
pub const MAX_IMAGE_DIM: f64 = 2400.0;
pub const MAX_PIXEL_RATIO: f64 = 2.0;
pub const LOD_FULL_ZOOM: f64 = 14.0;
pub const LOD_COARSE_ZOOM: f64 = 11.0;

/// 0 = full street detail, 1 = fully simplified for a city view.
pub fn lod_for_zoom(zoom: f64) -> f64 {
    clamp(
        (LOD_FULL_ZOOM - zoom) / (LOD_FULL_ZOOM - LOD_COARSE_ZOOM),
        0.0,
        1.0,
    )
}

/// A zero-length dash with a round cap is a circle. At least one diameter of clear space
/// between dots, and never closer than two lattice steps.
pub fn line_dot_intervals(width: f64) -> [f64; 2] {
    [0.0, (DOT_STEP * 2.0).max(width * 2.0)]
}

// ---- roads ---------------------------------------------------------------------------

/// Mask stroke width per road class 0..4, mask px.
pub const ROAD_WIDTHS: [f64; 5] = [1.5, 2.0, 2.9, 3.8, 5.0];
/// Mask brightness per road class, read through the terrain ramp.
pub const ROAD_VALUES: [u8; 5] = [56, 104, 162, 206, 246];
/// From this mask value a road may claim a dot whose centre it does not cover.
pub const ROAD_DILATE_MIN: f32 = 96.0;
/// Below this mask value a sample is not a street: half of `ROAD_VALUES[0]`.
pub const ROAD_MASK_FLOOR: f32 = 28.0;
const CLASS_MIN_ZOOM: [f64; 5] = [15.0, 13.5, 11.0, 8.5, 0.0];
pub const HIGHWAY_CLASS: usize = 4;

pub fn road_width_for(class: usize, zoom: f64) -> Option<f64> {
    if zoom < CLASS_MIN_ZOOM[class] {
        return None;
    }
    Some(ROAD_WIDTHS[class] * clamp(0.4 + (0.6 * (zoom - 11.0)) / 4.0, 0.4, 1.0))
}

// ---- water ---------------------------------------------------------------------------

const RIVER_WIDTH: f64 = 3.6;
const RIVER_MIN_SCALE: f64 = 0.3;
const RIVER_FULL_ZOOM: f64 = 15.0;
const RIVER_COARSE_ZOOM: f64 = 9.0;

pub fn river_width_for(zoom: f64) -> f64 {
    let span = RIVER_FULL_ZOOM - RIVER_COARSE_ZOOM;
    RIVER_WIDTH
        * clamp(
            RIVER_MIN_SCALE + ((1.0 - RIVER_MIN_SCALE) * (zoom - RIVER_COARSE_ZOOM)) / span,
            RIVER_MIN_SCALE,
            1.0,
        )
}

// ---- terrain -------------------------------------------------------------------------

/// Ground texture code step: kind `i` is stored as `(i + 1) * step`.
pub const GROUND_CODE_STEP: u8 = 40;
/// farmland, wetland, sand, rock, ice.
pub const GROUND_KINDS: usize = 5;
/// Park-edge blur sigma, region-logical px.
pub const PARK_EDGE_PX: f64 = 9.0;
pub const SHADE_GAIN: f64 = 1.5;
pub const MERCATOR_CIRCUMFERENCE_M: f64 = 40_075_016.685_578_49;
pub const ALPINE_FADE_M: f64 = 300.0;

/// Approximate climatic treeline (m) at a latitude.
pub fn treeline_metres(lat: f64) -> f64 {
    (3700.0 - 95.0 * (lat.abs() - 28.0).max(0.0)).max(0.0)
}

/// Nested absolute contours: zooming adds intermediate lines and never moves existing ones.
pub fn contour_lod(zoom: f64) -> (f64, f64) {
    (
        25f64.max(100.0 * 2f64.powf(12.0 - zoom.floor())),
        if zoom >= 15.0 {
            1.0
        } else {
            zoom - zoom.floor()
        },
    )
}

// ---- transit -------------------------------------------------------------------------

/// rail, subway, light_rail, tram, monorail, funicular, ferry.
pub const TRANSIT_MODES: usize = 7;
const TRANSIT_WIDTHS: [f64; TRANSIT_MODES] = [3.4, 4.2, 4.0, 2.8, 3.2, 2.6, 2.6];
const TRANSIT_MIN_ZOOM: [f64; TRANSIT_MODES] = [8.0, 9.0, 9.0, 12.0, 11.0, 13.0, 7.0];
pub const TRANSIT_ALPHA: [f64; TRANSIT_MODES] = [0.82, 1.0, 1.0, 0.8, 0.92, 0.76, 0.68];
pub const TRANSIT_CASING_ALPHA: f64 = 0.42;

fn structure_width_scale(zoom: f64) -> f64 {
    clamp(0.7 + (0.3 * (zoom - 11.0)) / 3.0, 0.7, 1.0)
}

pub fn transit_width_for(mode: usize, zoom: f64) -> Option<f64> {
    if zoom < TRANSIT_MIN_ZOOM[mode] {
        return None;
    }
    Some(TRANSIT_WIDTHS[mode] * structure_width_scale(zoom))
}

// ---- buildings and aeroways ----------------------------------------------------------

pub const BUILDING_MIN_PX: f64 = 2.5;
pub const BUILDING_MIN_ZOOM: f64 = 13.0;
/// Buildings come from z14 tiles only.
pub const BUILDING_TILE_ZOOM: u32 = 14;
const BUILDING_STROKE_WIDTH: f64 = 0.85;
pub const BUILDING_STROKE_ALPHA: f64 = 0.62;
const BUILDING_FILL_ALPHA: f64 = 0.05;
const BUILDING_FAR_FILL_ALPHA: f64 = 0.34;
const BUILDING_FILL_RAMP: f64 = 1.0;
pub const BUILDING_GHOST_ALPHA: f64 = 0.24;
pub const BUILDING_HATCH_SPACING: f64 = 5.0;
pub const BUILDING_HATCH_WIDTH: f64 = 0.9;
pub const BUILDING_HATCH_ALPHA: f64 = 0.42;
const BUILDING_HATCH_MIN_ZOOM: f64 = 15.0;
/// A building may appear up to this many zoom levels late.
pub const BUILDING_BIN: f64 = 0.25;

pub struct BuildingStyle {
    pub fill_alpha: f64,
    pub stroke_width: f64,
    pub hatch: bool,
}

pub fn building_style_for(zoom: f64) -> Option<BuildingStyle> {
    if zoom < BUILDING_MIN_ZOOM {
        return None;
    }
    let t = clamp(
        (zoom - (BUILDING_HATCH_MIN_ZOOM - BUILDING_FILL_RAMP)) / BUILDING_FILL_RAMP,
        0.0,
        1.0,
    );
    Some(BuildingStyle {
        fill_alpha: BUILDING_FAR_FILL_ALPHA * (1.0 - t) + BUILDING_FILL_ALPHA * t,
        stroke_width: BUILDING_STROKE_WIDTH * structure_width_scale(zoom),
        hatch: zoom >= BUILDING_HATCH_MIN_ZOOM,
    })
}

/// Fog on a colour (`applyFog` in `core/color.ts`), for the ghost of an unexplored building.
pub fn building_ghost_ink(ink: [f64; 3], bg: [f64; 3]) -> [f64; 3] {
    let lum = 0.299 * ink[0] + 0.587 * ink[1] + 0.114 * ink[2];
    let mix = |a: f64, b: f64, t: f64| a + (b - a) * t;
    [0, 1, 2].map(|i| mix(mix(ink[i], lum, 0.74), bg[i], 0.24))
}

pub struct AeroAreaStyle {
    pub min_zoom: f64,
    pub fill_alpha: f64,
    pub stroke_alpha: f64,
}

/// Indexed by the wire's kind: aerodrome, apron.
pub const AERO_AREA_STYLE: [AeroAreaStyle; 2] = [
    AeroAreaStyle {
        min_zoom: 9.0,
        fill_alpha: 0.0,
        stroke_alpha: 0.16,
    },
    AeroAreaStyle {
        min_zoom: 10.0,
        fill_alpha: 0.07,
        stroke_alpha: 0.14,
    },
];
pub const AERO_AERODROME: usize = 0;
pub const AERO_APRON: usize = 1;
pub const AERODROME_DASH: [f64; 2] = [6.0, 5.0];
pub const AERODROME_STROKE_WIDTH: f64 = 1.0;

/// Indexed by the wire's kind: runway, taxiway.
const AERO_LINE_WIDTHS: [f64; 2] = [2.4, 1.0];
const AERO_LINE_MIN_ZOOM: [f64; 2] = [10.0, 12.0];
pub const AERO_LINE_ALPHA: [f64; 2] = [0.4, 0.22];
pub const AERO_RUNWAY: usize = 0;
pub const AERO_TAXIWAY: usize = 1;

pub fn aero_line_width_for(kind: usize, zoom: f64) -> Option<f64> {
    if zoom < AERO_LINE_MIN_ZOOM[kind] {
        return None;
    }
    Some(AERO_LINE_WIDTHS[kind] * structure_width_scale(zoom))
}

// ---- the exploration line work -------------------------------------------------------

pub const GHOST_LATTICE_WIDTH: f64 = 1.0;
pub const LATTICE_ALPHA: f64 = 0.09;
pub const RIM_WIDTH: f64 = 1.25;
pub const RIM_ALPHA: f64 = 0.42;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_street_floor_is_half_the_quietest_class() {
        assert_eq!(ROAD_MASK_FLOOR, f32::from(ROAD_VALUES[0]) / 2.0);
    }

    #[test]
    fn roads_thin_and_drop_out_as_the_map_zooms_out() {
        assert_eq!(road_width_for(0, 14.9), None);
        assert_eq!(road_width_for(0, 15.0), Some(1.5));
        assert_eq!(road_width_for(4, 3.0), Some(2.0));
        assert!((road_width_for(2, 13.0).unwrap() - 2.9 * 0.7).abs() < 1e-12);
    }

    #[test]
    fn buildings_fill_in_far_out_and_hatch_close_up() {
        assert!(building_style_for(12.9).is_none());
        let far = building_style_for(13.0).unwrap();
        assert!(!far.hatch && (far.fill_alpha - 0.34).abs() < 1e-12);
        let near = building_style_for(15.0).unwrap();
        assert!(near.hatch && (near.fill_alpha - 0.05).abs() < 1e-12);
    }
}
