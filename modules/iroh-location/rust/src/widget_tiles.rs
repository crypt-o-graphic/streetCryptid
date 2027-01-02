//! The map tiles a widget's pictures are drawn from, kept on disk and never whole in memory.
//!
//! A widget asks for tiles the way the app does: one z10 bundle (about 40 km across), as
//! the staged stream the app reads (`/bundle/v3`, `tiles/bundle-stream.ts`). A street-zoom
//! bundle is 15 to 25 MB and a widget process has about 30, so nothing here holds one:
//!
//! - **A download goes to its file a chunk at a time**, and each stage's SHA-256 is checked
//!   as it passes ([`Check`]). It stops once the stages a picture needs are on disk (the
//!   third stage of a z14 stream is house numbers and points of interest, which a picture
//!   never draws). One cut off by the clock is picked up where it stopped on the next pass
//!   (`Range` with `If-Range`, as the app resumes).
//! - **A read seeks past every tile it was not asked for** ([`read_stage`]): what is in
//!   memory is the few tiles a frame covers.
//!
//! The rules about where a friend is are `widget_map.rs`'s and hold here: the server is
//! asked for whole z10 bundles and nothing finer, and [`TileCache::keep_only`] deletes every
//! file the positions in hand did not need, a download in progress included.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

/// The bundles' anchor zoom (`TILE_BUNDLE_ANCHOR_ZOOM` in `tile-bundle.ts`).
pub(crate) const ANCHOR_ZOOM: u32 = 10;
/// The tile zooms a bundle exists for.
pub(crate) const MIN_TILE_ZOOM: u32 = ANCHOR_ZOOM + 1;
pub(crate) const MAX_TILE_ZOOM: u32 = 14;

const STREAM_MAGIC: &[u8; 4] = b"SCB3";
const STREAM_VERSION: u8 = 3;
const STREAM_HEADER: usize = 20;
const FRAME_HEADER: usize = 40;
const BUNDLE_MAGIC: &[u8; 4] = b"SCB1";
const BUNDLE_HEADER: u64 = 20;
const EMPTY_TILE: u32 = 0xffff_ffff;
/// No stream has more stages than this (a z14 stream has three).
const MAX_STAGES: u32 = 8;
/// No tile is larger than this, gzipped. The largest seen is under 200 KB.
const MAX_TILE_BYTES: u32 = 4 << 20;
const STREAM_ACCEPT: &str = "application/vnd.streetcryptid.tile-stream3";

/// A stage's part code for "every layer" and for "every layer a picture draws".
const PART_FULL: u8 = 0;
const PART_STRUCTURE: u8 = 1;

/// How much of a bundle a caller needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Depth {
    /// Place labels: the stream's first stage.
    Places,
    /// A picture: the first stage, and the street-zoom geometry behind it.
    Picture,
}

impl Depth {
    fn stages(self, of: u32) -> u32 {
        match self {
            Self::Places => of.min(1),
            Self::Picture => of.min(2),
        }
    }
}

/// One tile as it is stored: a gzip member of vector-tile bytes.
pub(crate) struct Tile {
    pub z: u32,
    pub x: u32,
    pub y: u32,
    pub bytes: Vec<u8>,
}

/// A stage of a stream on disk, every byte of it present.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Stage {
    pub zoom: u32,
    pub part: u8,
    /// Where the stage's bundle begins in the file, and how long it is.
    offset: u64,
    len: u64,
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// The stream header's stage count, when it is the stream for this bundle.
fn stream_stages(header: &[u8], (tile_zoom, x, y): (u32, u32, u32)) -> Option<u32> {
    let ok = header.len() >= STREAM_HEADER
        && &header[..4] == STREAM_MAGIC
        && header[4] == STREAM_VERSION
        && u32::from(header[5]) == ANCHOR_ZOOM
        && u32::from(header[6]) == tile_zoom
        && u32_at(header, 8) == x
        && u32_at(header, 12) == y;
    let stages = u32_at(header.get(..STREAM_HEADER)?, 16);
    (ok && (1..=MAX_STAGES).contains(&stages)).then_some(stages)
}

/// Follows a stream as it arrives and checks each stage against the digest sent ahead of
/// it. Holds one header's worth of bytes and a hash state, whatever the stream's size.
pub(crate) struct Check {
    bundle: (u32, u32, u32),
    head: Vec<u8>,
    stages: Option<u32>,
    done: u32,
    /// The stage being read: bytes still to come, and what they must hash to.
    open: Option<(u64, Sha256, [u8; 32])>,
}

