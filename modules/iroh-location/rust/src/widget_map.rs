//! What a widget's map is drawn from, worked out here once so that an iPhone and an Android
//! phone show the same picture.
//!
//! The picture itself is the app's: the platform hands what this module returns to the
//! app's own map raster, run on its own in the widget (`cpp/widget-map`,
//! `src/features/map/widget`). This module decides what each picture looks at (a
//! [`Frame`]), reads the tiles it covers out of the bundle streams (`widget_tiles.rs`),
//! cuts them down to what a picture that size draws, and lists the hexes under it. The
//! platform draws text and markers over the result.
//!
//! Three rules, all about where a friend is:
//!
//! - **Tiles are asked for the way the app asks**: one whole z10 bundle (about 40 km across),
//!   never the tile a friend stands in (`config.ts`, "fine child XYZ coordinates never leave
//!   the app"). The server learns a region and nothing finer.
//! - **The tile cache holds the bundles today's positions need and no others.** A bundle
//!   left behind after a friend has moved on is a record of where they were. Every pass
//!   deletes what it did not use ([`TileCache::keep_only`]).
//! - **Stops are computed from the positions in hand and never stored.** Which friends form a
//!   group is decided again on each refresh; nothing remembers a friend's usual place.

use std::collections::HashSet;
use std::time::Duration;

use geo::{Coord, LineString, Polygon};
use h3o::geom::TilerBuilder;
use h3o::{CellIndex, LatLng, Resolution};

use crate::mvt;
use crate::widget_tiles::{Depth, TileCache, ANCHOR_ZOOM, MAX_TILE_ZOOM, MIN_TILE_ZOOM};

/// The app's display hexes (`H3_DISPLAY_RES`).
const HEX_RES: Resolution = Resolution::Nine;
const EARTH_M: f64 = 40_075_016.686;
/// A map tile's side in points at its own zoom (`TILE_SIZE` in `tile-math.ts`).
const TILE_POINTS: f64 = 256.0;
/// The camera zoom from which the app draws z14 tiles, the only ones with buildings
/// (`DATA_ZOOM_FULL_DETAIL_ZOOM`). Below it the app draws tiles one zoom coarser
/// (`DATA_ZOOM_BIAS`).
const FULL_DETAIL_ZOOM: f64 = 14.0;
/// Geometry this far outside a picture is still handed over, in points: a street's width,
/// a park's soft edge and the raster's own rounding all reach past the edge.
const KEEP_MARGIN_POINTS: f64 = 32.0;

/// Friends closer than this to someone in a group share its stop.
pub(crate) const GROUP_LINK_M: f64 = 2_500.0;
/// The narrowest a frame gets, in metres across its width.
pub(crate) const MIN_FRAME_M: f64 = 900.0;

pub(crate) fn world_of(lat: f64, lon: f64) -> [f64; 2] {
    let sin = lat.to_radians().sin().clamp(-0.9999, 0.9999);
    [
        (lon + 180.0) / 360.0,
        0.5 - ((1.0 + sin) / (1.0 - sin)).ln() / (4.0 * std::f64::consts::PI),
    ]
}

fn lat_lon_of(world: [f64; 2]) -> (f64, f64) {
    let n = std::f64::consts::PI * (1.0 - 2.0 * world[1]);
    (n.sinh().atan().to_degrees(), world[0] * 360.0 - 180.0)
}

pub(crate) fn distance_m(a: (f64, f64), b: (f64, f64)) -> f64 {
    let (la, lb) = (a.0.to_radians(), b.0.to_radians());
    let dlat = lb - la;
    let dlon = (b.1 - a.1).to_radians();
    let h = (dlat / 2.0).sin().powi(2) + la.cos() * lb.cos() * (dlon / 2.0).sin().powi(2);
    2.0 * 6_371_008.8 * h.sqrt().asin()
}

/// What one map looks at: a centre, how many metres its width covers, and its size in pixels.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Frame {
    pub lat: f64,
    pub lon: f64,
    pub meters: f64,
    pub width: u32,
    pub height: u32,
    /// Pixels per point.
    pub scale: f32,
}

