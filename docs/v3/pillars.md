# kitshn v3 — Core Pillars

kitshn is a personal-to-team self-hosted cloud on the Cloudflare free plan and your own machines, with one map that decides who reaches what. Every package, plugin, UI view and PR keeps these eight pillars, and every new feature passes the [design test](#the-design-test-personal-cloud-zero-glue) at the end.

## 1. Free-plan control plane, local-first machines (K-004)

- The control plane is one Cloudflare Worker, one SQLite Durable Object, R2, Access and Tunnels.
- Zero paid add-ons, zero per-request polling loops, zero SQLite writes on hot read/stream paths.
- Live UI updates use one Hibernatable WebSocket per open tab (zero billing while idle).
- Live logs, Job output, the bundles of machine deploys and peer links flow in Sessions and on the direct path, never through `/connect` and never into SQLite or R2.
- A machine is a full place, equal to the built-in `place-edge`: it runs Compose apps, services, sites and ports, keeps their data on its own disk, and reaches its own cards on the loopback mesh. A machine on a private network can serve the LAN only (`ingress: "lan"`), with no Cloudflare object for its cards.

## 2. Four nouns, composable capabilities, one rule

- The whole permission and organization model is **four nouns**:
  1. **Card** — a named item on the map (`roomId`), made of capabilities (`workload`, `place`, `proxy`, `repo`, `zone`, `values_meta`, `actions`, `data`, `external:<plugin>`), links and tags. A card has no kind: its look comes from its capabilities. Every card can hold its own encrypted secrets and plain values.
  2. **Room** (and **Folder** = child Room with `parentRoomId != null`, max depth 1) — a permission boundary holding Wires.
  3. **Wire** — `{ targetId, who, level, ops?, needsPasskey, asks, endsAt }`. Additive-only inheritance from parent Room → Folder → Card.
  4. **Member** — a verified leaf (`person`, `token`, `repo`, `place`, future SSO), an identity (one account behind several leaves) or a cycle-free named set of Members. The built-in leaf `everyone` stands for anyone, signed in or not: public access is an ordinary Wire to it.
- Capabilities compose under small declared rules (`requires`, `conflictsWith`, `configureLevel`, `undoable`), so a card is what it holds, and no switch on a card type exists.
- One pure function — `effectiveAudience(card, now)` in `packages/core` — drives the `/op` rule, Cloudflare Access compilation, daemon grant tables, LAN doors, game-port doors and the K-105 lockout guard. A property test proves they never disagree.

## 3. Security by default, fail closed

- **Least privilege and deny by default:** every op, route, capability, event, and host refuses access unless an explicit verified grant covers it; no caller can grant, widen, or stamp more than it holds (`holdsGrant`, `capWire`, non-undoable stamped fields).
- **Strong boundaries across origins, hosts, and actors:** browser writes enforce same-origin/CSRF checks (`Origin`, `Sec-Fetch-Site`, `Content-Type`), Access tokens are bound to their host audience, bypass paths accept only their dedicated verifier, and PR/untrusted runs stay isolated in preview identity.
- **Fault-isolated revocation and zero silent failure:** secrets use authenticated per-card/key encryption, sign-out and Wire revocations take effect immediately, and reconciler faults isolate per object so one bad card never freezes revocation for the rest.
- **Verified supply chain and local posture:** releases and downloaded tools are verified, CI separates untrusted builds from release publishing, and local machine credentials stay scoped to the machine user (`0600`) with short-lived certificates.

## 4. Small kernel, one unified plugin contract (K-005)

- The kernel owns only what cannot be delegated: the graph (`rooms`, `cards`, `wires`, `members`, places), `effectiveAudience()` and the rule, the Cloudflare reconciler, trust and peer links, Asks, Undo, Pause and notifications, the plumbing of `values`, R2 backups and `jobs`.
- Everything else is a plugin with one contract ([architecture.md section 1.2](architecture.md#12-the-8-capability-plugin-contract)):
  - **Built-in edge plugins** (`cf-access`, `github`, `stores`, `cf-app`, `files`, `site`, `proxy`, `actions`, `clipboard`) serve the built-in capabilities, whose rules live in `@kitshn/core` (`CAPABILITY_RULES`).
  - **Built-in daemon plugins** (`compose`, `service`, `site`, `localhost`, `ports`, `exec`, `beam`, `ssh-agent`) drive `workload` drivers or extend the `place` card.
  - **External plugins** (`t3`, `claude-proxy`, future remote HTTPS plugins) each own one capability, `external:<plugin>`, and nothing else.
- kitshn knows nothing about T3 Code (K-005). T3 Code is an external machine plugin.

## 5. Zero secrets on disk, credential withholding by Wires

- Any card holds secret and plain keys. Reading a key needs `control`, and a Wire narrows it to one key (`secrets.read.<KEY>`, `values.read.<KEY>`).
- Secrets go straight into the process that needs them (`kitshn vault run`, an Action's `secrets`, a deploy's env), never into a `.env` file, a recipe, History, a log or an `/ask` page.
- A `proxy` card calls an outside API with a key that stays a secret of a card, so a machine, agent or app calls the API and never holds the key.
- GitHub Actions deploy with short-lived OIDC tokens, so no repo holds a deploy secret.

## 6. Exact agent parity, CLI-first

- Every owner ability has an agent path through the same `/op/<plugin>.<op>` endpoint (used by the React UI, CLI, and native MCP server).
- Every op works from the CLI (`kitshn op`, `kitshn tool`), and `kitshn mcp` is the one local MCP server of a machine: the tools of `/mcp` plus local tools of the loopback mesh.
- Permission checks have no special branch for "agent" or "human". Every caller is a `Member` evaluated by the same one rule.
- No magical hardcoded blocks: passkeys, asks, and preview gates are secure defaults that the owner can configure via normal Wires and settings. Only K-105 (lockout guard) and Pause override the owner.

## 7. Immediate, visible, undoable

- User actions start at once and show as pending where they land (a ghost, a mark, a connector) until the Worker answers, with Undo (`changes`) and visible live progress (`jobs` + Live Stream Viewer). The map never shows a move, create, delete, rename or access change as done before it is, because a passkey or an Ask can still stop it.
- Mobile approvals (`/ask/<askId>`) load as a tiny standalone bundle (< 2s, 2 taps) and let the approver approve once or grant a timed/permanent Wire in one tap.

## 8. Map-first UI in tick3d style

- Cards live in Rooms on a 2D dots canvas. `card.roomId`, `room.parentRoomId`, and Wires are the sole source of permissions; canvas coordinates live only in `ui_layout` and are never read by security.
- The card panel shows one section per capability of the card, and adds or removes capabilities under the same rules as the kernel.
- Built in **React 19 + Vite** with pure CSS tick3d tokens and one typed `OpRegistry` shared with the Worker (`import type` on the client, zero `effect` in the UI bundle). See `.claude/skills/kitshn-ui/SKILL.md`.

## The design test: personal cloud, zero glue

kitshn is a personal cloud: what you run on Cloudflare and on your machines is on one map, and the parts work together with no glue code, extra server, copied secret or setup step of your own. A new feature passes when the answer to each question is yes:

1. Does it run on the free plan, and do the work and the data of a machine stay on that machine (pillar 1)?
2. Is it a capability, an op or a Wire on the four nouns, with no new noun and no special case (pillars 2 and 4)?
3. Does it deny by default, and refuse with a reason what it cannot decide (pillar 3)?
4. Does every secret stay off disk and out of recipes, logs and History (pillar 5)?
5. Can an agent do it through the same op, and a person from the CLI (pillar 6)?
6. Does it show on the map at once, and can it be undone (pillars 7 and 8)?
7. Does it need no glue: nothing to set up in an app repo beyond its recipe and workflow (K-002)?

The four everyday goals stay a few steps each:

1. **Deploy from GitHub repos** with OIDC auth, secrets in CI, and zero manual `gh secret set` (K-001, K-002).
2. **Share a localhost server** as a temporary card that goes offline and comes back cleanly.
3. **Forward game servers** (TCP/UDP ports, DNS/SRV records, per-person nftables doors).
4. **Share any file** (HTML previews, large videos) in seconds with stable update-in-place names and one-Wire public sharing (`everyone`).