impl Check {
    pub(crate) fn new(tile_zoom: u32, x: u32, y: u32) -> Self {
        Self {
            bundle: (tile_zoom, x, y),
            head: Vec::with_capacity(FRAME_HEADER),
            stages: None,
            done: 0,
            open: None,
        }
    }

    /// Whether the stages `depth` needs have all arrived and checked out.
    pub(crate) fn has(&self, depth: Depth) -> bool {
        self.stages.is_some_and(|of| self.done >= depth.stages(of))
    }

    /// The next bytes of the stream. `Err` when they are not this bundle's stream, or a
    /// stage does not hash to its digest: the file is not to be kept.
    pub(crate) fn feed(&mut self, mut bytes: &[u8]) -> Result<(), ()> {
        while !bytes.is_empty() {
            if let Some((left, hasher, digest)) = &mut self.open {
                let take = (*left).min(bytes.len() as u64) as usize;
                hasher.update(&bytes[..take]);
                *left -= take as u64;
                bytes = &bytes[take..];
                if *left == 0 {
                    if hasher.clone().finalize().as_slice() != digest {
                        return Err(());
                    }
                    self.open = None;
                    self.done += 1;
                }
                continue;
            }
            let want = match self.stages {
                None => STREAM_HEADER,
                Some(of) if self.done < of => FRAME_HEADER,
                // Bytes after the last stage.
                Some(_) => return Err(()),
            };
            let take = (want - self.head.len()).min(bytes.len());
            self.head.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.head.len() < want {
                continue;
            }
            if self.stages.is_none() {
                self.stages = Some(stream_stages(&self.head, self.bundle).ok_or(())?);
            } else {
                let mut digest = [0u8; 32];
                digest.copy_from_slice(&self.head[8..FRAME_HEADER]);
                let len = u64::from(u32_at(&self.head, 0));
                if len < BUNDLE_HEADER {
                    return Err(());
                }
                self.open = Some((len, Sha256::new(), digest));
            }
            self.head.clear();
        }
        Ok(())
    }
}

/// The stages of a stream file that are wholly on disk, in order.
pub(crate) fn stages_in<R: Read + Seek>(file: &mut R, bundle: (u32, u32, u32)) -> Vec<Stage> {
    let mut found = Vec::new();
    let Ok(len) = file.seek(SeekFrom::End(0)) else {
        return found;
    };
    let mut header = [0u8; STREAM_HEADER];
    if file.seek(SeekFrom::Start(0)).is_err() || file.read_exact(&mut header).is_err() {
        return found;
    }
    let Some(stages) = stream_stages(&header, bundle) else {
        return found;
    };
    let mut at = STREAM_HEADER as u64;
    for _ in 0..stages {
        let mut frame = [0u8; FRAME_HEADER];
        if file.seek(SeekFrom::Start(at)).is_err() || file.read_exact(&mut frame).is_err() {
            break;
        }
        let body = u64::from(u32_at(&frame, 0));
        let offset = at + FRAME_HEADER as u64;
        if offset + body > len {
            break;
        }
        found.push(Stage {
            zoom: u32::from(frame[4]),
            part: frame[5],
            offset,
            len: body,
        });
        at = offset + body;
    }
    found
}

/// The tiles of one stage that `want(x, y)` names. Every other tile is stepped over
/// without being read.
pub(crate) fn read_stage<R: Read + Seek>(
    file: &mut R,
    stage: &Stage,
    want: &dyn Fn(u32, u32) -> bool,
    into: &mut Vec<Tile>,
) {
    let mut header = [0u8; BUNDLE_HEADER as usize];
    if file.seek(SeekFrom::Start(stage.offset)).is_err() || file.read_exact(&mut header).is_err() {
        return;
    }
    let zoom = u32::from(header[6]);
    if &header[..4] != BUNDLE_MAGIC
        || u32::from(header[5]) != ANCHOR_ZOOM
        || zoom != stage.zoom
        || !(MIN_TILE_ZOOM..=MAX_TILE_ZOOM).contains(&zoom)
    {
        return;
    }
    let side = 1u32 << (zoom - ANCHOR_ZOOM);
    let (x0, y0) = (u32_at(&header, 8) * side, u32_at(&header, 12) * side);
    if u32_at(&header, 16) != side * side {
        return;
    }
    let mut left = stage.len - BUNDLE_HEADER;
    for i in 0..side * side {
        let mut size = [0u8; 4];
        if left < 4 || file.read_exact(&mut size).is_err() {
            return;
        }
        left -= 4;
        let size = u32::from_be_bytes(size);
        if size == EMPTY_TILE {
            continue;
        }
        if u64::from(size) > left || size > MAX_TILE_BYTES {
            return;
        }
        left -= u64::from(size);
        let (x, y) = (x0 + i % side, y0 + i / side);
        if want(x, y) {
            let mut bytes = vec![0u8; size as usize];
            if file.read_exact(&mut bytes).is_err() {
                return;
            }
            into.push(Tile {
                z: zoom,
                x,
                y,
                bytes,
            });
        } else if file.seek(SeekFrom::Current(i64::from(size))).is_err() {
            return;
        }
    }
}

