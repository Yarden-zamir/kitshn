#!/usr/bin/env bash
# The release workflow, optional CI Macs and offline fallback all check the selected revision.
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(git rev-parse HEAD)" = "$KITSHN_SHA"

pnpm install --frozen-lockfile

# workerd lockstep: Wrangler, Vitest and Miniflare must use the same runtime.
versions="$(grep -E '^  workerd@' pnpm-lock.yaml | sort -u)"
echo "$versions"
test "$(echo "$versions" | wc -l)" -eq 1

pnpm run check
# Delivery fixtures launch several shells per test and can exceed Bun's 5s default on busy Macs.
bun test --timeout 30000 scripts/delivery.test.ts
sh -n packages/edge/public/install
sh -n packages/edge/public/join
pnpm --filter @kitshn/edge run build
# Dedicated Macs have Chromium installed. Only GitHub's disposable Linux runner installs system packages.
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  pnpm --filter @kitshn/ui exec playwright install --with-deps chromium
fi
pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts

# The public declarations must stand alone (K-801).
(
  cd packages/kitshn
  pnpm exec tsc -p tsconfig.build.json
  test -s dist/index.d.ts
  if grep -q '^import' dist/index.d.ts; then exit 1; fi
)
pnpm exec tsc -p scripts/app-recipes
node scripts/check-app-recipes.ts
