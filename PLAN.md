# PLAN — WP4.1 + standalone mobile Approval UI (`@kitshn/ui`)

Owned files: `packages/ui/**`, `pnpm-lock.yaml`.

1. Scaffold `packages/ui` (React 19, Vite dual entry `index.html` + `ask.html`, strict TypeScript, Vitest + happy-dom).
2. Typed `callOp` client (`/op/<name>`, `/op/passkey/<name>`) on `@kitshn/core/client` types only, plus a zero-`effect` test.
3. React 19 hooks (`useActionState`, `useOptimistic`) and a reconnecting `/ws` client.
4. tick3d tokens (`src/styles/tokens.css`) and primitives (`Button`, `Segmented`, `Switch`, `Checkbox`, `Field`, `Menu`, `Dialog`, `OverlayPanel`, `Tooltip`, `Tag`, `Dot`, `Toast`).
5. `/ask/<askId>` Approval UI (`AskApp`, `ApprovalCard`), `?demo=1` fixture.
6. Tests for primitives, client and approval flows; bundle size check for the `ask` entry.
7. Screenshots (mobile + desktop, light + dark), PR text with Decisions, delete this file.
