#!/usr/bin/env bash
# The checks of one kitshn commit. The check job of edge.yml, a CI Mac (the `ci` subscription of kitshn.recipe.ts) and
# ci-fallback.yml all run this file, so the three never drift. It needs Node 24, pnpm and Bun on the PATH.
# The ::group:: lines fold the log on GitHub; elsewhere they are plain lines.
set -euo pipefail
cd "$(dirname "$0")/.."

step() {
  echo "::group::$1"
  shift
  "$@"
  echo "::endgroup::"
}

# The daemon's tests run on Bun, the runtime that it ships with (Bun.YAML, K-818).
if [ "$(bun --version)" != "$(cat .bun-version)" ]; then
  echo "warning: Bun $(bun --version) runs the tests; the daemon ships with $(cat .bun-version) (.bun-version)."
fi

step "pnpm install" pnpm install --frozen-lockfile

# wrangler, @cloudflare/vitest-plugin and miniflare each pin a workerd. Two versions mean that the tests and
# `wrangler dev` run different runtimes.
workerd_lockstep() {
  local versions
  versions="$(grep -E '^  workerd@' pnpm-lock.yaml | sort -u)"
  echo "$versions"
  test "$(echo "$versions" | wc -l)" -eq 1
}
step "workerd lockstep" workerd_lockstep

step "format, lint, typecheck, test" pnpm run check
step "install and join parse" sh -c 'sh -n packages/edge/public/install && sh -n packages/edge/public/join'
step "Worker bundle" pnpm --filter @kitshn/edge run build:v3

# The kitshn types build, and the .d.ts has no imports (K-801).
kitshn_types() {
  (cd packages/kitshn && pnpm exec tsc -p tsconfig.build.json && ! grep -q '^import' dist/index.d.ts)
}
step "kitshn types (K-801)" kitshn_types
