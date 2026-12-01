# WP2.1 plan: Worker kernel, /op, /op/passkey/*, /mcp, Asks, Undo, alarm and live WS

Files that this PR owns:
- `packages/edge/src/v3/kernel/**`
- `packages/edge/test/v3-kernel-worker.ts`, `packages/edge/test/v3-kernel.test.ts`
- the `v3-kernel` project in `packages/edge/vitest.config.ts`

Steps:
1. `kernel/graph.ts`: load the store rows into a validated `@kitshn/core` Graph.
2. `kernel/op.ts`: decode, passkey route, rule, Ask lifecycle, 12 kernel ops, Undo patches, K-105 rollback.
3. `kernel/mcp.ts`: `tools/list` and `tools/call` from the OpRegistry, through the same `/op` path.
4. `kernel/do.ts` + `kernel/router.ts`: `KitshnV3` Durable Object, single alarm, Hibernatable WebSocket, Ask API.
5. `test/v3-kernel.test.ts`: workerd tests for every item above.
