//! A map region, drawn for the app.
//!
//! The app's map is drawn by the renderer the widgets use (`sc-map-render`), off the
//! JavaScript thread. **The tiles a region is drawn from never leave this side.** A tile is
//! decoded once ([`map_tile_decode`]) and kept here under a key the app chose; the app gets
//! back only what its labels read, and a region is asked for by key ([`map_region_render`]).
//! Until 2026-12-30 the whole decoded tile went to JavaScript and came back with every
//! render: 24 to 31 MiB for a street-zoom view of Tokyo or Kyoto, copied three times each
//! way, for a picture that was then copied three more.
//!
//! What crosses now: the job as JSON, the elevation and the exploration cells beside it
//! (`sc_map_render::job`), and the finished picture, taken as two buffers of exactly their
//! own size ([`map_region_take`]) because the app's image decoder reads a whole buffer and
//! never a window of one.
//!
//! The store is bounded by bytes, least recently drawn first out. A render that finds a
//! key gone says which, and the app decodes those tiles again under the same keys: the
//! bytes are in its tile database, so that is a local read.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use sc_map_render::job::{render_parsed, RegionJob, RegionPicture};

/// The most threads a region is drawn on: the performance cores of a phone, and no more,
/// so a pan does not take every core from the gesture it answers.
const MAX_THREADS: usize = 4;

/// What the kept tiles may add up to: the densest street-zoom region there is (Kyoto at z14
/// is 32 MiB for 72 tiles) and half of the next. Ordinary ground is 5 to 15 MiB a region,
/// so this is several of them. The tiles of the region being drawn are never dropped for it
/// (`Store::wanted`), so a region bigger than the budget still draws.
const TILE_BUDGET_BYTES: usize = 48 << 20;

/// Finished pictures waiting to be taken. The app takes one before it asks for the next;
/// this is only so one that is never taken (the screen went away) is not kept for ever.
const PICTURES_HELD: usize = 3;

struct Kept {
    scg1: Arc<Vec<u8>>,
    /// When it was last drawn or decoded, on the store's own clock.
    used: u64,
}

#[derive(Default)]
struct Store {
    tiles: HashMap<u64, Kept>,
    bytes: usize,
    clock: u64,
    pictures: Vec<(u64, RegionPicture)>,
    next_picture: u64,
    /// Tiles dropped to stay within the budget, for `map.memory`.
    evicted: u64,
    /// The keys the newest render asked for. Never dropped for the budget: a render that
    /// found some gone has the app decode those again, and each of those decodes would
    /// otherwise push out one of the region's other tiles, for ever.
    wanted: HashSet<u64>,
}

impl Store {
    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn keep(&mut self, key: u64, scg1: Vec<u8>, budget: usize) {
        let used = self.tick();
        self.bytes += scg1.len();
        if let Some(old) = self.tiles.insert(
            key,
            Kept {
                scg1: Arc::new(scg1),
                used,
            },
        ) {
            self.bytes -= old.scg1.len();
        }
        self.trim(budget, key);
    }

    /// Drop the least recently used tiles until the rest fit. `spare` is never dropped: a
    /// tile bigger than the whole budget is still kept until the next one arrives.
    fn trim(&mut self, budget: usize, spare: u64) {
        if self.bytes <= budget {
            return;
        }
        let mut oldest: Vec<(u64, u64)> = self
            .tiles
            .iter()
            .filter(|(key, _)| **key != spare && !self.wanted.contains(key))
            .map(|(key, kept)| (kept.used, *key))
            .collect();
        oldest.sort_unstable();
        for (_, key) in oldest {
            if self.bytes <= budget {
                break;
            }
            self.forget(key);
            self.evicted += 1;
        }
    }

    fn forget(&mut self, key: u64) {
        if let Some(old) = self.tiles.remove(&key) {
            self.bytes -= old.scg1.len();
        }
    }

    fn get(&mut self, key: u64) -> Option<Arc<Vec<u8>>> {
        let used = self.tick();
        let kept = self.tiles.get_mut(&key)?;
        kept.used = used;
        Some(kept.scg1.clone())
    }

