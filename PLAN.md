# Unified History panel

Steps (files owned):

1. Edge: `GET /api/history` (changes + jobs + asks, one keyset cursor, filters, viewer visibility) and
   `GET /api/changes/<id>` (before/after of each patch row, undo reason). `kernel/parity.ts`, `kernel/router.ts`,
   `kernel/changes.ts`, `shared/history.ts`, tests in `test/v3-kernel.test.ts`.
2. UI source + demo: `panels/source.ts`, `panels/demo.ts`, `rooms/demo.ts`.
3. UI panel: `panels/HistoryPanel.tsx`, `panels/HistoryDetail.tsx`, `panels/history.ts`, `panels/history.css`,
   `primitives/OverlayPanel.tsx` (className + onEnlarge only).
4. Deep links: `app/App.tsx`, `rooms/RoomsMap.tsx`.
5. Tests, `pnpm run check`, UI build (bundle guard), screenshots.
