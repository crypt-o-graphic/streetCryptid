//! Everything a widget shows, from one call: friends' newest positions (the shared receive,
//! `widget_receive.rs`), where each of them is by name, and what each map is drawn from
//! (`widget_map.rs`).
//!
//! The same call serves the iOS widget extension and the Android widget, so the two show the
//! same thing. A map comes back as what it is drawn from ([`WidgetMap`]): the platform
//! asks for each picture in turn (`widget_picture.rs`, the renderer the app's own map
//! uses), and draws text and markers over it.
//!
//! What it reads besides the sessions is one small file the app writes (`data_path`): the
//! friends' names and sigils, the tile server's address, the hexes we have walked and the
//! colours the app is set to. It holds nothing about where a friend is. What this call
//! writes is the tile cache, which is emptied of everything the positions in hand do not
//! need.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::widget_map::{self, Frame};
use crate::widget_receive::{self, FriendPosition, WidgetRead};
use crate::widget_tiles::{Depth, TileCache};
use crate::LocationNode;

/// How long one tile bundle may take. A street-zoom bundle is 10 MB and more, so a refresh
/// may run out: it draws from as much as arrived (the overview first), and the next one
/// carries the download on from there.
const BUNDLE_WAIT: Duration = Duration::from_secs(8);
/// How long one refresh may spend waiting on tiles, all its maps and place names together.
/// Each wait was its own eight seconds, one after another: a friends map of four stops and a
/// place name for each of fifteen friends could wait minutes on a cold cache, and an iPhone
/// pass ran 30 s (2026-12-29), which is about where WidgetKit ends one. Past this, what is on
/// disk is drawn and the next refresh carries the downloads on.
const TILES_WAIT: Duration = Duration::from_secs(10);
/// The ground widget's width, in metres.
const GROUND_M: f64 = 1_050.0;
/// One friend's map, in metres.
const FRIEND_M: f64 = 950.0;
/// The ground an ask for no picture is about, in points: a small widget's map.
const UNPICTURED: (f64, f64) = (158.0, 106.0);

/// One picture a widget wants.
#[derive(Debug, Clone, uniffi::Record)]
pub struct WidgetAsk {
    /// `ground` (centred on us), `friend` (centred on one friend) or `stops` (the
    /// friends map: one picture per stop).
    pub kind: String,
    /// For `friend`: whose map. `None` is the friend heard from most recently.
    pub friend: Option<String>,
    /// The picture's size in pixels. Zero by zero asks for no picture: the map comes back
    /// with its place and `explored_pct` and nothing to draw (a Lock Screen gauge), and no
    /// street tiles are fetched for it.
    pub width: u32,
    pub height: u32,
    /// Pixels per point.
    pub scale: f32,
    pub dark: bool,
    /// For `stops`: at most this many pictures.
    pub max_stops: u32,
    /// For `stops`: the list of who is at a stop is laid over the bottom of its picture, and
    /// is as tall as the stop has friends. `list_base + list_row * min(friends, list_rows)`
    /// pixels are left clear of markers; all zero for no list.
    pub list_base: u32,
    pub list_row: u32,
    pub list_rows: u32,
}

/// A marker to draw over a map, in the picture's pixels.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct WidgetPin {
    pub endpoint: String,
    pub x: f32,
    pub y: f32,
}

/// One map, as what the map renderer draws it from (`widget_picture::draw_widget_map`).
#[derive(Debug, Clone, uniffi::Record)]
pub struct WidgetMap {
    /// Which ask this answers (its index).
    pub ask: u32,
    /// The name of the place the map shows.
    pub place: Option<String>,
    /// The picture's size in pixels, which `pins` and `you` are in.
    pub width: u32,
    pub height: u32,
    /// What to draw, as JSON for the renderer (`sc_map_render::widget::WidgetRequest`): the
    /// camera (`center` in world coordinates, `zoom`), the size in points and `scale`,
    /// `dark`, each tile's `[z, x, y]` in the order of `tiles`, and the app's `palette`
    /// and `layers` when the app has written them. No map is fogged.
    pub request: String,
    /// The geometry, one SCG1 buffer per tile (`mvt.rs`), cut down to what the picture
    /// draws. Empty when no tile could be had: the picture is then the bare ground.
    pub tiles: Vec<Vec<u8>>,
    pub pins: Vec<WidgetPin>,
    /// Where we are, if we are in the picture: `[x, y]`.
    pub you: Option<Vec<f32>>,
    /// Of the hexes in the picture, the share we have walked, 0 to 100. For the ground.
    pub explored_pct: u32,
}