/// A stream file being added to. Bytes go to the file first and the check second, so what
/// the check has passed is on disk.
struct Download {
    file: File,
    check: Check,
}

impl Download {
    /// Open `path` to carry on after the bytes it already holds, which are checked again
    /// (read through a small buffer). `None` when they are not a good start.
    fn resume(path: &Path, bundle: (u32, u32, u32)) -> Option<Self> {
        let mut check = Check::new(bundle.0, bundle.1, bundle.2);
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .append(true)
            .open(path)
            .ok()?;
        let mut buffer = [0u8; 16 << 10];
        loop {
            let n = file.read(&mut buffer).ok()?;
            if n == 0 {
                break;
            }
            check.feed(&buffer[..n]).ok()?;
        }
        Some(Self { file, check })
    }

    fn fresh(path: &Path, bundle: (u32, u32, u32)) -> Option<Self> {
        Some(Self {
            file: File::create(path).ok()?,
            check: Check::new(bundle.0, bundle.1, bundle.2),
        })
    }

    fn accept(&mut self, chunk: &[u8]) -> Result<(), ()> {
        self.file.write_all(chunk).map_err(|_| ())?;
        self.check.feed(chunk)
    }
}

/// The bundle streams on disk. One directory, at most two files per bundle (the stream and
/// the entity tag it was served under), and nothing kept that the current positions do not
/// need.
pub(crate) struct TileCache {
    dir: PathBuf,
    base_url: String,
    used: HashSet<String>,
    client: Option<reqwest::Client>,
}

impl TileCache {
    pub(crate) fn new(dir: &Path, base_url: &str) -> Self {
        Self {
            dir: dir.to_path_buf(),
            base_url: base_url.trim_end_matches('/').to_owned(),
            used: HashSet::new(),
            client: None,
        }
    }

    fn name(tile_zoom: u32, x: u32, y: u32) -> String {
        format!("{tile_zoom}-{x}-{y}.scb3")
    }

    fn tag_name(tile_zoom: u32, x: u32, y: u32) -> String {
        format!("{tile_zoom}-{x}-{y}.etag")
    }

