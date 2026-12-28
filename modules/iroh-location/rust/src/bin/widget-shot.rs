//! Draw the widgets' maps to PNG files, with real tiles, without a phone.
//!
//! ```text
//! EXPO_PUBLIC_TILE_URL=… cargo run -p iroh-location --features cli --bin widget-shot -- \
//!   --out /tmp/shots --own 47.6245,-122.3175 \
//!   --friend 47.6300,-122.3150 --friend 47.6262,-122.3210 --friend 35.0116,135.7681
//! ```
//!
//! It runs the function the widgets run (`widget_scene::scene_for`), so the pictures are the
//! ones a phone gets. The tile cache it uses is a directory beside the output.

use std::io::Write;
use std::path::{Path, PathBuf};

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
    #[arg(long, default_value_t = 3.0)]
    scale: f32,
}

fn lat_lon(text: &str) -> Option<(f64, f64)> {
    let (lat, lon) = text.split_once(',')?;
    Some((lat.trim().parse().ok()?, lon.trim().parse().ok()?))
}

fn png(path: &Path, width: u32, height: u32, rgba: &[u8]) -> std::io::Result<()> {
    let mut raw = Vec::with_capacity(rgba.len() + height as usize);
    for row in rgba.chunks((width * 4) as usize) {
        raw.push(0);
        raw.extend_from_slice(row);
    }
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z.write_all(&raw)?;
    let data = z.finish()?;
    let mut out = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    let mut chunk = |kind: &[u8; 4], body: &[u8]| {
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        let mut crc = flate2::Crc::new();
        crc.update(kind);
        crc.update(body);
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out.extend_from_slice(&crc.sum().to_be_bytes());
    };
    let mut header = Vec::new();
    header.extend_from_slice(&width.to_be_bytes());
    header.extend_from_slice(&height.to_be_bytes());
    header.extend_from_slice(&[8, 6, 0, 0, 0]);
    chunk(b"IHDR", &header);
    chunk(b"IDAT", &data);
    chunk(b"IEND", &[]);
    std::fs::write(path, out)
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
        let name = format!("{}-{kind}-{n}.png", map.ask);
        png(&args.out.join(&name), map.width, map.height, &map.rgba)?;
        println!(
            "{name}: {:?}, {} pins, you {:?}, explored {}%, streets {}",
            map.place,
            map.pins.len(),
            map.you,
            map.explored_pct,
            map.streets
        );
    }
    Ok(())
}
