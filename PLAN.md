# Plan: restore /connect/backups/<repository> (#451)

1. Edge: restic REST v2 over R2 (`kernel/restic.ts`), Worker route, DO `authorizeBackup` (K-1814).
2. Edge: e2e tests (round trip, refusals, backups off).
3. Daemon: proxy test for HEAD/DELETE/query/accept.
4. UI: BackupsPanel explains and disables actions when backups are off; test.
5. Docs: architecture.md state-export line, K-1814 back to v3 rules.
