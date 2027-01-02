//! Where a picture's pixels sit in the world, and the numbers the field is shaded from.
//!
//! Both are worked out in f64 and handed to the shading in f32, the precision a GPU shaded
//! it in: all map maths there is region-local (world minus the rect's corner), which keeps it
//! clear of the cancellation that numbers near 0.16 of the world suffer in f32.

use crate::request::{Elevation, Palette, RegionSpec, WorldRect};
use crate::style::{
    contour_lod, lod_for_zoom, noise_world_scale, scale_for, DOT_HASH_PERIOD, DOT_STEP,
    MAX_IMAGE_DIM, MAX_PIXEL_RATIO, MERCATOR_CIRCUMFERENCE_M, SHADE_GAIN,
};

/// The final bitmap: its size, its density and the world rect its outer pixel edges span.
/// The bitmap's pixels are anchored to the world too, so its rect is the spec's grown to
/// whole pixels.
#[derive(Debug, Clone, Copy)]
pub struct Layout {
    pub rect: WorldRect,
    pub width: u32,
    pub height: u32,
    /// Bitmap pixels per region-logical pixel.
    pub pixel_ratio: f64,
    /// From data-region coordinates to bitmap coordinates, in bitmap pixels.
    pub offset_x: f64,
    pub offset_y: f64,
}

/// `regionImageLayout` in `shader-uniforms.ts`.
pub fn region_layout(spec: &RegionSpec, quality: f64) -> Layout {
    let logical = scale_for(spec.zoom);
    let (nominal_w, nominal_h) = match spec.nominal_size {
        Some(size) => (size.width, size.height),
        None => (
            (spec.rect.max_x - spec.rect.min_x) * logical,
            (spec.rect.max_y - spec.rect.min_y) * logical,
        ),
    };
    let capped = 1f64.max(MAX_PIXEL_RATIO.min(MAX_IMAGE_DIM / nominal_w.max(nominal_h)));
    let pixel_ratio = 0.5f64.max(capped * quality);
    let scale = logical * pixel_ratio;
    let x0 = (spec.rect.min_x * scale).floor();
    let y0 = (spec.rect.min_y * scale).floor();
    let width = 1f64.max((spec.rect.max_x * scale).ceil() - x0);
    let height = 1f64.max((spec.rect.max_y * scale).ceil() - y0);
    Layout {
        rect: WorldRect {
            min_x: x0 / scale,
            min_y: y0 / scale,
            max_x: (x0 + width) / scale,
            max_y: (y0 + height) / scale,
        },
        width: width as u32,
        height: height as u32,
        pixel_ratio,
        offset_x: spec.rect.min_x * scale - x0,
        offset_y: spec.rect.min_y * scale - y0,
    }
}

/// The shader's uniform block (`packDotFieldUniforms`), by name.
#[derive(Debug, Clone, Copy)]
pub struct Uniforms {
    /// Bitmap pixels per region-logical pixel.
    pub pixel_ratio: f32,
    /// Region-logical pixels per world unit.
    pub scale: f32,
    pub rect_size: [f32; 2],
    pub mask_size: [f32; 2],
    /// Dot lattice step, logical px.
    pub step: f32,
    pub bg: [f32; 3],
    pub reveal: f32,
    pub lod: f32,
    pub exploration: bool,
    pub neon_glow: f32,
    pub scanlines: f32,
    /// The rect's corner at the fixed material scale.
    pub noise_origin: [f32; 2],
    pub has_elev: bool,
    /// Slope normalization, per DEM pixel.
    pub shade_gain: f32,
    /// Fixed material units per region-logical pixel.
    pub noise_scale: f32,
    /// Absolute lattice indices, wrapped in f64.
    pub grid_origin: [f32; 2],
    /// The first lattice centre, logical px.
    pub grid_phase: [f32; 2],
    /// The DEM's top-left, logical px.
    pub elev_origin: [f32; 2],
    /// Logical px per DEM pixel.
    pub elev_step: [f32; 2],
    pub elev_size: [f32; 2],
    pub contour_interval: f32,
    pub contour_detail: f32,
    pub canopy_weights: [f32; 4],
    pub water_weights: [f32; 4],
}

/// Filter for sparse sampling, preserving the mean as unresolved octaves fade out.
fn noise_weights(mut frequency: f64) -> [f32; 4] {
    let mut out = [0f32; 4];
    for (i, w) in out.iter_mut().enumerate() {
        let t = ((frequency - 0.125) / (0.5 - 0.125)).clamp(0.0, 1.0);
        *w = ((2f64.powi(-(i as i32) - 1) / (1.0 - 2f64.powi(-4)))
            * (1.0 - t * t * (3.0 - 2.0 * t))) as f32;
        frequency *= 2.03;
    }
    out
}

fn wrap_grid(index: f64) -> f32 {
    (((index % DOT_HASH_PERIOD) + DOT_HASH_PERIOD) % DOT_HASH_PERIOD) as f32
}

