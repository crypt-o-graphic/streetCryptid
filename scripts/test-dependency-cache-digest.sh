#!/usr/bin/env bash

# Offline proof that a release does not change the key of the CocoaPods and Gradle download caches,
# and that everything else in package.json and app.json still does (dependency-cache-digest.mjs).
#
# The bump is made by the real scripts/apply-version.sh, so a version field added to either file, or
# to what a release rewrites, fails here instead of quietly saving 1 GB per release again.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_root="$(mktemp -d "${TMPDIR:-/tmp}/streetcryptid-dependency-digest.XXXXXX")"
trap 'rm -rf -- "$test_root"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

mkdir "$test_root/scripts"
cp "$repo_root/scripts/dependency-cache-digest.mjs" "$repo_root/scripts/apply-version.sh" \
  "$test_root/scripts/"

reset_tree() { cp "$repo_root/package.json" "$repo_root/app.json" "$test_root/"; }
digest() { node "$test_root/scripts/dependency-cache-digest.mjs"; }

reset_tree
before="$(digest)"
[[ "$before" =~ ^[0-9a-f]{64}$ ]] || fail "the digest is not a sha256: $before"

bash "$test_root/scripts/apply-version.sh" 987.65.43 > /dev/null
cmp -s "$repo_root/package.json" "$test_root/package.json" && fail "the bump left package.json alone"
cmp -s "$repo_root/app.json" "$test_root/app.json" && fail "the bump left app.json alone"
[[ "$(digest)" == "$before" ]] || fail "a release changed the dependency cache key"

# edit <label> <file> <jq filter>: a change that must move the key.
edit() {
  reset_tree
  jq "$3" "$repo_root/$2" > "$test_root/$2"
  [[ "$(digest)" != "$before" ]] || fail "$1 did not change the dependency cache key"
}

edit 'a new dependency' package.json '.dependencies["left-pad"] = "1.3.0"'
edit 'a dependency version' package.json '.dependencies["react-native"] = "0.0.1"'
edit 'a patched dependency' package.json '.patchedDependencies["x@1.0.0"] = "patches/x.patch"'
edit 'a config plugin' app.json '.expo.plugins += ["expo-new-plugin"]'
edit 'a native build setting' app.json '.expo.android.package = "example.changed"'

# The digest only helps if it is what the keys use: either file hashed whole puts the version back.
action="$repo_root/.github/actions/eas-local-build-setup/action.yml"
for cache in cocoapods gradle; do
  key="$(grep -E "^ +key: eas-local-$cache-\\$\{\{ runner\.os \}\}" "$action")" ||
    fail "no eas-local-$cache key in the setup action"
  [[ "$key" == *'steps.native-dependencies.outputs.digest'* ]] ||
    fail "the $cache key does not use the version-free digest"
  [[ "$key" != *package.json* && "$key" != *"'app.json'"* ]] ||
    fail "the $cache key hashes a file that carries the version"
done

echo "A release kept the dependency cache key; dependencies, patches, plugins and native settings each changed it."
