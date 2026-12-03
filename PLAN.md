# PLAN: v2 memberships import + private content visitor check

1. importV2: read v2 Migration 50 `memberships` when present, else geometry; title/status/address on card bodies.
2. Content: verify Access JWT (header or cookie) on content hosts; DO `content(request, viewerEmail)` allows a person grant when Pause is off.
3. Tests: node unit test for planImport, workerd e2e for private pages.

Files: packages/edge/src/core/model.ts, src/v3/migrate/import.ts, src/v3/kernel/content.ts, src/v3/kernel/do.ts, src/v3/worker.ts, src/v3/plugins/cf-access.ts, tests.
