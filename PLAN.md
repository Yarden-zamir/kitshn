# Canvas Lenses (self-save plan, deleted before the final commit)

Steps:
1. Edge: `recipeNeedsMap` in `kernel/recipes.ts`, `recipeNeeds` in `GET /api/state` (`kernel/state.ts`), workerd tests.
2. UI data: thread `recipeNeeds` through `lib/kernel.ts`, `lib/state.ts`, `rooms/source.ts`; demo needs + peer link.
3. UI model: `rooms/lenses.ts` (lens state, `resolveLens()`, edges, bloom, sessionStorage), `lenses.test.ts`; prefs.
4. UI render: `LensOverlay.tsx`, `LensDock.tsx`, `lenses.css`; delete `StoreConnectors.tsx` + css.
5. Wire into `RoomsMap.tsx`, `RoomCard.tsx`, `App.tsx` (shortcuts, palette, WhoDrawer sync).
6. Captures (`scripts/capture.ts`), `pnpm run check`, UI build, overflow, screenshots in PR.

Files owned: packages/edge/src/v3/kernel/{recipes,state}.ts (+tests), packages/ui/src/{lib,rooms,app}/*, packages/ui/scripts/capture.ts.
