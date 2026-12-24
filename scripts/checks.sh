#!/bin/bash
# Runs scripts/checks.ts on a Mac of the owner, for `kitshn / checks` (docs/v3/WORKFLOW.md). It brings its own Node,
# pnpm, Bun and Chromium, because the service of kitshn has another PATH. Bash 3.2 of macOS runs this.
#
# The real kitshn runs on the same Mac. So the checks get an empty home, and macOS keeps them out of the real one. That
# stops a test that goes wrong, and not a person: whoever can push a branch here can also change this script.
set -euo pipefail
home="$(cd "$HOME" && pwd -P)"
cache="$home/Library/Caches/kitshn-checks"

# People and agents work on this Mac, so it checks one commit at a time. Exit 75 gives the commit to the next Mac, and to
# GitHub after the last one. `lockf` exits with it too. kitshn shows what the file $KITSHN_WHY says.
why="${KITSHN_WHY:-/dev/null}"
if [ "${1:-}" != --locked ]; then
  echo "This Mac checks another commit." >"$why"
  exec lockf -k -t 10 "$cache.lock" "$0" --locked "$@"
fi
shift
: >"$why"
not_here() {
  echo "$1"
  echo "$1" >"$why"
  exit 75
}
remove() {
  chmod -R u+w "$1" || true
  rm -rf "$1" || true
}
cd "$(dirname "$0")/.."
checkout="$(pwd -P)"
processors="$(sysctl -n hw.logicalcpu)"
# The last build leaves a high load for up to a minute, also one that a newer push stopped.
for wait in 5 5 5 5 5 5 5 5 5 5 5 5 0; do
  load="$(LC_ALL=C sysctl -n vm.loadavg | awk '{ print int($2) }')"
  if [ "$load" -lt "$processors" ]; then break; fi
  sleep "$wait"
done
if [ "$load" -ge "$processors" ]; then not_here "This Mac is too busy (load $load, $processors processors)."; fi
case "$(pmset -g batt)" in *"'Battery Power'"*) not_here "This Mac runs on its battery." ;; esac

node=v24.24.0
case "$(uname -m)" in
  arm64) build=darwin-arm64 sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  *) build=darwin-x64 sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
esac
bun="$(cat .bun-version)"
pnpm="$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\).*/\1/p' package.json)"

# The cache starts anew after 30 days, so old versions go. A build that kitshn stops at once leaves its folder.
mkdir -p "$cache"
if [ -n "$(find "$cache" -maxdepth 0 -Btime +30)" ]; then remove "$cache"; fi
for old in /private/tmp/kitshn-checks.*; do [ ! -d "$old" ] || remove "$old"; done
tools="$cache/node-$node-$build-bun-$bun-pnpm-$pnpm"
mkdir -p "$cache/pnpm" "$cache/browsers"
# Sockets of the tests need a short path.
work="$(mktemp -d /private/tmp/kitshn-checks.XXXXXX)"
trap 'remove "$work"' EXIT
mkdir "$work/home" "$work/tmp" "$work/tools"

if [ ! -d "$tools" ]; then
  echo "Getting Node $node, Bun $bun and pnpm $pnpm."
  code="$(curl -fsSL --retry 3 --max-time 300 -w '%{http_code}' -o "$work/node.tar.gz" \
    "https://nodejs.org/dist/$node/node-$node-$build.tar.gz")" || [ "$code" = 404 ] || not_here "This Mac could not get Node."
  # A version that does not exist, or a wrong checksum, is a failure and not a reason to go elsewhere.
  echo "$sum  $work/node.tar.gz" | shasum -a 256 -c -
  tar -xzf "$work/node.tar.gz" -C "$work/tools" --strip-components 1
  env -i HOME="$work/home" PATH="$work/tools/bin:/usr/bin:/bin" \
    npm install --global --no-fund --no-audit --prefix "$work/tools" "bun@$bun" "pnpm@$pnpm" ||
    not_here "This Mac could not get Bun and pnpm."
  mv "$work/tools" "$tools"
fi

# The last rule that matches decides. macOS and its tools write to /private/var/folders. All pnpm of a user share
# folders in /private/tmp. Chromium shows boxes instead of letters for an installed font that it cannot read. Port 4783
# is the mesh of the real daemon.
profile='(version 1)
(allow default)
(deny file-write* signal)
(deny file-read-data process-exec* network-outbound (subpath (param "HOME")))
(allow file-read-data process-exec* (subpath (param "CACHE")) (subpath (param "GIT")))
(allow file-read-data (subpath (string-append (param "HOME") "/Library/Fonts")))
(allow file-read-data process-exec* network-outbound (subpath (param "CHECKOUT")))
(allow file-write* (regex #"^/private/tmp/pnpm-") (subpath "/dev") (subpath "/private/var/folders")
  (subpath (param "WORK")) (subpath (param "PNPM")) (subpath (param "BROWSERS")) (subpath (param "CHECKOUT")))
(allow signal (target same-sandbox))
(deny network-outbound (remote tcp "localhost:4783"))
(deny process-exec* (literal "/usr/bin/security") (literal "/bin/launchctl"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))'

# The checks give way to all other work. `env -i` drops all variables of the service of kitshn. Only
# checks.ts gives the commit back from in here, when the Mac was too busy for a failure to count.
code=0
nice -n 10 sandbox-exec -p "$profile" \
  -D HOME="$home" -D CACHE="$cache" -D PNPM="$cache/pnpm" -D BROWSERS="$cache/browsers" \
  -D CHECKOUT="$checkout" -D WORK="$work" -D GIT="$(git rev-parse --path-format=absolute --git-common-dir)" \
  env -i HOME="$work/home" TMPDIR="$work/tmp" PATH="$tools/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 \
  GITHUB_ACTIONS=true GITHUB_WORKSPACE="$checkout" KITSHN_MESH_PORT=off KITSHN_WHY="$work/why" \
  PLAYWRIGHT_BROWSERS_PATH="$cache/browsers" PNPM_CONFIG_STORE_DIR="$cache/pnpm" \
  bash -c '{ pnpm install --frozen-lockfile --reporter=append-only &&
    pnpm --filter @kitshn/ui exec playwright install --only-shell chromium; } || exit 1
    exec node scripts/checks.ts "$@"' checks "$@" || code=$?
if [ -f "$work/why" ]; then cat "$work/why" >"$why"; fi
exit "$code"
