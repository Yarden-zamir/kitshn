# PLAN: WP4.2 + WP4.3 Rooms Map, Access Matrix, Who drawer and viewers

Owner: `packages/ui/**` only. Base: `v3`.

## Steps
1. `src/rooms/grid.ts`: pure logical grid (1×1, 2×1, 2×2 slots, 48% center / 26% edge hit zones, `computePushLayout`, resize snap, mobile room snap, `ui_layout` body).
2. `src/rooms/model.ts` + `demo.ts`: view model over the core `Graph` (rooms, folders, Private, bloom, rollups) and a rich demo graph.
3. `src/rooms/RoomsMap.tsx`, `RoomCard.tsx`, `FolderWindow.tsx`: dots canvas with pan/zoom/Fit, drag and drop with `useOptimistic`, `⌘/Ctrl+Drag` = Sum, Folder window with `Turn into room`, rename, mobile snap + pager.
4. `src/rooms/AccessMatrix.tsx`, `WhoDrawer.tsx`: CTRL/USE/VIEW tiers, public toggle, rollup counter, timed/ops pills, K-105 feedback; Who highlight via `effectiveAudience`, drag member to Room or tier.
5. `src/viewers/`: `AddressPill`, `LiveStreamViewer`, `FileViewer`, `Inbox` (embeds `ApprovalCard`) + Ask toast.
6. `src/app/App.tsx`: real Rooms app (topbar: brand, search, Inbox badge, Undo, Pause, theme, demo) on demo graph or `callOp` + `/ws`.
7. Tests and screenshots (desktop + mobile, light + dark).
