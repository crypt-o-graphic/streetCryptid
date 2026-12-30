//! One region, as the app hands it over: a description in JSON, and the bulk beside it.
//!
//! This is the whole of what crosses from the app to the renderer (through the core's
//! `render_map_region`):
//! the request and each tile's address as JSON, the tiles as SCG1 buffers, the elevation
//! as little-endian `f32` metres and the exploration cells as little-endian `f64`
//! ([`cells_from_flat`]). What comes back is the region's bitmap and its cell-state
//! texture, which the map's load reveal samples.

use serde::Deserialize;

use crate::layout::Layout;
use crate::request::{cells_from_flat, Elevation, RegionRequest, TileInput, WorldRect};
use crate::{cell_state, render, RenderError, RenderInput};

#[derive(Debug, Clone, Deserialize)]
pub struct ElevationMeta {
    pub width: u32,
    pub height: u32,
    pub rect: WorldRect,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RegionJob {
    pub request: RegionRequest,
    /// `[z, x, y]` of each tile, in the order of the buffers handed over with the job.
    #[serde(default)]
    pub tiles: Vec<[u32; 3]>,
    /// The shape of the elevation raster handed over with the job, when there is one.
    #[serde(default)]
    pub elevation: Option<ElevationMeta>,
    /// When everything beside the job arrives as one buffer ([`render_packed`]): how many
    /// bytes each tile is, then the elevation, then the cells, in that order.
    #[serde(default, rename = "tileBytes")]
    pub tile_bytes: Vec<usize>,
    #[serde(default, rename = "elevationBytes")]
    pub elevation_bytes: usize,
    #[serde(default, rename = "cellBytes")]
    pub cell_bytes: usize,
    /// Tiles of the region that have not arrived, `[z, x, y]` each: their ground is left
    /// clear in the bitmap ([`crate::overlays::punch`]).
    #[serde(default)]
    pub holes: Vec<[u32; 3]>,
}

/// A region's bitmap and its cell-state texture, both premultiplied RGBA8, row-major.
pub struct RegionPicture {
    /// Where the bitmap sits in the world, and its size.
    pub layout: Layout,
    pub rgba: Vec<u8>,
    /// The cell state at the mask's size: R = explored fraction, G = jitter, B = reveal
    /// order, opaque. Black where there are no cells.
    pub cell_width: u32,
    pub cell_height: u32,
    pub cell_rgba: Vec<u8>,
}

#[derive(Debug)]
pub enum JobError {
    Job(serde_json::Error),
    /// The buffer beside the job is shorter than the job says.
    Short,
    /// The elevation bytes are not the raster the job describes.
    Elevation,
    Render(RenderError),
}

impl std::fmt::Display for JobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Job(e) => write!(f, "map region: the job does not parse: {e}"),
            Self::Short => write!(f, "map region: the data is shorter than the job says"),
            Self::Elevation => write!(f, "map region: the elevation is not the size it says"),
            Self::Render(e) => write!(f, "map region: {e}"),
        }
    }
}

impl std::error::Error for JobError {}

