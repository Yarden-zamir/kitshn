#!/bin/bash
# Runs scripts/checks.ts on a Mac of the owner, for `kitshn / checks` (docs/v3/WORKFLOW.md). It brings its own Node,
# pnpm, Bun and Chromium, because the service of kitshn has another PATH. Bash 3.2 of macOS runs this.
#
# The real kitshn runs on the same Mac. So the checks get an empty home, and macOS keeps them out of the real one. That
# stops a test that goes wrong, and not a person: whoever can push a branch here can also change this script.
set -euo pipefail
cd "$(dirname "$0")/.."
checkout="$(pwd -P)"

# Exit 75 gives the commit to the next Mac, and to GitHub after the last one.
not_here() {
  echo "$1"
  exit 75
}
case "$(pmset -g batt)" in *"'Battery Power'"*) not_here "This Mac runs on its battery." ;; esac

node=v24.24.0
case "$(uname -m)" in
  arm64) build=darwin-arm64 sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  *) build=darwin-x64 sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
esac
bun="$(cat .bun-version)"
pnpm="$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\).*/\1/p' package.json)"

cache="$HOME/Library/Caches/kitshn-checks"
tools="$cache/node-$node-$build-bun-$bun-pnpm-$pnpm"
mkdir -p "$cache/pnpm" "$cache/browsers"
# Sockets of the tests need a short path.
work="$(mktemp -d /private/tmp/kitshn-checks.XXXXXX)"
trap 'rm -rf "$work"' EXIT
# A build that kitshn stops at once leaves its folder.
find /private/tmp -maxdepth 1 -name 'kitshn-checks.*' -mmin +120 -exec rm -rf {} +
mkdir "$work/home" "$work/tmp" "$work/tools"

if [ ! -d "$tools" ]; then
  echo "Getting Node $node, Bun $bun and pnpm $pnpm."
  curl -fsSL --retry 3 --max-time 300 "https://nodejs.org/dist/$node/node-$node-$build.tar.gz" -o "$work/node.tar.gz" &&
    echo "$sum  $work/node.tar.gz" | shasum -a 256 -c - >/dev/null &&
    tar -xzf "$work/node.tar.gz" -C "$work/tools" --strip-components 1 &&
    env -i HOME="$work/home" PATH="$work/tools/bin:/usr/bin:/bin" \
      npm install --global --no-fund --no-audit --prefix "$work/tools" "bun@$bun" "pnpm@$pnpm" ||
    not_here "This Mac could not get the tools."
  # Two builds may do this at the same time. The first one stays.
  mv -n "$work/tools" "$tools"
fi

# The last rule that matches decides. macOS and its tools write to /private/var/folders. The locks in /private/tmp keep
# two pnpm from one store. Chromium shows boxes instead of letters for an installed font that it cannot read.
profile='(version 1)
(allow default)
(deny file-write* signal)
(deny file-read-data process-exec* network-outbound (subpath (param "HOME")))
(allow file-read-data process-exec* (subpath (param "CACHE")) (subpath (param "GIT")))
(allow file-read-data (subpath (string-append (param "HOME") "/Library/Fonts")))
(allow file-read-data process-exec* network-outbound (subpath (param "CHECKOUT")))
(allow file-write* (regex #"^/private/tmp/pnpm-[a-z-]+-locks") (subpath "/dev") (subpath "/private/var/folders")
  (subpath (param "WORK")) (subpath (param "PNPM")) (subpath (param "BROWSERS")) (subpath (param "CHECKOUT")))
(allow signal (target same-sandbox))
(deny process-exec* (literal "/usr/bin/security") (literal "/bin/launchctl"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))'

# People and agents work on this Mac, so it checks one commit at a time, and the checks give way. `lockf` exits with 75
# too. `env -i` drops all variables of the service of kitshn.
code=0
lockf -s -k -t 10 "$cache/lock" nice -n 10 sandbox-exec -p "$profile" \
  -D HOME="$(cd "$HOME" && pwd -P)" -D CACHE="$cache" -D PNPM="$cache/pnpm" -D BROWSERS="$cache/browsers" \
  -D CHECKOUT="$checkout" -D WORK="$work" -D GIT="$(git rev-parse --path-format=absolute --git-common-dir)" \
  env -i HOME="$work/home" TMPDIR="$work/tmp" PATH="$tools/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 \
  GITHUB_ACTIONS=true GITHUB_WORKSPACE="$checkout" \
  PLAYWRIGHT_BROWSERS_PATH="$cache/browsers" PNPM_CONFIG_STORE_DIR="$cache/pnpm" \
  bash -c 'pnpm install --frozen-lockfile --reporter=append-only &&
    pnpm --filter @kitshn/ui exec playwright install --only-shell chromium && node scripts/checks.ts "$@"' checks "$@" ||
  code=$?
if [ "$code" = 75 ]; then echo "This Mac checks another commit."; fi
exit "$code"
