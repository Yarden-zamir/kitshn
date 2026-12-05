# PLAN: issue #416 pending moves, Wire tier drag, context menus

1. [ ] Worker: `GET /api/asks/mine` lists the viewer's own pending Asks (edge do.ts + test).
2. [ ] UI data: `RoomsSource.mine`, App loads `asksToAnswer` + `myAsks`, demo has pending `card.move` Asks.
3. [ ] `pending-moves.ts` (pure): pending `card.move` / `room.move` Asks from the Ask text + tests.
4. [ ] Map overlay: origin dim + badge, destination ghost, marching dashed SVG connector, detail dialog (Approve / Deny / Cancel).
5. [ ] AccessMatrix: drag a direct Wire chip to another tier (`wire.set` level change) + gate badge on Everyone.
6. [ ] Context menus: Room, Folder tile, Folder window, empty canvas; Menu pop-in animation.
7. [ ] Ports panel public switch gate badge.
8. [ ] Tests, checks, bundle-guard, screenshots.

Files: packages/ui/src/rooms/*, packages/ui/src/app/App.tsx, packages/ui/src/primitives/Menu.tsx, styles, panels/PortsReposPanel.tsx, packages/edge/src/v3/kernel/do.ts.