impl Frame {
    /// A frame about `meters` wide that the app would draw at street detail: no wider than
    /// camera zoom 14 shows at this latitude, so that it has buildings wherever it is.
    pub(crate) fn near(
        lat: f64,
        lon: f64,
        meters: f64,
        (width, height, scale): (u32, u32, f32),
    ) -> Self {
        let points = f64::from(width) / f64::from(scale);
        let widest = points * EARTH_M * lat.to_radians().cos().max(0.01)
            / (TILE_POINTS * 2f64.powf(FULL_DETAIL_ZOOM));
        Self {
            lat,
            lon,
            // A hair inside, so that rounding cannot land it below the zoom.
            meters: meters.min(widest * 0.999),
            width,
            height,
            scale,
        }
    }

    fn world_per_px(&self) -> f64 {
        self.meters / (EARTH_M * self.lat.to_radians().cos().max(0.01)) / f64::from(self.width)
    }

    /// The app camera's zoom for this view.
    pub(crate) fn zoom(&self) -> f64 {
        (1.0 / (TILE_POINTS * self.world_per_px() * f64::from(self.scale))).log2()
    }

    /// The tile zoom the app draws this view from (`dataZoomFor` in `tile-math.ts`), kept
    /// to the zooms a bundle exists for: a widget asks for bundles and nothing else.
    pub(crate) fn tile_zoom(&self) -> u32 {
        let zoom = self.zoom();
        let floor = zoom.floor().clamp(0.0, f64::from(MAX_TILE_ZOOM)) as u32;
        let bias = u32::from(zoom < FULL_DETAIL_ZOOM);
        floor
            .saturating_sub(bias)
            .clamp(MIN_TILE_ZOOM, MAX_TILE_ZOOM)
    }

    pub(crate) fn centre(&self) -> [f64; 2] {
        world_of(self.lat, self.lon)
    }

    pub(crate) fn px(&self, world: [f64; 2]) -> [f32; 2] {
        let centre = self.centre();
        let k = self.world_per_px();
        [
            (f64::from(self.width) / 2.0 + (world[0] - centre[0]) / k) as f32,
            (f64::from(self.height) / 2.0 + (world[1] - centre[1]) / k) as f32,
        ]
    }

    pub(crate) fn px_of(&self, lat: f64, lon: f64) -> [f32; 2] {
        self.px(world_of(lat, lon))
    }

    fn world_at(&self, x: f32, y: f32) -> [f64; 2] {
        let centre = self.centre();
        let k = self.world_per_px();
        [
            centre[0] + (f64::from(x) - f64::from(self.width) / 2.0) * k,
            centre[1] + (f64::from(y) - f64::from(self.height) / 2.0) * k,
        ]
    }

    /// The frame in world coordinates, grown by `points` on every side:
    /// `[min x, min y, max x, max y]`.
    fn world_rect(&self, points: f64) -> [f64; 4] {
        let pad = points * f64::from(self.scale) * self.world_per_px();
        let a = self.world_at(0.0, 0.0);
        let b = self.world_at(self.width as f32, self.height as f32);
        [a[0] - pad, a[1] - pad, b[0] + pad, b[1] + pad]
    }
}

/// The tiles at `zoom` that `rect` touches: `(x0, y0, x1, y1)`, inclusive.
fn tiles_over(rect: [f64; 4], zoom: u32) -> (u32, u32, u32, u32) {
    let n = f64::from(1u32 << zoom);
    let at = |v: f64| (v * n).clamp(0.0, n - 1.0) as u32;
    (at(rect[0]), at(rect[1]), at(rect[2]), at(rect[3]))
}

/// One tile of a picture, as the SCG1 buffer the app's raster reads.
pub(crate) struct PictureTile {
    pub z: u32,
    pub x: u32,
    pub y: u32,
    pub scg1: Vec<u8>,
}

/// What a frame is drawn and named from.
#[derive(Default)]
pub(crate) struct FrameTiles {
    pub picture: Vec<PictureTile>,
    /// Place labels around the frame: `(name, kind, world position)`.
    pub places: Vec<(String, String, [f64; 2])>,
}