/// Little-endian `f64`s, whatever the buffer's alignment.
pub fn f64s(bytes: &[u8]) -> Vec<f64> {
    bytes
        .chunks_exact(8)
        .map(|b| f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
        .collect()
}

/// Little-endian `f32`s, whatever the buffer's alignment.
pub fn f32s(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

/// Draw `job` from `tiles` (one SCG1 buffer per entry of `job.tiles`), `elevation` and
/// `cells` (either may be empty).
pub fn render_job<T: AsRef<[u8]>>(
    job: &str,
    tiles: &[T],
    elevation: &[u8],
    cells: &[u8],
    threads: usize,
) -> Result<RegionPicture, JobError> {
    let job: RegionJob = serde_json::from_str(job).map_err(JobError::Job)?;
    render_parsed(&job, tiles, elevation, cells, threads)
}

pub fn render_parsed<T: AsRef<[u8]>>(
    job: &RegionJob,
    tiles: &[T],
    elevation: &[u8],
    cells: &[u8],
    threads: usize,
) -> Result<RegionPicture, JobError> {
    let inputs: Vec<TileInput> = job
        .tiles
        .iter()
        .zip(tiles)
        .map(|(&[z, x, y], scg1)| TileInput {
            z,
            x,
            y,
            scg1: scg1.as_ref(),
        })
        .collect();
    let metres = f32s(elevation);
    let elevation = match &job.elevation {
        Some(meta) if !metres.is_empty() => {
            if metres.len() != meta.width as usize * meta.height as usize {
                return Err(JobError::Elevation);
            }
            Some(Elevation {
                width: meta.width,
                height: meta.height,
                rect: meta.rect,
                metres: &metres,
            })
        }
        _ => None,
    };
    let cells = cells_from_flat(&f64s(cells));
    let mut image = render(&RenderInput {
        request: &job.request,
        tiles: &inputs,
        elevation,
        cells: &cells,
        threads,
    })
    .map_err(JobError::Render)?;
    let spec = &job.request.spec;
    crate::overlays::punch(&mut image.rgba, &image.layout, spec, &job.holes);
    let (cell_width, cell_height) = (spec.mask_width.max(1), spec.mask_height.max(1));
    let cell_rgba = cell_state(&cells, spec).unwrap_or_else(|| {
        let mut black = vec![0u8; cell_width as usize * cell_height as usize * 4];
        black.chunks_exact_mut(4).for_each(|px| px[3] = 255);
        black
    });
    Ok(RegionPicture {
        layout: image.layout,
        rgba: image.rgba,
        cell_width,
        cell_height,
        cell_rgba,
    })
}

/// Draw a job whose tiles, elevation and cells are one buffer (`tileBytes`,
/// `elevationBytes` and `cellBytes` in the job say where each ends), and answer with one:
/// four little-endian `u32`s (the bitmap's width and height, the cell texture's width and
/// height), then the bitmap, then the cell texture.
///
/// One buffer each way because a byte array is the one thing the phone's module bridge
/// carries without wrapping.
pub fn render_packed(job: &str, data: &[u8], threads: usize) -> Result<Vec<u8>, JobError> {
    let job: RegionJob = serde_json::from_str(job).map_err(JobError::Job)?;
    let mut rest = data;
    let mut take = |len: usize| -> Result<&[u8], JobError> {
        if len > rest.len() {
            return Err(JobError::Short);
        }
        let (head, tail) = rest.split_at(len);
        rest = tail;
        Ok(head)
    };
    let tiles = job
        .tile_bytes
        .iter()
        .map(|&len| take(len))
        .collect::<Result<Vec<_>, _>>()?;
    let elevation = take(job.elevation_bytes)?;
    let cells = take(job.cell_bytes)?;
    let picture = render_parsed(&job, &tiles, elevation, cells, threads)?;
    let mut out = Vec::with_capacity(16 + picture.rgba.len() + picture.cell_rgba.len());
    for value in [
        picture.layout.width,
        picture.layout.height,
        picture.cell_width,
        picture.cell_height,
    ] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&picture.rgba);
    out.extend_from_slice(&picture.cell_rgba);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JOB: &str = r#"{"request":{"spec":{"rect":{"minX":0.1639,"minY":0.3574,"maxX":0.16392,"maxY":0.35742},
        "maskWidth":40,"maskHeight":40,"zoom":14,"nominalSize":{"width":84,"height":84},"tileZoom":14},
        "palette":PALETTE},"tiles":[]}"#;

    fn job() -> String {
        let palettes: serde_json::Value =
            serde_json::from_str(include_str!("default_palette.json")).unwrap();
        JOB.replace("PALETTE", &palettes["light"].to_string())
    }

    #[test]
    fn a_job_with_nothing_beside_it_draws_bare_ground_and_a_black_cell_texture() {
        let picture = render_job::<Vec<u8>>(&job(), &[], &[], &[], 1).unwrap();
        let pixels = picture.layout.width as usize * picture.layout.height as usize;
        assert_eq!(picture.rgba.len(), pixels * 4);
        assert_eq!((picture.cell_width, picture.cell_height), (40, 40));
        assert!(picture
            .cell_rgba
            .chunks_exact(4)
            .all(|px| px == [0, 0, 0, 255]));
    }

    #[test]
    fn a_hole_is_clear_and_the_rest_is_drawn() {
        // The rect is inside tile 14/2685/5855: with it a hole, nothing is left.
        let whole = render_job::<Vec<u8>>(&job(), &[], &[], &[], 1).unwrap();
        assert!(whole.rgba.chunks_exact(4).all(|px| px[3] == 255));
        let holed = job().replace(r#""tiles":[]"#, r#""tiles":[],"holes":[[14,2685,5855]]"#);
        let picture = render_job::<Vec<u8>>(&holed, &[], &[], &[], 1).unwrap();
        assert!(picture.rgba.iter().all(|&v| v == 0));
        // A hole somewhere else touches nothing.
        let other = job().replace(r#""tiles":[]"#, r#""tiles":[],"holes":[[14,1,1]]"#);
        let picture = render_job::<Vec<u8>>(&other, &[], &[], &[], 1).unwrap();
        assert_eq!(picture.rgba, whole.rgba);
    }

    #[test]
    fn a_packed_job_answers_with_a_header_then_the_two_pictures() {
        let out = render_packed(&job(), &[], 1).unwrap();
        let word =
            |i: usize| u32::from_le_bytes(out[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
        assert!(word(0) > 0 && word(1) > 0);
        assert_eq!((word(2), word(3)), (40, 40));
        assert_eq!(out.len(), 16 + word(0) * word(1) * 4 + 40 * 40 * 4);
    }

    #[test]
    fn a_packed_job_that_claims_more_than_it_brought_is_refused() {
        let claims = job().replace(
            r#""tiles":[]"#,
            r#""tiles":[[14,2685,5856]],"tileBytes":[64]"#,
        );
        assert!(matches!(
            render_packed(&claims, &[0; 8], 1),
            Err(JobError::Short)
        ));
    }

    #[test]
    fn elevation_of_the_wrong_size_is_refused() {
        let with = job().replace(
            r#""tiles":[]"#,
            r#""tiles":[],"elevation":{"width":4,"height":4,"rect":{"minX":0,"minY":0,"maxX":1,"maxY":1}}"#,
        );
        let short = vec![0u8; 4 * 3];
        assert!(matches!(
            render_job::<Vec<u8>>(&with, &[], &short, &[], 1),
            Err(JobError::Elevation)
        ));
    }
}
