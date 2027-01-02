#!/usr/bin/env bash
# Draw the widgets' maps to PNG on a Mac, with real tiles and without a phone.
#
#   scripts/widget-shot.sh --out /tmp/shots --own 47.6245,-122.3175 --friend 47.63,-122.315
#
# Two steps, neither of which draws anything of its own:
#   1. the core's `widget-shot` binary runs what a widget runs (`widget_scene::scene_for`)
#      and writes each map's request and tiles into --out;
#   2. `map-render-shot --widget` draws each with the renderer the widgets and the app use
#      (modules/iroh-location/map-render) and writes <name>.png.
#
# Reads EXPO_PUBLIC_TILE_URL from .env.local. Runs under the macOS runner's bash 3.2.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

out=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--out" ]]; then out="$arg"; fi
  prev="$arg"
done
if [[ -z "$out" ]]; then
  echo "usage: scripts/widget-shot.sh --out <dir> [--own lat,lon] [--friend lat,lon ...]" >&2
  exit 2
fi

cargo run -q -p iroh-location --features cli --bin widget-shot -- "$@"
cargo build -q --release -p sc-map-render --features cli --bin map-render-shot

for request in "$out"/*.json; do
  [[ -e "$request" ]] || continue
  name="${request%.json}"
  "$repo/target/release/map-render-shot" "$request" --widget --out "$name.png" > /dev/null
  echo "$name.png"
done
