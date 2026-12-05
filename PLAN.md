# PR C: card panel, Move picker, shared MatrixDiff, matrix Hoist / New Room, Room colors

Issue: https://github.com/Yarden-zamir/kitshn/issues/433

Files I own: `packages/ui/src/rooms/*`, `packages/ui/src/app/App.tsx`, `packages/ui/src/ask/*`, `packages/ui/src/viewers/Inbox.tsx`, `packages/ui/scripts/capture.ts`.

1. `impact.ts`: the matrix diff model (per tier, per Member, "N of M" for several cards). Delete `accessDiff`.
2. `MatrixDiff.tsx`: one read-only component, full and mini.
3. Room colors: one function in `model.ts`, used by the map and by every Room chip.
4. Move picker: Room pills, hover preview, two taps on touch, Pause marks.
5. Access Matrix: header count, tier-key tooltip, own Wire chip with hoist, footer with Hoist and New Room.
6. Card panel order. Group panel: merged diff.
7. Drag bar, `Move to…` dialog, pending-move dialog, Inbox and `/ask` use `MatrixDiff`.
8. Tests, screenshots, PR text. Delete this file.
