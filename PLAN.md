# Plan: legacy daemon upgrade gate + v2 /agent bridge

Files owned: packages/edge/src/v3/kernel/{connect,do,router,agent-compat}.ts, packages/edge/src/v3/worker.ts,
packages/edge/test/v3-e2e.test.ts, packages/edge/vitest.config.ts, docs/v3/migration.md.

1. K-627 gate: `upgradeLegacy`, `updateSent: boolean | string` per release, `KITSHN_V3_DAEMON_UPGRADE`.
2. agent-compat.ts: `/agent/state`, `/agent/logs`, `/agent/ops`, and the legacy socket `state` ask.
3. workerd tests, docs, `pnpm run check`, `build:v3`.
