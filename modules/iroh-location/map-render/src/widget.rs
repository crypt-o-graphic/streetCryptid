//! A home screen widget's map: one still view, drawn from what the core hands over.
//!
//! The request is written by the core (`modules/iroh-location/rust/src/widget_scene.rs`,
//! `WidgetMap.request`), the same on an iPhone and an Android phone: a camera and a size,
//! the tiles the view covers (as SCG1 buffers beside it), and the colours and layers the
//! app is set to. A widget's map is never fogged, has no pan headroom and no elevation, and
//! the raster draws no text: the widget lays its own names and markers over the picture.

use serde::Deserialize;

use crate::layout::region_layout;
use crate::request::{Palette, RegionRequest, RegionSpec, Size, TileInput, WorldRect};
use crate::style::{scale_for, BUILDING_TILE_ZOOM};
use crate::{render, RenderError, RenderInput};

/// The default colour scheme's palettes (`theme/map-color-schemes.ts`), for a widget placed
/// before the app has written its own. A jest test keeps the file in step with the scheme.
const DEFAULT_PALETTES: &str = include_str!("default_palette.json");

/// The share of a point the feature mask is drawn at, and the most pixels it may span
/// (`computeRegionSpec`'s defaults).
const MASK_SCALE: f64 = 0.4;
const MASK_MAX_DIM: f64 = 2400.0;
/// Camera zooms from here up are drawn from tiles of their own zoom (`tile-math.ts`).
const FULL_DETAIL_ZOOM: f64 = 14.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetRequest {
    /// The camera: the centre in world coordinates, and the app's zoom for this view.
    pub center: [f64; 2],
    pub zoom: f64,
    /// The picture's size in points, and how many pixels a point is.
    pub width: f64,
    pub height: f64,
    pub scale: f64,
    #[serde(default)]
    pub dark: bool,
    /// `[z, x, y]` of each tile, in the order of the buffers handed over with the request.
    #[serde(default)]
    pub tiles: Vec<[u32; 3]>,
    /// The app's palette for this appearance. Absent until the app has written one.
    #[serde(default)]
    pub palette: Option<Palette>,
    #[serde(default)]
    pub layers: Option<Layers>,
}

/// The map layer toggles a still picture can show (`core/map-layers.ts`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Layers {
    #[serde(default)]
    pub highways: Option<bool>,
    #[serde(default)]
    pub transit: Option<bool>,
    #[serde(default)]
    pub structures: Option<bool>,
}

/// The view, in premultiplied (and opaque) RGBA.
pub struct WidgetPicture {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug)]
pub enum WidgetError {
    Request(serde_json::Error),
    Render(RenderError),
}

impl std::fmt::Display for WidgetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Request(e) => write!(f, "widget map: the request does not parse: {e}"),
            Self::Render(e) => write!(f, "widget map: {e:?}"),
        }
    }
}

impl std::error::Error for WidgetError {}

#[derive(Deserialize)]
struct DefaultPalettes {
    light: Palette,
    dark: Palette,
}

fn default_palette(dark: bool) -> Palette {
    let both: DefaultPalettes =
        serde_json::from_str(DEFAULT_PALETTES).expect("the built-in palette parses");
    if dark {
        both.dark
    } else {
        both.light
    }
}

/// The region the raster draws: the view itself (`widgetRegionSpec`, which is
/// `computeRegionSpec` with no pad and no rotation).
pub fn region_spec(request: &WidgetRequest) -> RegionSpec {
    let scale = scale_for(request.zoom);
    let (half_w, half_h) = (request.width / 2.0 / scale, request.height / 2.0 / scale);
    let view = WorldRect {
        min_x: request.center[0] - half_w,
        min_y: request.center[1] - half_h,
        max_x: request.center[0] + half_w,
        max_y: request.center[1] + half_h,
    };
    let room = (MASK_MAX_DIM - 2.0).max(1.0);
    let shrink = 1f64
        .min(room / (request.width * MASK_SCALE))
        .min(room / (request.height * MASK_SCALE));
    // One global pixel grid, as the app's regions sit on.
    let per_world = scale * MASK_SCALE * shrink;
    let x0 = (view.min_x * per_world).floor();
    let y0 = (view.min_y * per_world).floor();
    let mask_width = ((view.max_x * per_world).ceil() - x0).max(1.0);
    let mask_height = ((view.max_y * per_world).ceil() - y0).max(1.0);
    // The tiles in hand decide what can be drawn (buildings come from z14 only), and they
    // may be coarser than the view asks for while a bundle is still arriving.
    let tile_zoom = request.tiles.first().map_or_else(
        || {
            let floor = request
                .zoom
                .floor()
                .clamp(0.0, f64::from(BUILDING_TILE_ZOOM)) as u32;
            floor.saturating_sub(u32::from(request.zoom < FULL_DETAIL_ZOOM))
        },
        |tile| tile[0],
    );
    RegionSpec {
        rect: WorldRect {
            min_x: x0 / per_world,
            min_y: y0 / per_world,
            max_x: (x0 + mask_width) / per_world,
            max_y: (y0 + mask_height) / per_world,
        },
        mask_width: mask_width as u32,
        mask_height: mask_height as u32,
        zoom: request.zoom,
        nominal_size: Some(Size {
            width: request.width,
            height: request.height,
        }),
        tile_zoom,
    }
}