impl Frame {
    /// The bundles this frame is drawn from: `(tile zoom, anchor x, anchor y)`.
    pub(crate) fn bundles(&self) -> Vec<(u32, u32, u32)> {
        let (x0, y0, x1, y1) = tiles_over(self.world_rect(0.0), ANCHOR_ZOOM);
        let mut out = Vec::new();
        for y in y0..=y1 {
            for x in x0..=x1 {
                out.push((self.tile_zoom(), x, y));
            }
        }
        out
    }

    /// The tiles this frame is drawn from (`depth` [`Depth::Picture`]) and the place labels
    /// around it, out of the bundles on disk or fetched within `wait` each.
    ///
    /// A picture's tiles are cut down to what it draws ([`mvt::raster_tile`]): a frame is
    /// a few hundred metres of a tile kilometres across, and whatever is handed over is
    /// parsed again by the renderer, in a process with little memory.
    pub(crate) async fn tiles(
        &self,
        cache: &mut TileCache,
        depth: Depth,
        wait: Duration,
    ) -> FrameTiles {
        let mut out = FrameTiles::default();
        let keep = self.world_rect(KEEP_MARGIN_POINTS);
        let cover = self.world_rect(4.0);
        // Place labels: the tile the frame's centre is in, and the ring around it.
        let centre = self.centre();
        for bundle in self.bundles() {
            let want = |z: u32, x: u32, y: u32| {
                let (x0, y0, x1, y1) = tiles_over(cover, z);
                x >= x0 && x <= x1 && y >= y0 && y <= y1
            };
            let near = |z: u32, x: u32, y: u32| {
                let (cx, cy, _, _) = tiles_over([centre[0], centre[1], centre[0], centre[1]], z);
                x.abs_diff(cx) <= 1 && y.abs_diff(cy) <= 1
            };
            let found = cache.tiles(bundle, depth, wait, &want, &near).await;
            for tile in found.places {
                mvt::tile_places(&tile.bytes, tile.z, tile.x, tile.y, &mut out.places);
            }
            for tile in found.picture {
                out.picture.push(PictureTile {
                    scg1: mvt::raster_tile(&tile.bytes, tile.z, tile.x, tile.y, Some(keep)),
                    z: tile.z,
                    x: tile.x,
                    y: tile.y,
                });
            }
        }
        out
    }
}

/// A hex under a picture, in world coordinates, as the app's cell field wants it.
pub(crate) struct Hex {
    pub cell: CellIndex,
    pub centre: [f64; 2],
    pub boundary: Vec<[f64; 2]>,
    pub neighbours: Vec<CellIndex>,
}

/// The hexes under a frame, for the fog of the ground we have not walked.
pub(crate) struct Hexes {
    pub cells: Vec<Hex>,
    /// Of the cells and their neighbours, the ones we have walked.
    pub walked: Vec<CellIndex>,
    /// Hexes whose centre is in the frame, and how many of them we have walked.
    pub inside: u32,
    pub inside_walked: u32,
}

