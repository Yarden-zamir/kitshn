# kitshn v3 — Core Pillars

kitshn is a personal-to-team self-hosted cloud map on the Cloudflare free plan. This document states the core pillars that every package, plugin, UI view, and PR on the `v3` rewrite must uphold.

## 1. Cloudflare free plan (K-004)
- One Cloudflare Worker, one SQLite Durable Object, R2, Access, and Tunnels.
- Zero paid add-ons, zero per-request polling loops, zero SQLite writes on hot read/stream paths.
- Live UI updates use one Hibernatable WebSocket per open tab (zero billing while idle).
- Live logs, Job output and peer links flow in Sessions and on the direct path, never through `/connect` and never into SQLite.

## 2. Four nouns, one rule
- The entire permission and organization model is **four nouns**:
  1. **Card** — a workload, machine (`place`), repo, store, file, or port on the map (`roomId`).
  2. **Room** (and **Folder** = child Room with `parentRoomId != null`, max depth 1) — a permission boundary holding Wires.
  3. **Wire** — `{ targetId, who, level, ops?, needsPasskey, asks, endsAt }`. Additive-only inheritance from parent Room → Folder → Card.
  4. **Member** — a verified leaf (`person`, `token`, `repo`, future SSO) or a cycle-free named set of Members. The built-in leaf `everyone` stands for anyone, signed in or not: public access is an ordinary Wire to it.
- One pure function — `effectiveAudience(card, now)` in `packages/core` — drives the `/op` rule, Cloudflare Access compilation, daemon grant tables, game-port doors, and the K-105 lockout guard. A property test proves they never disagree.

## 3. Exact agent parity
- Every owner ability has an agent path through the same `/op/<plugin>.<op>` endpoint (used by the React UI, CLI, and native MCP server).
- Permission checks have no special branch for "agent" or "human". Every caller is a `Member` evaluated by the same one rule.
- No magical hardcoded blocks: passkeys, asks, and preview gates are secure defaults that the owner can configure via normal Wires and settings. Only K-105 (lockout guard) and Pause override the owner.

## 4. Small kernel, one plugin contract
- The kernel owns only what cannot be delegated: graph (`rooms`, `cards`, `wires`, `members`, `places`), `effectiveAudience()` + rule, Cloudflare reconciler, trust & peer links, `asks`/Undo/Pause/notifications, `values` store plumbing, R2 restic backup plumbing, and `jobs`.
- Everything else — `cf-access`, `github`, `stores`, `cf-app`, `files`, `compose`, `localhost`, `ports`, `exec`, `t3`, `claude-proxy`, and future remote HTTPS plugins — speaks one 8-capability plugin contract.
- kitshn knows nothing about T3 Code (K-005). T3 Code is an external machine plugin.

## 5. Immediate, visible, undoable
- User actions run at once with optimistic UI updates, Undo (`changes`), and visible live progress (`jobs` + Live Stream Viewer).
- Mobile approvals (`/ask/<askId>`) load as a tiny standalone bundle (< 2s, 2 taps) and let the approver approve once or grant a timed/permanent Wire in one tap.

## 6. Map-first UI in reconciled tick3d style
- Cards live in Rooms on a 2D dots canvas. `card.roomId`, `room.parentRoomId`, and Wires are the sole source of permissions; canvas coordinates live only in `ui_layout` and are never read by security.
- Built in **React 19 + Vite** with pure CSS tick3d tokens and one typed `OpRegistry` shared with the Worker (`import type` on the client, zero `effect` in the UI bundle). See `.claude/skills/kitshn-ui/SKILL.md`.

## 7. Four effortless everyday goals
1. **Deploy from GitHub repos** with OIDC auth, secrets in CI, and zero manual `gh secret set` (K-001, K-002).
2. **Share a localhost server** as a temporary card that goes offline and comes back cleanly.
3. **Forward game servers** (TCP/UDP ports, DNS/SRV records, per-person nftables doors).
4. **Share any file** (HTML previews, large videos) in seconds with stable update-in-place names and one-Wire public sharing (`everyone`).
