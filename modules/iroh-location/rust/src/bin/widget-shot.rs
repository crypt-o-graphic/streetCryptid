//! Write what the widgets' maps are drawn from, with real tiles, without a phone.
//!
//! ```text
//! EXPO_PUBLIC_TILE_URL=… cargo run -p iroh-location --features cli --bin widget-shot -- \
//!   --out /tmp/shots --own 47.6245,-122.3175 \
//!   --friend 47.6300,-122.3150 --friend 47.6262,-122.3210 --friend 35.0116,135.7681
//! ```
//!
//! It runs the function the widgets run (`widget_scene::scene_for`), so what it writes is
//! what a phone hands its renderer: for each map a `<n>-<kind>-<i>.json` request and the
//! SCG1 tiles beside it (`<n>-<kind>-<i>.<t>.scg1`). It draws nothing: `just widget-shot`
//! (`scripts/widget-shot.sh`) runs it and then the map renderer over each request
//! (`map-render-shot --widget`), which writes the PNG. The tile cache it uses is a directory beside the output.

use std::path::PathBuf;

use clap::Parser;
use iroh_location::widget_receive::FriendPosition;
use iroh_location::widget_scene::{scene_for, WidgetAsk};

#[derive(Parser)]
struct Args {
    #[arg(long)]
    out: PathBuf,
    /// `lat,lon` of this phone.
    #[arg(long)]
    own: Option<String>,
    /// `lat,lon` of a friend; repeat for more.
    #[arg(long)]
    friend: Vec<String>,
    /// Hexes walked, as H3 indexes; repeat for more. With none, the hexes around `--own`.
    #[arg(long)]
    explored: Vec<String>,
    #[arg(long, default_value_t = 2.0)]
    scale: f32,
}

fn lat_lon(text: &str) -> Option<(f64, f64)> {
    let (lat, lon) = text.split_once(',')?;
    Some((lat.trim().parse().ok()?, lon.trim().parse().ok()?))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let _ = dotenvy::from_filename(".env.local");
    let args = Args::parse();
    std::fs::create_dir_all(&args.out)?;
    let own = args.own.as_deref().and_then(lat_lon);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    let friends: Vec<FriendPosition> = args
        .friend
        .iter()
        .filter_map(|text| lat_lon(text))
        .enumerate()
        .map(|(i, (lat, lon))| FriendPosition {
            endpoint: format!("friend{i}"),
            lat,
            lon,
            accuracy_m: 10.0,
            ts: now - i as u64 * 60_000,
            sealed_ms: now - i as u64 * 60_000,
            state: None,
            limits: None,
            received_ms: now,
        })
        .collect();
    let mut explored = args.explored.clone();
    if let (true, Some((lat, lon))) = (explored.is_empty(), own) {
        let here = h3o::LatLng::new(lat, lon)?.to_cell(h3o::Resolution::Nine);
        explored = here
            .grid_disk::<Vec<_>>(1)
            .iter()
            .map(ToString::to_string)
            .collect();
    }
    let data = serde_json::json!({
        "tileUrl": std::env::var("EXPO_PUBLIC_TILE_URL").unwrap_or_default(),
        "explored": explored,
    })
    .to_string();
    let s = args.scale;
    let ask = |kind: &str, w: f32, h: f32, dark: bool| WidgetAsk {
        kind: kind.to_owned(),
        friend: None,
        width: (w * s) as u32,
        height: (h * s) as u32,
        scale: s,
        dark,
        max_stops: 4,
        list_base: 0,
        list_row: 0,
        list_rows: 0,
    };
    let asks = [
        ask("ground", 158.0, 106.0, false),
        ask("ground", 158.0, 106.0, true),
        ask("friend", 158.0, 102.0, true),
        ask("stops", 338.0, 158.0, false),
        ask("stops", 338.0, 248.0, true),
    ];
    let scene = scene_for(friends, own, &data, &args.out.join("tiles"), &asks).await;
    println!("own place: {:?}; {} ms", scene.own_place, scene.total_ms);
    for friend in &scene.friends {
        println!(
            "{}: {:?}, {:.0?} m away",
            friend.endpoint, friend.place, friend.distance_m
        );
    }
    let mut seen = std::collections::HashMap::new();
    for map in &scene.maps {
        let n = seen.entry(map.ask).and_modify(|n| *n += 1).or_insert(0);
        let kind = &asks[map.ask as usize].kind;
        let name = format!("{}-{kind}-{n}", map.ask);
        std::fs::write(args.out.join(format!("{name}.json")), &map.request)?;
        for (t, tile) in map.tiles.iter().enumerate() {
            std::fs::write(args.out.join(format!("{name}.{t}.scg1")), tile)?;
        }
        println!(
            "{name}: {:?}, {}x{}, {} pins, you {:?}, explored {}%, {} tiles ({} bytes), request {} bytes",
            map.place,
            map.width,
            map.height,
            map.pins.len(),
            map.you,
            map.explored_pct,
            map.tiles.len(),
            map.tiles.iter().map(Vec::len).sum::<usize>(),
            map.request.len(),
        );
    }
    Ok(())
}