    fn hold(&mut self, picture: RegionPicture) -> u64 {
        self.next_picture += 1;
        let id = self.next_picture;
        self.pictures.push((id, picture));
        if self.pictures.len() > PICTURES_HELD {
            self.pictures.remove(0);
        }
        id
    }
}

fn store() -> std::sync::MutexGuard<'static, Store> {
    static STORE: OnceLock<Mutex<Store>> = OnceLock::new();
    // A panic while the lock was held leaves the counts as they were: still usable.
    STORE
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn threads() -> usize {
    std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .min(MAX_THREADS)
}

/// Decode one tile (raw MVT or gzip members, as [`crate::mvt::decode_tile`] takes them),
/// keep what the renderer draws under `key`, and answer with what the app's labels read
/// (SCG1 with the named streets, the named parks and the named points).
///
/// `key` is the app's: any number it has not handed to a tile still in use. Decoding the
/// same tile again under its old key replaces it, which is how a tile dropped from the
/// store comes back.
///
/// Bytes that cannot be read (damaged gzip) answer with nothing at all, and nothing is
/// kept: the app treats that as a tile that failed, and fetches it again. A real answer is
/// never empty, since SCG1 has a header.
#[uniffi::export]
pub fn map_tile_decode(bytes: Vec<u8>, z: u32, x: u32, y: u32, key: u64) -> Vec<u8> {
    let Some((drawn, named)) = crate::mvt::decode_tile_split(&bytes, z, x, y) else {
        return Vec::new();
    };
    store().keep(key, drawn, TILE_BUDGET_BYTES);
    named
}

/// Drop tiles the app no longer holds. Unknown keys are ignored.
#[uniffi::export]
pub fn map_tiles_forget(keys: Vec<u64>) {
    let mut store = store();
    for key in keys {
        store.forget(key);
    }
}

/// What the tile store holds, as JSON: `{"tiles", "bytes", "budget", "evicted",
/// "pictures"}`. For the app's memory telemetry.
#[uniffi::export]
pub fn map_tile_store_report() -> String {
    let store = store();
    serde_json::json!({
        "tiles": store.tiles.len(),
        "bytes": store.bytes,
        "budget": TILE_BUDGET_BYTES,
        "evicted": store.evicted,
        "pictures": store.pictures.len(),
    })
    .to_string()
}

/// The job's extra fields for a render by key.
#[derive(serde::Deserialize, Default)]
struct Keys {
    /// For each of the job's tiles, the key it was decoded under, or 0 for a tile whose
    /// SCG1 is in `data` (`tileBytes` says how long each of those is, in order).
    #[serde(default, rename = "tileKeys")]
    tile_keys: Vec<u64>,
}

enum Outcome {
    Drawn(RegionPicture),
    Missing(Vec<u64>),
    Failed(String),
}

fn render(job: &str, data: &[u8]) -> Outcome {
    let parsed: RegionJob = match serde_json::from_str(job) {
        Ok(parsed) => parsed,
        Err(error) => return Outcome::Failed(error.to_string()),
    };
    let keys: Keys = serde_json::from_str(job).unwrap_or_default();
    let mut rest = data;
    let mut take = |len: usize| -> Option<&[u8]> {
        (len <= rest.len()).then(|| {
            let (head, tail) = rest.split_at(len);
            rest = tail;
            head
        })
    };
    // Tiles first, so the lock is held for a few map lookups and never for a render.
    let mut kept: Vec<Option<Arc<Vec<u8>>>> = Vec::with_capacity(parsed.tiles.len());
    let mut missing = Vec::new();
    {
        let mut store = store();
        store.wanted = keys
            .tile_keys
            .iter()
            .copied()
            .filter(|key| *key != 0)
            .collect();
        for i in 0..parsed.tiles.len() {
            match keys.tile_keys.get(i).copied().unwrap_or(0) {
                0 => kept.push(None),
                key => match store.get(key) {
                    Some(tile) => kept.push(Some(tile)),
                    None => missing.push(key),
                },
            }
        }
    }
    if !missing.is_empty() {
        return Outcome::Missing(missing);
    }
    let mut inline = parsed.tile_bytes.iter();
    let mut tiles: Vec<&[u8]> = Vec::with_capacity(kept.len());
    for tile in &kept {
        match tile {
            Some(tile) => tiles.push(tile.as_slice()),
            None => {
                let Some(bytes) = inline.next().and_then(|len| take(*len)) else {
                    return Outcome::Failed("the data is shorter than the job says".into());
                };
                tiles.push(bytes);
            }
        }
    }
    let (Some(elevation), Some(cells)) = (take(parsed.elevation_bytes), take(parsed.cell_bytes))
    else {
        return Outcome::Failed("the data is shorter than the job says".into());
    };
    match render_parsed(&parsed, &tiles, elevation, cells, threads()) {
        Ok(picture) => Outcome::Drawn(picture),
        Err(error) => Outcome::Failed(error.to_string()),
    }
}

