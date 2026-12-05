# Top Room `kitshn` and Wire op patterns (PR A, #434)

No behavior change on existing graphs. The admin card, `ownsAdmin` and the Private → admin path stay.

- [ ] core: `KITSHN_ROOM_ID`, `inheritanceChain` ends at it, graph rules for the top Room
- [ ] core: op patterns `*` and `<namespace>.*` in Wire `ops`
- [ ] edge: schema version 2 adds the `kitshn` Room row (fresh and live), op guards
- [ ] `scripts/top-room-check.ts` with a test
- [ ] ui: hide `kitshn` from the map and pickers, "via kitshn" chips
- [ ] docs: `docs/v3/architecture.md`

Files: `packages/core/src/`, `packages/edge/src/v3/{db,kernel,reconcile}/`, `packages/ui/src/rooms/`, `scripts/`, `docs/v3/architecture.md`.