impl Frame {
    /// Every display hex that reaches into the frame, the way the app lists them for a
    /// region (`cellsInRect` in `h3-grid.ts`): centres within a hex and a half of it.
    pub(crate) fn hexes(&self, explored: &HashSet<CellIndex>) -> Hexes {
        let mut out = Hexes {
            cells: Vec::new(),
            walked: Vec::new(),
            inside: 0,
            inside_walked: 0,
        };
        // 1.5 hex edges (about 174 m each at this resolution), in points.
        let edge_points = 1.5 * 174.4 / self.meters * f64::from(self.width) / f64::from(self.scale);
        let rect = self.world_rect(edge_points + 4.0);
        let corner = |x: f64, y: f64| {
            let (lat, lon) = lat_lon_of([x, y]);
            Coord { x: lon, y: lat }
        };
        let ring = vec![
            corner(rect[0], rect[1]),
            corner(rect[2], rect[1]),
            corner(rect[2], rect[3]),
            corner(rect[0], rect[3]),
            corner(rect[0], rect[1]),
        ];
        let mut tiler = TilerBuilder::new(HEX_RES).build();
        if tiler
            .add(Polygon::new(LineString::new(ring), vec![]))
            .is_err()
        {
            return out;
        }
        let mut cells: Vec<CellIndex> = tiler.into_coverage().collect();
        cells.sort_unstable();
        cells.dedup();
        let mut walked: HashSet<CellIndex> = HashSet::new();
        for cell in cells {
            let at = LatLng::from(cell);
            let p = self.px_of(at.lat(), at.lng());
            let on = explored.contains(&cell);
            if p[0] >= 0.0 && p[1] >= 0.0 && p[0] <= self.width as f32 && p[1] <= self.height as f32
            {
                out.inside += 1;
                out.inside_walked += u32::from(on);
            }
            let neighbours: Vec<CellIndex> = cell
                .grid_disk::<Vec<_>>(1)
                .into_iter()
                .filter(|other| *other != cell)
                .collect();
            walked.extend(
                neighbours
                    .iter()
                    .chain(std::iter::once(&cell))
                    .filter(|c| explored.contains(c)),
            );
            out.cells.push(Hex {
                cell,
                centre: world_of(at.lat(), at.lng()),
                boundary: cell
                    .boundary()
                    .iter()
                    .map(|v| {
                        // One outline, even across the antimeridian.
                        let mut lon = v.lng();
                        while lon - at.lng() > 180.0 {
                            lon -= 360.0;
                        }
                        while lon - at.lng() < -180.0 {
                            lon += 360.0;
                        }
                        world_of(v.lat(), lon)
                    })
                    .collect(),
                neighbours,
            });
        }
        out.walked = walked.into_iter().collect();
        out.walked.sort_unstable();
        out
    }
}

/// Kinds that answer "where is this", most local first (`LOCALITY_KINDS` in `readout.ts`).
const LOCALITY: [&str; 6] = [
    "neighbourhood",
    "suburb",
    "quarter",
    "village",
    "town",
    "city",
];

/// The nearest locality label to a point, the answer the app's own headline gives.
pub(crate) fn place_name(
    places: &[(String, String, [f64; 2])],
    lat: f64,
    lon: f64,
) -> Option<String> {
    let at = world_of(lat, lon);
    places
        .iter()
        .filter(|(_, kind, _)| kind.is_empty() || LOCALITY.contains(&kind.as_str()))
        .min_by(|a, b| {
            let d = |p: &[f64; 2]| (p[0] - at[0]).powi(2) + (p[1] - at[1]).powi(2);
            d(&a.2).total_cmp(&d(&b.2))
        })
        .map(|(name, _, _)| name.clone())
}

/// A place the friends map stops at: one friend, or several near each other.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Stop {
    /// Indexes into the positions the stops were made from.
    pub members: Vec<usize>,
    pub lat: f64,
    pub lon: f64,
    /// How many metres the frame's width must cover to hold every member.
    pub meters: f64,
    /// The members' spread, east to west and north to south, in metres.
    wide: f64,
    tall: f64,
}

impl Stop {
    /// The frame for this stop in a picture whose bottom `pad` pixels will be covered (by the
    /// list of who is there): the members are fitted to, and centred in, what is left.
    pub(crate) fn frame(&self, width: u32, height: u32, scale: f32, pad: u32) -> Frame {
        let open = height.saturating_sub(pad).max(height / 3).max(1);
        let aspect = f64::from(width) / f64::from(open);
        let meters = (self.wide * 1.7)
            .max(self.tall * aspect * 1.9)
            .max(MIN_FRAME_M);
        let mut frame = Frame {
            lat: self.lat,
            lon: self.lon,
            meters,
            width,
            height,
            scale,
        };
        let shift = f64::from(height - open) / 2.0 * frame.world_per_px();
        let centre = world_of(self.lat, self.lon);
        (frame.lat, frame.lon) = lat_lon_of([centre[0], centre[1] + shift]);
        frame
    }
}

