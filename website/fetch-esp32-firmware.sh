#!/usr/bin/env bash

# Fetch the newest ESP32 firmware release, for each board the browser flasher at /repeater/esp32
# offers, into site/repeater/esp32/firmware/<board>/. GitHub's release downloads send no CORS
# headers, so the browser cannot read them from another origin: the images are served from this
# one instead.
#
# Run before the image build (release-website.yml; `just website::firmware` locally). A board with
# no release yet gets no directory, and the page says so for that board. A release is found the way
# boards find it: `esp32-latest`'s manifest-<board>.json names the version, and that version's
# release has the image and SHA256SUMS, which the download is checked against.
#
# Writes, per board:
#   streetcryptid-repeater-esp32-<board>-<version>-full.bin
#       bootloader, partition table and app, at 0x0
#   otadata-blank.bin
#       8 KiB of 0xFF at the board's otadata, so the image just written is the one that boots
#   manifest.json
#       ESP Web Tools' manifest for both

set -euo pipefail

repo="${GITHUB_REPOSITORY:-crypt-o-graphic/streetCryptid}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/site/repeater/esp32/firmware"
base="https://github.com/${repo}/releases/download"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The boards the flasher offers (repeater/esp32/src/board.rs), and where each one's partition table
# puts otadata (test/site.test.ts checks these against the tables).
boards=(
  "reterminal-e1002 29425664"  # 0x1c10000, repeater/esp32/partitions.csv
  "t-dongle-s3-plus 53248"     # 0xd000, repeater/esp32/boards/t-dongle-s3-plus/partitions.csv
)

rm -rf "$out"

fetch() {
  local board="$1" otadata="$2"
  local status version image dest
  status="$(curl -sS -L -o "$work/latest.json" -w '%{http_code}' \
    "$base/esp32-latest/manifest-${board}.json")"
  if [[ "$status" == "404" ]]; then
    echo "No ESP32 release for $board yet; the flasher page will say so."
    return 0
  fi
  if [[ "$status" != "200" ]]; then
    echo "Fetching the $board manifest failed: HTTP $status" >&2
    return 1
  fi
  version="$(jq -r .version "$work/latest.json")"
  if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "The $board manifest names no usable version: $version" >&2
    return 1
  fi
  image="streetcryptid-repeater-esp32-${board}-${version}-full.bin"
  curl -fsSL -o "$work/SHA256SUMS" "$base/esp32-v${version}/SHA256SUMS"
  curl -fsSL -o "$work/$image" "$base/esp32-v${version}/$image"
  (cd "$work" && grep " ${image}\$" SHA256SUMS | sha256sum --check --strict --quiet)

  dest="$out/$board"
  mkdir -p "$dest"
  mv "$work/$image" "$dest/$image"
  head -c 8192 /dev/zero | tr '\0' '\377' > "$dest/otadata-blank.bin"
  jq -n --arg version "$version" --arg image "$image" --argjson otadata "$otadata" '{
    name: "streetCryptid repeater",
    version: $version,
    new_install_prompt_erase: true,
    builds: [{
      chipFamily: "ESP32-S3",
      parts: [
        { path: $image, offset: 0 },
        { path: "otadata-blank.bin", offset: $otadata }
      ]
    }]
  }' > "$dest/manifest.json"
  echo "Fetched ESP32 firmware $version for $board."
}

for entry in "${boards[@]}"; do
  read -r board otadata <<<"$entry"
  fetch "$board" "$otadata"
done
