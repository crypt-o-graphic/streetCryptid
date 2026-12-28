#!/usr/bin/env bash

# Print the base a push to main should choose its CI lanes against: the newest commit whose own CI
# run on main PASSED, provided it is an ancestor of HEAD. Prints nothing when there is no such
# commit, which scripts/ci-changes.sh answers by running every lane.
#
# Why not `github.event.before`: ci.yml cancels a superseded run, so when two pull requests merge
# a minute apart the first push's run is cancelled and the second diffs only against the first.
# On 2026-12-01 #241 (app telemetry) and #242 (repeater image) merged 20 s apart; the app's run
# was cancelled and the next one chose its lanes from #242's diff alone. That time the diff happened
# to touch the native crate, so the app lane ran anyway. A repeater-only second merge would have
# skipped it, `Required` would have passed, and release.yml would have shipped the first merge's
# app changes on that green run without a single app check. A failed run has the same hole: the
# next push's diff does not include what broke. Diffing from the last green commit keeps every
# untested commit in range until some run passes with it.
#
# Usage:
#   scripts/ci-last-green.sh <owner/repo> [<workflow.yml>]
#                                               ask the GitHub API (needs GH_TOKEN, actions: read);
#                                               ci.yml unless another workflow is named
#   scripts/ci-last-green.sh --candidates       read candidate SHAs, newest first, from stdin (tests)

set -euo pipefail

candidates() {
  # Newest first. `head_sha` of a push run is the commit main pointed at when it was pushed.
  gh api \
    "repos/$1/actions/workflows/$2/runs?branch=main&event=push&status=success&per_page=30" \
    --jq '.workflow_runs[].head_sha'
}

pick() {
  local sha
  while IFS= read -r sha; do
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || continue
    # Not in the local history (a force push), or not behind HEAD: not a base for this push.
    git cat-file -e "${sha}^{commit}" 2> /dev/null || continue
    git merge-base --is-ancestor "$sha" HEAD 2> /dev/null || continue
    printf '%s\n' "$sha"
    return 0
  done
  return 0
}

case "${1:-}" in
  --candidates)
    pick
    ;;
  */*)
    # An API failure picks nothing, and nothing means every lane: not knowing what changed must
    # never skip a check.
    if list="$(candidates "$1" "${2:-ci.yml}" 2> /dev/null)"; then
      pick <<< "$list"
    else
      echo "Could not list ${2:-ci.yml} runs on main; running every lane." >&2
    fi
    ;;
  *)
    echo "Usage: ci-last-green.sh <owner/repo> [<workflow.yml>] | --candidates" >&2
    exit 2
    ;;
esac
