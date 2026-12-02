# Pre-cutover PR-1: backend ops, importer carry-over, self-contained v3 edge, Worker UI assets

Files owned: `packages/core/**`, `packages/edge/**`, and only the exhaustive-switch lines in `packages/ui/src/rooms/apply.ts`.

1. `room.delete` and `card.delete` kernel ops (core registry + rule, edge `op.ts`, Undo, K-105).
2. `backup.run` and `backup.restore` trigger ops (jobs row, `job.updated`, dispatch over `/connect`, 503 offline).
3. `POST /api/machines/join` redeems a join token.
4. Importer: v2 push subscriptions into `plugin_kv`, v2 pause into `pause_mode`.
5. Zero imports from `packages/edge/src/worker/` inside `packages/edge/src/v3/`.
6. v3 Worker serves `@kitshn/ui` assets; `/ask/<askId>` serves `/ask.html`.
7. Tests (core + workerd).
