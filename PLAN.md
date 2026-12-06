# Replace `public: boolean` with a built-in `everyone` leaf Member

1. Core: `EVERYONE_MEMBER_ID`, `"everyone"` verifier, drop `public`, `isPublic`, `publicView`, `set_public` ops, Guardrail 3, top-room-check; compile `everyone` grants to Bypass.
2. Edge DB: schema v4 (seed `everyone`, migrate `public = 1` to Wires, drop columns) + workerd migration test.
3. Edge kernel: op.ts, deploy.ts, do.ts/state.ts (no JWT = `everyone`), visibleGraph.
4. Reconciler: `kitshn admin`, `/op`, `/ask` Bypass from the graph + tests.
5. Recipe/CLI: drop `public` from recipes, skill text.
6. UI: drop public special cases; Everyone is a normal Wire with green treatment and danger warning.
7. Docs: pillars + architecture.

Files: packages/core, packages/edge (not exec.ts), packages/kitshn (not login/remote), packages/ui, packages/daemon (grants), docs/v3.