/// Draw `request` from `tiles` (one SCG1 buffer per entry of `request.tiles`).
pub fn render_widget(
    request: &str,
    tiles: &[Vec<u8>],
    threads: usize,
) -> Result<WidgetPicture, WidgetError> {
    let request: WidgetRequest = serde_json::from_str(request).map_err(WidgetError::Request)?;
    let spec = region_spec(&request);
    let layers = request.layers.clone().unwrap_or_default();
    // The raster's density is its own; a widget names the one it wants.
    let quality = request.scale / region_layout(&spec, 1.0).pixel_ratio;
    let region = RegionRequest {
        spec,
        palette: request
            .palette
            .clone()
            .unwrap_or_else(|| default_palette(request.dark)),
        highways: layers.highways.unwrap_or(true),
        transit: layers.transit.unwrap_or(false),
        structures: layers.structures.unwrap_or(true),
        // No fog: a widget shows the whole map, so there is no hex to draw.
        exploration: false,
        reveal: 1.0,
        quality,
    };
    let inputs: Vec<TileInput> = request
        .tiles
        .iter()
        .zip(tiles)
        .map(|(&[z, x, y], scg1)| TileInput { z, x, y, scg1 })
        .collect();
    let image = render(&RenderInput {
        request: &region,
        tiles: &inputs,
        elevation: None,
        cells: &[],
        threads,
    })
    .map_err(WidgetError::Render)?;

    // Where the view sits inside the picture, in whole pixels (`widgetCrop`).
    let layout = &image.layout;
    let per_world = scale_for(request.zoom) * layout.pixel_ratio;
    let (full_w, full_h) = (layout.width as usize, layout.height as usize);
    let width = full_w.min((request.width * request.scale).round() as usize);
    let height = full_h.min((request.height * request.scale).round() as usize);
    let left = (request.center[0] - layout.rect.min_x) * per_world
        - request.width * layout.pixel_ratio / 2.0;
    let top = (request.center[1] - layout.rect.min_y) * per_world
        - request.height * layout.pixel_ratio / 2.0;
    let within = |v: f64, room: usize| (v.round().max(0.0) as usize).min(room);
    let (x, y) = (within(left, full_w - width), within(top, full_h - height));
    // Cut in place: the rows move up and left, never onto ones not yet read.
    let mut rgba = image.rgba;
    for row in 0..height {
        let from = ((y + row) * full_w + x) * 4;
        rgba.copy_within(from..from + width * 4, row * width * 4);
    }
    rgba.truncate(width * height * 4);
    rgba.shrink_to_fit();
    Ok(WidgetPicture {
        width: width as u32,
        height: height as u32,
        rgba,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> String {
        // Downtown Seattle at street zoom, a large widget at 2 px a point.
        r#"{"center":[0.16393,0.35743],"zoom":15.2,"width":182,"height":191,"scale":2,
            "dark":true,"tiles":[],"palette":null,"layers":null}"#
            .to_string()
    }

    #[test]
    fn the_picture_is_the_size_asked_for_and_opaque() {
        let picture = render_widget(&request(), &[], 1).unwrap();
        assert_eq!((picture.width, picture.height), (364, 382));
        assert_eq!(picture.rgba.len(), 364 * 382 * 4);
        assert!(picture.rgba.chunks_exact(4).all(|px| px[3] == 255));
    }

    #[test]
    fn the_spec_is_the_view_with_no_headroom() {
        let request: WidgetRequest = serde_json::from_str(&request()).unwrap();
        let spec = region_spec(&request);
        let scale = scale_for(request.zoom);
        let width = (spec.rect.max_x - spec.rect.min_x) * scale;
        // The view, and at most the two mask pixels the global grid rounds out to.
        assert!(width >= 182.0 && width <= 182.0 + 2.0 / MASK_SCALE + 1e-6);
        assert_eq!(spec.tile_zoom, 14);
        assert!(spec.mask_width >= 73 && spec.mask_width <= 75);
    }

    #[test]
    fn a_request_without_a_palette_draws_with_the_default_scheme() {
        let dark = default_palette(true);
        let light = default_palette(false);
        assert_ne!(dark.bg, light.bg);
    }

    #[test]
    fn a_lit_slope_is_the_lighter_one_on_a_light_theme_and_on_a_dark_one() {
        use crate::textures::Lut;
        let luma = |c: [f32; 3]| 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        for dark in [true, false] {
            let lut = Lut::new(&default_palette(dark));
            // The terrain ramp (rock) and the park ramp, as the field indexes them.
            for row in [0, 2] {
                let lit = lut.at(0.30 + 0.40 * lut.toward_light(1.0, row), row);
                let shaded = lut.at(0.30 + 0.40 * lut.toward_light(0.0, row), row);
                assert!(
                    luma(lit) > luma(shaded),
                    "dark={dark} row={row}: a slope facing the light is drawn darker"
                );
            }
            // The light theme's ramps run from pale to ink, the dark theme's the other way.
            assert_eq!(lut.ink_lightens(0), dark);
        }
    }

    #[test]
    fn a_request_that_does_not_parse_is_an_error() {
        assert!(matches!(
            render_widget("{}", &[], 1),
            Err(WidgetError::Request(_))
        ));
    }
}