    /// Delete every file this pass did not ask for. Returns how many went.
    pub(crate) fn keep_only(&self) -> u32 {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return 0;
        };
        let mut removed = 0;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !self.used.contains(&name) && std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }

    /// The stream file for a bundle, holding as much of what `depth` needs as could be had
    /// in `wait`. `None` when there is no file at all.
    async fn stream(
        &mut self,
        bundle: (u32, u32, u32),
        depth: Depth,
        wait: Duration,
    ) -> Option<(File, Vec<Stage>)> {
        let (tile_zoom, x, y) = bundle;
        let name = Self::name(tile_zoom, x, y);
        let tag_name = Self::tag_name(tile_zoom, x, y);
        self.used.insert(name.clone());
        self.used.insert(tag_name.clone());
        let path = self.dir.join(&name);
        let tag_path = self.dir.join(&tag_name);
        let on_disk = |path: &Path| {
            let mut file = File::open(path).ok()?;
            let stages = stages_in(&mut file, bundle);
            Some((file, stages))
        };
        let held = on_disk(&path);
        let enough = |stages: &[Stage], of: u32| stages.len() as u32 >= depth.stages(of);
        if let Some((file, stages)) = &held {
            let mut header = [0u8; STREAM_HEADER];
            let mut file = file;
            let of = file
                .seek(SeekFrom::Start(0))
                .and_then(|_| file.read_exact(&mut header))
                .ok()
                .and_then(|()| stream_stages(&header, bundle));
            if of.is_some_and(|of| enough(stages, of)) {
                return held;
            }
        }
        if self.base_url.is_empty() || wait.is_zero() {
            return held.filter(|(_, stages)| !stages.is_empty());
        }
        let url = format!("{}/bundle/v3/{x}/{y}/{tile_zoom}", self.base_url);
        let client = self.client.get_or_insert_with(reqwest::Client::new).clone();
        let _ = std::fs::create_dir_all(&self.dir);
        let fetch = async {
            let have = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let tag = std::fs::read_to_string(&tag_path).ok();
            let mut request = client.get(&url).header("Accept", STREAM_ACCEPT);
            let resuming = have > 0 && tag.is_some();
            if let (true, Some(tag)) = (resuming, &tag) {
                request = request
                    .header("Range", format!("bytes={have}-"))
                    .header("If-Range", tag);
            }
            let mut response = request.send().await.ok()?;
            let status = response.status().as_u16();
            let mut download = if resuming && status == 206 {
                Download::resume(&path, bundle)
            } else if status == 200 {
                // A stream is resumed only under a strong entity tag, as the app does.
                let _ = std::fs::remove_file(&tag_path);
                let tag = response
                    .headers()
                    .get("etag")
                    .and_then(|value| value.to_str().ok())
                    .filter(|tag| tag.starts_with('"'));
                if let Some(tag) = tag {
                    let _ = std::fs::write(&tag_path, tag);
                }
                Download::fresh(&path, bundle)
            } else {
                None
            }?;
            while !download.check.has(depth) {
                let Some(chunk) = response.chunk().await.ok()? else {
                    break;
                };
                if download.accept(&chunk).is_err() {
                    drop(download);
                    let _ = std::fs::remove_file(&path);
                    let _ = std::fs::remove_file(&tag_path);
                    return None;
                }
            }
            Some(())
        };
        let _ = tokio::time::timeout(wait, fetch).await;
        on_disk(&path).filter(|(_, stages)| !stages.is_empty())
    }

    /// The tiles of one bundle that a picture of the tiles `want(zoom, x, y)` names is drawn
    /// from, and the tiles its place names are read from (`places(zoom, x, y)`).
    ///
    /// A picture's tiles come from the finest stage on disk that draws geometry: the
    /// stream's own tile zoom, or the overview stage ahead of it while the rest is still
    /// to come. Place names come from the first stage, whose tiles are wider.
    pub(crate) async fn tiles(
        &mut self,
        bundle: (u32, u32, u32),
        depth: Depth,
        wait: Duration,
        want: &(dyn Fn(u32, u32, u32) -> bool + Sync),
        places: &(dyn Fn(u32, u32, u32) -> bool + Sync),
    ) -> Bundle {
        let mut out = Bundle::default();
        let Some((file, stages)) = self.stream(bundle, depth, wait).await else {
            return out;
        };
        // A small buffer: it is refilled after every tile stepped over.
        let mut file = BufReader::with_capacity(512, file);
        let Some(first) = stages.first() else {
            return out;
        };
        read_stage(
            &mut file,
            first,
            &|x, y| places(first.zoom, x, y),
            &mut out.places,
        );
        if depth == Depth::Picture {
            let drawn = stages
                .iter()
                .rev()
                .find(|stage| matches!(stage.part, PART_FULL | PART_STRUCTURE));
            if let Some(stage) = drawn {
                read_stage(
                    &mut file,
                    stage,
                    &|x, y| want(stage.zoom, x, y),
                    &mut out.picture,
                );
            }
        }
        out
    }
}

/// What one bundle gave a frame.
#[derive(Default)]
pub(crate) struct Bundle {
    pub picture: Vec<Tile>,
    pub places: Vec<Tile>,
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A bundle of `side * side` tiles, each `tile(i)` bytes.
    fn scb1(zoom: u32, x: u32, y: u32, tile: &dyn Fn(u32) -> Option<Vec<u8>>) -> Vec<u8> {
        let side = 1u32 << (zoom - ANCHOR_ZOOM);
        let mut out = b"SCB1".to_vec();
        out.extend_from_slice(&[1, ANCHOR_ZOOM as u8, zoom as u8, 1]);
        out.extend_from_slice(&x.to_be_bytes());
        out.extend_from_slice(&y.to_be_bytes());
        out.extend_from_slice(&(side * side).to_be_bytes());
        for i in 0..side * side {
            match tile(i) {
                Some(bytes) => {
                    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                    out.extend_from_slice(&bytes);
                }
                None => out.extend_from_slice(&EMPTY_TILE.to_be_bytes()),
            }
        }
        out
    }

