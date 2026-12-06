# PLAN: Who panel, New Member wizard, member.delete

1. Kernel op `member.delete` (core ops + rule, edge op.ts, UI apply.ts, demo, history words) + tests.
2. `who-model.ts` pure helpers + tests.
3. Primitives: `OverlayPanel.headerActions`, `Dialog.className`, `phone` icon; `wireTargetDiff` in impact.ts.
4. `NewMemberWizard` (+ css, tests), `WireEditor` `+ New Member…`.
5. `WhoPanel` / `WhoDirectory` / `WhoInspector` (+ css, tests).
6. App wiring: topbar Who, ⌘K, WhoDrawer Manage, RoomsMap highlight(null), EntityNav.onInspectMember.
7. `pnpm run check`, UI build (`/ask` <= 15 KB), screenshots, PR text. Delete PLAN.md.