/// Group the positions in hand into stops: friends within [`GROUP_LINK_M`] of anyone in a
/// group join it, and everyone else is a stop of their own, however far away. Groups come
/// first, largest first; then the lone, in the order given (the caller sorts by recency).
///
/// `aspect` is the frame's width over its height, so a group that is tall fits a wide frame.
pub(crate) fn stops(at: &[(f64, f64)], aspect: f64) -> Vec<Stop> {
    let mut group: Vec<usize> = (0..at.len()).collect();
    fn root(group: &mut [usize], mut i: usize) -> usize {
        while group[i] != i {
            group[i] = group[group[i]];
            i = group[i];
        }
        i
    }
    for i in 0..at.len() {
        for j in i + 1..at.len() {
            if distance_m(at[i], at[j]) <= GROUP_LINK_M {
                let (a, b) = (root(&mut group, i), root(&mut group, j));
                group[a.max(b)] = a.min(b);
            }
        }
    }
    let mut out: Vec<Stop> = Vec::new();
    for first in 0..at.len() {
        if root(&mut group, first) != first {
            continue;
        }
        let members: Vec<usize> = (0..at.len())
            .filter(|i| root(&mut group, *i) == first)
            .collect();
        let (mut s, mut n, mut w, mut e) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
        for &i in &members {
            s = s.min(at[i].0);
            n = n.max(at[i].0);
            w = w.min(at[i].1);
            e = e.max(at[i].1);
        }
        let (lat, lon) = ((s + n) / 2.0, (w + e) / 2.0);
        let wide = distance_m((lat, w), (lat, e));
        let tall = distance_m((s, lon), (n, lon));
        // Room around the outermost pins for their markers.
        let meters = (wide * 1.7).max(tall * aspect * 1.9).max(MIN_FRAME_M);
        out.push(Stop {
            members,
            lat,
            lon,
            meters,
            wide,
            tall,
        });
    }
    out.sort_by_key(|stop| {
        (
            std::cmp::Reverse(stop.members.len().min(2)),
            stop.members[0],
        )
    });
    out
}