    /// A stream for `(tile zoom, x, y)` of the stages given as `(zoom, part, bundle)`.
    pub(crate) fn scb3(bundle: (u32, u32, u32), stages: &[(u32, u8, Vec<u8>)]) -> Vec<u8> {
        let mut out = b"SCB3".to_vec();
        out.extend_from_slice(&[STREAM_VERSION, ANCHOR_ZOOM as u8, bundle.0 as u8, 0]);
        out.extend_from_slice(&bundle.1.to_be_bytes());
        out.extend_from_slice(&bundle.2.to_be_bytes());
        out.extend_from_slice(&(stages.len() as u32).to_be_bytes());
        for (zoom, part, body) in stages {
            out.extend_from_slice(&(body.len() as u32).to_be_bytes());
            out.extend_from_slice(&[*zoom as u8, *part, 0, 0]);
            out.extend_from_slice(&Sha256::digest(body));
            out.extend_from_slice(body);
        }
        out
    }

    /// A street-zoom stream the size of a real one: 64 overview tiles, then 256 tiles of
    /// 40 KB (10 MB), then a labels stage.
    fn street_stream() -> Vec<u8> {
        let fill = |i: u32, n: usize| Some(vec![(i % 251) as u8; n]);
        scb3(
            (14, 164, 357),
            &[
                (13, 0, scb1(13, 164, 357, &|i| fill(i, 3_000))),
                (
                    14,
                    1,
                    scb1(14, 164, 357, &|i| {
                        if i == 7 {
                            None
                        } else {
                            fill(i, 40_000)
                        }
                    }),
                ),
                (14, 2, scb1(14, 164, 357, &|i| fill(i, 500))),
            ],
        )
    }

    /// Counts what is read through it, and the largest single read asked of it.
    struct Counting<R> {
        inner: R,
        read: u64,
        largest: usize,
    }