/// Draw the region `job` describes: its tiles by key from the store (or, for a tile with
/// key 0, from `data`), with the elevation and the cells in `data` after any such tiles.
///
/// Answers with JSON. Drawn: `{"picture", "width", "height", "cellWidth", "cellHeight"}`
/// (and the store's `storeTiles`, `storeBytes`, `storeEvicted`, for the app's memory
/// telemetry), and the pixels wait for [`map_region_take`]. A tile gone from the store:
/// `{"missing": [keys]}`, and nothing was drawn. Otherwise `{"error": "..."}`.
#[uniffi::export]
pub fn map_region_render(job: String, data: Vec<u8>) -> String {
    match render(&job, &data) {
        Outcome::Drawn(picture) => {
            let answer = serde_json::json!({
                "width": picture.layout.width,
                "height": picture.layout.height,
                "cellWidth": picture.cell_width,
                "cellHeight": picture.cell_height,
            });
            let mut store = store();
            let id = store.hold(picture);
            let mut answer = answer;
            answer["picture"] = id.into();
            answer["storeTiles"] = store.tiles.len().into();
            answer["storeBytes"] = store.bytes.into();
            answer["storeEvicted"] = store.evicted.into();
            answer.to_string()
        }
        Outcome::Missing(keys) => serde_json::json!({ "missing": keys }).to_string(),
        Outcome::Failed(error) => {
            tracing::warn!(%error, "map region not drawn");
            serde_json::json!({ "error": error }).to_string()
        }
    }
}

/// One of a drawn region's two buffers, premultiplied RGBA8 and exactly its own size:
/// `part` 0 is the bitmap, 1 the cell-state texture. A buffer can be taken once; the
/// picture is forgotten when both have been. Empty for a picture that is gone.
#[uniffi::export]
pub fn map_region_take(picture: u64, part: u8) -> Vec<u8> {
    let mut store = store();
    let Some(at) = store.pictures.iter().position(|(id, _)| *id == picture) else {
        return Vec::new();
    };
    let held = &mut store.pictures[at].1;
    let out = match part {
        0 => std::mem::take(&mut held.rgba),
        _ => std::mem::take(&mut held.cell_rgba),
    };
    if held.rgba.is_empty() && held.cell_rgba.is_empty() {
        store.pictures.remove(at);
    }
    out
}