/// The app's own colours around a map (its chrome, `derive-chrome.ts`), by token name
/// (`panel`, `ink`, `steel`, `amber`, …), as the app wrote them for the scheme it is set
/// to. Empty when the app has not written them yet.
#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct WidgetChrome {
    pub light: HashMap<String, String>,
    pub dark: HashMap<String, String>,
}

/// A friend as a widget shows them.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct WidgetFriend {
    pub endpoint: String,
    pub name: String,
    /// The friend's cryptid, as lines of text.
    pub sigil: String,
    pub color: String,
    /// The name of the place they are in, when the tiles could say.
    pub place: Option<String>,
    pub position: FriendPosition,
    /// How far from us, when we know where we are.
    pub distance_m: Option<f64>,
}

#[derive(Debug, Clone, Default, uniffi::Record)]
pub struct WidgetScene {
    pub read: WidgetRead,
    /// Newest first.
    pub friends: Vec<WidgetFriend>,
    /// The name of the place we are in.
    pub own_place: Option<String>,
    pub maps: Vec<WidgetMap>,
    /// New hexes per day this week, Monday first, as the app last counted them.
    pub week: Vec<u32>,
    pub chrome: WidgetChrome,
    pub total_ms: u64,
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WidgetData {
    tile_url: String,
    friends: HashMap<String, WidgetPerson>,
    explored: Vec<String>,
    week: Vec<u32>,
    theme: Option<WidgetTheme>,
}

/// The app's colours and map layers (`widget-data.ts`). The palettes and layers are the
/// renderer's and pass through as they are.
#[derive(Default, Clone, serde::Deserialize)]
#[serde(default)]
struct WidgetTheme {
    light: serde_json::Value,
    dark: serde_json::Value,
    layers: serde_json::Value,
    chrome: WidgetChromeData,
}

#[derive(Default, Clone, serde::Deserialize)]
#[serde(default)]
struct WidgetChromeData {
    light: HashMap<String, String>,
    dark: HashMap<String, String>,
}

#[derive(Default, Clone, serde::Deserialize)]
#[serde(default)]
struct WidgetPerson {
    name: String,
    sigil: String,
    color: String,
}

fn read_data(path: &str) -> WidgetData {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| {
            // The first version of this file was the friends alone.
            serde_json::from_slice::<WidgetData>(&bytes)
                .ok()
                .filter(|data| !data.friends.is_empty() || !data.tile_url.is_empty())
                .or_else(|| {
                    serde_json::from_slice(&bytes)
                        .ok()
                        .map(|friends| WidgetData {
                            friends,
                            ..WidgetData::default()
                        })
                })
        })
        .unwrap_or_default()
}

/// Our own last position, from the gate the drain keeps.
fn own_position(state_dir: &Path) -> Option<(f64, f64)> {
    if !state_dir.join("gate").is_dir() {
        return None;
    }
    let gate = crate::gate::GateStore::open(state_dir).ok()?;
    gate.get().last_known_fix.map(|fix| (fix.lat, fix.lon))
}

/// Receive, name and draw, for a process with no node. See the module docs; where a node is
/// running in this process, ask it instead ([`crate::LocationNode::widget_scene`]).
#[uniffi::export(async_runtime = "tokio")]
#[allow(clippy::too_many_arguments)]
pub async fn widget_scene(
    state_root: String,
    identity_seed: Vec<u8>,
    data_path: String,
    cache_dir: String,
    pull: bool,
    budget_ms: u64,
    asks: Vec<WidgetAsk>,
) -> WidgetScene {
    let work = async move {
        let Ok(seed) = <[u8; 32]>::try_from(identity_seed.as_slice()) else {
            return WidgetScene::default();
        };
        let scope = crate::encode_hex(iroh::SecretKey::from_bytes(&seed).public().as_bytes());
        let state_dir = Path::new(&state_root).join(scope);
        let read =
            widget_receive::receive_in(&state_dir, &seed, pull, Duration::from_millis(budget_ms))
                .await;
        let data = read_data(&data_path);
        scene_from(
            read,
            own_position(&state_dir),
            &data,
            Path::new(&cache_dir),
            &asks,
        )
        .await
    };
    match crate::wake_publish::OwnRuntime::new() {
        Ok(runtime) => runtime.run_any(work, |_| WidgetScene::default()).await,
        Err(_) => work.await,
    }
}

