#!/usr/bin/env bash
# Build the widget map renderer's bundle (scripts/build-widget-map.ts) from a native build.
#
#   scripts/build-widget-map.sh --out <file.hbc> [--hermesc <path>]
#
# Xcode and Gradle run their script phases with a bare PATH, so this finds bun the way a
# shell would not need to: BUN_BINARY, then PATH, then where bun and mise install it.
# Runs under the macOS runner's bash 3.2.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

bun_bin="${BUN_BINARY:-}"
if [[ -z "$bun_bin" ]]; then
  bun_bin="$(command -v bun || true)"
fi
if [[ -z "$bun_bin" ]]; then
  for candidate in \
    "${BUN_INSTALL:-$HOME/.bun}/bin/bun" \
    "$HOME/.local/share/mise/shims/bun" \
    "$HOME/.local/bin/bun" \
    /opt/homebrew/bin/bun \
    /usr/local/bin/bun; do
    if [[ -x "$candidate" ]]; then
      bun_bin="$candidate"
      break
    fi
  done
fi
if [[ -z "$bun_bin" ]]; then
  echo "build-widget-map: bun was not found; set BUN_BINARY to its path" >&2
  exit 1
fi

# bun resolves the project's packages from the working directory.
cd "$repo_root"
exec "$bun_bin" scripts/build-widget-map.ts "$@"
