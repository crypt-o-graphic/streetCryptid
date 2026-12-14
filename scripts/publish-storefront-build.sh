#!/usr/bin/env bash

# Publish one platform's PR build to the builds storefront: it stores the file,
# lists the build, and tells subscribers. Run it from CI once per platform, for
# failed builds too (with no file).
#
# Usage: publish-build.sh <ios|android> <success|failed> [file]
#   file is the .ipa or .apk; required for a successful build.
# Required env: STOREFRONT_URL, STOREFRONT_TOKEN, APP_SLUG, APP_NAME,
#   PR_NUMBER, PR_TITLE, COMMIT_SHA
# Optional env: APP_REPO (owner/name, lets the storefront archive closed PRs),
#   PR_URL
#
# Public-repo hygiene: the storefront URL and its host are registered as log
# masks and nothing here prints them or the token.

set -euo pipefail
umask 077

platform="${1:-}"
status="${2:-}"
file="${3:-}"

case "$platform" in ios | android) ;; *) echo "Expected platform ios or android." >&2; exit 2 ;; esac
case "$status" in success | failed) ;; *) echo "Expected status success or failed." >&2; exit 2 ;; esac
if [[ "$status" == "success" && ! -f "$file" ]]; then
  echo "A successful build needs its .ipa or .apk file." >&2
  exit 2
fi

for var in STOREFRONT_URL STOREFRONT_TOKEN APP_SLUG APP_NAME PR_NUMBER PR_TITLE COMMIT_SHA; do
  if [[ -z "${!var:-}" ]]; then
    echo "Missing $var." >&2
    exit 1
  fi
done

base_url="${STOREFRONT_URL%/}"
host="${base_url#*://}"
host="${host%%/*}"
if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
  echo "::add-mask::$base_url"
  echo "::add-mask::$host"
fi

payload="$(
  jq --null-input --compact-output \
    --arg slug "$APP_SLUG" --arg name "$APP_NAME" --arg repo "${APP_REPO:-}" \
    --argjson number "$PR_NUMBER" --arg title "$PR_TITLE" --arg url "${PR_URL:-}" \
    --arg commit "$COMMIT_SHA" --arg platform "$platform" --arg status "$status" \
    '{
      app: ({slug: $slug, name: $name} + (if $repo == "" then {} else {repo: $repo} end)),
      pr: ({number: $number, title: $title[0:200]} + (if $url == "" then {} else {url: $url} end)),
      commit: $commit, platform: $platform, status: $status
    }'
)"

# The token goes in on stdin so it never appears in argv.
send() {
  printf 'header = "X-Auth-Token: %s"\n' "$STOREFRONT_TOKEN" |
    curl --silent --output /dev/null --write-out '%{http_code}' --config - "$@" 2>/dev/null
}

if [[ "$status" == "success" ]]; then
  meta="$(mktemp)"
  trap 'rm -f "$meta"' EXIT
  printf '%s' "$payload" > "$meta"
  # meta goes first: the server checks it before it reads the file.
  http_status="$(send --form "meta=<$meta;type=application/json" --form "file=@\"$file\";type=application/octet-stream" "$base_url/api/builds/upload")" || http_status=""
else
  http_status="$(send --header 'Content-Type: application/json' --data-binary "$payload" "$base_url/api/builds")" || http_status=""
fi

if [[ -z "$http_status" ]]; then
  echo "Could not reach the builds storefront." >&2
  exit 1
fi

if [[ "$http_status" != "201" ]]; then
  echo "The builds storefront answered HTTP $http_status for the $platform build." >&2
  exit 1
fi

echo "Published the $platform build."
