#!/usr/bin/env bash
# Run from the pinned callback checkout. The daemon fetched the linked repository's branches and tags.
set -euo pipefail
# Apple's Bash 3.2 can continue after a failed [[ ... ]] under errexit.
if (( BASH_VERSINFO[0] < 5 )); then
  echo "Mac CI needs Bash 5 or newer on the daemon PATH." >&2
  exit 1
fi
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
head_sha=$1
[[ "$head_sha" =~ ^[0-9a-f]{40}$ ]]
test -n "$(git for-each-ref --count=1 --contains "$head_sha" refs/heads/ refs/tags/)"

# A separate local clone keeps the deployed recipe intact. The daemon also removes this folder on cancellation.
dir=$(mktemp -d .ci-XXXXXXXX)
trap 'rm -rf "$dir"' EXIT
git init --quiet "$dir"
git -C "$dir" fetch --quiet --depth=1 --no-tags "$PWD" "$head_sha"
git -C "$dir" checkout --quiet --detach "$head_sha"
test "$(git -C "$dir" rev-parse HEAD)" = "$head_sha"
(cd "$dir" && KITSHN_SHA="$head_sha" bash scripts/ci-check.sh)
