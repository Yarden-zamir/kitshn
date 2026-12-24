# Providers and the local interface

The [registry](../../packages/edge/src/v3/plugins/registry.ts) connects trusted platform providers and workload adapters. External programs use the [local plugin socket](../v3/architecture.md#14-the-local-plugin-socket) and [protocol](../../packages/daemon/src/v3/protocol.ts).

## Trust boundaries

- **providers/resource-dispatch** A workload driver owns operations and exposures. A Card look selects presentation only. The [registry test](../../packages/edge/src/v3/plugins/registry.test.ts) routes a Site even when a different presenter draws its Card.
- **providers/manifest-scope** A socket integration names operations in its own namespace. It checks visitors and receives grant changes only for Cards with its own external capability. A removal sends one final change. The [socket tests](../../packages/daemon/src/v3/socket.test.ts) cover refusal and revocation. An integration can send a display label and a glyph name in `presentation`. Neither field changes access.

The [driver contracts](../../packages/core/src/drivers.ts) identify the adapter for each placement and the operations that supply logs. The [edge tests](../../packages/edge/src/v3/kernel/plugin-capabilities.test.ts) check the target, operation, level, transport and Pause flag against a machine report. Only platform identity providers can verify a request.

Run `bun packages/edge/scripts/generate-contracts.ts` after a schema change. Add `--check` to detect drift. The generator reads the built-in schemas, emits the [operation reference](../reference/operations.md) and client types, and updates the standalone recipe declarations. External integrations retain runtime validation and stay outside the generated client.

## Rules

- **K-701** The plugin socket and the link socket of daemon v3 check no user id of a peer: the file mode is the only gate. By default both are 0600 in the private data folder of the daemon. `KITSHN_PLUGINS_SOCKET_GROUP` opens them to one group at 0660, on a dedicated path. Known limit: every process of an allowed OS user can connect. The loopback mesh (port 4783) adds the machine's token, so the map controls it per machine with `place.set_mesh` (`loopback` or `off`, `control` on the machine; existing machines stay `loopback`). A local `KITSHN_MESH_PORT=off` always wins, and the daemon reports the effective mode, never the desired one alone. On Linux the mesh matches each connection to the client-side row of `/proc/net/tcp` or `/proc/net/tcp6` and refuses another uid or a missing row; status reports `uidCheck: "enforced"`, which the map and CLI label "Blocks other OS users". macOS and Windows report `"unsupported"` ("Other OS users not checked"). Known limit: neither mode separates processes of the daemon's own OS user, including same-uid containers and rootless Docker forwarders, which can also read `machine.key` (K-1702). Attestation narrows such a process by cooperation only. Revisit when agents run as their own users by default. [Mesh tests](../../packages/daemon/src/v3/mesh.test.ts)
- **providers/attested-local-tools** `kitshn mcp` offers `local_mesh_*` tools only to an unattested caller, because both local routes add the machine's token. With `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE` set, it lists no local tool and sends their calls to kitshn, so a thread that the daemon narrowed cannot spend the machine's grants through the mesh or `link.sock`. An unattested caller prefers `link.sock`, so the tools work when the map turns the mesh off. [MCP bridge tests](../../packages/kitshn/src/v3/mcp-stdio.test.ts)
- **providers/audience-bound-attest** An attestation may carry `aud`. The plugin socket `forward` and `/proxy/<cardId>` refuse any attestation with `aud`, and `check` accepts one only when `aud` is `accounts:<cardId>` of that card. So a local accounts manager cannot replay a thread's attestation to `/op`, `/mcp` or a proxy. A card-call token uses its own signing domain, so neither token passes as the other. [Attestation tests](../../packages/core/src/attest.test.ts)
- **providers/card-call-delegation** A Compose card calls its proxies with `X-Kitshn-Card-Call`: `{ placeId, cardId, proxyId, exp }`, signed with `machine.key` for 60 seconds. The Worker accepts it only when the caller's service token is that place, the card sits on that place and is no preview, a live `uses` link joins the card to the proxy with a string `grantedBy`, and that Member still holds `proxy.call` without an Ask or passkey and `control` on the place. Without the last check, the operator of a joined machine could spend an owner's proxy. A redeploy keeps the `grantedBy` of an unchanged link while its grantor still holds `proxy.call`. The daemon reads `meshProxies` directly, so no host-machine Wire is needed. [Card-call token tests](../../packages/core/src/attest.test.ts)
- **providers/proxy-token-members** An off-mesh proxy token is a `proxy_token` leaf Member with one expiring `use` Wire (`ops: ["proxy.call"]`) on the proxy card, so the map, History, Pause and Wire expiry cover it with no new table. `proxy_token` is a restricted verifier: it never signs in to Access or calls `/op` or `/mcp`, and a copy of kitshn leaves it out, as it does `oauth`. Issuing needs `control` and `proxy.call` on the proxy and an end time (default 30 days, at most 365). The Worker checks the HMAC of `/join/proxy/<proxyCardId>/*` tokens before any Durable Object call, so forged traffic costs no DO request. Every refusal answers the same `403`. [Proxy v2 tests](../../packages/edge/test/v3-proxy-v2.test.ts)
- **providers/accounts-capability** A machine card's `accounts` capability lists account slots, and a paired `external:<plugin>` manager holds the logins on that machine. Provider tokens never reach the Worker, its storage, History or an Ask, and a local call through a slot costs no Worker request. A Wire grants one slot as `accounts.use.<slotId>`. Plugins report problems with `card-issue` and `card-issue-sync` (only declared manifest kinds or `accounts.*`), which the Worker keeps in `plugin_kv` and diffs on reconnect with no SQLite schema version bump. A viewer ignores an issue kind globally or per card through `notify_mutes`, which hides it in Health and push but never weakens enforcement. Pause runs no manager code. [Accounts and issue tests](../../packages/edge/test/v3-accounts-issues.test.ts)
- **K-706** The [compiler](../../packages/core/src/compile.ts) builds a grant table for the Cards at each place. The daemon answers an integration's `check` from its [leased policy](machines.md#machine-authority). Only full-level grants for supported identities reach this visitor check. A matching grant for a signed-in person also supplies `visitor.leafId` for a client proposal. Public view alone supplies no Member. The kernel checks Wires with `ops` or `asks` when the caller requests an operation.
- **providers/client-grants** A machine link proves the machine's identity. It cannot prove a client's right to use the destination. The [plugin socket](../../packages/daemon/src/v3/socket.test.ts) answers `client-grants` for a local Card with the plugin's own capability. Each row names one operation and destination. The entry Card also receives selected remote destinations. These rows grant no visitor or tunnel access. Pause sets `paused`. Lockdown also removes all rows. Recheck on `grants-changed` and deny access on a socket error or disconnect. The [daemon](../../packages/daemon/src/v3/policy.test.ts) expires rows locally and withdraws all permissions at the lease deadline.
- **K-718** The GitHub App token that starts a workflow run again holds only the Actions permission, for one repo, which kitshn names by its id and never by a name that a rename can take over. The bootstrap stores the GitHub App id and key as Worker secrets. kitshn 2 agent keys are gone. Known limit: the bootstrap still makes the `/agent` Access application, and v3 serves no route behind it. Revisit when the bootstrap drops it.
- **K-723** A PR build of kitshn gets its own prerelease, `pr-<n>-<sha12>`, for the CI of a plugin in another repo. Its tag is never an `edge-<sha12>`, so no deploy, join or daemon update picks it up, and it never touches the rolling `edge` release.
- **K-724** The daemon names its protocol in the challenge answer and status. The [Worker](../../packages/edge/src/v3/kernel/connect.ts) limits a signed daemon from before protocol 4.8, or of another major version, to the update path. Without a key, only legacy daemons report status. The v3 daemon waits until a computer joins again (K-1708). A compatible major version alone does not prove support for [leased policy](machines.md#machine-authority).

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, or a field that v3 carries over from kitshn 2.

- **K-709** A resource kind can carry a desired state: a JSON value of at most 64 KB that kitshn stores and pushes to every machine with that provider, without reading it. A value has a shared part, one part per machine and one part per circle. Each machine gets only the shared part, its own part and the parts of the circles that hold a card of that provider on it. A provider may send a JSON Schema of the value, so the map can edit it with generic controls. kitshn does not validate a value against the schema: the provider validates what it applies. A provider never puts a secret in desired state, because an agent reads it with "reads" (K-1730). History records each change, without Undo. `desired-init` writes a part only when it is absent, atomically with owner edits; an empty object is present. A distinct message type makes older daemons and Workers refuse initialization without writing. kitshn checks the kind against the last provider report, so the daemon sends a waiting report before it forwards `desired-set` or `desired-init`.
- **K-722** Exec on another machine runs through kitshn, streamed, with no link. An agent on machine A sends `exec` with the target B, the command, a folder, a timeout (1 to 3,600 seconds) and its `KITSHN_ATTEST`. The answer is `running`, `waiting` with a proposal, or `ended`. Rules:
  - Output flows only within the caller's credit (1 MiB at the start), so the process on B blocks on a full pipe and no hop buffers more. Exactly one `exec-exit` ends the run.
  - The effect is "runs" of A (K-1730). With no mode set, the run asks the Owner, and "off" refuses.
  - kitshn picks the provider on B from the cards that A controls on B, never from A. With several, A names one in `targetProvider`.
  - On B the command runs as the exec user of that provider, never as the daemon user where they differ, because the daemon user holds the machine key. A non-root daemon runs it through one sudo rule for `/usr/local/lib/kitshn/exec`, which root installs with `kitshn exec install`. So a broken provider never blocks a repair. Without the rule, the provider's bridge runs it.
  - Each run starts in `/` with a small environment and its own process group, and no profile runs. A run ends with its main process, and B ends the rest of the group, so a background process never keeps a run open.
  - kitshn keeps each run in a table and relays each frame. An offline B ends the run at once. A daemon without `protocol-2` refuses it. History records each run at its end (K-1610).
  - Known limit: Windows has no process groups, so a kill ends only `powershell.exe`. Revisit when Windows runs exec in use.

## Routing adapters

A [routing adapter](../../packages/core/src/routing.ts) plans a complete set of claims for one operator scope. Its capabilities describe the features the adapter exposes. Planning performs no I/O. The caller checks authority, resolves targets and verifies any later application.

The [Cloudflare planner](../../packages/edge/src/v3/reconcile/plan.ts) accepts existing exposures and returns the desired DNS, Worker, Access and tunnel objects. It keeps the first hostname claim and reports later conflicts. When a card names an address that its machine does not report and kitshn knows no rule for it, the run reads the live rules of that tunnel before it plans. It keeps the rule of such an address with its settings. A rule that kitshn wrote itself counts more than the answer, because an answer can be older. Every other rule follows the map, also one that a person added by hand. A tunnel that kitshn cannot read stays as it is. The [planner tests](../../packages/edge/src/v3/reconcile/plan.test.ts) and the [run tests](../../packages/edge/test/v3-held-tunnel.test.ts) cover held tunnels and Access checks.

The [daemon renderers](../../packages/daemon/src/v3/routing.ts) accept a local `GatewayConfig` and the full list of `GatewayClaim` values. Validate recipe input with `validateGatewayRoute` before attaching the trusted workload target. Only the operator supplies the bind address, allocated ports, allowed hostnames and certificate paths. Keep DNS and certificate renewal external. One certificate must cover all HTTPS names in the scope.

```ts
const fragments = renderGateway(
  {
    provider: "nginx",
    bind: "127.0.0.1",
    dns: "external",
    hostnames: ["*.example.test"],
    httpPort: 8080,
    https: { port: 8443, certificate: "/etc/tls/fullchain.pem", key: "/etc/tls/key.pem" },
  },
  [
    {
      kind: "http",
      hostname: "api.example.test",
      protocols: ["http", "https"],
      pathPrefix: "/events",
      stripPrefix: true,
      streaming: true,
      target: { host: "127.0.0.1", port: 9000 },
    },
  ],
);
```

Reserve the names and listeners before including generated text. The renderer cannot detect claims in unrelated configuration. Include nginx `http` output inside the HTTP context and nonempty `stream` output inside the stream context with the stream module loaded. Import Caddy `http` output at Caddyfile top level. Use an operator scope with automatic HTTPS disabled to prevent implicit redirects or certificate issuance. Stock Caddy refuses TCP. Check the assembled configuration before reload and keep the previous fragments on failure.

- **providers/gateway-claims** Reject the entire local plan on conflicting claims, unsupported features or scope violations. A wildcard covers one label and forwards the original Host. An exact hostname owns all paths on its listener, including a 404 for unmatched paths. The longest matching segment prefix wins. Stripping `/events` sends `/events/live` to `/live` and leaves `/events2` unmatched. The [gateway tests](../../packages/daemon/src/v3/routing.test.ts) cover precedence, streaming, external TLS references and refusal.
