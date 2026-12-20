#!/bin/sh
# Builds the release daemon of this machine's platform from the checked-out revision: the GitHub runners of the edge
# workflow and an optional Windows builder all run this script (K-601, docs/operations/windows-builder.md).
#
#   sh packages/daemon/scripts/build-release.sh <platform> <40-character revision>
#
# It writes packages/daemon/dist/release/kitshn-<platform>.gz (`.exe.gz` on Windows).
set -eu
platform=$1
sha=$2
cd "$(dirname "$0")/../../.."
case "$platform" in
  linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64 | windows-x64) ;;
  *) echo "build-release: unknown platform $platform" >&2; exit 1 ;;
esac
case "$sha" in
  *[!0-9a-f]* | "") echo "build-release: not a revision: $sha" >&2; exit 1 ;;
esac
test "${#sha}" -eq 40 || { echo "build-release: revision must be 40 hex characters: $sha" >&2; exit 1; }
# A copied tree (kitshn run --sync) has no .git. A checkout must be at the requested revision.
if [ -e .git ]; then
  test "$(git rev-parse HEAD)" = "$sha" || { echo "build-release: HEAD is not $sha" >&2; exit 1; }
fi

host=$(node -p '(process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch')
test "$host" = "$platform" || { echo "build-release: this machine is $host, not $platform" >&2; exit 1; }
bun=$(bun --version | tr -d '\r')
expected_bun=$(tr -d '\r\n' < .bun-version)
test "$bun" = "$expected_bun" || { echo "build-release: Bun $bun is not the Bun of .bun-version ($expected_bun)" >&2; exit 1; }

pnpm install --frozen-lockfile
name=kitshn-$platform
[ "$platform" = windows-x64 ] && name=$name.exe
(cd packages/daemon && KITSHN_SHA=$sha node scripts/build.ts --host --aot)
binary=packages/daemon/dist/v3/$name
# K-629: the update reads this plain line. The binary must run here and carry this revision.
version=$("./$binary" --version)
version=$(printf %s "$version" | tr -d '\r')
test "$version" = "$(printf %.12s "$sha")" || { echo "build-release: $name reports $version" >&2; exit 1; }

rm -rf packages/daemon/dist/release
mkdir -p packages/daemon/dist/release
# Each daemon includes a trimmed Bun runtime. Compress it for downloads and updates.
gzip -9 -n -c "$binary" > "packages/daemon/dist/release/$name.gz"
