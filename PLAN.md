# WP1.4 — In-place v2 → v3 DO importer and audience diff

Owned files: `packages/edge/src/v3/migrate/**`, `packages/edge/test/v3-migrate-worker.ts`,
`packages/edge/test/v3-migrate.test.ts`, the `v3-migrate` project in `packages/edge/vitest.config.ts`.

1. Importer (`migrate/import.ts`): rename v2 tables that collide with v3 tables, run `migrateV3`, map actors,
   machines, repos, circles, shares, cards, layout and Access objects, in one transaction. Return a `MigrationReport`.
2. Diff (`migrate/diff.ts`): v2 shares vs v3 `effectiveAudience` and `compileAccess`, per card and principal, at
   every end boundary, checked against `allowedDiffs`.
3. workerd tests: seed a v2 DO with the real v2 migrations, import, verify graph, K-105, diffs, preserved secrets,
   idempotency.
