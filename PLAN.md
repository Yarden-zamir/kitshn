# WP1.3 — Relational SQLite DO schema & storage layer

Owned files:
- `packages/edge/src/v3/db/**`
- `packages/edge/test/v3-db.test.ts` (+ a test-only Durable Object and its vitest project)

Steps:
1. `src/v3/db/schema.ts`: 14 tables, foreign keys, depth ≤ 1 triggers, `member_edges` self-loop CHECK and cycle trigger, indexes, idempotent `migrateV3(sql)`.
2. `src/v3/db/store.ts`: typed helpers per table, K-1503 `changes` prune, 30d `jobs` prune, `asks` dedupe + cap 10, wire expiry queries, state export without `values`.
3. `test/v3-db.test.ts`: workerd tests against a real SQLite Durable Object.
4. `pnpm run check` green, delete this file, mark the PR ready.
