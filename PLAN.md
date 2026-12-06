# PLAN: evaluated `kitshn.recipe.ts` + typed env/stores (backend, PR 1 of 2)

Files owned: packages/kitshn, packages/edge/src/v3, packages/edge/test, packages/daemon/src/v3, small pure helpers in
packages/core, docs/internals/deploys.md, packages/kitshn/skill/SKILL.md, kitshn.recipe.ts, kitshn workflows.

- [ ] 1. Recipe constructors (`defineApp(s)`, `compose`, `cfApp`, `site`, `file`, `ports`, `plugin`, `action`,
      `param`, `secret`, `value`) compiling to the stored app shape (hostnames, previews, suggest, env, needs)
- [ ] 2. Node 24 subprocess evaluator (registerHooks, virtual "kitshn", stripped env) + output secret scan
- [ ] 3. CLI: `check [--server]`, `try` env validation, `types`, deploy with env injection + stored recipe
- [ ] 4. Pure JSON Schema subset validator + TS codegen (core), daemon `register` recipe schema + capabilities
- [ ] 5. Edge ops: `deploy.context`, `stores.check`, `stores.set_bindings`, prod-only `deploy.recipe_*`
- [ ] 6. `deploy.ensure_card` / `deploy.preview_ensure` with `suggest`, missing Room, per-item Ask answer
- [ ] 7. Docs (K-802/K-803), skill, repo `kitshn.recipe.ts`, workflow
- [ ] 8. Tests + `pnpm run check` + `pnpm --filter kitshn build`
