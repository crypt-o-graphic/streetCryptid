//! Spreading a picture's work over threads.
//!
//! Work is handed out from a queue, a small piece at a time, and never split into one share
//! per thread up front: a phone's cores are not alike, and a fixed share on a slow core is
//! what the whole picture then waits for.

use std::sync::Mutex;

/// Run `work` on up to `threads` threads at once (this one included) until each returns.
pub fn on_threads(threads: usize, work: impl Fn() + Sync) {
    if threads <= 1 {
        work();
        return;
    }
    std::thread::scope(|scope| {
        for _ in 1..threads {
            scope.spawn(&work);
        }
        work();
    });
}

/// Hand `pixels` (RGBA, `width` wide) to `work` in bands of `band_rows` rows, each with the
/// row it starts at.
pub fn bands(
    pixels: &mut [u8],
    width: usize,
    band_rows: usize,
    threads: usize,
    work: impl Fn(usize, &mut [u8]) + Sync,
) {
    let band_rows = band_rows.max(1);
    let chunk = band_rows * width * 4;
    if chunk == 0 || pixels.is_empty() {
        return;
    }
    let count = pixels.len().div_ceil(chunk);
    let queue = Mutex::new(pixels.chunks_mut(chunk).enumerate());
    on_threads(threads.clamp(1, count), || loop {
        let next = queue.lock().ok().and_then(|mut queue| queue.next());
        let Some((i, rows)) = next else { break };
        work(i * band_rows, rows);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_band_is_handed_out_once_with_its_first_row() {
        for threads in [1, 3, 8] {
            let (width, height) = (5usize, 23usize);
            let mut pixels = vec![0u8; width * height * 4];
            bands(&mut pixels, width, 4, threads, |first, rows| {
                for (line, row) in rows.chunks_exact_mut(width * 4).enumerate() {
                    row.fill((first + line) as u8 + 1);
                }
            });
            for (y, row) in pixels.chunks_exact(width * 4).enumerate() {
                assert!(
                    row.iter().all(|&v| v == y as u8 + 1),
                    "row {y}, {threads} threads"
                );
            }
        }
    }
}
