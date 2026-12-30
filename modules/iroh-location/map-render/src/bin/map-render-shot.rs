//! Draw a region from a dump on disk, time it, and compare it with a reference picture.
//!
//!   map-render-shot <name>.json [--out rust.png] [--compare ref.png] [--side side.png]
//!                   [--threads 4] [--repeat 5]
//!
//! A dump is what a renderer is handed, as files beside `<name>.json`: `<name>.<i>.scg1` for
//! each tile, `<name>.elev.f32` (little-endian metres) and `<name>.cells.f64` (the flat cell
//! form, `cells_from_flat`). The JSON is `{ request, tiles: [[z, x, y], ...], elevation:
//! { width, height, rect } | null }`.
//!
//! `--compare` prints how far the picture is from a reference of the same size: the mean
//! absolute difference per channel (0-255), the share of pixels off by more than 2, 8 and 32
//! in any channel, and the worst pixel. `--side` writes reference, ours and the difference
//! times eight, left to right; `--crop x,y,w,h` keeps that window of each and `--zoom n` enlarges it.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use sc_map_render::job::RegionJob;
use sc_map_render::{cells_from_flat, render_marked, Elevation, RenderInput, TileInput};

type Failure = Box<dyn std::error::Error>;

fn read_png(path: &Path) -> Result<(u32, u32, Vec<u8>), Failure> {
    let mut decoder = png::Decoder::new(fs::File::open(path)?);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf)?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf
            .chunks_exact(3)
            .flat_map(|p| [p[0], p[1], p[2], 255])
            .collect(),
        other => {
            return Err(format!("{}: unsupported PNG colour {other:?}", path.display()).into())
        }
    };
    Ok((info.width, info.height, rgba))
}

