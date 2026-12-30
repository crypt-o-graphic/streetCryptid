//! What a region is drawn from. The shapes are the app's own (`RegionSpec`, `MapPalette`), so
//! a request written as JSON by the app or by the widget scene reads straight in.

use serde::Deserialize;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldRect {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

/// `RegionSpec` in `core/region.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionSpec {
    pub rect: WorldRect,
    pub mask_width: u32,
    pub mask_height: u32,
    pub zoom: f64,
    #[serde(default)]
    pub nominal_size: Option<Size>,
    pub tile_zoom: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RampStop {
    pub t: f64,
    pub rgb: [f64; 3],
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Effects {
    pub neon_glow: f64,
    pub scanlines: f64,
}

/// `MapPalette` in `core/types.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Palette {
    pub bg: [f64; 3],
    pub accent: [f64; 3],
    pub terr: Vec<RampStop>,
    pub water: Vec<RampStop>,
    pub park: Vec<RampStop>,
    pub transit: [f64; 3],
    /// Saved schemes older than the field have none: `street_label` stands in.
    #[serde(default)]
    pub building: Option<[f64; 3]>,
    pub street_label: [f64; 3],
    #[serde(default)]
    pub effects: Option<Effects>,
}

impl Palette {
    pub fn building_ink(&self) -> [f64; 3] {
        self.building.unwrap_or(self.street_label)
    }
}

fn one() -> f64 {
    1.0
}

fn yes() -> bool {
    true
}

/// Everything about one picture that is not bulk data.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionRequest {
    pub spec: RegionSpec,
    pub palette: Palette,
    /// Motorways in the mask (the map layer toggle).
    #[serde(default = "yes")]
    pub highways: bool,
    #[serde(default)]
    pub transit: bool,
    #[serde(default)]
    pub structures: bool,
    /// The explored and unexplored treatment. Off: the whole map as it is.
    #[serde(default)]
    pub exploration: bool,
    /// Load reveal 0..1; 1 is fully shown.
    #[serde(default = "one")]
    pub reveal: f64,
    /// Resolution multiplier on the picture's own density (`regionImageLayout`).
    #[serde(default = "one")]
    pub quality: f64,
}

/// One tile of the region, as its SCG1 buffer.
#[derive(Clone, Copy)]
pub struct TileInput<'a> {
    pub z: u32,
    pub x: u32,
    pub y: u32,
    pub scg1: &'a [u8],
}

impl TileInput<'_> {
    /// The ground the tile owns, in world coordinates (`tileWorldRect`).
    pub fn rect(&self) -> WorldRect {
        let n = f64::from(1u32 << self.z.min(31));
        WorldRect {
            min_x: f64::from(self.x) / n,
            min_y: f64::from(self.y) / n,
            max_x: f64::from(self.x + 1) / n,
            max_y: f64::from(self.y + 1) / n,
        }
    }
}

/// Elevation in metres, row-major, covering `rect` edge to edge at the DEM's own resolution
/// (`ElevationRaster` in `core/terrain.ts`).
#[derive(Clone, Copy)]
pub struct Elevation<'a> {
    pub width: u32,
    pub height: u32,
    pub rect: WorldRect,
    pub metres: &'a [f32],
}

/// One exploration cell (`FieldCell` in `core/cell-field.ts`).
#[derive(Debug, Clone)]
pub struct Cell {
    /// World coordinates.
    pub boundary: Vec<[f64; 2]>,
    pub fraction: f64,
    pub jitter: f64,
    pub order: f64,
    pub frontier: bool,
}

/// Read cells from the flat form the app hands over: for each cell, the number of boundary
/// points, `fraction`, `jitter`, `order`, `frontier` (0 or 1), then the points as x, y pairs.
/// Stops at the first cell that does not fit.
pub fn cells_from_flat(flat: &[f64]) -> Vec<Cell> {
    let mut out = Vec::new();
    let mut p = 0;
    while p + 5 <= flat.len() {
        let n = flat[p] as usize;
        let Some(end) = n.checked_mul(2).and_then(|len| len.checked_add(p + 5)) else {
            break;
        };
        if end > flat.len() {
            break;
        }
        out.push(Cell {
            boundary: flat[p + 5..end]
                .chunks_exact(2)
                .map(|c| [c[0], c[1]])
                .collect(),
            fraction: flat[p + 1],
            jitter: flat[p + 2],
            order: flat[p + 3],
            frontier: flat[p + 4] != 0.0,
        });
        p = end;
    }
    out
}
