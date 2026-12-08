# kitshn v3 — Technical Architecture Specification

This is the canonical from-scratch specification for the `v3` rewrite of kitshn. It incorporates all locked design decisions, the adversarial review fixes, the Request & Approval UI, and the React 19 + typed `OpRegistry` frontend contract.

---

## 1. System topology & runtimes

kitshn v3 has **one small kernel** and **one plugin contract** across **three runtimes**:

1. **Built-in edge modules (Cloudflare Worker + SQLite DO):** Plain TypeScript modules compiled into the Worker (`cf-access`, `github`, `stores`, `cf-app`, `files`).
2. **Machine plugins (Bun Daemon):** Built-in daemon modules (`compose`, `localhost`, `ports`, `exec`, `beam`) and external local processes (`t3`, `claude-proxy`, custom deployers like `nix`) speaking over the daemon's local Unix socket / named pipe. Built-in plugins like `ports` may use their own DNS/nftables helpers directly without contorting the common contract.
3. **Remote HTTPS plugins (post-cutover):** Any HTTPS endpoint (e.g. another free-plan Worker) speaking the same contract over signed HTTP `POST`. The contract supports this from day one; the HTTP runner and extra SSO verifiers ship right after the cutover.

A **Place** is a host that runs workloads: either a **machine** (daemon) or the **Cloudflare edge** (Worker).

### 1.1 Kernel responsibilities (irreducible)

| Part | Responsibility |
| --- | --- |
| **Graph & rooms** | `rooms` (with optional `parent_room_id`), `cards`, `wires`, `members`, `member_edges`, `places`, Undo/History (`changes`), Requests & Approvals (`asks`), Pause, K-105 lockout guard, and notification sources (K-1904). |
| **One audience engine** | Pure `effectiveAudience(card, now)` in `packages/core` feeding the `/op` rule middleware, Cloudflare Access compiler, daemon grant tables (K-706), game-port doors (K-2005), and K-105 — verified by a property test so they never disagree. |
| **Cloudflare reconciler** | Sole writer of Cloudflare DNS, Tunnels, Access apps/policies, and offline fallback routes (K-1108) from declared **exposures**. |
| **Trust & peer links** | Visitor `check`, `grants-changed` push, attested labels, and peer-to-peer `link` proxy. |
| **Storage & lifecycle** | Encrypted/plain `values` table, PR previews, R2 artifact transport, R2 restic backup route (`/connect/backups/<repository>`) + 03:00 UTC schedule + 8 GB guard, and `jobs` tracking. The Durable Object state relies on its 30-day point-in-time recovery; v3 writes no state export to R2. |
| **Live push** | One Hibernatable WebSocket per open browser tab to the DO for instant Ask toasts, Job progress, and card/machine state diffs. |

### 1.2 The 8-capability plugin contract

All plugin operation names are namespaced by plugin kind: `<plugin>.<op>` (e.g. `compose.deploy`, `compose.logs`, `exec.run`, `stores.set`). Cross-card calls from a plugin go through `/op` as that plugin's Member identity and pass the one rule.

| # | Capability | Contract |
| --- | --- | --- |
| 1 | **Cards** | `kind`, title, icon, status, facts, opaque `data` blob. |
| 2 | **Operations** | Namespaced `<plugin>.<op>`, required `(target, level)` checks, input/output schema, an optional Ask template, and a mode: `call` (JSON in and out) or `session` (the op answers a Pass, and its bytes flow in a Session, section 3). Includes optional `<plugin>.logs` (`call` at `use`) and `<plugin>.logs_live` (`session` at `use`). |
| 3 | **Exposures** | Desired `hostname → target` (`tunnel`, `worker`, `r2`, or `external` CNAME) + optional offline fallback. |
| 4 | **Visitor check & link** | `grants-changed` subscription, `check`, `link` HTTP proxy, attested labels. |
| 5 | **State blob** | Opaque desired state per machine/room (`plugin_kv`), stored without kitshn reading it. |
| 6 | **Recipe fields** | A typed constructor in `kitshn` (built-ins), or `plugin(kind, config)` for a custom plugin, whose `config` the Worker checks against the JSON Schema subset that the plugin declares in `register` (`jsonSchemaProblem` of `@kitshn/core`). |
| 7 | **Backup hook** | `backup: { paths, quiesce?, resume?, stop?, start?, dump? }` (optional `dump` command for zero-downtime DB snapshots; falls back to K-1816 two-pass pause/unpause). |
| 8 | **Identity verifier** | `verify(request) → Member \| null` (edge plugins only: `cf-access`, `github` OIDC, future SSO). |

### 1.3 Built-in & external plugin map

| Plugin | Runtime | Cards | Key operations / hooks | Exposure |
| --- | --- | --- | --- | --- |
| `cf-access` | Edge (built-in) | *(none)* | Verifies `person` (login) & `token` (service token) | None |
| `github` | Edge (built-in) | `repo` (also Member) | Verifies `repo` (OIDC + preview `actor` gate); `github.mint_token`, rerun on Allow | Webhook |
| `stores` | Edge (built-in) | `secret-store` (encrypted), `value-store` (plain) | Unified storage & injection path for per-app and shared stores (`use` = read/inject, `view` = key names or plain values, `control` = set/rotate/delete) | None |
| `cf-app` | Edge (built-in) | `cf-app` | `deploy`, `teardown`, `logs`, `logs_live` (direct CF tail WS) | `worker` |
| `files` | Edge (built-in) | `file` / `site` | `publish` (direct HTTP stream), `delete` | `r2` |
| `compose` | Machine (built-in) | `compose-app` | `deploy`, `logs`, `logs_live`, `backup` hook, `remove` | `tunnel` (Unix socket default, or free loopback port) |
| `localhost` | Machine (built-in) | `local-port` | `stop` | `tunnel` (`localhost:<port>`) |
| `ports` | Machine (built-in) | `port` | `open_door`, `backup` hook (e.g. Minecraft worlds), `remove` | DNS `A`/`AAAA`/`SRV` + nftables doors + relay |
| `exec` | Machine (built-in) | *(on `place`)* | The session endpoint and the Jobs of the machine. The ops are kernel ops on the `place` card or an app card: `exec.run` (a Pass, or with `wait` the exit code and output), `exec.ssh`, `exec.forward`, `action.<name>`, `ports.connect` and `jobs.*` | `tunnel`: the session host (K-637) |
| `beam` | Machine (built-in) | *(on `place`)* | `beam.send` (`session` at `use`): streams one file directly into the machine's inbox (`~/Downloads/kitshn-inbox`) with no shell and no R2 | None (uses session host) |
| `t3` / `claude-proxy` | Machine (external) | `t3`, `t3-*` / `claude-proxy`, `claude-proxy-*` | `check`, `link`, `state`, `attest`, `call-op`, optional `logs` | `tunnel` (local port) |

