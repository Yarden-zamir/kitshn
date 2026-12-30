#!/bin/bash
# Runs scripts/checks.ts on a Mac of the owner, for `kitshn / checks` (docs/v3/WORKFLOW.md). It brings its own Node,
# pnpm, Bun and Chromium, because the service of kitshn has another PATH. Bash 3.2 of macOS runs this.
#
# The real kitshn runs on the same Mac. So the checks get an empty home and a fence of macOS (`profile` below). That
# stops a test that goes wrong, and not a person: whoever can push a branch here can also change this script.
set -euo pipefail
# Bash reads a script while it runs, and the checks can write to this file. So it reads all of it first.
{
home="$(cd "$HOME" && pwd -P)"
cache="$home/Library/Caches/kitshn-checks"

# People and agents work on this Mac, so it checks one commit at a time. Exit 75 gives the commit to the next Mac.
# `lockf` exits with it too. kitshn shows what the file $KITSHN_WHY says.
why="${KITSHN_WHY:-/dev/null}"
not_here() {
  echo "$1"
  echo "$1" >"$why"
  exit 75
}
# They bring new packages of strangers, which nobody here has read.
case "${KITSHN_EVENT_JSON:-}" in
  *'"author":"dependabot[bot]"'*) not_here "Pull requests of Dependabot run at GitHub." ;;
esac
if [ "${1:-}" != --locked ]; then
  echo "This Mac checks another commit." >"$why"
  exec lockf -k -t 10 "$cache.lock" "$0" --locked "$@"
fi
shift
: >"$why"
remove() {
  chmod -R u+w "$1" || true
  rm -rf "$1" || true
}
cd "$(dirname "$0")/.."
checkout="$(pwd -P)"
processors="$(sysctl -n hw.logicalcpu)"
# Other work can keep the load high for a while. Only this run waits for it: the others stay in line at kitshn.
for ((waited = 0; ; waited += 15)); do
  load="$(LC_ALL=C sysctl -n vm.loadavg | awk '{ print int($2) }')"
  if [ "$load" -lt "$processors" ] || [ "$waited" -ge 1200 ]; then break; fi
  sleep 15
done
if [ "$load" -ge "$processors" ]; then not_here "This Mac was too busy for 20 minutes (load $load, $processors processors)."; fi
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

# The last rule that matches decides. macOS and its tools write to other folders in /private/var/folders than the
# temporary one of the user. All pnpm of a user share folders in /private/tmp. Chromium shows boxes instead of letters for
# an installed font that it cannot read. Port 4783 is the mesh of the real daemon. An SSH agent, Docker and an editor
# listen on Unix sockets, and only the one that finds addresses is open. macOS shows the environment of another program
# through both of the rules about processes, so it takes both to hide it.
# The `git` of /usr/bin is a starter that keeps a cache in that folder. Without it each call takes 2.6 seconds.
developer="$(xcode-select -p)/usr/bin"
git="$(git rev-parse --path-format=absolute --git-common-dir)"
# kitshn gives a build a small Git folder that borrows its objects from the mirror. The checks may only read them.
objects="$git/objects"
if [ -f "$objects/info/alternates" ]; then objects="$(cd "$(cat "$objects/info/alternates")" && pwd -P)"; fi
user_tmp="$(cd "$(getconf DARWIN_USER_TEMP_DIR)" && pwd -P)"
profile='(version 1)
(allow default)
(deny file-write* user-preference-write signal lsopen appleevent-send)
(deny file-read-data process-exec* (subpath (param "HOME")))
(allow file-read-data process-exec* (subpath (param "CACHE")) (subpath (param "GIT")))
(allow file-read-data (subpath (param "OBJECTS")) (subpath (string-append (param "HOME") "/Library/Fonts")))
(allow file-read-data process-exec* (subpath (param "CHECKOUT")))
(allow file-write* (regex #"^/private/tmp/pnpm-") (subpath "/dev") (subpath "/private/var/folders")
  (subpath (param "WORK")) (subpath (param "PNPM")) (subpath (param "BROWSERS")) (subpath (param "CHECKOUT")))
(deny file-read-data file-write* (subpath (param "USER_TMP")))
(allow signal (target same-sandbox))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny network-outbound (remote unix-socket) (remote tcp "localhost:4783"))
(allow network-outbound (subpath (param "WORK")) (subpath (param "CHECKOUT")) (literal "/private/var/run/mDNSResponder"))
(deny process-exec* (literal "/usr/bin/security") (literal "/bin/launchctl"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.pasteboard.1"))'

# Runs a command in the fence. It may write to the folders $1 and $2. `env -i` drops all variables of the service of
# kitshn. The checks give way to all other work. `KITSHN_FENCED`: a test that cannot work in here leaves itself out.
fenced() {
  local pnpm="$1" browsers="$2"
  shift 2
  nice -n 10 sandbox-exec -p "$profile" \
    -D HOME="$home" -D CACHE="$cache" -D PNPM="$pnpm" -D BROWSERS="$browsers" -D USER_TMP="$user_tmp" \
    -D CHECKOUT="$checkout" -D WORK="$work" -D GIT="$git" -D OBJECTS="$objects" \
    env -i HOME="$work/home" TMPDIR="$work/tmp" PATH="$tools/bin:$developer:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 \
    KITSHN_FENCED=1 GITHUB_ACTIONS=true GITHUB_WORKSPACE="$checkout" KITSHN_MESH_PORT=off KITSHN_WHY="$work/why" \
    PLAYWRIGHT_BROWSERS_PATH="$cache/browsers" PNPM_CONFIG_STORE_DIR="$cache/pnpm" \
    "$@"
}

# Only checks.ts gives the commit back in here, when a part failed and the Mac got too busy. Any other failure is 1. The next commit uses the same packages and the same browser, so the tests cannot write to them.
code=0
if fenced "$cache/pnpm" "$cache/browsers" bash -c 'pnpm install --frozen-lockfile --reporter=append-only &&
    pnpm --filter @kitshn/ui exec playwright install --only-shell chromium'; then
  fenced "$work" "$work" node scripts/checks.ts "$@" || code=$?
  case "$code" in 0 | 75) ;; *) code=1 ;; esac
else code=1; fi
# The checks can make a link of it, so it is read in the fence too.
if [ -f "$work/why" ]; then fenced "$work" "$work" head -c 2000 "$work/why" >"$why" || true; fi
exit "$code"
}
