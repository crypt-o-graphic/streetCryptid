//! streetCryptid's map, drawn: one region of tiles, elevation and exploration cells to one
//! bitmap, on the CPU. The app and the home screen widgets both call [`render`], so there is
//! one renderer and one look.
//!
//! A region is rasterized whole, once: the result is camera-independent, and the map
//! positions and scales that bitmap for the live camera. The heavy per-pixel work runs once
//! per region, never per frame.
//!
//! The stages, in order:
//! 1. tiles (SCG1, [`scg1`]) become the feature mask and the ground texture ([`textures`]);
//! 2. every lattice site's material is worked out from them, the elevation and the palette,
//!    and every pixel composites the four sites around it ([`field`]);
//! 3. buildings, aeroways, the exploration line work and transit are stroked on top as
//!    vector paths ([`overlays`]).
//!
//! The raster draws no text. Whoever shows the picture lays names and markers over it.

pub mod field;
pub mod job;
pub mod layout;
pub mod overlays;
pub mod par;
pub mod request;
pub mod scg1;
pub mod style;
pub mod textures;
pub mod widget;

pub use layout::{region_layout, Layout};
pub use request::{
    cells_from_flat, Cell, Elevation, Palette, RegionRequest, RegionSpec, TileInput, WorldRect,
};

use tiny_skia::PixmapMut;

/// Rows of the field shaded as one piece of work.
const FIELD_BAND_ROWS: usize = 32;

/// Everything one picture is drawn from.
pub struct RenderInput<'a> {
    pub request: &'a RegionRequest,
    /// The tiles covering the region. One that does not read as SCG1 is left out.
    pub tiles: &'a [TileInput<'a>],
    pub elevation: Option<Elevation<'a>>,
    /// The exploration cells; empty when nothing is fogged.
    pub cells: &'a [Cell],
    /// How many threads may shade the field. 1 shades on the caller's.
    pub threads: usize,
}

/// A finished region bitmap.
pub struct RegionImage {
    /// Where the bitmap sits in the world: place it at `layout.rect`.
    pub layout: Layout,
    /// Premultiplied RGBA8, `layout.width` by `layout.height`, row-major.
    pub rgba: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RenderError {
    /// The spec asks for a picture with no pixels, or one too large to allocate.
    Size,
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Size => write!(f, "the region has no drawable size"),
        }
    }
}

impl std::error::Error for RenderError {}

/// Draw a region.
pub fn render(input: &RenderInput) -> Result<RegionImage, RenderError> {
    render_marked(input, &mut |_| {})
}

/// [`render`], calling `mark` with a stage's name as each one ends (for timing it from
/// outside: this crate reads no clock).
pub fn render_marked(
    input: &RenderInput,
    mark: &mut dyn FnMut(&'static str),
) -> Result<RegionImage, RenderError> {
    let request = input.request;
    let spec = &request.spec;
    let layout = region_layout(spec, request.quality);
    let (width, height) = (layout.width as usize, layout.height as usize);
    if spec.mask_width == 0 || spec.mask_height == 0 || width == 0 || height == 0 {
        return Err(RenderError::Size);
    }

    let tiles: Vec<(TileInput, scg1::Tile)> = input
        .tiles
        .iter()
        .filter_map(|tile| Some((*tile, scg1::Tile::parse(tile.scg1)?)))
        .collect();
    let parsed: Vec<scg1::Tile> = tiles.iter().map(|(_, tile)| *tile).collect();

    // The mask and the ground read the same tiles and write different pictures: side by side.
    let (mask, ground) = if input.threads > 1 {
        std::thread::scope(|scope| {
            let ground = scope.spawn(|| textures::ground(&parsed, spec));
            let mask = textures::mask(&parsed, spec, request.highways);
            (mask, ground.join().ok().flatten())
        })
    } else {
        (
            textures::mask(&parsed, spec, request.highways),
            textures::ground(&parsed, spec),
        )
    };
    let mask = mask.ok_or(RenderError::Size)?;
    mark("mask");
    let ground = ground.ok_or(RenderError::Size)?;
    mark("ground");
    let cells = if input.cells.is_empty() {
        None
    } else {
        Some(textures::cells(input.cells, spec).ok_or(RenderError::Size)?)
    };
    let terrain = input.elevation.as_ref().and_then(textures::Terrain::new);
    let elevation = terrain.as_ref().and(input.elevation.as_ref());
    let lut = textures::Lut::new(&request.palette);
    let uniforms = layout::uniforms(
        spec,
        &request.palette,
        layout.pixel_ratio,
        request.reveal,
        request.exploration,
        elevation,
    );
    mark("textures");

    let mut rgba = vec![0u8; width * height * 4];
    let inputs = field::Inputs {
        u: &uniforms,
        mask: &mask,
        cells: cells.as_ref(),
        ground: &ground,
        terrain: terrain.as_ref(),
        lut: &lut,
    };
    let frame = field::Frame {
        width,
        height,
        offset: [layout.offset_x as f32, layout.offset_y as f32],
    };
    // Small bands from a queue, so a slow core holds back a few rows and not a share.
    par::bands(
        &mut rgba,
        width,
        FIELD_BAND_ROWS,
        input.threads,
        |first, rows| {
            let to = first + rows.len() / (width * 4);
            field::shade(&inputs, frame, first..to, rows);
        },
    );
    mark("field");
    drop(mask);
    drop(ground);

    if let Some(pixmap) = PixmapMut::from_bytes(&mut rgba, layout.width, layout.height) {
        let mut canvas = overlays::Canvas {
            pixmap,
            layout: &layout,
            spec,
            threads: input.threads.max(1),
        };
        // Structures sit directly on the dot field, under the exploration line work: the
        // ghost lattice and the frontier rim are navigation, and must stay legible over a
        // building footprint.
        if request.structures {
            overlays::structures(&mut canvas, &tiles, input.cells, request);
        }
        if request.exploration {
            overlays::cell_overlays(&mut canvas, input.cells, &request.palette, request.reveal);
        }
        if request.transit {
            overlays::transit(&mut canvas, &tiles, request);
        }
    }
    mark("overlays");
    Ok(RegionImage { layout, rgba })
}

/// The cell state texture on its own (R = explored fraction, G = jitter, B = reveal order),
/// `spec.mask_width` by `spec.mask_height` RGBA8: the map's load reveal reads it.
pub fn cell_state(cells: &[Cell], spec: &RegionSpec) -> Option<Vec<u8>> {
    textures::cells(cells, spec).map(|tex| tex.data)
}
