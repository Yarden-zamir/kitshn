# PLAN: @kitshn/ui UX refinements and live delete/backup wiring

Owner: `packages/ui/**` only.

1. Folder auto-dismantle: drag the last card out of a Folder -> `card.move` then `room.delete` (rooms/RoomsMap.tsx).
2. `Everyone` as a Wire-like chip: WhoDrawer chip (highlight + drag), AccessMatrix VIEW chip (via / revoke), blocked USE/CTRL/Private, WireEditor note.
3. Ask toast `Review` and topbar `Inbox` close Card Detail and panels (app/App.tsx).
4. `Next →` next to the APPROVED/DENIED stamp (ask/ApprovalCard.tsx).
5. Live `room.delete`, `card.delete` (room menu, card menu, Library) and `backup.run` / `backup.restore` (panels/source.ts, BackupsPanel).
6. Tests for each item; `pnpm run check`, `pnpm --filter @kitshn/ui build`, bundle guard.
