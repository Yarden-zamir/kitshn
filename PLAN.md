# Wave 1B: site meta, plugin/runtime introspection, agent state & diagnostics

Owned files: packages/edge/src/v3/** (contract, registry, op, do, router, worker, new kernel/site-meta.ts, kernel/introspect.ts), packages/edge/test/v3-*, packages/daemon/src/v3/{main,machine-cli}.ts and tests, docs/v3/architecture.md.

1. Plugin contract: declared op `level`, `read` ops (run while paused; `caller` ops filter by caller), `onCard` helper.
2. `plugins.list`, `state.read`, `diagnostics.read` as kernel plugins; `GET /api/plugins`.
3. `GET /api/cards/:cardId/meta` and `/favicon` (SSRF-safe fetch, HTMLRewriter parse, frame check, plugin_kv cache).
4. Daemon CLI: `kitshn state` (state.read), `kitshn inspect`, `kitshn plugins`.
5. Tests, docs, `pnpm run check`, `build:v3`.
