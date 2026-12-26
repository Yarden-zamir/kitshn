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
- **providers/audience-bound-attest** kitshn takes no attestation that carries `aud`, and signs none. Until [#909](https://github.com/Yarden-zamir/kitshn/issues/909) a machine signed such a token for one local use, and an older machine still does. As a plain attestation it would act as the subject at `/op`, `/mcp` and a proxy, so `verifyAttestation` refuses it everywhere. For the same reason the daemon refuses an `attest` with `aud` and a `check` with `op` or `attest`, and never answers them as if these fields were not there. A card-call token uses its own signing domain, so neither token passes as the other. [Attestation tests](../../packages/core/src/attest.test.ts)
- **providers/card-call-delegation** A Compose card calls its proxies with `X-Kitshn-Card-Call`: `{ placeId, cardId, proxyId, exp }`, signed with `machine.key` for 60 seconds. The Worker accepts it only when the caller's service token is that place, the card sits on that place and is no preview, a live `uses` link joins the card to the proxy with a string `grantedBy`, and that Member still holds `proxy.call` without an Ask or passkey and `control` on the place. Without the last check, the operator of a joined machine could spend an owner's proxy. A redeploy keeps the `grantedBy` of an unchanged link while its grantor still holds `proxy.call`. The daemon reads `meshProxies` directly, so no host-machine Wire is needed. [Card-call token tests](../../packages/core/src/attest.test.ts)
- **providers/proxy-token-members** An off-mesh proxy token is a `proxy_token` leaf Member with one expiring `use` Wire (`ops: ["proxy.call"]`) on the proxy card, so the map, History, Pause and Wire expiry cover it with no new table. `proxy_token` is a restricted verifier: it never signs in to Access or calls `/op` or `/mcp`, and a copy of kitshn leaves it out, as it does `oauth`. Issuing needs `control` and `proxy.call` on the proxy and an end time (default 30 days, at most 365). The Worker checks the HMAC of `/join/proxy/<proxyCardId>/*` tokens before any Durable Object call, so forged traffic costs no DO request. Every refusal answers the same `403`. [Proxy v2 tests](../../packages/edge/test/v3-proxy-v2.test.ts)
- **providers/card-issues** Plugins report problems of their cards with `card-issue` and `card-issue-sync`, only of the kinds that their manifest declares. The Worker keeps them in `plugin_kv` and compares them on reconnect, so a report that says nothing new costs no write. A viewer ignores an issue kind globally or per card through `notify_mutes`, which hides it in Health and push but never weakens enforcement. [Issue tests](../../packages/edge/test/v3-card-issues.test.ts)
- **providers/accounts-gone** Accounts left kitshn with [#909](https://github.com/Yarden-zamir/kitshn/issues/909). The name `accounts` stays reserved, so a Wire from before can never fit an operation of a new plugin. An update, a copy that comes back and Undo write no such capability and no such right again. A Wire that named only these rights goes, because an empty list must never turn into every operation. [Tests of the old data](../../packages/edge/test/v3-accounts-gone.test.ts)
- **K-706** The [compiler](../../packages/core/src/compile.ts) builds a grant table for the Cards at each place. The daemon answers an integration's `check` from its [leased policy](machines.md#machine-authority). Only full-level grants for supported identities reach this visitor check. A matching grant for a signed-in person also supplies `visitor.leafId` for a client proposal. Public view alone supplies no Member. The kernel checks Wires with `ops` or `asks` when the caller requests an operation.
- **providers/client-grants** A machine link proves the machine's identity. It cannot prove a client's right to use the destination. The [plugin socket](../../packages/daemon/src/v3/socket.test.ts) answers `client-grants` for a local Card with the plugin's own capability. Each row names one operation and destination. The entry Card also receives selected remote destinations. These rows grant no visitor or tunnel access. Pause sets `paused`. Lockdown also removes all rows. Recheck on `grants-changed` and deny access on a socket error or disconnect. The [daemon](../../packages/daemon/src/v3/policy.test.ts) expires rows locally and withdraws all permissions at the lease deadline.
- **K-718** The GitHub App token that starts a workflow run again holds only the Actions permission, for one repo, which kitshn names by its id and never by a name that a rename can take over. The bootstrap stores the GitHub App id and key as Worker secrets. kitshn 2 agent keys are gone. Known limit: the bootstrap still makes the `/agent` Access application, and v3 serves no route behind it. Revisit when the bootstrap drops it.
- **K-723** A PR build of kitshn gets its own prerelease, `pr-<n>-<sha12>`, for the CI of a plugin in another repo. Its tag is never an `edge-<sha12>`, so no deploy, join or daemon update picks it up, and it never touches the rolling `edge` release.
- **K-724** The daemon names its protocol in the challenge answer and status. The [Worker](../../packages/edge/src/v3/kernel/connect.ts) limits a signed daemon from before protocol 4.8, or of another major version, to the update path. Without a key, only legacy daemons report status. The v3 daemon waits until a computer joins again (K-1708). A compatible major version alone does not prove support for [leased policy](machines.md#machine-authority).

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
