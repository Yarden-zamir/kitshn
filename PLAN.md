# WP5.2C: `@kitshn/ui` live API alignment and Vite dev proxy

Owned files: `packages/ui/**` only.

1. `rooms/source.ts`: read `GET /api/state`, build set members from `memberEdges`, decode `uiLayout.map`.
2. Layout: `PUT /api/layout` on the live source, `localStorage` in `?demo=1`, reload on `layout.changed`.
3. `ask/source.ts`: adapt the kernel Ask view (`/api/asks/pending`, `/api/asks/<askId>`, `ask.*` events) to `AskView`.
4. `vite.config.ts`: dev proxy to `127.0.0.1:8787`. `bundle-guard.ts`: ask budget 15 KB.
5. `App.tsx`: "Open Demo" next to "Retry" on a failed load.
6. Tests for the state decode, the layout write and the Ask adapter.