/// The same scene from a node that is running, for a widget drawn in the app's own process
/// (Android, where the foreground service keeps the node alive): the node holds the session
/// store, so nothing else in the process may open it, and it already pulls. This receives
/// from the node's replica, reads what its sessions then hold, and dials nobody.
///
/// It receives because nothing else does off screen: a friend's envelope that arrives live sits
/// unopened until the next pull (up to half an hour on a parked phone), and until 2026-12-29 a
/// widget redrawn for that very arrival drew the position before it.
#[uniffi::export(async_runtime = "tokio")]
impl LocationNode {
    pub async fn widget_scene(
        &self,
        data_path: String,
        cache_dir: String,
        asks: Vec<WidgetAsk>,
    ) -> Result<WidgetScene, crate::LocationError> {
        // A local read. What opens is held for the app's next read, as after a pull.
        self.receive_and_hold().await;
        let manager = self.session_manager().await?;
        let read = WidgetRead {
            outcome: "node".to_owned(),
            friends: widget_receive::positions_of(&manager),
            ..WidgetRead::default()
        };
        let data = read_data(&data_path);
        let own = own_position(&self.state_dir);
        Ok(scene_from(read, own, &data, Path::new(&cache_dir), &asks).await)
    }
}

async fn scene_from(
    read: WidgetRead,
    own: Option<(f64, f64)>,
    data: &WidgetData,
    cache_dir: &Path,
    asks: &[WidgetAsk],
) -> WidgetScene {
    let started = Instant::now();
    let span = tracing::info_span!(
        "widget.scene",
        widget.asks = asks.len(),
        widget.friends = read.friends.len(),
        widget.maps = tracing::field::Empty,
        widget.tiles = tracing::field::Empty,
        widget.tile_bytes = tracing::field::Empty,
        widget.bundles_dropped = tracing::field::Empty,
        widget.total_ms = tracing::field::Empty,
    );
    let tiles_until = started + TILES_WAIT;
    let tile_wait = || BUNDLE_WAIT.min(tiles_until.saturating_duration_since(Instant::now()));
    let mut positions = read.friends.clone();
    positions.sort_by_key(|friend| std::cmp::Reverse(friend.sealed_ms));
    let explored = widget_map::explored_cells(&data.explored);
    let mut cache = TileCache::new(cache_dir, &data.tile_url);
    let mut places: HashMap<String, String> = HashMap::new();
    let mut own_place = None;
    let mut maps = Vec::new();

    for (index, ask) in asks.iter().enumerate() {
        let scale = ask.scale.max(1.0);
        // An ask for no picture is still about somewhere: the ground a small widget shows.
        let pictured = ask.width > 0 && ask.height > 0;
        let (width, height) = if pictured {
            (ask.width.clamp(16, 2048), ask.height.clamp(16, 2048))
        } else {
            (
                (UNPICTURED.0 * f64::from(scale)) as u32,
                (UNPICTURED.1 * f64::from(scale)) as u32,
            )
        };
        let aspect = f64::from(width) / f64::from(height);
        // Each frame: where it looks, and who is asked to be in it (`None`: whoever is).
        let mut frames: Vec<(Frame, Option<Vec<usize>>)> = Vec::new();
        // A stop is named for where its friends are, which a list under them moves off centre.
        let mut named: HashMap<usize, (f64, f64)> = HashMap::new();
        match ask.kind.as_str() {
            "ground" => {
                if let Some((lat, lon)) = own {
                    frames.push((
                        Frame::near(lat, lon, GROUND_M, (width, height, scale)),
                        None,
                    ));
                }
            }
            "friend" => {
                let chosen = ask
                    .friend
                    .as_ref()
                    .and_then(|id| positions.iter().position(|f| &f.endpoint == id))
                    .or((!positions.is_empty() && ask.friend.is_none()).then_some(0));
                if let Some(i) = chosen {
                    let (lat, lon) = (positions[i].lat, positions[i].lon);
                    frames.push((
                        Frame::near(lat, lon, FRIEND_M * aspect.max(1.0), (width, height, scale)),
                        Some(vec![i]),
                    ));
                }
            }
            _ => {
                let at: Vec<(f64, f64)> = positions.iter().map(|f| (f.lat, f.lon)).collect();
                for stop in widget_map::stops(&at, aspect)
                    .into_iter()
                    .take(ask.max_stops.max(1) as usize)
                {
                    let rows = (stop.members.len() as u32).min(ask.list_rows);
                    let pad = if ask.list_row == 0 {
                        0
                    } else {
                        ask.list_base + ask.list_row * rows
                    };
                    named.insert(frames.len(), (stop.lat, stop.lon));
                    frames.push((stop.frame(width, height, scale, pad), Some(stop.members)));
                }
            }
        }
        for (at, (frame, members)) in frames.into_iter().enumerate() {
            let (name_lat, name_lon) = named.get(&at).copied().unwrap_or((frame.lat, frame.lon));
            let depth = if pictured {
                Depth::Picture
            } else {
                Depth::Places
            };
            let tiles = frame.tiles(&mut cache, depth, tile_wait()).await;
            // No map is fogged: a widget shows the whole map. The ground still says how much
            // of it we have walked, as a number.
            let walked = (ask.kind == "ground").then(|| frame.walked(&explored));
            let within = |p: [f32; 2]| {
                p[0] >= 0.0 && p[1] >= 0.0 && p[0] <= width as f32 && p[1] <= height as f32
            };
            let mut pins = Vec::new();
            for (i, friend) in positions.iter().enumerate() {
                let p = frame.px_of(friend.lat, friend.lon);
                let asked = members.as_ref().is_none_or(|m| m.contains(&i));
                if asked && within(p) {
                    pins.push(WidgetPin {
                        endpoint: friend.endpoint.clone(),
                        x: p[0],
                        y: p[1],
                    });
                    if !places.contains_key(&friend.endpoint) {
                        if let Some(name) =
                            widget_map::place_name(&tiles.places, friend.lat, friend.lon)
                        {
                            places.insert(friend.endpoint.clone(), name);
                        }
                    }
                }
            }
            let you = own
                .map(|(lat, lon)| frame.px_of(lat, lon))
                .filter(|p| within(*p));
            if ask.kind == "ground" && own_place.is_none() {
                own_place = widget_map::place_name(&tiles.places, frame.lat, frame.lon);
            }
            let theme = data.theme.as_ref();
            let request = serde_json::json!({
                "center": frame.centre(),
                "zoom": frame.zoom(),
                "width": f64::from(width) / f64::from(scale),
                "height": f64::from(height) / f64::from(scale),
                "scale": scale,
                "dark": ask.dark,
                "tiles": tiles.picture.iter().map(|t| [t.z, t.x, t.y]).collect::<Vec<_>>(),
                "palette": theme.map(|theme| if ask.dark { &theme.dark } else { &theme.light }),
                "layers": theme.map(|theme| &theme.layers),
            });
            maps.push(WidgetMap {
                ask: index as u32,
                place: widget_map::place_name(&tiles.places, name_lat, name_lon),
                width: if pictured { width } else { 0 },
                height: if pictured { height } else { 0 },
                request: if pictured {
                    request.to_string()
                } else {
                    String::new()
                },
                tiles: tiles.picture.into_iter().map(|tile| tile.scg1).collect(),
                pins,
                you: you.map(|p| vec![p[0], p[1]]),
                explored_pct: walked
                    .and_then(|walked| (walked.inside_walked * 100).checked_div(walked.inside))
                    .unwrap_or(0),
            });
        }
    }

    // A friend no map asked about still gets a place name, for the widgets that are lists.
    for friend in &positions {
        if places.contains_key(&friend.endpoint) {
            continue;
        }
        let frame = name_frame(friend.lat, friend.lon);
        let tiles = frame.tiles(&mut cache, Depth::Places, tile_wait()).await;
        if let Some(name) = widget_map::place_name(&tiles.places, friend.lat, friend.lon) {
            places.insert(friend.endpoint.clone(), name);
        }
    }
    if let (None, Some((lat, lon))) = (&own_place, own) {
        let tiles = name_frame(lat, lon)
            .tiles(&mut cache, Depth::Places, tile_wait())
            .await;
        own_place = widget_map::place_name(&tiles.places, lat, lon);
    }
    // Whatever these positions did not need says where someone used to be.
    let dropped = cache.keep_only();

    let known: HashSet<&String> = data.friends.keys().collect();
    let friends = positions
        .into_iter()
        // Someone the app has removed is not shown, whatever the sessions still hold.
        .filter(|friend| known.is_empty() || known.contains(&friend.endpoint))
        .map(|position| {
            let person = data
                .friends
                .get(&position.endpoint)
                .cloned()
                .unwrap_or_default();
            WidgetFriend {
                endpoint: position.endpoint.clone(),
                name: person.name,
                sigil: person.sigil,
                color: person.color,
                place: places.get(&position.endpoint).cloned(),
                distance_m: own
                    .map(|own| widget_map::distance_m(own, (position.lat, position.lon))),
                position,
            }
        })
        .collect();
    let total_ms = started.elapsed().as_millis() as u64;
    span.record("widget.maps", maps.len());
    span.record(
        "widget.tiles",
        maps.iter().map(|map| map.tiles.len()).sum::<usize>(),
    );
    span.record(
        "widget.tile_bytes",
        maps.iter()
            .flat_map(|map| map.tiles.iter().map(Vec::len))
            .sum::<usize>(),
    );
    span.record("widget.bundles_dropped", dropped);
    span.record("widget.total_ms", total_ms);
    WidgetScene {
        read,
        friends,
        own_place,
        maps,
        week: data.week.clone(),
        chrome: data
            .theme
            .as_ref()
            .map(|theme| WidgetChrome {
                light: theme.chrome.light.clone(),
                dark: theme.chrome.dark.clone(),
            })
            .unwrap_or_default(),
        total_ms,
    }
}

