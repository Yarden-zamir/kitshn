# Plan: map pan/zoom & UI performance pass (zero feature removal)

## Steps
- [ ] Decouple pan, wheel, pinch, and touch coast from React state in `RoomsMap.tsx` (`viewRef`, direct `worldRef` `translate3d`/`scale` transform, direct `.zoom` text, direct open `AccessMatrix` reposition, single `setDrag` on pan threshold).
- [ ] Fix `Icons.tsx` layout thrashing: batch mount tilts in one rAF, skip unchanged angle writes, and debounce `retiltIcons()` until motion settles instead of calling on every render/pan frame.
- [ ] Add GPU compositing and hover suppression during active pan/wheel (`rooms.css`: `will-change: transform` while moving, `pointer-events: none` on `.world` while `.panning`/`.wheeling`, safe CSS containment on `.tile`/`.room`).
- [ ] Memoize heavy derived state across `App.tsx`, `RoomsMap.tsx`, `RoomCard.tsx`, `WhoDrawer.tsx`, and `model.ts` (`graphOf`, `layoutRooms`, `litCards`, `highlight`, `memberRoomCounts` single-pass O(C+R) instead of O(M*(C+R)), `React.memo` on `RoomCard`/`FolderTile`/`WhoDrawer` with stable callbacks and single `cardFace` computation).
- [ ] Replace global `site-meta.ts` subscriber fan-out with per-key subscriptions and cap concurrent initial `/meta` loads (while keeping explicit `refresh` immediate).
- [ ] Add regression tests, run `pnpm run check`, verify visually & interactively in Playwright, delete `PLAN.md`, review, merge, and deploy.
