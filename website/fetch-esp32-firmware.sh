#!/usr/bin/env bash

# Fetch the newest ESP32 firmware release into site/repeater/esp32/firmware/, for the browser
# flasher at /repeater/esp32. GitHub's release downloads send no CORS headers, so the browser
# cannot read them from another origin: the image is served from this one instead.
#
# Run before the image build (release-website.yml; `just website::firmware` locally). With no
# release yet it writes nothing, and the page says so. A release is found the way boards find it:
# `esp32-latest`'s manifest-<board>.json names the version, and that version's release has the
# image and SHA256SUMS, which the download is checked against.
#
# Writes:
#   streetcryptid-repeater-esp32-<board>-<version>-full.bin
#       bootloader, partition table and app, at 0x0
#   otadata-blank.bin
#       8 KiB of 0xFF for otadata (0x1c10000), so the image just written is the one that boots
#   manifest.json
#       ESP Web Tools' manifest for both

set -euo pipefail

repo="${GITHUB_REPOSITORY:-crypt-o-graphic/streetCryptid}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/site/repeater/esp32/firmware"
base="https://github.com/${repo}/releases/download"
# The one board the flasher offers so far (src/update.rs `BOARD`).
board="reterminal-e1002"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

rm -rf "$out"

status="$(curl -sS -L -o "$work/latest.json" -w '%{http_code}' "$base/esp32-latest/manifest-${board}.json")"
if [[ "$status" == "404" ]]; then
  echo "No ESP32 release yet; the flasher page will say so."
  exit 0
fi
if [[ "$status" != "200" ]]; then
  echo "Fetching the ESP32 manifest failed: HTTP $status" >&2
  exit 1
fi

version="$(jq -r .version "$work/latest.json")"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "The ESP32 manifest names no usable version: $version" >&2
  exit 1
fi
image="streetcryptid-repeater-esp32-${board}-${version}-full.bin"
curl -fsSL -o "$work/SHA256SUMS" "$base/esp32-v${version}/SHA256SUMS"
curl -fsSL -o "$work/$image" "$base/esp32-v${version}/$image"
(cd "$work" && grep " ${image}\$" SHA256SUMS | sha256sum --check --strict --quiet)

mkdir -p "$out"
mv "$work/$image" "$out/$image"
head -c 8192 /dev/zero | tr '\0' '\377' > "$out/otadata-blank.bin"
jq -n --arg version "$version" --arg image "$image" '{
  name: "streetCryptid repeater",
  version: $version,
  new_install_prompt_erase: true,
  builds: [{
    chipFamily: "ESP32-S3",
    parts: [
      { path: $image, offset: 0 },
      { path: "otadata-blank.bin", offset: 29425664 }
    ]
  }]
}' > "$out/manifest.json"
echo "Fetched ESP32 firmware $version for the flasher."
