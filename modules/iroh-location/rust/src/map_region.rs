//! A map region, drawn for the app.
//!
//! The app's map is drawn by the renderer the widgets use (`sc-map-render`): the app hands
//! over what a region is made of and gets its pixels back, off the JavaScript thread. What
//! crosses, each way, is described at `sc_map_render::job::render_packed`.

/// The most threads a region is shaded on: the performance cores of a phone, and no more,
/// so a pan does not take every core from the gesture it answers.
const MAX_THREADS: usize = 4;

/// Draw the region `job` describes from `data` (its tiles, elevation and cells, end to
/// end). Empty when the region could not be drawn.
#[uniffi::export]
pub fn render_map_region(job: String, data: Vec<u8>) -> Vec<u8> {
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .min(MAX_THREADS);
    match sc_map_render::job::render_packed(&job, &data, threads) {
        Ok(out) => out,
        Err(error) => {
            tracing::warn!(%error, "map region not drawn");
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_that_does_not_parse_answers_with_nothing() {
        assert!(render_map_region("{}".into(), Vec::new()).is_empty());
    }
}