fn write_png(path: &Path, width: u32, height: u32, rgba: &[u8]) -> Result<(), Failure> {
    let mut encoder = png::Encoder::new(fs::File::create(path)?, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header()?.write_image_data(rgba)?;
    Ok(())
}

/// Premultiplied to straight alpha, as a PNG holds it.
fn unpremultiply(rgba: &[u8]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    for px in out.chunks_exact_mut(4) {
        let a = u32::from(px[3]);
        if a != 0 && a != 255 {
            for c in &mut px[..3] {
                *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    out
}

fn main() -> Result<(), Failure> {
    let mut args = std::env::args().skip(1);
    let mut dump_path: Option<PathBuf> = None;
    let (mut out, mut compare, mut side) = (None, None, None);
    let (mut threads, mut repeat) = (1usize, 1usize);
    let mut crop: Option<[usize; 4]> = None;
    let mut zoom = 1usize;
    let mut widget = false;
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or(format!("{arg} needs a value"));
        match arg.as_str() {
            "--out" => out = Some(PathBuf::from(value()?)),
            "--compare" => compare = Some(PathBuf::from(value()?)),
            "--side" => side = Some(PathBuf::from(value()?)),
            "--crop" => {
                let v: Vec<usize> = value()?
                    .split(',')
                    .map(str::parse)
                    .collect::<Result<_, _>>()?;
                crop = Some(v.try_into().map_err(|_| "--crop wants x,y,w,h")?);
            }
            "--zoom" => zoom = value()?.parse::<usize>()?.max(1),
            "--threads" => threads = value()?.parse()?,
            "--repeat" => repeat = value()?.parse()?,
            "--widget" => widget = true,
            _ => dump_path = Some(PathBuf::from(arg)),
        }
    }
    let dump_path = dump_path.ok_or("usage: map-render-shot <name>.json [--out] [--compare]")?;
    let base = dump_path.with_extension("");
    let beside = |suffix: &str| PathBuf::from(format!("{}.{suffix}", base.display()));
    let (width, height, rgba) = if widget {
        // A widget map as the core's `widget-shot` writes it: the request, and its tiles.
        let request = fs::read_to_string(&dump_path)?;
        let mut tiles = Vec::new();
        while let Ok(tile) = fs::read(beside(&format!("{}.scg1", tiles.len()))) {
            tiles.push(tile);
        }
        let started = Instant::now();
        let picture = sc_map_render::widget::render_widget(&request, &tiles, threads)?;
        println!(
            "{}  {}x{}  {:.1} ms  widget, {} tiles, threads {threads}",
            base.file_name().unwrap_or_default().to_string_lossy(),
            picture.width,
            picture.height,
            started.elapsed().as_secs_f64() * 1e3,
            tiles.len(),
        );
        (picture.width, picture.height, picture.rgba)
    } else {
        let dump: RegionJob = serde_json::from_slice(&fs::read(&dump_path)?)?;

        let buffers: Vec<Vec<u8>> = (0..dump.tiles.len())
            .map(|i| fs::read(beside(&format!("{i}.scg1"))))
            .collect::<Result<_, _>>()?;
        let tiles: Vec<TileInput> = dump
            .tiles
            .iter()
            .zip(&buffers)
            .map(|(&[z, x, y], scg1)| TileInput { z, x, y, scg1 })
            .collect();
        let metres: Vec<f32> = match &dump.elevation {
            Some(_) => fs::read(beside("elev.f32"))?
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .collect(),
            None => Vec::new(),
        };
        let cells = match fs::read(beside("cells.f64")) {
            Ok(bytes) => cells_from_flat(
                &bytes
                    .chunks_exact(8)
                    .map(|b| f64::from_le_bytes(b.try_into().unwrap()))
                    .collect::<Vec<_>>(),
            ),
            Err(_) => Vec::new(),
        };
        let input = RenderInput {
            request: &dump.request,
            tiles: &tiles,
            elevation: dump.elevation.as_ref().map(|meta| Elevation {
                width: meta.width,
                height: meta.height,
                rect: meta.rect,
                metres: &metres,
            }),
            cells: &cells,
            threads,
        };

        let mut best: Option<(f64, Vec<(&'static str, f64)>)> = None;
        let mut image = None;
        for _ in 0..repeat.max(1) {
            let started = Instant::now();
            let mut last = started;
            let mut stages = Vec::new();
            image = Some(render_marked(&input, &mut |stage| {
                let now = Instant::now();
                stages.push((stage, (now - last).as_secs_f64() * 1e3));
                last = now;
            })?);
            let total = started.elapsed().as_secs_f64() * 1e3;
            if best.as_ref().is_none_or(|(ms, _)| total < *ms) {
                best = Some((total, stages));
            }
        }
        let image = image.expect("rendered at least once");
        let (total, stages) = best.expect("timed at least once");
        let (width, height) = (image.layout.width, image.layout.height);
        let stages: Vec<String> = stages
            .iter()
            .map(|(name, ms)| format!("{name} {ms:.1}"))
            .collect();
        println!(
            "{}  {width}x{height}  {total:.1} ms ({})  threads {threads}",
            base.file_name().unwrap_or_default().to_string_lossy(),
            stages.join(", ")
        );

        (width, height, image.rgba)
    };
    let ours = unpremultiply(&rgba);
    if let Some(path) = &out {
        write_png(path, width, height, &ours)?;
    }
    if let Some(path) = &compare {
        let (rw, rh, reference) = read_png(path)?;
        if (rw, rh) != (width, height) {
            return Err(format!("reference is {rw}x{rh}, ours {width}x{height}").into());
        }
        let pixels = (width * height) as f64;
        let (mut sum, mut worst) = (0u64, 0u8);
        let mut signed = 0i64;
        let (mut over2, mut over8, mut over32) = (0u64, 0u64, 0u64);
        let mut diff = vec![255u8; ours.len()];
        // How many pixels of each row are off by more than 8: a difference that follows
        // rows is a band or tile seam, one that does not is in the drawing.
        let mut rows = vec![0u32; height as usize];
        for (at, ((a, b), d)) in ours
            .chunks_exact(4)
            .zip(reference.chunks_exact(4))
            .zip(diff.chunks_exact_mut(4))
            .enumerate()
        {
            let mut most = 0u8;
            for c in 0..3 {
                let delta = a[c].abs_diff(b[c]);
                sum += u64::from(delta);
                signed += i64::from(a[c]) - i64::from(b[c]);
                most = most.max(delta);
                d[c] = delta.saturating_mul(8);
            }
            worst = worst.max(most);
            over2 += u64::from(most > 2);
            over8 += u64::from(most > 8);
            rows[at / width as usize] += u32::from(most > 8);
            over32 += u64::from(most > 32);
        }
        println!(
            "  diff: mean {:.3}  bias {:+.3}  >2 {:.2}%  >8 {:.2}%  >32 {:.3}%  worst {worst}",
            sum as f64 / (pixels * 3.0),
            signed as f64 / (pixels * 3.0),
            over2 as f64 * 100.0 / pixels,
            over8 as f64 * 100.0 / pixels,
            over32 as f64 * 100.0 / pixels,
        );
        let mut worst_rows: Vec<(usize, u32)> = rows
            .iter()
            .copied()
            .enumerate()
            .filter(|(_, n)| *n > 0)
            .collect();
        if !worst_rows.is_empty() {
            let touched = worst_rows.len();
            worst_rows.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
            let top: Vec<String> = worst_rows
                .iter()
                .take(8)
                .map(|(y, n)| format!("{y}:{n}"))
                .collect();
            println!("  rows off by >8: {touched}, most in {}", top.join(" "));
        }

        if let Some(path) = &side {
            let full = width as usize;
            let [x0, y0, w, h] = crop.unwrap_or([0, 0, full, height as usize]);
            let (x0, y0) = (x0.min(full - 1), y0.min(height as usize - 1));
            let (w, h) = (w.min(full - x0), h.min(height as usize - y0));
            let mut wide = vec![0u8; w * 3 * h * 4];
            for y in 0..h {
                let from = ((y0 + y) * full + x0) * 4;
                let row = &mut wide[y * w * 12..(y + 1) * w * 12];
                row[..w * 4].copy_from_slice(&reference[from..from + w * 4]);
                row[w * 4..w * 8].copy_from_slice(&ours[from..from + w * 4]);
                row[w * 8..].copy_from_slice(&diff[from..from + w * 4]);
            }
            // Each pixel as a `zoom` by `zoom` block, to look at single pixels.
            let mut big = vec![0u8; wide.len() * zoom * zoom];
            for y in 0..h * zoom {
                for x in 0..w * 3 * zoom {
                    let from = ((y / zoom) * w * 3 + x / zoom) * 4;
                    let to = (y * w * 3 * zoom + x) * 4;
                    big[to..to + 4].copy_from_slice(&wide[from..from + 4]);
                }
            }
            write_png(path, (w * 3 * zoom) as u32, (h * zoom) as u32, &big)?;
        }
    }
    Ok(())
}
