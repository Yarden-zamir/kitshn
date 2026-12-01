# kitshn v3 — Work Packages & Build Roadmap

The `v3` rewrite executes in **5 sequential-with-parallelism work packages (WP1–WP5)** on branch `v3`. Each task runs in an isolated worktree by a Claude Opus subagent, passes full checks (`pnpm run check`), and is reviewed before merging into `v3`.

---

## WP1 — Core, Schema, OpRegistry & Importer
**Goal:** Rock-solid pure core, relational SQLite schema, typed `OpRegistry`, and dry-run importer verified against real data.

- **WP1.1 — Pure core (`src/core`):**
  - 4 nouns (`Room`, `Card`, `Wire`, `Member`) + `public: boolean`.
  - Pure `effectiveAudience(card, now)` + `evaluateRule(req, graph, now)`.
  - Cloudflare Access compiler (only `ops == null && asks == null && level >= view` + `public: boolean` → Bypass).
  - K-105 lockout guard (timed/ops/asks Wires excluded) + cycle-free Member set validation + depth ≤ 1 Room/Folder invariant.
  - Property test proving `effectiveAudience`, Access compiler, daemon grant table, door rules, and K-105 never disagree.
- **WP1.2 — Typed `OpRegistry` & wire schemas:**
  - `defineOp` with Effect Schema on server, zero-`effect` type-only client exports (`OpName`, `OpInput<K>`, `OpOutput<K>`, `OpStream<K>`).
  - Kernel ops (`card.*`, `room.*`, `wire.*`, `member.*`, `ask.*`, `job.*`, `place.*`, `change.undo`, `pause.*`).
- **WP1.3 — Relational SQLite DO schema & migrations:**
  - All 14 tables (`meta`, `rooms`, `cards`, `members`, `member_edges`, `wires`, `ui_layout`, `changes`, `jobs`, `asks`, `cf_objects`, `values`, `plugin_kv`, `blobs`) with foreign keys, `ends_at` index, and depth ≤ 1 enforcement.
  - Unit tests in `workerd` (`@cloudflare/vitest-plugin`).
- **WP1.4 — In-place v2 → v3 DO importer:**
  - Converts Circles/Shares/Groups/Cards/Access IDs/AUD tags/VAPID/push/sealed tokens in-place.
  - Audience diff tool comparing v2 vs. v3 effective audiences on a real SQLite export.

## WP2 — Worker Kernel, Live WS & Edge Plugins
**Goal:** Complete Worker runtime with `/op`, `/op/passkey/*`, `/mcp`, `/upload`, `/ask/<askId>` API, single Cloudflare reconciler, DO alarm expiry, Hibernatable WebSocket, and all 5 built-in edge plugins.

- **WP2.1 — Worker kernel & `/op` + `/mcp` + live WS:**
  - Request router, identity verification pipeline, passkey route enforcement (K-1723), rule middleware, Ask lifecycle (K-1714 re-send, dedupe, cap 10, one-transaction Wire upgrade), Undo/History (`changes`), Pause, Hibernatable WebSocket fan-out.
  - Single DO alarm multiplexing timed Wire expiry (with K-409 session revocation), backup schedule (03:00 UTC), and reconciler retries.
- **WP2.2 — Single Cloudflare reconciler (`cf_objects`):**
  - Reconciles DNS, Tunnels, Access apps/policies (adopting existing IDs/AUD tags), offline fallback routes (K-1108), and `session_duration` capping for timed Wires.
- **WP2.3 — Built-in edge plugins:**
  - `cf-access` (person + token verifier).
  - `github` (OIDC verifier + preview `actor` gate + `mint_token` + rerun on Allow).
  - `stores` (`secret-store` encrypted + `value-store` plain, unified injection, `allow in previews` toggle).
  - `cf-app` (`deploy`, `teardown`, `logs`, `logs_live` direct CF tail WS).
  - `files` (`publish` direct HTTP stream, `delete`, R2 exposure).
- **WP2.4 — Demo mode (`pnpm dev --demo`):**
  - In-memory seeded state with fake machines, cards, asks, and live log streams for zero-dependency UI development.

## WP3 — Daemon & Machine Plugins
**Goal:** Clean Bun daemon speaking `/connect`, local socket for external plugins, and built-in machine plugins.

- **WP3.1 — Daemon core & `/connect` protocol:**
  - Challenge/auth, WebSocket/stream transport, grant table sync, `link` proxy (Path A), plus minimal old-daemon `/connect` update path on the Worker so offline/Windows machines self-update across cutover.
- **WP3.2 — Built-in machine plugins:**
  - `compose` (Unix socket default, deploy, `logs`, `logs_live`, `backup` hook).
  - `localhost` (temporary tunnel card).
  - `ports` (TCP/UDP, DNS `A`/`AAAA`/`SRV`, nftables doors, `backup` hook).
  - `exec` (Path B governed `exec.run` stream).
  - Generalized restic-to-R2 backup engine (`backup: { paths, quiesce?, resume?, stop?, start?, dump? }`, 8 GB guard, atomic restore, recorded in `jobs`).
- **WP3.3 — External plugin socket & Windows support:**
  - Local Unix socket / Windows named pipe contract for `t3code`, `claude-proxy`, and custom deployers (+ thin temporary compatibility shim if cheap).

## WP4 — React 19 UI (Rooms Map + Mobile Approval Route)
**Goal:** Fast, crisp, accessible React 19 UI following `.claude/skills/kitshn-ui/SKILL.md`.

- **WP4.1 — Frontend scaffold & tick3d primitives:**
  - React 19 + Vite + React Compiler, dual entry points (`/` and `/ask/<askId>`), typed `op()` client + `useOptimistic` / `useActionState`, WebSocket live store, and standard tick3d components (buttons, segments, switches, menus, dialogs, tooltips, overlay panels).
- **WP4.2 — Rooms Map & Access Matrix:**
  - 2D dots canvas, Rooms, Folders (child Rooms), flush dashed `Private` room, grayscale-to-color bloom, drag-and-drop with `⌘+Drag = Sum`, `Turn into room`, collapsible Who drawer, Access Matrix with rollup counter.
- **WP4.3 — 4 Reusable Viewers & Mobile `/ask/<askId>` Approval UI:**
  - Address/copy pill, Live Stream Viewer (logs, deploys, `exec.run`), File upload/preview, and the mobile-first `< 10 KB` `/ask/<askId>` Approval Card (duration strip, scope strip, live Wire preview, auto-advance queue, instant Undo/Revoke).
- **WP4.4 — Playwright visual & interaction verification:**
  - Desktop + mobile, light + dark captures and interaction tests against `pnpm dev --demo`.

## WP5 — CLI, Providers & Cutover
**Goal:** Updated `@kitshn/kitshn` CLI, version-pinned GitHub workflow, external provider updates, and safe one-cutover rollout.

- **WP5.1 — `@kitshn/kitshn` CLI & recipe (`defineApp` / `defineApps`):**
  - Typed recipe helpers for built-in plugins + opaque `{ kind, config }` for custom plugins; `kitshn deploy`, `kitshn logs`, `kitshn share`, `kitshn try`, and updated `packages/kitshn/skill/SKILL.md`.
- **WP5.2 — Pre-cutover & rollout:**
  - Version-pin shared GitHub workflow in app repos.
  - Real-data importer dry-run + spare-zone staging smoke test.
  - One cutover release, verify all machines self-update, then remove temporary shims and retire the old orchestrator thread.