/// A frame to name a point from: the street-zoom bundle a map of it would use, so that a
/// friend who is listed and mapped is one file.
fn name_frame(lat: f64, lon: f64) -> Frame {
    Frame::near(lat, lon, widget_map::MIN_FRAME_M, (128, 128, 1.0))
}

/// For the developer tool and the tests: a scene from positions given, with no sessions.
#[doc(hidden)]
pub async fn scene_for(
    friends: Vec<FriendPosition>,
    own: Option<(f64, f64)>,
    data_json: &str,
    cache_dir: &Path,
    asks: &[WidgetAsk],
) -> WidgetScene {
    let data = serde_json::from_str(data_json).unwrap_or_default();
    let read = WidgetRead {
        outcome: "read".to_owned(),
        friends,
        ..WidgetRead::default()
    };
    scene_from(read, own, &data, cache_dir, asks).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn friend(endpoint: &str, lat: f64, lon: f64, sealed_ms: u64) -> FriendPosition {
        FriendPosition {
            endpoint: endpoint.to_owned(),
            lat,
            lon,
            accuracy_m: 10.0,
            ts: sealed_ms,
            sealed_ms,
            state: None,
            limits: None,
            received_ms: sealed_ms,
        }
    }

    fn ask(kind: &str, friend: Option<&str>) -> WidgetAsk {
        WidgetAsk {
            kind: kind.to_owned(),
            friend: friend.map(str::to_owned),
            width: 200,
            height: 120,
            scale: 2.0,
            dark: false,
            max_stops: 4,
            list_base: 0,
            list_row: 0,
            list_rows: 0,
        }
    }

    fn cache() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("sc-widget-scene-{}", rand::random::<u64>()))
    }

    const SEATTLE: (f64, f64) = (47.6245, -122.3175);

    #[tokio::test]
    async fn a_friend_far_from_everyone_is_a_stop_of_their_own() {
        let friends = vec![
            friend("near-a", 47.6300, -122.3150, 30),
            friend("near-b", 47.6262, -122.3210, 20),
            friend("kyoto", 35.0116, 135.7681, 10),
        ];
        let scene = scene_for(
            friends,
            Some(SEATTLE),
            "{}",
            &cache(),
            &[ask("stops", None)],
        )
        .await;
        assert_eq!(scene.maps.len(), 2);
        let mut ids: Vec<&str> = scene.maps[0]
            .pins
            .iter()
            .map(|p| p.endpoint.as_str())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, ["near-a", "near-b"]);
        // We are near the first group, so we are drawn on it; nobody is drawn twice.
        assert!(scene.maps[0].you.is_some());
        assert_eq!(scene.maps[1].pins.len(), 1);
        assert_eq!(scene.maps[1].pins[0].endpoint, "kyoto");
        assert!(scene.maps[1].you.is_none());
        for map in &scene.maps {
            assert_eq!((map.width, map.height), (200, 120));
            // With no tile server there is nothing to draw from but the ground.
            assert!(map.tiles.is_empty());
            let request: serde_json::Value = serde_json::from_str(&map.request).unwrap();
            assert_eq!(request["width"], 100.0);
            assert!(request.get("cells").is_none() && request["palette"].is_null());
            for pin in &map.pins {
                assert!((0.0..=200.0).contains(&pin.x) && (0.0..=120.0).contains(&pin.y));
            }
        }
        assert!(scene.friends[2].distance_m.unwrap() > 7_000_000.0);
    }

    #[tokio::test]
    async fn a_list_over_the_bottom_of_a_stop_leaves_its_markers_clear() {
        let friends = vec![
            friend("a", 47.6300, -122.3150, 30),
            friend("b", 47.6262, -122.3210, 20),
        ];
        let listed = WidgetAsk {
            list_base: 10,
            list_row: 20,
            list_rows: 3,
            ..ask("stops", None)
        };
        let scene = scene_for(friends, None, "{}", &cache(), &[listed]).await;
        // Two friends: 50 px covered, so they are centred in the 70 px above it.
        let ys: Vec<f32> = scene.maps[0].pins.iter().map(|pin| pin.y).collect();
        assert!(ys.iter().all(|y| *y > 4.0 && *y < 66.0), "{ys:?}");
        assert!(((ys[0] + ys[1]) / 2.0 - 35.0).abs() < 1.0, "{ys:?}");
    }

    #[tokio::test]
    async fn the_ground_is_ours_and_shows_friends_who_are_on_it() {
        let friends = vec![
            friend("here", 47.6250, -122.3170, 20),
            friend("kyoto", 35.0116, 135.7681, 10),
        ];
        let here = h3o::LatLng::new(SEATTLE.0, SEATTLE.1)
            .unwrap()
            .to_cell(h3o::Resolution::Nine);
        let data = format!(r#"{{"explored":["{here}"],"week":[0,2,0,0,0,0,0]}}"#);
        let scene = scene_for(
            friends,
            Some(SEATTLE),
            &data,
            &cache(),
            &[ask("ground", None)],
        )
        .await;
        let map = &scene.maps[0];
        assert_eq!(map.you.as_deref(), Some(&[100.0, 60.0][..]));
        assert_eq!(map.pins.len(), 1);
        assert_eq!(map.pins[0].endpoint, "here");
        assert!(
            map.explored_pct > 0 && map.explored_pct < 100,
            "{}",
            map.explored_pct
        );
        assert_eq!(scene.week, [0, 2, 0, 0, 0, 0, 0]);
        // No fog: the request names no hex, walked or not.
        let request: serde_json::Value = serde_json::from_str(&map.request).unwrap();
        assert!(request.get("fog").is_none() && request.get("cells").is_none());
        assert!(!map.request.contains(&here.to_string()));
        // The camera is on us, at a zoom the app draws buildings at.
        let centre = widget_map::world_of(SEATTLE.0, SEATTLE.1);
        assert_eq!(request["center"], serde_json::json!(centre));
        assert!(request["zoom"].as_f64().unwrap() >= 14.0);
        // Asked for no picture, the ground still says how much of it we have walked.
        let counted = WidgetAsk {
            width: 0,
            height: 0,
            ..ask("ground", None)
        };
        let scene = scene_for(vec![], Some(SEATTLE), &data, &cache(), &[counted]).await;
        let map = &scene.maps[0];
        assert_eq!((map.width, map.height), (0, 0));
        assert!(map.request.is_empty() && map.tiles.is_empty());
        assert!(map.explored_pct > 0 && map.explored_pct < 100);
        // With no position of our own there is no ground to draw.
        let scene = scene_for(vec![], None, "{}", &cache(), &[ask("ground", None)]).await;
        assert!(scene.maps.is_empty());
    }

    #[tokio::test]
    async fn one_friend_is_the_one_asked_for_or_the_newest() {
        let friends = vec![
            friend("old", 35.0, 135.7, 10),
            friend("new", 47.63, -122.31, 20),
        ];
        let asks = [
            ask("friend", None),
            ask("friend", Some("old")),
            ask("friend", Some("gone")),
        ];
        let scene = scene_for(friends, None, "{}", &cache(), &asks).await;
        assert_eq!(scene.maps.len(), 2);
        assert_eq!(
            (scene.maps[0].ask, scene.maps[0].pins[0].endpoint.as_str()),
            (0, "new")
        );
        assert_eq!(
            (scene.maps[1].ask, scene.maps[1].pins[0].endpoint.as_str()),
            (1, "old")
        );
        // Centred on them.
        assert_eq!(
            (scene.maps[1].pins[0].x, scene.maps[1].pins[0].y),
            (100.0, 60.0)
        );
    }

    #[tokio::test]
    async fn a_removed_friend_is_not_shown_and_names_come_from_the_app() {
        let friends = vec![
            friend("kept", 47.63, -122.31, 20),
            friend("removed", 47.62, -122.32, 10),
        ];
        let data = r##"{"friends":{"kept":{"name":"@moth","sigil":"/\\","color":"#4CFFAB"}}}"##;
        let scene = scene_for(friends.clone(), None, data, &cache(), &[]).await;
        assert_eq!(scene.friends.len(), 1);
        assert_eq!(scene.friends[0].name, "@moth");
        assert_eq!(scene.friends[0].color, "#4CFFAB");
        // The file's first shape, the friends alone, still reads.
        let dir = cache();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("roster.json");
        std::fs::write(&path, r#"{"kept":{"name":"@moth"}}"#).unwrap();
        assert_eq!(
            read_data(path.to_str().unwrap()).friends["kept"].name,
            "@moth"
        );
        assert!(read_data("/nonexistent").friends.is_empty());
    }

    #[tokio::test]
    async fn the_apps_colours_reach_the_renderer_and_the_widget() {
        let data = r##"{"theme":{
            "light":{"bg":[236,240,244]},"dark":{"bg":[9,18,30]},
            "layers":{"structures":true,"transit":false,"highways":true},
            "chrome":{"light":{"panel":"#ffffff"},"dark":{"panel":"#0d1b2a"}}}}"##;
        let friends = vec![friend("a", 47.63, -122.31, 20)];
        let asks = [
            ask("friend", None),
            WidgetAsk {
                dark: true,
                ..ask("friend", None)
            },
        ];
        let scene = scene_for(friends.clone(), None, data, &cache(), &asks).await;
        let request = |i: usize| -> serde_json::Value {
            serde_json::from_str(&scene.maps[i].request).unwrap()
        };
        assert_eq!(
            request(0)["palette"]["bg"],
            serde_json::json!([236, 240, 244])
        );
        assert_eq!(request(1)["palette"]["bg"], serde_json::json!([9, 18, 30]));
        assert_eq!(request(1)["layers"]["structures"], true);
        assert_eq!(scene.chrome.light["panel"], "#ffffff");
        assert_eq!(scene.chrome.dark["panel"], "#0d1b2a");
        // A file from before the app wrote its colours: none are made up here.
        let scene = scene_for(friends, None, "{}", &cache(), &asks).await;
        assert!(scene.chrome.light.is_empty() && scene.chrome.dark.is_empty());
    }
}
