#!/usr/bin/env bash

# Tell the builds storefront about one platform's PR build, so it appears in the
# app list and subscribers get a push. Run it from CI after the upload to the
# app-distribution server, once per platform, for failed builds too.
#
# Vendored from the builds-storefront repo (scripts/register-build.sh); keep the two in step.
#
# Usage: register-storefront-build.sh <ios|android> <success|failed> [install_path]
#   install_path is the /get/<id> path the distribution server answered the
#   upload with; required for a successful build.
# Required env: STOREFRONT_URL, STOREFRONT_TOKEN, APP_SLUG, APP_NAME,
#   PR_NUMBER, PR_TITLE, COMMIT_SHA
# Optional env: APP_REPO (owner/name, lets the storefront archive closed PRs),
#   PR_URL
#
# Public-repo hygiene, matching upload-build.sh: the storefront URL and its host
# are registered as log masks and nothing here prints them or the token.

set -euo pipefail
umask 077

platform="${1:-}"
status="${2:-}"
install_path="${3:-}"

case "$platform" in ios | android) ;; *) echo "Expected platform ios or android." >&2; exit 2 ;; esac
case "$status" in success | failed) ;; *) echo "Expected status success or failed." >&2; exit 2 ;; esac
if [[ "$status" == "success" && -z "$install_path" ]]; then
  echo "A successful build needs its install path." >&2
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
    --arg install_path "$install_path" \
    '{
      app: ({slug: $slug, name: $name} + (if $repo == "" then {} else {repo: $repo} end)),
      pr: ({number: $number, title: $title[0:200]} + (if $url == "" then {} else {url: $url} end)),
      commit: $commit, platform: $platform, status: $status
    } + (if $install_path == "" then {} else {install_path: $install_path} end)'
)"

# The token goes in on stdin so it never appears in argv.
if ! http_status="$(
  printf 'header = "X-Auth-Token: %s"\n' "$STOREFRONT_TOKEN" |
    curl --silent --output /dev/null --write-out '%{http_code}' \
      --config - \
      --header 'Content-Type: application/json' \
      --data-binary "$payload" \
      "$base_url/api/builds" 2>/dev/null
)"; then
  echo "Could not reach the builds storefront." >&2
  exit 1
fi

if [[ "$http_status" != "201" ]]; then
  echo "The builds storefront answered HTTP $http_status for the $platform build." >&2
  exit 1
fi

echo "Registered the $platform build."