pub fn uniforms(
    spec: &RegionSpec,
    palette: &Palette,
    pixel_ratio: f64,
    reveal: f64,
    exploration: bool,
    elevation: Option<&Elevation>,
) -> Uniforms {
    let rect = spec.rect;
    let scale = scale_for(spec.zoom);
    let step = DOT_STEP / pixel_ratio;
    let gx = (rect.min_x * scale) / step;
    let gy = (rect.min_y * scale) / step;
    let (ex, ey) = match elevation {
        Some(e) => (
            (e.rect.max_x - e.rect.min_x) / f64::from(e.width),
            (e.rect.max_y - e.rect.min_y) / f64::from(e.height),
        ),
        None => (1.0, 1.0),
    };
    let (interval, detail) = contour_lod(spec.zoom);
    let noise = noise_world_scale();
    let effects = palette.effects.unwrap_or_default();
    Uniforms {
        pixel_ratio: pixel_ratio as f32,
        scale: scale as f32,
        rect_size: [
            (rect.max_x - rect.min_x) as f32,
            (rect.max_y - rect.min_y) as f32,
        ],
        mask_size: [spec.mask_width as f32, spec.mask_height as f32],
        step: step as f32,
        bg: palette.bg.map(|c| (c / 255.0) as f32),
        reveal: reveal as f32,
        lod: lod_for_zoom(spec.zoom) as f32,
        exploration,
        neon_glow: effects.neon_glow as f32,
        scanlines: effects.scanlines as f32,
        noise_origin: [(rect.min_x * noise) as f32, (rect.min_y * noise) as f32],
        has_elev: elevation.is_some(),
        shade_gain: (SHADE_GAIN / (ex * MERCATOR_CIRCUMFERENCE_M)) as f32,
        noise_scale: (noise / scale) as f32,
        grid_origin: [wrap_grid(gx.floor()), wrap_grid(gy.floor())],
        grid_phase: [
            ((gx.floor() + 0.5 - gx) * step) as f32,
            ((gy.floor() + 0.5 - gy) * step) as f32,
        ],
        elev_origin: match elevation {
            Some(e) => [
                ((e.rect.min_x - rect.min_x) * scale) as f32,
                ((e.rect.min_y - rect.min_y) * scale) as f32,
            ],
            None => [0.0, 0.0],
        },
        elev_step: [(ex * scale) as f32, (ey * scale) as f32],
        elev_size: match elevation {
            Some(e) => [e.width as f32, e.height as f32],
            None => [1.0, 1.0],
        },
        contour_interval: interval as f32,
        contour_detail: detail as f32,
        canopy_weights: noise_weights((noise / scale) * step * 2.0 * 0.045),
        water_weights: noise_weights((noise / scale) * step * 2.0 * 0.03),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> RegionSpec {
        // A phone's view of Seattle at z15, padded: what `computeRegionSpec` returns.
        RegionSpec {
            rect: WorldRect {
                min_x: 0.160_150,
                min_y: 0.349_200,
                max_x: 0.160_150 + 1170.0 / (256.0 * 32768.0),
                max_y: 0.349_200 + 2340.0 / (256.0 * 32768.0),
            },
            mask_width: 470,
            mask_height: 940,
            zoom: 15.0,
            nominal_size: Some(Size {
                width: 1170.0,
                height: 2340.0,
            }),
            tile_zoom: 14,
        }
    }
    use crate::request::Size;

    #[test]
    fn the_bitmap_is_whole_pixels_around_the_rect_and_capped_in_size() {
        let spec = spec();
        let layout = region_layout(&spec, 1.0);
        // 2340 logical px tall caps the density at 2400 / 2340.
        assert!((layout.pixel_ratio - 2400.0 / 2340.0).abs() < 1e-12);
        assert!(layout.rect.min_x <= spec.rect.min_x && layout.rect.max_x >= spec.rect.max_x);
        assert!(layout.offset_x >= 0.0 && layout.offset_x < 1.0);
        assert!(layout.height <= 2402);
        // Quality scales the density, never below a half.
        assert_eq!(region_layout(&spec, 0.1).pixel_ratio, 0.5);
    }

    #[test]
    fn the_lattice_is_two_bitmap_pixels_and_anchored_to_the_world() {
        let spec = spec();
        let palette: Palette = serde_json::from_str(
            r#"{"bg":[10,20,30],"accent":[1,2,3],"terr":[],"water":[],"park":[],
                "transit":[0,0,0],"streetLabel":[0,0,0]}"#,
        )
        .unwrap();
        let u = uniforms(&spec, &palette, 1.5, 1.0, false, None);
        assert!((u.step * u.pixel_ratio - 2.0).abs() < 1e-6);
        // The first site's centre is within half a step of the rect's corner.
        assert!(u.grid_phase[0].abs() <= u.step / 2.0);
        assert!(u.grid_origin[0] >= 0.0 && u.grid_origin[0] < 12288.0);
        // Octave weights sum to one while every octave is resolved.
        let w = noise_weights(0.01);
        assert!((w.iter().sum::<f32>() - 1.0).abs() < 1e-6);
        assert_eq!(noise_weights(4.0), [0.0; 4]);
    }
}