### 1.4 The local plugin socket

External plugins speak newline-delimited JSON with the daemon on `plugins.sock` (mode 0600 in the daemon's private folder by default) or the `kitshn-plugins` pipe on Windows. The schemas are in `packages/daemon/src/v3/protocol.ts`. Every field that this section adds after the first v3 protocol is optional on the wire, so an old Worker and a new daemon work together.

- **`register`:** The first message. The daemon accepts only a plugin name of its allowlist: `t3` and `claude-proxy`, plus the names in `KITSHN_ALLOWED_PLUGINS` (comma-separated) and in `allowedPlugins` of `machine.json`. The first live connection of a name wins. The daemon also refuses a name that is a field of a recipe, a built-in plugin or a kernel namespace (`pluginNameProblem`). An optional `recipe: { schema?, env?, backup? }` declares the config of `plugin("<name>", config)` in the JSON Schema subset, which the daemon reports to the Worker; `deploy.context` lists it and `<name>.deploy` refuses a config that breaks it. The answer holds `protocol`, `linkSocket`, `machineId`, `machineName`, `zone` and the current `peers`. The Worker sends `machineName` (the title of the place card) and `zone` (`KITSHN_ZONE`) in `accepted`. Before the first `accepted`, `machineName` is the machine id and `zone` is null. When an `accepted` changes one of them, the daemon pushes `machine-changed` with both to each registered plugin. Known limit: a rename reaches the daemon at its next connection. `kitshn status` shows both too.
- **`reach-changed`:** The daemon pushes the new peer list each time the Worker pushes `reach`. A peer is `{ cardId, machineId, address, kind?, level? }`: `kind` is the card kind, and `level` is the highest level that the machine holds on the card with no Ask. `address` is the hostname of the card's daemon exposure, else the `address` or `hostname` of its body when that is a bare hostname inside the zone, no kitshn host, and held by that card. The daemon refuses an address that is no bare hostname, because the link proxy sends the machine's credentials to it.
- **`check`:** The daemon verifies the visitor's Access token and answers `{ allowed, visitor, reason }` from the grant table. A service token of a machine is that machine's `place` leaf. `reason` is null when `allowed` is true.
- **`attest`:** The daemon signs a token with `machine.key`: `{ v: 1, placeId, plugin, subject, labels?, group?, exp }`, valid for 1 hour by default and 24 hours at most. A subject has 1 to 128 characters with no whitespace, control character or `/`. A group has the form of a plugin name.
- **`call-op`:** The daemon calls `POST /op/<op>` with the Access service token of `machine.json`. With `subject` (and optional `group`), the call carries a short attestation in `X-Kitshn-Attest`, and `intent` goes in `X-Kitshn-Intent`. An op that makes an Ask answers `{ ok: false, error, askId }`. A failed call answers `{ ok: false, error, code? }`, where `code` is the op error code of the Worker (for example `not-found`, `refused` or `paused`).
- **Bare plugin calls (no `subject`):** The plugin acts on the lifecycle of its own cards in `Private` on its own machine, with no Wire and no `control` on `Private`. Only `card.create`, `card.set_data` and `card.delete` pass. `card.create` needs `placeId` equal to the calling machine, `roomId` equal to `private`, and a kind of the plugin (its name, or its name and a dash). `card.set_data` and `card.delete` need a card of the plugin's kind on the calling machine. The daemon signs the call with `machine.key` (`X-Kitshn-Plugin` holds a token of the plugin name and the place that lives 60 s), so the machine's Access service token alone cannot name a plugin. The place in the token must be the place of that service token, and the plugin name must own no card kind of kitshn itself (such as `cf` for `cf-app`), a body may not name a hostname that another card holds, and a new hostname in a zone follows the zone rule of the machine (section 2.2). A missing card answers 404 `not-found`, so a plugin can see that an owner deleted it. Every other case answers 403, also when the machine holds a Wire on the room. Pause, the schema checks and K-105 still apply. The Worker enforces this rule; the daemon only rejects other op names and foreign kinds early.
- **`ask-status`:** `{ id, askId, subject }` reads one Ask through `GET /api/asks/<askId>` and answers `{ state, answer: { by, duration } | null, expiresAt }`. The read carries the attestation of `subject`, so only the sub-identity that made the Ask can read it. A bare call makes no Ask, so the daemon refuses a read without `subject`. The Worker takes `X-Kitshn-Attest` on `/op`, `/mcp` and an Ask read, and refuses `X-Kitshn-Plugin` on an Ask read.
- **`state-set` / `state`:** The opaque state of one plugin, in `plugin_kv`. `scope` is `machine` (the default: kind `plugin-state`, key `<placeId>/<plugin>`) or `shared` (kind `plugin-state-shared`, key `<plugin>`, the same for all machines). Each write takes the next revision. With `expectedRev`, the Worker refuses a write when the stored revision differs. The Worker pushes a machine state to its own machine and a shared state to every connected daemon. Each `state` message names its `scope`, and `register` sends both scopes.
- **Exposures:** A daemon reports `exposures`. The Worker keeps each `tunnel` exposure that passes all of these rules, in `plugin_kv` (`daemon-exposures`, `<placeId>`): the card runs on the reporting place, kitshn has a zone, the hostname is a DNS name under the zone, it is not a kitshn host (the admin hosts, `pages.<zone>`, `files.<zone>`), no other card and no earlier exposure of the same report holds it (in a body or as an exposure of another place), and the zone rule of the machine allows it (section 2.2, op `zone.expose`). Hostnames compare in lowercase. The Worker logs and drops the rest. For each report that names a plugin, a daemon of protocol 3.1 or later gets `exposure-result`: the hostnames that the Worker keeps and each dropped one with its card and the reason. The daemon keeps the last result of each plugin and pushes it to that plugin as `exposures-changed`, after `register` and when it changes. So `ok` to `expose` means only that the daemon took the list. Known limit: the Worker checks a list only when it gets it, so a hostname that another machine frees stays dropped until the plugin sends `expose` again, an exposure of the machine changes, or the daemon connects again. On the plugin socket, `expose` takes only a loopback port, and only of a card of the plugin's kind, as the grant table names it (`kind`). A plugin name that owns a card kind of kitshn itself exposes nothing. When the kept list changes, the Worker runs the Cloudflare reconciler (ingress `http://localhost:<port>` or `unix:<path>`, DNS and the Access app of the card), then pushes `access`, so `check` knows the new `aud`. A card that goes away or moves loses its exposure at once. Known limit: daemons report no `dns` exposures yet, so the Worker ignores them.
- **Tunnel ingress:** The reconciler writes the rules of each tunnel as kitshn 2 did. Paths of Access apps that kitshn did not make come before their host, each with the check of its own app, or no check for a Bypass app (K-1623). A private host gets `originRequest.access` with the AUD of its app once Cloudflare holds that app with no Bypass (K-603). A public host gets no check. The reconciler reads the Access apps at most every 10 minutes. Without that list, it leaves every tunnel as it is and tries again after 1 minute.
- **Ingress guard (#348):** A placed card of any kind keeps each hostname of its body that no exposure reports. Only a DNS name inside the zone that is no host of kitshn counts, as for a daemon exposure. The hostname keeps its DNS record, its Access application and policies (which still follow the Wires), and its rules: the reconciler copies them from the ingress that it wrote, or else from the v2 `tunnel_objects` row. A kept host rule takes the Access check of its card; a path rule keeps the AUD of its own application (K-1623). The reconciler holds the tunnel and logs why when the known ingress has no rule for such a hostname, because that ingress can be older than the tunnel. It also holds a tunnel that would have no route while its place still holds a card. A held tunnel keeps every DNS record that points at it. A hostname goes only when its card leaves the place or its body drops the hostname. A desired Access application with no `cf_objects` row adopts the Cloudflare application of the same `kitshn <hostname>` name and domain.
- **`status`:** Needs no `register`; `kitshn status` uses it.
- **`forward`:** Needs no `register`. The CLI of a user that cannot read `machine.json`, such as an agent user in the socket group, sends one `POST /op/<op>` or `POST /mcp` per connection: `{ attest, path, headers }`, the body in `forward-data` chunks, then `forward-end`. Before it sends anything, the daemon checks that `machine.key` signed the attestation for this place, that it is not expired, and that it names an allowed plugin. It also refuses the passkey route, every other path, a query or fragment, and every header except `content-type` and `x-kitshn-input`, so a caller can send no credential or `X-Kitshn-Plugin`. The daemon adds the Access service token of `machine.json` and keeps `X-Kitshn-Attest`, so kitshn acts as the attested subject, never as the machine. A `forward` with no `attest` is refused. It sends the answer back in `forward-head`, `forward-data` and `forward-end`. A refusal is a `forward-end` with an `error` and no `forward-head`.
- **Sessions:** A plugin op of `mode: "session"` answers its caller a Pass and never reaches the plugin as `op`. When a client opens the Session, the daemon sends the plugin `session-open` with the op, card, caller and input, then each frame both ways as `session-frame` (base64 of one whole frame), until either side sends `session-close`. `register` and `status` name `linkSocket`: an attested caller that cannot read `machine.json` opens its Sessions through that link proxy.

**Attested sub-identities.** On `/op` and `/mcp`, a valid `X-Kitshn-Attest` from the machine's own service token makes the caller the leaf `(place, "<placeId>/<plugin>:<subject>")`. Its first call that can run an op (`/op`, or an MCP `tools/call`) makes the leaf, so Asks and the Who panel name it. An Ask read, an MCP read and a call during a pause make none. The leaf never inherits the grants of the machine's `place` leaf: it gets only the Wires on itself or on a Member set that holds it. A forged, expired or foreign token is refused with 403, and the Worker never falls back to the machine. The attested labels go on the Ask.

**Attested groups.** With `group`, the Worker puts the new leaf in the Member set `<placeId>/<plugin>:<group>` when it makes the leaf. The set has a fixed id (`grp-` and the first 40 hex digits of the SHA-256 of its name), so an owner can rename it and its Wires stay. The Worker makes the set on first use. An owner wires the set once to give every subject of the group the same grants. The set never inherits the grants of the machine. The Worker adds a leaf only when it makes the leaf, so a leaf that an owner takes out of the set stays out.

**Machine join (K-602, K-1706).** The op `machine.join { name?, roomId? }` makes a one-time join code (`kjt_` and 64 hex digits, 1 hour) and names the `placeId` of the place card to come, so the map can follow the join live. Right after the op, kitshn makes the machine's service token and keeps it sealed with the code; the alarm deletes it from Access when the code ends unused. It needs `control` on `roomId`, or on the Room `kitshn` without one (the card then lands in `Private`, which holds only the Wires of `kitshn`), so it takes Asks, passkeys and the Pause like any op. The map's "Add machine" dialog sends `machine.join` directly; `POST /api/machines/join-token` (`/op/passkey/machines/join-token` behind the passkey app) calls the same op for the CLI and answers 201. `kitshn join` trades the code on the public `POST /join/exchange`: kitshn checks that the Room still exists and that the maker still holds a Wire on it (under the passkey state proved at `machine.join`), reuses that service token (or makes one for a code without it), makes the tunnel, writes its place card in that Room with the public key, `machine.joinedBy` (the maker) and `machine.joinedPasskey` (whether the maker proved a passkey), and answers the secrets sealed with the code. The place leaf gets no Wire. A failed Cloudflare call removes what it made and keeps the code. "Reset key" (`POST /api/machines/<placeId>/reset-key`) needs `machine.reset` on `kitshn`, forgets the key and makes a rekey code with the same lifetime, which `kitshn rekey` trades on `POST /join/rekey`. Both routes close the machine's connection, so its daemon signs again. A reset key needs a passkey login when the admin Wire asks one: it also answers under `/op/passkey/machines/<placeId>/reset-key`. A rekey waits for Resume.

**Device invites (K-1601, K-1617).** `device.invite` (`control` on the Room `kitshn`) makes a one-time code for a phone or desktop app, which lives 15 minutes as a hash in `plugin_kv`. The app trades it on the public `POST /join/device` for a new Access service token. Its `token` leaf joins the Member set of the invite, its identity (`identityId`), or both, so the Wires of those Members reach it. The app reads `GET /device/machines` with that token: every placed card with an address that the token reaches through Access, with its `kind`. `device.revoke` removes the leaf and the service token.

**Machine CLI.** A command that calls kitshn on a joined machine needs one identity: `KITSHN_ATTEST` (sent with the machine token for Access), `KITSHN_ATTEST_FILE` (a file that holds that token, so it stays out of the process environment), `KITSHN_TOKEN`, or `--as-machine` for the whole machine. When this user cannot read `machine.json` and has no `KITSHN_TOKEN`, a command with `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE` goes through `forward` on the plugin socket (`KITSHN_PLUGINS_SOCKET` or `--socket`; when neither is set and this user has no socket of its own, `/run/kitshn-plugins/plugins.sock`). A command of the app CLI with no identity goes on as the person of a live `kitshn login`; with none, it names `kitshn login` and `--as-machine`. An empty or unreadable `KITSHN_ATTEST_FILE` still fails. `kitshn state`, `kitshn plugins` and `kitshn inspect [<cardId>]` call `state.read`, `plugins.list` and `diagnostics.read`, so they work for every verifier (`/api/state` is for people only).

**Socket access for a second OS user.** By default `plugins.sock` and `link.sock` are 0600 inside `data`, so only the daemon's OS user can connect. To let a plugin of another OS user connect, set `KITSHN_PLUGINS_SOCKET_GROUP` (or `pluginsSocketGroup` in `machine.json`) to a group name or gid. The daemon then serves both `plugins.sock` and `link.sock` in the socket's dedicated folder with that group and mode 0660, so any member of the group can register allowed plugins and dial the link proxy (K-1609), whose calls go out with the machine's token. `KITSHN_PLUGINS_SOCKET_MODE` (or `pluginsSocketMode`) takes `0600` or `0660` only; the daemon refuses every other mode, such as `0666`, and refuses `0600` together with a group. A group socket must be on a dedicated path (`--socket`, never named `link.sock`) outside the data folder, so the data folder stays 0700. When that socket folder does not exist, the daemon makes it with mode 0750 and the socket group; an existing folder must be a real directory owned by the daemon user and not writable by group or others (refusing shared folders such as `/tmp`). Group names come from `/etc/group` only (known limit: use a numeric gid for a directory-service group). `machine.json` and `machine.key` stay 0600 in every mode.

**Known limit (same OS user).** The socket, `machine.json` and `machine.key` are protected only by file modes. Any process of the daemon's OS user can read the machine token and key and act as the machine. On macOS, the daemon runs as the login user, so every app of that user has this power. The allowlist and the attestation rules stop accidents, not a hostile local process of the same user.

---

## 2. Trust, identity, Wires, and the one rule

### 2.1 Four nouns
Geometric `Circle (x, y, r)` containment is removed completely. `Group` and `Member` merge into **Member**. `Folder` is a child **Room**. **Everyone** is the built-in leaf Member `everyone`: public access is an ordinary Wire to it.

- **Card:** A resource on the map (`place`, `zone`, `secret-store`, `value-store`, plus plugin kinds). Has a single `roomId` (defaulting to the flush **Private** room with 0 wires). A `place` and a `repo` are each both a Card and a leaf Member.
- **Room (and Folder):** A permission boundary holding zero or more **Wires** and optional `parentRoomId: RoomId | null` (enforced depth ≤ 1 via SQLite `CHECK` / trigger).
  - `parentRoomId == null`: top-level **Room** (flush `Private` room has 0 wires).
  - `parentRoomId != null`: **Folder** inside its parent Room — inherits parent Wires automatically and enables bulk ops with zero extra kernel noun.
  - **`kitshn`** is the top Room. Every other Room inherits its Wires, `Private` included, so a Wire on `kitshn` reaches every card: `control` on `kitshn` is what makes an owner. It is a row with `parentRoomId == null`, like every top-level Room: the inheritance is a rule of the core, not a parent link, so depth stays ≤ 1. It holds only Wires: no card and no Folder, and it is never renamed, moved or deleted. The map does not show it; its Wires show as "via kitshn" chips in the Access Matrix. A graph with no `kitshn` row has no such inheritance.
- **Wire:**
  ```ts
  interface Wire {
    id: WireId;
    targetKind: "room" | "card";
    targetId: RoomId | CardId;
    who: MemberId;
    level: "view" | "use" | "control";
    ops: string[] | null;       // null = full level; non-null = only these ops: an op name, "<plugin>.*" or "*"
    needsPasskey: boolean;
    asks: MemberId | null;      // null = run immediately; MemberId = ask this Member first
    endsAt: number | null;      // epoch ms; null = permanent
  }
  ```
  - **Additive-only inheritance:**
    - `effectiveWires(room) = wiresOn(room) ∪ effectiveWires(room.parentRoomId) ∪ wiresOn(kitshn)`
    - `effectiveWires(card) = wiresOn(card) ∪ effectiveWires(card.roomId)`
  - **Private safety:** Dragging a card into `Private` clears its direct Card Wires by default (undoable); moving between shared Rooms prompts whether to keep or clear direct Wires.
- **Member:** A **leaf** (`person`, `token`, `repo`, future SSO), an **identity** (one person or account behind several leaves, such as an email and phone tokens; the map calls it an account) or a **set** (named group containing other Members, cycle-free, expanded transitively). An identity holds only leaves, never `everyone`, and a leaf sits in at most one identity; a set may hold identities. A Wire to an identity reaches each of its leaves, and `principalOf` names the identity for any of them. Both `Wire.who` and `Wire.asks` take a `MemberId`.
  - **`everyone`** is a built-in leaf with the verifier `everyone`. Schema 4 seeds it in every store; nobody edits or deletes it, and no other leaf takes its verifier. Every caller holds its grants too, so the rule matches a caller's grants and those of `everyone`. A request with no Access login calls ops as `everyone` on `/public/op/*` only (see Admin host Access); every other route answers 401 `Sign in first.`. A Wire to it takes any level, `ops`, `asks` and `endsAt`, and a set may hold it. It is no person, so a passkey Wire gives it nothing and it never counts for K-105.

### 2.2 The one rule, Access boundary, and passkey routing

All permission consumers call the same pure `effectiveAudience(card, now)`:

1. **Run** — for every required `(target, level, op)`, caller has a non-expired Wire (`endsAt == null || now < endsAt`) with `asks == null`, matching `ops` (or `ops == null`), and meets `needsPasskey`.
2. **Ask** — every requirement is covered, with at least one Wire having `asks: <member>`. Returns immediately with `askId`.
3. **Refuse** — every other case, naming the Rooms/Wires that confer the level.

**Enforcement invariants:**
- **Passkey routing (K-1723):** Cloudflare Access JWTs do not reliably indicate passkey vs. OTP login. Passkey-gated `/op` calls route through a dedicated passkey Access app (`/op/passkey/*`) unless `amr` is verified reliable with independent MFA. The bootstrap script makes its reusable policy `kitshn fresh passkey` once. After that the reconciler is the only writer of its people: each person of an active passkey Wire and each person with full `control` of the Room `kitshn`. It never creates, deletes or empties the policy, so a graph with no such person keeps the last people. `cloudflared access login` cannot transfer a path-scoped app token because its edge transfer runs at the host root outside `/op/passkey`, so `kitshn login --passkey` uses a short-lived browser approval handoff (`packages/edge/src/v3/kernel/passkey-cli.ts`).
- **Cloudflare Access boundary:** Only Wires with **`ops == null && asks == null && level >= view`** for `person`/`token` leaves and machines (plus such a Wire of `everyone` → Bypass) compile into Cloudflare Access, daemon grant tables, or link reach. A machine is a `place` leaf that names its place card; Access names its service token (K-107). An attested sub-identity has no service token, so it reaches only the daemon grant tables. Scoped `ops` and `asks` Wires are enforced solely by the kernel `/op` middleware. This holds for `ops: ["*"]` too: that Wire runs every op and opens no site, and it never covers a check of the full level. Lockdown (a Pause mode) drops every Bypass, so the cards of `everyone` ask for an Access login too. Limit: the daemon grant tables carry `everyone` as `public` (`view`); an `everyone` grant above `view` reaches only the `/op` middleware. The one exception is the session host of each machine (`kitshn-s-<placeId>.<zone>`, a prefix that no card can claim): one Access app, `kitshn sessions`, guards all of them and admits every kitshn member (each person leaf, the service token of each device, token and machine, and the Worker's relay token `kitshn sessions proxy`). Access there proves only "a kitshn member"; the Pass of the Session decides, and the rule runs again when the daemon redeems it. Only the reconciler writes that app, for machines whose session host is exposed (DNS + tunnel ingress), with `eager_redirect_cookie_setting: false` so Access login never chains redirect cookies across other machines' hosts.
- **Admin host Access:** Access always proves who calls the admin host: the map's data routes (`/api/*`), `/op/*` and the Asks answer 401 with no login (Access guards the static HTML/asset shell). The bootstrap script makes the `kitshn admin` app of `KITSHN_HOST`; the reconciler adds the policy `kitshn admin people` (every person leaf) after its other policies and keeps it equal to the graph. It never creates or deletes the app, never adds a Bypass to it, never removes a policy that it did not add, and leaves the people as they are while the graph has no person. A visitor with no login calls ops only on `/public/op/<name>`: the Worker runs every call there as `everyone`, whatever token it carries, refuses `/public/op/passkey/*`, and refuses all of it in Lockdown. The reconciler gives `KITSHN_HOST/public/op` a Bypass app (`kitshn public op`) while an active `everyone` Wire holds more than `view` or names `ops`, outside Lockdown. An Ask of `asks: everyone` needs no public path: under Guardrail 2 only a signed-in leaf whose own Wires run the call answers it, and it reads, lists and answers it on the usual authenticated routes.
- **Owners (no admin path):** The rule has no special case for an owner. An owner is a Member with `control` on the Room `kitshn`, which every Room and card inherits. A full Wire there (`ops == null`) covers every op and opens every site. A Wire with `ops: ["*"]` there covers every op and opens no site: agents, machines and device tokens hold this one. So every check for an owner names an op (`control` on `kitshn` for that op), never the full level. A kernel route that is no op checks the op that gives the same thing (`state.read` for a read of the whole map), or a name of its own in the shape of an op name (`machine.reset`, `machine.read`, `change.read`, `layout.set`, `session.sign_out_all`, `zone.expose`).
- **Kernel mutation gates (no magical hardcodes):**
  - `card.move` (Room A → Room B): requires `control` on the card **and** `control` on destination Room B.
  - `room.move` (Folder reparent): requires `control` on the Folder and destination Room.
  - `wire.set`: requires `control` on the target Room/Card.
  - `card.delete` / `room.delete`: requires `control` on the target. A place that still runs cards, and a non-empty Room or Folder stay.
  - `machine.join`: requires `control` on the Room of the new place card (`kitshn` when it names none). `everyone` never joins a machine.
  - A new top-level Room (`room.create`), `member.set`, `member.delete`, `pause.set` and `room.turn_into_room`: require `control` on `kitshn`. A creator whose Wires do not already run every op of the new top-level Room (`control` with `ops: null` or `ops: ["*"]`, timed or not), such as a holder of `ops: ["room.create"]` or of an approved Ask, gets a direct full `control` Wire on it in the same change, so Undo takes both back. That Wire takes both its expiry and `needsPasskey` from one covering grant of this session (never combining permanent with no-passkey across separate grants). `everyone` gets none. `member.delete` also deletes the Wires of the Member and its place in identities and Member sets; it keeps `everyone`, a machine whose place card exists, a token (`device.revoke` also deletes its Access service token), and a Member that approves a Wire (`asks`), also as the last leaf of an approver set. Undo brings back the Member, its Wires and its set places, not its Asks.
  - Approvers cannot grant above their own level.
- **Zone cards:** Each DNS zone of kitshn (`KITSHN_ZONE`, `KITSHN_ZONES`) has a kernel-made card of kind `zone` with the fixed id `zone-<zone with "." as "_">`. The object makes a missing one in `Private` when it starts and never moves an existing one, so an owner can move and wire it. An op cannot create one, and `card.delete` refuses the card of a configured zone. A hostname that a card does not hold yet (in its body or as a daemon exposure) needs `use` on the card of its longest zone, for the op that claims it: `card.create`, `card.set_data`, `deploy.ensure_card`, `deploy.preview_ensure`, `deploy.compose_start` and `cf-app.deploy`. In `deploy.ensure_card` the zone cards are part of the first deploy's gate: a caller that asks for the rest also asks for a zone card that it lacks outright, under the same approvers, so one Ask covers the card and its hostnames, and a timed approval grants the zone on the zone card itself. A caller that runs the rest outright and lacks the zone is refused, as for a missing Room. The other deploy ops need a standing Wire that runs at once. A hostname that the card holds needs nothing, so a redeploy never needs a zone grant. A preview card needs nothing in a zone where its app card holds a hostname, when the claimer controls that app; only `deploy.preview_ensure` writes `previewOf`, and `card.create` and `card.set_data` refuse it. Owners hold `control` on every zone card through `kitshn`. A machine (a bare plugin call or a daemon exposure) claims when its own place leaf holds a standing `use` Wire on the zone card, or when `machine.joinedBy` does under `machine.joinedPasskey` (the passkey state proved at `machine.join`; a daemon cannot tap one on its own). A machine with no `joinedBy` joined through the owner-only route before it was recorded and claims as before. A hostname in no zone card stays as before.
- **Two guardrails:**
  1. Tokens, repos, machines and `everyone` on a `needsPasskey: true` Wire get nothing from it.
  2. No approval chains: an approver needs a Wire that runs the call at once (answering an Ask never triggers another Ask), and grants no more than it holds. A caller may answer its own Ask only so, such as from a passkey session (a step-up).
- **Lockout guard (K-105):** Runs on every Member set edit and Wire edit; timed Wires, `ops`-scoped Wires, and `asks` Wires do not count toward keeping the Room `kitshn` reachable by a person.

### 2.3 Requests & Approvals (`Asks`)
- **One-shot call (K-1714 re-send):** Approves `(op, target, argsHash)` once. `argsHash` is a keyed HMAC (a key from the Worker secret `KITSHN_STORES_KEY`) of the Ask text and the whole input, so a re-send with any other input asks again. The Ask text comes from the template of the op (`OpSpec.ask`, `kernelOps[op].ask`, the exec ops), and a secret field shows as `(hidden)`. Fields that each call sends anew, such as a Session key, stay out of the binding (`unbound`); the Pass binds them. Secret outputs and upload bodies are never stored in `asks`. The rule re-checks at execution time.
- **Scoped access & duration upgrade:** On *any* Ask (even a one-shot blocked call), the approver can choose `Once`, `15m`, `1h`, `24h`, or `∞`, plus target scope (`This card` default vs. `Whole Room`) and op scope (`This op` default vs. `Full level`). Approving a timed/permanent window creates a real **Wire** *and* approves the waiting call in one transaction, so future matching calls auto-approve until `endsAt`.
- **Anti-spam & expiry:** Deduplicate pending Asks per `(caller, target, scope, argsHash)` and cap active pending Asks per caller (10). Timed Wire expiry folds into the existing single DO alarm (never overwriting an earlier due time, never throwing), caps Access `session_duration` to remaining time, and revokes affected sessions on expiry (K-409).

### 2.4 Preview gating & secrets
- One `repo` card/Member per repository (no per-branch chips).
- The `github` edge plugin gates PR previews by OIDC event and `actor`. By default (`previewTrust: "same-repo"`), same-repo `pull_request` OIDC runs pass (GitHub never mints OIDC tokens for fork PRs on `pull_request`), while `pull_request_target` requires an explicitly trusted actor or `github.rerun_on_allow`. Each `repo` card can override `previewTrust` (`"same-repo"` | `"strict"`), `trustedActors`, and `blockedActors`, and Worker env vars (`DEPLOY_PREVIEW_TRUST`, `DEPLOY_TRUSTED_ACTORS`) set global defaults. Blocked runs receive `403` with the actor and run id.
- High-sensitivity `secret-store` cards (or keys) also have an optional **`allow in previews`** toggle and optional preview override values.

---

## 3. Two paths to a machine: direct and relay

Bytes between a caller and a machine never pass through the Durable Object or `/connect`. A command, a shell, a forwarded port or a log tail flows in a **Session**: one WebSocket to the session endpoint of the daemon, with binary frames in the layout of Kubernetes `v5.channel.k8s.io` (a channel byte, then a stream id) and credit per stream (`session.ts` of `@kitshn/core`). An op that moves bytes answers a **Pass** (K-1779). The client proves the key that the Pass names, and the daemon redeems the Pass over `/connect` for the job spec that the Worker stored, so a client never names an argv or a port.

| | Direct | Relay |
| --- | --- | --- |
| **For** | The CLI, machines and agents | Browsers: live logs and Job output on the map |
| **Route** | The session host of the machine (`kitshn-s-<placeId>.<zone>`, K-637) through its tunnel. A caller with no credential of its own dials through the link proxy of its daemon (`link.sock`, K-1609), which also carries the HTTP of a local plugin such as T3 to the cards that its machine reaches | `/session` on the admin host. The Worker takes the session host from the stored Pass, never from the browser, adds its own service token and passes the socket through, so a Worker deploy does not close it |
| **Access** | The app `kitshn sessions` admits every kitshn member (section 2.2); the Pass decides | The caller's login on the admin host |
| **Stored** | A `jobs` row and the hash of the Pass; the output stays in the spool of the machine (K-639) | The same |

There is no relay through the Durable Object: when the direct path fails (for example a blocked port 7844), the daemon says why in `status.sessionProblem`, which `kitshn status` and the map show. Both ends of a Session send a keepalive every 30 s, because Cloudflare drops a connection that is idle for 100 s. A daemon that hears nothing from kitshn for 2 minutes (the lease) closes its interactive Sessions, and a Wire that goes away closes the Sessions that need it.

---

## 4. Logs, Backups, and Jobs

- **Jobs are NOT GitHub Actions.** GitHub Actions owns CI (compile, test, build, DAGs). A kitshn `Job` tracks one remote action: a deploy, a backup or a restore, a teardown, or a process or Session on a machine (`exec.run`, `exec.ssh`, `exec.forward`, `ports.connect`, an Action, a `session` plugin op). A process runs in a job-shim, in its own session and process group (a Job Object on Windows), so it outlives its Session and a restart of the daemon, and it ends `succeeded`, `failed`, `canceled` or `lost` with its real exit code. Its output goes to a spool on the machine (K-639), never to SQLite: a Session carries it live, and `jobs.output` reads the spool.
- **Logs:** Not a kernel primitive. Plugins declare `<plugin>.logs` (`call` at `use`) and `<plugin>.logs_live` (at `use`). `cf-app` returns the direct Cloudflare tail WebSocket URL (0 Worker requests); `compose.logs_live` is a `session` op, so its lines flow in a Session. `kitshn logs <card>` calls `/op/<plugin>.logs`.
- **Metrics and health:** The daemon samples the machine and its Compose apps every 30 s into 24-hour rings in memory, never on disk or in SQLite. With no Compose app it runs no Docker command; with apps, at most `docker ps`, `docker stats` and `docker inspect` per tick, and a tick never overlaps the next. `place.stats` and `compose.stats` (`view`, read ops in `@kitshn/core` `stats-ops.ts`) ask the daemon for a window on demand over `stats` (protocol 4.1) and join the deploys of the window from `jobs`: the map reads on open and on Refresh, never on a timer. The daemon sends a change of the health of a Compose card (`card-health`, and `card-health-sync` after `accepted`, problems only). The Worker keeps the problems in `plugin_kv` (`card-health`, one row per place, written only when the map changes, never in `cards`), adds the ones that a viewer sees to `/api/state` as `cardHealth`, and pushes `card.health` only to the tabs whose viewer sees the card. Each daemon `status` (version, OS, plugins, and `sshProblem`) becomes a `place.status` push to the tabs that see the place card, and `null` when the machine goes offline; it is not in `/api/state`, so the join dialog follows a new machine without polling.
- **Backups:** Keep the restic-to-R2 engine (network-less pinned `restic` container, per-job Unix-socket proxy, 32 MiB packs, 8 GB R2 guard, 03:00 UTC schedule, atomic restore with `before-restore` snapshot). Generalize beyond Compose via plugin capability #7 (`backup: { paths, quiesce?, resume?, stop?, start?, dump? }`), and store backup/restore runs in `jobs` (no separate `backups` table).

---

## 5. Data model (relational SQLite in one Durable Object)

Real SQLite tables (not one opaque JSON blob) so foreign keys, depth ≤ 1 constraints, cycle checks, and an `ends_at` index live in SQLite:

```sql
meta          -- schema version, global settings, pause_mode (off | pause | lockdown)
rooms         -- id, parent_room_id (depth <= 1), name
cards         -- id, kind, place_id, room_id, body (exposures, plugin data)
members       -- id, kind (leaf|set), verifier, external_id, identity (1: a set row that is an identity), body
member_edges  -- set_id, member_id (cycle-checked; an identity holds only leaves, a leaf sits in one identity)
wires         -- id, target_kind (room|card), target_id, who, level, ops, needs_passkey, asks, ends_at (INDEXED)
ui_layout     -- scope, body (grid coords and per-card display settings only — NEVER read by security)
changes       -- id, at, member, summary, patch, undoes (K-1503: 90d / 5,000 revs)
jobs          -- id, place_id, card_id, kind, caller, state, progress, summary (rolling 30d prune)
asks          -- id, caller, shape, target, spec, args_hash, approver, state, expires_at
cf_objects    -- kind, key, desired, applied, error, retry_at (single Cloudflare reconciler)
values        -- encrypted/plain stores (master key outside DO)
plugin_kv     -- plugin_kind, scope_key, blob (opaque provider desired state)
blobs         -- small icons / thumbnails
```

---

## 6. Typed `OpRegistry` & React 19 UI architecture

### 6.1 End-to-end typed operations (Worker, UI, CLI, MCP)
- Every kernel and plugin operation is declared once in `packages/core/src/ops.ts` (and plugin op manifests) with Effect Schema input/output definitions on the server and pure TypeScript types exported via `import type` to the UI (`packages/edge` keeps `effect` out of the client bundle).
- One typed client `op("card.move", args)` handles HTTP `/op/<name>`, passkey route switching (`/op/passkey/<name>`), structured `{ ok, data } | { ok: false, askId } | { ok: false, error }` results, and streams.
- The native MCP server (`/mcp`) and CLI (`@kitshn/kitshn`) derive their tool/command definitions directly from the same `OpRegistry`.
- **Read ops.** An op with `read` writes nothing, so it also runs during a Pause. `plugins.list` and `diagnostics.read` (without a card) need `view` on the Room `kitshn`; `diagnostics.read` with a card needs `view` on that card. `state.read` is a `caller` read: it names no requirement and returns only what `effectiveAudience` gives the caller. A caller whose Wire on `kitshn` covers `state.read` gets the whole map. A caller sees every grant and the History of a card only when it controls the card in full or reads the whole map. The answer schemas are in `packages/edge/src/v3/shared/reads.ts`.
- **Ops that lower access.** During a Pause (K-1504), an op that only takes access away still runs, so an operator can close a leaking card: `card.move` to `Private`, `wire.delete` (also of an `everyone` Wire), `member.delete`, and plugin ops with `lowersAccess` (such as `cf-app.teardown`, `files.delete` and `compose.remove`). The one rule and the passkey check stay, and no new Ask starts. The Worker honours `lowersAccess` only from edge plugins and built-in machine plugins: an external plugin cannot opt out of the Pause.
- **Site metadata.** `GET /api/cards/<cardId>/meta` and `.../favicon` fetch only the address in the card body, never a URL of the request. Every hop (at most 3 redirects) must be `https` (or an explicit `http` address), on the default port, with a public name: no IP literal and no private suffix. A redirect to an Access login stops the read. The answer stays 6 hours in `plugin_kv` (`site_meta`), and the favicon in `blobs`; a favicon is served only when its bytes are an image, and an SVG gets a CSP sandbox.

### 6.2 React 19 + Vite frontend
- **Three Vite entry points:**
  1. **Main Rooms App (`/`):** React 19 + React Compiler, pure CSS with reconciled tick3d tokens (`.claude/skills/kitshn-ui/SKILL.md`), `useOptimistic` for instant Room/Folder/Wire drags, `useActionState` for mutations, Hibernatable WebSocket live sync, and 4 reusable viewers (Address/copy pill, Live Stream Viewer, File upload/preview, Request & Approval card).
  2. **Mobile Approval Route (`/ask/<askId>`):** Standalone Vite entry point (`ask.html`, <= 15 KB gzip route-own code + shared React 19 chunk, never importing the map canvas) so tapping a push notification on a phone loads fast without loading the map.
  3. **Device invite page (`/join/device`):** its own Vite build (`vite.join.config.ts`, base `/join/`), because only `/join` is public in Access and the person who opens an invite link has no login (K-1601).
- **Mobile-first Approval Card:**
  - Fits one phone screen; sticky bottom bar (`Deny` 35% / `Approve · <duration>` 65%, triggers FaceID/TouchID directly if `needsPasskey`, or acts immediately with 5s Undo toast).
  - Duration strip (`[ Once ] [ 15m ] [ 1h ] [ 24h ] [ ∞ ]`), Scope strip (`This card` / `Whole Room`, `This op` / `Full level`), live 1-line Wire preview, auto-advance queue (`ASK 1 OF 3`), post-approval `✓ APPROVED` stamp with countdown and one-click `Revoke now`.
- **One-command demo mode:** `pnpm dev --demo` boots the Worker with in-memory fake machines, cards, asks, and live streams so the full UI and Approval flow can be developed and verified without Cloudflare or Docker.

---

## 7. Cutover & migration plan

1. **Freeze old kitshn (`main`):** Bug fixes only during the `v3` rewrite.
2. **Version-pin shared GitHub workflow** in app repos before the cutover merge (off `@main`).
3. **Pre-cut verification on real data:**
   - Dry-run in-place importer on the daily SQLite export in `workerd`; diff effective audiences old vs. new against an owner-approved allowed-diff list.
   - Staging smoke test on a spare zone + spare machine (Compose, Worker, Files, Game port, Backups).
4. **One cutover release (in-place DO migration):**
   - Importer runs in-place inside the DO (preserving VAPID keys, push subscriptions, sealed GitHub tokens; push subscriptions and the pause also move to their v3 rows) and **adopts existing Cloudflare Access App IDs & AUD tags** so tunnel ingress never breaks.
   - The release (`build:v3`, `dist/kitshn-v3-edge.tar.gz`) keeps the script name `kitshn` and the `KITSHN` binding of the class `Kitshn`. The importer runs on the first start of that object.
   - The new Worker serves public v2 pages and files at their `pages.<zone>` and `files.<zone>` addresses. A private one answers only to a person who holds it, from an Access token of the content login apps (K-1004); anyone else gets 403.
   - New Worker keeps a **minimal old-daemon `/connect` path** (`challenge`, `status`, `update` job only) until every machine reports the new release.
   - New daemon keeps a thin, temporary local-socket shim for old T3 / `claude-proxy` binaries (if cheap) so they can upgrade right after cutover.
5. **Post-cutover:** Remove temporary shims; ship the remote HTTPS plugin runner and extra SSO verifiers.