/// Parse the hexes the app says we have walked. Anything unreadable is skipped.
pub(crate) fn explored_cells(cells: &[String]) -> HashSet<CellIndex> {
    cells.iter().filter_map(|cell| cell.parse().ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEATTLE: (f64, f64) = (47.6245, -122.3175);

    fn frame() -> Frame {
        Frame {
            lat: SEATTLE.0,
            lon: SEATTLE.1,
            meters: 1000.0,
            width: 316,
            height: 212,
            scale: 2.0,
        }
    }

    #[test]
    fn a_frame_puts_its_centre_in_the_middle_and_its_width_in_metres() {
        let f = frame();
        assert_eq!(f.px_of(f.lat, f.lon), [158.0, 106.0]);
        // 500 m east is the right edge.
        let east = f.lon + 500.0 / (111_320.0 * f.lat.to_radians().cos());
        let x = f.px_of(f.lat, east)[0];
        assert!((x - 316.0).abs() < 1.5, "{x}");
        let (lat, lon) = lat_lon_of(f.world_at(158.0, 106.0));
        assert!((lat - f.lat).abs() < 1e-9 && (lon - f.lon).abs() < 1e-9);
    }

    #[test]
    fn a_frame_asks_for_whole_z10_bundles_only_at_the_zoom_the_app_would_draw() {
        // 1000 m over 158 points in Seattle is camera zoom 14.03: z14 tiles, with buildings.
        let f = frame();
        assert!((f.zoom() - 14.03).abs() < 0.01, "{}", f.zoom());
        // Seattle is in z10 tile 164/357, and a kilometre does not leave it.
        assert_eq!(f.bundles(), vec![(14, 164, 357)]);
        // Below zoom 14 the app draws one tile zoom coarser than the camera's.
        let wider = Frame {
            meters: 1100.0,
            ..frame()
        };
        assert!(wider.zoom() < 14.0);
        assert_eq!(wider.tile_zoom(), 12);
        // However wide, a bundle is asked for and never a single tile.
        let wide = Frame {
            meters: 200_000.0,
            ..frame()
        };
        assert!(wide.bundles().iter().all(|b| b.0 == MIN_TILE_ZOOM));
        assert!(wide.bundles().len() > 1);
    }

    #[test]
    fn a_near_frame_has_buildings_at_any_latitude_and_size() {
        for lat in [0.0, 35.0, 47.6, 60.0, 69.0] {
            for width in [158u32, 189, 338] {
                let f = Frame::near(lat, 10.0, 1050.0, (width * 2, 200, 2.0));
                assert_eq!(f.tile_zoom(), 14, "{lat} {width} {}", f.zoom());
                assert!(f.meters <= 1050.0);
            }
        }
        // Where the asked width already is street detail, it is kept.
        assert_eq!(Frame::near(0.0, 0.0, 950.0, (378, 200, 2.0)).meters, 950.0);
    }

    #[test]
    fn friends_near_each_other_share_a_stop_and_the_far_get_their_own() {
        let near = (SEATTLE.0 + 0.004, SEATTLE.1 + 0.003);
        let montlake = (47.6400, -122.3040);
        let kyoto = (35.0116, 135.7681);
        let all = [kyoto, SEATTLE, near, montlake];
        let found = stops(&all, 338.0 / 158.0);
        // Montlake is 2 km from the pair: within reach of one of them, so one group of three.
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].members, vec![1, 2, 3]);
        assert_eq!(found[1].members, vec![0]);
        assert_eq!(found[1].meters, MIN_FRAME_M);
        // Every member is inside the frame its stop asks for.
        let f = Frame {
            lat: found[0].lat,
            lon: found[0].lon,
            meters: found[0].meters,
            width: 338,
            height: 158,
            scale: 1.0,
        };
        for &i in &found[0].members {
            let p = f.px_of(all[i].0, all[i].1);
            assert!(
                p[0] > 20.0 && p[0] < 318.0 && p[1] > 20.0 && p[1] < 138.0,
                "{p:?}"
            );
        }
    }

    #[test]
    fn nobody_makes_no_stops_and_one_friend_makes_one() {
        assert!(stops(&[], 1.0).is_empty());
        assert_eq!(stops(&[SEATTLE], 1.0).len(), 1);
    }

    #[test]
    fn the_hexes_under_a_frame_reach_past_its_edges_and_know_what_was_walked() {
        let f = frame();
        let here = LatLng::new(f.lat, f.lon).unwrap().to_cell(HEX_RES);
        let beside = here.grid_disk::<Vec<_>>(1)[1];
        // Walked: the hex we are in, one beside it, and one in Kyoto.
        let kyoto = LatLng::new(35.0116, 135.7681).unwrap().to_cell(HEX_RES);
        let walked: HashSet<CellIndex> = [here, beside, kyoto].into_iter().collect();
        let hexes = f.hexes(&walked);
        // A kilometre by 670 m is about seven hexes; with the margin, a few dozen.
        assert!(hexes.inside >= 4 && hexes.inside <= 12, "{}", hexes.inside);
        assert!(hexes.cells.len() > hexes.inside as usize * 2);
        assert!(hexes.cells.len() < 120, "{}", hexes.cells.len());
        assert_eq!(hexes.inside_walked, 2);
        assert_eq!(hexes.walked.len(), 2);
        let centre = hexes.cells.iter().find(|hex| hex.cell == here).unwrap();
        assert_eq!(centre.boundary.len(), 6);
        assert_eq!(centre.neighbours.len(), 6);
        // The outline is around the centre, in world coordinates.
        let p = f.px(centre.centre);
        assert!(
            (p[0] - 158.0).abs() < 60.0 && (p[1] - 106.0).abs() < 60.0,
            "{p:?}"
        );
        // Every neighbour of a hex inside the frame is listed, so its rim can be judged.
        let listed: HashSet<CellIndex> = hexes.cells.iter().map(|hex| hex.cell).collect();
        assert!(centre.neighbours.iter().all(|n| listed.contains(n)));
    }

    #[test]
    fn the_nearest_locality_names_a_point_and_other_kinds_do_not() {
        let places = vec![
            (
                "Capitol Hill".to_owned(),
                "neighbourhood".to_owned(),
                world_of(47.623, -122.318),
            ),
            (
                "Washington".to_owned(),
                "state".to_owned(),
                world_of(47.6245, -122.3175),
            ),
            (
                "Montlake".to_owned(),
                "neighbourhood".to_owned(),
                world_of(47.640, -122.304),
            ),
        ];
        assert_eq!(
            place_name(&places, SEATTLE.0, SEATTLE.1).as_deref(),
            Some("Capitol Hill")
        );
        assert_eq!(place_name(&[], 0.0, 0.0), None);
    }
}