    impl<R: Read> Read for Counting<R> {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            let n = self.inner.read(buffer)?;
            self.read += n as u64;
            self.largest = self.largest.max(buffer.len());
            Ok(n)
        }
    }

    impl<R: Seek> Seek for Counting<R> {
        fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(to)
        }
    }

    fn dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sc-widget-{tag}-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_read_takes_the_tiles_asked_for_and_steps_over_the_rest() {
        let stream = street_stream();
        assert!(stream.len() > 10 << 20);
        let mut file = Counting {
            inner: std::io::Cursor::new(&stream),
            read: 0,
            largest: 0,
        };
        let stages = stages_in(&mut file, (14, 164, 357));
        assert_eq!(
            stages.iter().map(|s| (s.zoom, s.part)).collect::<Vec<_>>(),
            [(13, 0), (14, 1), (14, 2)]
        );
        let mut tiles = Vec::new();
        {
            let mut buffered = BufReader::with_capacity(512, &mut file);
            // Two neighbouring z14 tiles, the second row of the bundle.
            let want =
                |x: u32, y: u32| y == 357 * 16 + 1 && (x == 164 * 16 + 3 || x == 164 * 16 + 4);
            read_stage(&mut buffered, &stages[1], &want, &mut tiles);
        }
        assert_eq!(tiles.len(), 2);
        assert_eq!((tiles[0].z, tiles[0].x, tiles[0].y), (14, 2627, 5713));
        assert_eq!(tiles[0].bytes, vec![(19 % 251) as u8; 40_000]);
        // Two 40 KB tiles out of a 10 MB stage: what was read is those, and a buffer's
        // worth for each of the other 254 lengths. No read is larger than one tile.
        assert!(file.read < 2 * 40_000 + 300 * 512, "{}", file.read);
        assert!(file.largest <= 40_000, "{}", file.largest);
    }

    #[test]
    fn a_stream_is_checked_as_it_arrives_however_it_is_cut_up() {
        let stream = street_stream();
        for size in [1usize, 7, 4096, 1 << 20] {
            let mut check = Check::new(14, 164, 357);
            let mut picture_at = None;
            for (i, chunk) in stream.chunks(size).enumerate() {
                check.feed(chunk).unwrap();
                if check.has(Depth::Picture) && picture_at.is_none() {
                    picture_at = Some((i + 1) * size);
                }
                if size == 1 && i > 400_000 {
                    break;
                }
            }
            if size > 1 {
                assert!(check.has(Depth::Picture));
                // A picture stops before the labels stage.
                assert!(picture_at.unwrap() <= stream.len() - 256 * 500 + size);
            } else {
                assert!(check.has(Depth::Places) && !check.has(Depth::Picture));
            }
        }
        // One byte wrong in the second stage, and the stage is refused.
        let mut bad = stream.clone();
        let at = bad.len() / 2;
        bad[at] ^= 1;
        let mut check = Check::new(14, 164, 357);
        assert!(bad.chunks(4096).any(|chunk| check.feed(chunk).is_err()));
        assert!(check.has(Depth::Places) && !check.has(Depth::Picture));
        // Another bundle's stream is refused at its header.
        assert!(Check::new(14, 1, 1).feed(&stream[..64]).is_err());
        assert!(Check::new(13, 164, 357).feed(&stream[..64]).is_err());
    }

    #[test]
    fn a_download_cut_off_is_carried_on_from_the_file() {
        let stream = street_stream();
        let dir = dir("resume");
        let path = dir.join("14-164-357.scb3");
        let cut = 3 << 20;
        let mut first = Download::fresh(&path, (14, 164, 357)).unwrap();
        for chunk in stream[..cut].chunks(64 << 10) {
            first.accept(chunk).unwrap();
        }
        assert!(first.check.has(Depth::Places) && !first.check.has(Depth::Picture));
        drop(first);
        // The overview stage is whole on disk and can be drawn from meanwhile.
        let held = stages_in(&mut File::open(&path).unwrap(), (14, 164, 357));
        assert_eq!(held.len(), 1);
        let mut second = Download::resume(&path, (14, 164, 357)).unwrap();
        for chunk in stream[cut..].chunks(64 << 10) {
            if second.check.has(Depth::Picture) {
                break;
            }
            second.accept(chunk).unwrap();
        }
        drop(second);
        let held = stages_in(&mut File::open(&path).unwrap(), (14, 164, 357));
        assert_eq!(held.len(), 2);
        assert!(std::fs::metadata(&path).unwrap().len() < stream.len() as u64);
        // A file that is not a good start is not carried on from.
        std::fs::write(&path, b"SCB3 and then nonsense, longer than a header").unwrap();
        assert!(Download::resume(&path, (14, 164, 357)).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn the_cache_reads_what_is_on_disk_and_keeps_only_what_a_pass_used() {
        let dir = dir("tiles");
        std::fs::write(dir.join("14-164-357.scb3"), street_stream()).unwrap();
        std::fs::write(dir.join("14-164-357.etag"), "\"a\"").unwrap();
        // Where a friend was yesterday: a whole stream, and one that was still arriving.
        std::fs::write(dir.join("14-900-400.scb3"), street_stream()).unwrap();
        std::fs::write(dir.join("14-900-400.etag"), "\"b\"").unwrap();
        std::fs::write(dir.join("12-901-400.scb3"), b"SCB3").unwrap();
        let mut cache = TileCache::new(&dir, "");
        let found = cache
            .tiles(
                (14, 164, 357),
                Depth::Picture,
                Duration::ZERO,
                &|z, x, y| (z, x, y) == (14, 2624, 5712),
                &|z, x, y| (z, x, y) == (13, 1312, 2856),
            )
            .await;
        assert_eq!(found.picture.len(), 1);
        assert_eq!(found.places.len(), 1);
        assert_eq!(found.places[0].z, 13);
        // A bundle that is not on disk, with no server to ask.
        let none = cache
            .tiles(
                (14, 1, 1),
                Depth::Picture,
                Duration::ZERO,
                &|_, _, _| true,
                &|_, _, _| true,
            )
            .await;
        assert!(none.picture.is_empty() && none.places.is_empty());
        assert_eq!(cache.keep_only(), 3);
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["14-164-357.etag", "14-164-357.scb3"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_picture_is_drawn_from_the_overview_while_the_street_stage_is_still_to_come() {
        let dir = dir("partial");
        let stream = street_stream();
        std::fs::write(dir.join("14-164-357.scb3"), &stream[..3 << 20]).unwrap();
        let mut cache = TileCache::new(&dir, "");
        let found = cache
            .tiles(
                (14, 164, 357),
                Depth::Picture,
                Duration::ZERO,
                &|_, x, y| (x, y) == (1312, 2856) || (x, y) == (2624, 5712),
                &|_, _, _| false,
            )
            .await;
        assert_eq!(found.picture.len(), 1);
        assert_eq!(found.picture[0].z, 13);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
