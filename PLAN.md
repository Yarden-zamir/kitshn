# PLAN: recipe v4 UI (stacked on #448)

Steps (each pushed when it builds):

1. Effect-free env rules: `packages/kitshn/src/v3/env-rules.ts` (pure checks), `store-env.ts` moves to `packages/edge/src/v3/shared/` and is exported as `@kitshn/edge/store-env`, so the UI demo runs the real resolver.
2. Client sources: `viewers/stores.ts` (`check`, `setBindings`, `consumers`), `viewers/recipes.ts` (`deploy.recipe_read`, `deploy.recipe_list`), `ask/source.ts` + `lib/kernel.ts` (`AskView.deploy`, `room`/`wires` in `ask.answer`).
3. Demo: `rooms/demo-env.ts` (notes, notes-api, notes-secrets, shared-smtp, flags, unused-secrets, stored recipes), `ask/demo.ts` (first-deploy Asks).
4. App inspector tabs + `viewers/EnvPanel.tsx` + `viewers/env.css`.
5. `viewers/StoreEditor.tsx` with consumers, wanted banner, edit and delete guards.
6. `viewers/RecipePanel.tsx` (summary diff, JSON line diff).
7. `rooms/StoreConnectors.tsx` (store to app connectors, env tag, Private bloom).
8. `ask/DeployAsk.tsx` (lazy chunk): Room, Wires, Add wire, machine, env summary.
9. Tests, `pnpm run check`, UI build, Playwright screenshots.

Files owned: the new files above, plus small additive edits to `app/App.tsx`, `rooms/RoomsMap.tsx`, `rooms/demo.ts`, `rooms/source.ts`, `ask/ApprovalCard.tsx`, `ask/model.ts`, `ask-main.tsx`.
