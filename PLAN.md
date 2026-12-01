# PLAN — WP1.1 + WP1.2 `@kitshn/core`

Owned files: `packages/core/**` only (plus this file, deleted before the final commit).

1. [ ] Package scaffold: `package.json`, `tsconfig.json`, `vitest.config.ts`, exports `.`, `./client`.
2. [ ] `src/model.ts`: Room, Card, Wire, Member, graph validation (depth <= 1, set cycles), `effectiveWires`.
3. [ ] `src/audience.ts`: `effectiveAudience(graph, cardId, now)`.
4. [ ] `src/rule.ts`: `evaluateRule(graph, request, now)` -> Run | Ask | Refuse with guardrails and kernel gates.
5. [ ] `src/compile.ts`: Access compiler, daemon grant table, door projection. `src/k105.ts`: lockout guard.
6. [ ] `src/ops.ts` (Effect Schema `defineOp` + kernel ops), `src/client.ts` (type-only exports).
7. [ ] Unit tests per invariant + randomized property test + zero-effect client test.
8. [ ] `pnpm run check` green, delete PLAN.md, mark ready.
