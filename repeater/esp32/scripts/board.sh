#!/usr/bin/env bash
# Build, package or flash the firmware for one board (src/board.rs). Each board differs in its Cargo
# feature, its ESP-IDF settings, its flash layout and, for 16 MB boards, the profile that makes the
# image fit an update slot; this is the one place those are put together, for the release workflow
# (release-repeater-esp32.yml) and for a person with a board on their desk.
#
#   scripts/board.sh build  <board>                    cargo build
#   scripts/board.sh images <board> <out-dir> <version> the update image and the full first-flash
#                                                      image, named as the release names them
#   scripts/board.sh flash  <board> [espflash args...]  build, flash over USB, and open the console
#
# Boards: reterminal-e1002 (the default `cargo build`), t-dongle-s3-plus. Run from anywhere, with
# the ESP toolchain in the environment (`. ~/export-esp.sh`).

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

cmd="${1:-}"
board="${2:-}"

case "$board" in
  reterminal-e1002)
    cargo_args=(--release)
    profile_args=(--release)
    profile_dir=release
    flash_size=32mb
    partitions=partitions.csv
    sdkconfig="sdkconfig.defaults"
    target_dir=target
    ;;
  t-dongle-s3-plus)
    # Size over speed and a quieter ESP-IDF: its update slot is 7.25 MB (README, "Boards").
    profile_args=(--profile small --config 'unstable.build-std-features=["optimize_for_size"]')
    cargo_args=("${profile_args[@]}" --no-default-features --features t-dongle-s3-plus)
    profile_dir=small
    flash_size=16mb
    partitions=boards/t-dongle-s3-plus/partitions.csv
    sdkconfig="sdkconfig.defaults;boards/t-dongle-s3-plus/sdkconfig.defaults"
    # Its own: ESP-IDF's build reads the sdkconfig once per target directory.
    target_dir=target-t-dongle-s3-plus
    ;;
  *)
    echo "usage: $0 build|images|flash reterminal-e1002|t-dongle-s3-plus ..." >&2
    exit 2
    ;;
esac

out_dir="$target_dir/xtensa-esp32s3-espidf/$profile_dir"
elf="$out_dir/streetcryptid-repeater-esp32"

# ESP-IDF's GCC on PATH, for the C in Rust crates (ring; CC_xtensa_esp32s3_espidf in
# .cargo/config.toml). espup no longer installs it with `--std`: esp-idf-sys's build downloads it
# into ~/.espressif, but ring compiles alongside that build, before it exists. So: build esp-idf-sys
# first when it is not there yet, then put it on PATH.
gcc_on_path() {
  local bin
  command -v xtensa-esp32s3-elf-gcc >/dev/null && return 0
  for bin in "$HOME"/.espressif/tools/xtensa-esp-elf/*/xtensa-esp-elf/bin; do
    if [[ -x "$bin/xtensa-esp32s3-elf-gcc" ]]; then
      PATH="$bin:$PATH"
      export PATH
      return 0
    fi
  done
  return 1
}

build() {
  if ! gcc_on_path; then
    CARGO_TARGET_DIR="$target_dir" ESP_IDF_SDKCONFIG_DEFAULTS="$sdkconfig" \
      cargo build --locked "${profile_args[@]}" -p esp-idf-sys
    gcc_on_path || {
      echo "ESP-IDF's xtensa-esp32s3-elf-gcc is not in ~/.espressif after building esp-idf-sys." >&2
      exit 1
    }
  fi
  CARGO_TARGET_DIR="$target_dir" ESP_IDF_SDKCONFIG_DEFAULTS="$sdkconfig" \
    cargo build --locked "${cargo_args[@]}"
}

# The update slot's size, from the partition table: an image larger than it cannot install.
slot_bytes() {
  local size
  size="$(awk -F, '$1 ~ /^ota_0/ { gsub(/ /, "", $5); print $5 }' "$partitions")"
  case "$size" in
    *M) echo $((${size%M} * 1024 * 1024)) ;;
    0x*) echo $((size)) ;;
    *) echo "$size" ;;
  esac
}

case "$cmd" in
  build)
    build
    ;;
  images)
    dest="${3:?out-dir}"
    version="${4:?version}"
    mkdir -p "$dest"
    build
    image="$dest/streetcryptid-repeater-esp32-${board}-${version}.bin"
    espflash save-image --chip esp32s3 --flash-size "$flash_size" "$elf" "$image"
    size="$(wc -c < "$image" | tr -d ' ')"
    slot="$(slot_bytes)"
    echo "$board: update image ${size} bytes, slot ${slot}"
    if (( size > slot )); then
      echo "The $board image (${size} bytes) does not fit its update slot (${slot})." >&2
      exit 1
    fi
    # A first flash over USB: this build's bootloader (rollback), the table and the app.
    espflash save-image --chip esp32s3 --flash-size "$flash_size" --merge \
      --bootloader "$out_dir/bootloader.bin" --partition-table "$partitions" \
      "$elf" "$dest/streetcryptid-repeater-esp32-${board}-${version}-full.bin"
    ;;
  flash)
    build
    shift 2
    # otadata erased, so the image flashed into ota_0 is the one that boots (README, "Updates").
    espflash flash --baud 921600 --monitor --chip esp32s3 --flash-size "$flash_size" \
      --partition-table "$partitions" --bootloader "$out_dir/bootloader.bin" \
      --erase-parts otadata "$@" "$elf"
    ;;
  *)
    echo "usage: $0 build|images|flash <board> ..." >&2
    exit 2
    ;;
esac
