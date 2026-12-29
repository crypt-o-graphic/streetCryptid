#!/usr/bin/env bash
# Draw the widgets' maps to PNG on a Mac, with real tiles and without a phone.
#
#   scripts/widget-shot.sh --out /tmp/shots --own 47.6245,-122.3175 --friend 47.63,-122.315
#
# Three steps, none of which draws anything of its own:
#   1. the core's `widget-shot` binary runs what a widget runs (`widget_scene::scene_for`)
#      and writes each map's request and tiles into --out;
#   2. the map bundle is built as the iOS and Android builds build it
#      (scripts/build-widget-map.sh);
#   3. a small host (scripts/widget-shot/host.cpp) runs the widgets' own renderer
#      (modules/iroh-location/cpp/widget-map) over each request and writes <name>.png.
#
# The host links React Native Skia's macOS libraries and the Hermes that CocoaPods
# unpacks, so it needs a Mac, Xcode's command line tools, `bun install` and one
# `pod install` (any iOS prebuild). Reads EXPO_PUBLIC_TILE_URL from .env.local.
# Runs under the macOS runner's bash 3.2.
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
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "widget-shot: the host that draws the pictures builds on macOS only" >&2
  exit 1
fi

skia="$repo/node_modules/@shopify/react-native-skia"
hermes="$repo/ios/Pods/hermes-engine/destroot"
if [[ ! -d "$hermes/Library/Frameworks/macosx" ]]; then
  echo "widget-shot: no Hermes at ios/Pods/hermes-engine; run an iOS prebuild and pod install first" >&2
  exit 1
fi

build="$repo/target/widget-shot"
mkdir -p "$build"
src="$repo/modules/iroh-location/cpp/widget-map"
host="$build/host"
stale=0
for input in "$src/WidgetMapRenderer.cpp" "$src/WidgetMapRenderer.h" "$repo/scripts/widget-shot/host.cpp" "$repo/scripts/widget-shot.sh"; do
  if [[ ! -x "$host" || "$input" -nt "$host" ]]; then stale=1; fi
done
if [[ "$stale" == 1 ]]; then
  lib() { echo "$skia/libs/macos/$1.xcframework/macos-arm64_x86_64/$1.a"; }
  xcrun clang++ -mmacosx-version-min=12.0 -std=c++20 -Os -Wno-everything \
    -DSK_METAL=1 -DSK_GANESH=1 -DSK_IMAGE_READ_PIXELS_DISABLE_LEGACY_API=1 \
    -DSK_DISABLE_LEGACY_SHAPER_FACTORY=1 -DNDEBUG \
    -I"$src" -I"$skia/cpp" -I"$skia/cpp/skia" -I"$skia/cpp/api" -I"$skia/cpp/jsi" \
    -I"$skia/cpp/rnskia" -I"$skia/cpp/utils" -I"$skia/cpp/api/third_party" \
    -I"$hermes/include" -I"$repo/node_modules/react-native/ReactCommon/callinvoker" \
    -I"$repo/ios/Pods/Headers/Public/React-cxxstableapi" \
    "$src/WidgetMapRenderer.cpp" "$repo/scripts/widget-shot/host.cpp" -o "$host" \
    -F"$hermes/Library/Frameworks/macosx" -framework hermesvm \
    -Wl,-rpath,"$hermes/Library/Frameworks/macosx" -Wl,-dead_strip \
    "$(lib libskia)" "$(lib libsvg)" \
    -framework Foundation -framework CoreFoundation -framework CoreGraphics \
    -framework CoreText -framework Metal -framework MetalKit -framework QuartzCore \
    -framework CoreVideo -framework CoreMedia -framework AVFoundation -framework ImageIO \
    -framework CoreServices -framework AppKit -framework IOSurface -framework Accelerate -lz
fi

bash "$repo/scripts/build-widget-map.sh" --out "$build/widget-map.hbc"
cargo run -q -p iroh-location --features cli --bin widget-shot -- "$@"

for request in "$out"/*.json; do
  [[ -e "$request" ]] || continue
  name="${request%.json}"
  tiles=()
  t=0
  while [[ -e "$name.$t.scg1" ]]; do
    tiles+=("$name.$t.scg1")
    t=$((t + 1))
  done
  # bash 3.2 treats an empty array as unset under `set -u`.
  "$host" "$build/widget-map.hbc" "$name.png" "$request" ${tiles[@]+"${tiles[@]}"}
  echo "$name.png"
done
