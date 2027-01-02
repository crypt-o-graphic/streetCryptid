#!/usr/bin/env bash

# Tell the builds storefront which PR (or branch), commit and platform a build belongs to, so
# it is listed there and subscribers are told. The storefront is the server the
# build was uploaded to (scripts/upload-build.sh); an upload alone belongs to nothing.
#
# Usage: register-storefront-build.sh <ios|android> <success|failure> [install_path]
#   install_path is the /get/<id> path upload-build.sh handed forward; required
#   for a successful build. A failed build has none.
# Required env: DISTRIBUTOR_BASE_URL, DISTRIBUTOR_TOKEN, APP_SLUG, APP_NAME,
#   COMMIT_SHA, and either BRANCH (a build of main, listed in that branch's lane)
#   or PR_NUMBER and PR_TITLE
# Optional env: APP_REPO (owner/name, lets the storefront archive closed PRs),
#   BRANCH_URL, PR_URL
#
# Public-repo hygiene: the server's URL and host are registered as log masks and
# nothing here prints them, the install path or the token.

set -euo pipefail
umask 077

platform="${1:-}"
result="${2:-}"
install_path="${3:-}"

case "$platform" in ios | android) ;; *) echo "Expected platform ios or android." >&2; exit 2 ;; esac
case "$result" in
  success) status=success ;;
  failure) status=failed ;;
  *) echo "Expected result success or failure." >&2; exit 2 ;;
esac
if [[ "$status" == "success" && ! "$install_path" =~ ^/get/[A-Za-z0-9_-]{1,128}$ ]]; then
  echo "A successful build needs the install path its upload returned." >&2
  exit 2
fi

required=(DISTRIBUTOR_BASE_URL DISTRIBUTOR_TOKEN APP_SLUG APP_NAME COMMIT_SHA)
if [[ -z "${BRANCH:-}" ]]; then
  required+=(PR_NUMBER PR_TITLE)
fi
for var in "${required[@]}"; do
  if [[ -z "${!var:-}" ]]; then
    echo "Missing $var." >&2
    exit 1
  fi
done

base_url="${DISTRIBUTOR_BASE_URL%/}"
host="${base_url#*://}"
host="${host%%/*}"
if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
  echo "::add-mask::$base_url"
  echo "::add-mask::$host"
fi

# The storefront takes a branch or a pull request, never both.
if [[ -n "${BRANCH:-}" ]]; then
  lane="$(
    jq --null-input --compact-output --arg branch "$BRANCH" --arg url "${BRANCH_URL:-}" \
      '{branch: $branch} + (if $url == "" then {} else {branch_url: $url} end)'
  )"
else
  lane="$(
    jq --null-input --compact-output \
      --argjson number "$PR_NUMBER" --arg title "$PR_TITLE" --arg url "${PR_URL:-}" \
      '{pr: ({number: $number, title: $title[0:200]} + (if $url == "" then {} else {url: $url} end))}'
  )"
fi

payload="$(
  jq --null-input --compact-output \
    --arg slug "$APP_SLUG" --arg name "$APP_NAME" --arg repo "${APP_REPO:-}" \
    --argjson lane "$lane" \
    --arg commit "$COMMIT_SHA" --arg platform "$platform" --arg status "$status" \
    --arg path "$install_path" \
    '{
      app: ({slug: $slug, name: $name} + (if $repo == "" then {} else {repo: $repo} end)),
      commit: $commit, platform: $platform, status: $status
    } + $lane + (if $path == "" then {} else {install_path: $path} end)'
)"

# The token goes in on stdin so it never appears in argv.
http_status="$(
  printf 'header = "X-Auth-Token: %s"\n' "$DISTRIBUTOR_TOKEN" |
    curl --silent --output /dev/null --write-out '%{http_code}' --max-time 60 --config - \
      --header 'Content-Type: application/json' --data-binary "$payload" \
      "$base_url/api/builds" 2>/dev/null
)" || http_status=""

if [[ -z "$http_status" ]]; then
  echo "Could not reach the builds storefront." >&2
  exit 1
fi

# The storefront attaches an upload to a build once and then answers 404 for it. "Re-run failed
# jobs" registers the platform that already succeeded again, so on a later attempt that is the
# listing already being there. On a first attempt it is a real failure.
if [[ "$http_status" == "404" && "$status" == "success" && "${GITHUB_RUN_ATTEMPT:-1}" -gt 1 ]]; then
  echo "The $platform build was already listed by an earlier attempt."
  exit 0
fi

if [[ "$http_status" != "201" ]]; then
  echo "The builds storefront answered HTTP $http_status for the $platform build." >&2
  exit 1
fi

echo "Listed the $platform build."