/// Draw the region `job` describes from `data` (its tiles, elevation and cells, end to
/// end). Empty when the region could not be drawn.
///
/// The form older app bundles call: every tile crosses with every render. Kept so a bundle
/// that predates [`map_region_render`] still draws.
#[uniffi::export]
pub fn render_map_region(job: String, data: Vec<u8>) -> Vec<u8> {
    match sc_map_render::job::render_packed(&job, &data, threads()) {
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
        assert!(map_region_render("{}".into(), Vec::new()).contains("\"error\""));
    }

    #[test]
    fn a_tile_that_cannot_be_read_answers_with_nothing_and_is_not_kept() {
        // A gzip header and nothing a gzip reader can use after it.
        let damaged = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xff, 0xff, 0xff];
        let key = 0x7e57_0001;
        assert!(map_tile_decode(damaged, 14, 0, 0, key).is_empty());
        assert!(store().get(key).is_none());
        // An empty tile is a tile: it has an answer, and is kept.
        assert!(!map_tile_decode(Vec::new(), 14, 0, 0, key).is_empty());
        assert!(store().get(key).is_some());
        store().forget(key);
    }

    #[test]
    fn the_store_drops_the_least_recently_used_tiles_to_stay_within_its_budget() {
        let mut store = Store::default();
        store.keep(1, vec![0; 40], 100);
        store.keep(2, vec![0; 40], 100);
        // Drawing 1 makes 2 the older of the two.
        assert!(store.get(1).is_some());
        store.keep(3, vec![0; 40], 100);
        assert!(store.get(2).is_none());
        assert!(store.get(1).is_some() && store.get(3).is_some());
        assert_eq!((store.bytes, store.evicted), (80, 1));
        // Decoding under a key again replaces what was there.
        store.keep(3, vec![0; 10], 100);
        assert_eq!(store.bytes, 50);
        // One tile bigger than everything is kept until the next arrives.
        store.keep(4, vec![0; 500], 100);
        assert!(store.get(4).is_some());
        assert_eq!(store.tiles.len(), 1);
        store.forget(4);
        assert_eq!(store.bytes, 0);
    }

    #[test]
    fn the_tiles_of_the_region_being_drawn_are_not_dropped_for_the_budget() {
        let mut store = Store::default();
        store.wanted = [1, 2, 3].into_iter().collect();
        for key in 1..=3 {
            store.keep(key, vec![0; 60], 100);
        }
        // Over the budget, and all three are still there: the region can be drawn.
        assert_eq!((store.tiles.len(), store.bytes, store.evicted), (3, 180, 0));
        // The next region's tiles push them out once it is the one wanted.
        store.wanted = [4].into_iter().collect();
        store.keep(4, vec![0; 60], 100);
        assert_eq!((store.tiles.len(), store.bytes), (1, 60));
    }

    #[test]
    fn a_tile_is_decoded_once_and_drawn_by_key() {
        let key = 0x5ca1_ab1e_u64;
        let named = map_tile_decode(Vec::new(), 14, 2685, 5856, key);
        assert!(!named.is_empty());
        let palettes: serde_json::Value =
            serde_json::from_str(include_str!("../../map-render/src/default_palette.json"))
                .unwrap();
        let job = |keys: &str| {
            format!(
                r#"{{"request":{{"spec":{{"rect":{{"minX":0.16388,"minY":0.35742,"maxX":0.16390,"maxY":0.35744}},
                "maskWidth":40,"maskHeight":40,"zoom":14,"nominalSize":{{"width":84,"height":84}},"tileZoom":14}},
                "palette":{}}},"tiles":[[14,2685,5856]],"tileKeys":[{keys}]}}"#,
                palettes["light"]
            )
        };
        let answer: serde_json::Value =
            serde_json::from_str(&map_region_render(job(&key.to_string()), Vec::new())).unwrap();
        let (width, height) = (
            answer["width"].as_u64().unwrap(),
            answer["height"].as_u64().unwrap(),
        );
        let picture = answer["picture"].as_u64().unwrap();
        assert_eq!(map_region_take(picture, 0).len() as u64, width * height * 4);
        assert_eq!(map_region_take(picture, 1).len(), 40 * 40 * 4);
        // Taken once: the picture is gone.
        assert!(map_region_take(picture, 0).is_empty());

        // A key the store does not hold is named, and nothing is drawn.
        let gone: serde_json::Value =
            serde_json::from_str(&map_region_render(job("77"), Vec::new())).unwrap();
        assert_eq!(gone["missing"], serde_json::json!([77]));
        map_tiles_forget(vec![key]);
    }
}
