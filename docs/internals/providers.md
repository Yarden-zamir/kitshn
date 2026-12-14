# Providers and the local interface

The [registry](../../packages/edge/src/v3/plugins/registry.ts) connects trusted platform providers and workload adapters. External programs use the [local plugin socket](../v3/architecture.md#14-the-local-plugin-socket) and [protocol](../../packages/daemon/src/v3/protocol.ts).

## Trust boundaries

- **providers/resource-dispatch** A workload driver owns operations and exposures. A Card look selects presentation only. The [registry test](../../packages/edge/src/v3/plugins/registry.test.ts) routes a Site even when a different presenter draws its Card.
- **providers/manifest-scope** A socket integration names operations in its own namespace. It checks visitors and receives grant changes only for Cards with its own external capability. A removal sends one final change. The [socket tests](../../packages/daemon/src/v3/socket.test.ts) cover refusal and revocation. An integration can send a display label and a glyph name in `presentation`. Neither field changes access.

The [driver contracts](../../packages/core/src/drivers.ts) identify the adapter for each placement and the operations that supply logs. The [edge tests](../../packages/edge/src/v3/kernel/plugin-capabilities.test.ts) check the target, operation, level, transport and Pause flag against a machine report. Only platform identity providers can verify a request.

Run `bun packages/edge/scripts/generate-contracts.ts` after a schema change. Add `--check` to detect drift. The generator reads the built-in schemas, emits the [operation reference](../reference/operations.md) and client types, and updates the standalone recipe declarations. External integrations retain runtime validation and stay outside the generated client.

## Rules

- **K-701** The plugin socket and the link socket of daemon v3 check no user id of a peer: the file mode is the only gate. By default both are 0600 in the private data folder of the daemon. `KITSHN_PLUGINS_SOCKET_GROUP` opens them to one group at 0660, on a dedicated path. Known limit: every process of an allowed OS user can connect. Revisit with a peer check when agents run as their own users. The loopback mesh is on by default (port 4783), so any OS user of the machine reaches the cards of its reach list with the machine's token; `KITSHN_MESH_PORT=off` turns it off on a shared machine.
- **K-706** The [compiler](../../packages/core/src/compile.ts) builds a grant table for the Cards at each place. The daemon answers an integration's `check` from its [leased policy](machines.md#machine-authority). Only full-level grants for supported identities reach the table. The kernel checks Wires with `ops` or `asks` when the caller requests an operation.
- **K-718** The GitHub App token that starts a workflow run again holds only the Actions permission, for one repo, which kitshn names by its id and never by a name that a rename can take over. The bootstrap stores the GitHub App id and key as Worker secrets. kitshn 2 agent keys are gone. Known limit: the bootstrap still makes the `/agent` Access application, and v3 serves no route behind it. Revisit when the bootstrap drops it.
- **K-723** A PR build of kitshn gets its own prerelease, `pr-<n>-<sha12>`, for the CI of a plugin in another repo. Its tag is never an `edge-<sha12>`, so no deploy, join or daemon update picks it up, and it never touches the rolling `edge` release.
- **K-724** The daemon names its protocol in the challenge answer and status. The [Worker](../../packages/edge/src/v3/kernel/connect.ts) limits a signed daemon with a different major version to the update path. Without a key, only legacy daemons report status. The v3 daemon waits for a rekey (K-1708). A compatible major version alone does not prove support for [leased policy](machines.md#machine-authority).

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
