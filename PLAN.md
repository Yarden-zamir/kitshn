# Plan: multi-user follow-up (backend)

Files owned: packages/core, packages/edge, docs. Not packages/ui.

- [ ] 1. `machine.join` kernel op (`roomId`, one rule on the target Room, Asks, Pause); `/api/machines/join-token` delegates to it; exchange puts the place card in that Room and records `joinedBy`.
- [ ] 2. `room.create` top-level by a caller without permanent full `control` on the new Room attaches a direct `control` Wire for the caller; Undo removes both.
- [ ] 3. `zone` cards: synced from `KITSHN_ZONE` + `KITSHN_ZONES` into Private; a new hostname in zone Z needs `use` on Z's card (card.create, card.set_data, deploy ops, cf-app.deploy, bare plugin calls and daemon exposures through the joiner); held hostnames stay free.
- [ ] 4. Tests (core + edge), docs/v3/architecture.md, `pnpm run check`, UI build.
