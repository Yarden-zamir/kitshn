# PLAN: Rooms visual parity with 08-kitshn-rooms

Owner: `packages/ui/**` only. Source of truth: `prototypes/main-screen/ks-shell.html`, `prototypes/main-screen/ks-render.js`.

1. Root font 15px -> 16.5px (about 10% bigger UI).
2. Rooms: per-room `--rc` accent, tinted body and inner ring, floating title tab, proximity actions, flush dashed Private.
3. Drag feedback: dashed cell ghost, edge push bar, folder-drop "Group" pill, tilted card ghost with live bloom, one-shot born/landed/bloomed keyframes.
4. Launcher cards (`1x1`, `2x1`, `2x2`) with mini browser bar, art block, title bar; folder tiles with 2x2 mini grid and count badge.
5. Topbar with pot logo; Who FAB top-left and map controls top-right on the canvas.
6. Access Matrix popover as `.sk-matrix` (376px, tier rows with colored left border, chips, square plus buttons).
7. `pnpm run check`, `pnpm --filter @kitshn/ui build`, Playwright screenshots (desktop/phone, light/dark).
