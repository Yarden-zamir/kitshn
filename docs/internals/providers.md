# Plugins and the local interface

In kitshn 2, a provider was a program on a machine, such as T3 Code, that added resource kinds through the daemon. In v3 it is an external plugin on the plugin socket: [architecture.md section 1.4](../v3/architecture.md#14-the-local-plugin-socket) is the contract, and `packages/daemon/src/v3/protocol.ts` holds the schemas. This file holds the K-7xx rules that code still cites.

## Rules

- **K-701** The plugin socket and the link socket of daemon v3 check no user id of a peer: the file mode is the only gate. By default both are 0600 in the private data folder of the daemon. `KITSHN_PLUGINS_SOCKET_GROUP` opens them to one group at 0660, on a dedicated path. Known limit: every process of an allowed OS user can connect. Revisit with a peer check when agents run as their own users. The loopback mesh is on by default (port 4783), so any OS user of the machine reaches the cards of its reach list with the machine's token; `KITSHN_MESH_PORT=off` turns it off on a shared machine.
- **K-706** The Worker pushes each daemon the grant table of every card of its place (`placeGrantTable` in `@kitshn/core`), on connect and on each change of the graph or of the reconciler. The daemon answers `check` for its plugins from that table, so no plugin parses an Access token or evaluates a Wire. Only full-level grants with no `asks`, of persons, tokens and places, reach the table. The `/op` middleware alone enforces a Wire with `ops` or `asks`.
- **K-718** The GitHub App token that starts a workflow run again holds only the Actions permission, for one repo, which kitshn names by its id and never by a name that a rename can take over. The bootstrap stores the GitHub App id and key as Worker secrets. kitshn 2 agent keys are gone. Known limit: the bootstrap still makes the `/agent` Access application, and v3 serves no route behind it. Revisit when the bootstrap drops it.
- **K-723** A PR build of kitshn gets its own prerelease, `pr-<n>-<sha12>`, for the CI of a plugin in another repo. Its tag is never an `edge-<sha12>`, so no deploy, join or daemon update picks it up, and it never touches the rolling `edge` release.
- **K-724** The daemon names its protocol in its challenge answer and in each status, and `kitshn version --json` carries `protocol`. A daemon that names none reads as protocol 2. From a daemon of another protocol, or one with no key, the Worker reads only the version in `status` and the `jobResult` of an update, and it sends only `accepted` and the `update` job (K-627). So a release with a new protocol still reaches every machine.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-709** A resource kind can carry a desired state: a JSON value of at most 64 KB that kitshn stores and pushes to every machine with that provider, without reading it. A value has a shared part, one part per machine and one part per circle. Each machine gets only the shared part, its own part and the parts of the circles that hold a card of that provider on it. A provider may send a JSON Schema of the value, so the map can edit it with generic controls. kitshn does not validate a value against the schema: the provider validates what it applies. A provider never puts a secret in desired state, because an agent reads it with "reads" (K-1730). History records each change, without Undo. `desired-init` writes a part only when it is absent, atomically with owner edits; an empty object is present. A distinct message type makes older daemons and Workers refuse initialization without writing. kitshn checks the kind against the last provider report, so the daemon sends a waiting report before it forwards `desired-set` or `desired-init`.

  | Kind          | Levels             | Notes                                                                       |
  | ------------- | ------------------ | --------------------------------------------------------------------------- |
  | `t3.app`      | view, use, control | The T3 apps of one machine. The levels map to the scopes "read", "standard" and "admin". |
  | `t3.thread`   | view, send         | One thread through upstream guest links.                                    |
  | `t3.settings` | none               | Settings and themes as desired state (K-709). Not shareable.         |

  A provider kind names its own word for each kitshn level, and a circle level maps to it by K-206. A link from machine A to machine B is B's `t3.app` card shared to a circle that holds A (K-1609). Exec on B is the effect "runs" of A (K-722). The kind `t3.agents` is gone (migration 42). A registration that changes the levels of a kind changes what its shares give, so History records it.
- **K-722** Exec on another machine runs through kitshn, streamed, with no link. An agent on machine A sends `exec` with the target B, the command, a folder, a timeout (1 to 3,600 seconds) and its `KITSHN_ATTEST`. The answer is `running`, `waiting` with a proposal, or `ended`. Rules:
  - Output flows only within the caller's credit (1 MiB at the start), so the process on B blocks on a full pipe and no hop buffers more. Exactly one `exec-exit` ends the run.
  - The effect is "runs" of A (K-1730). With no mode set, the run asks the Owner, and "off" refuses.
  - kitshn picks the provider on B from the cards that A controls on B, never from A. With several, A names one in `targetProvider`.
  - On B the command runs as the exec user of that provider, never as the daemon user where they differ, because the daemon user holds the machine key. A non-root daemon runs it through one sudo rule for `/usr/local/lib/kitshn/exec`, which root installs with `kitshn exec install`. So a broken provider never blocks a repair. Without the rule, the provider's bridge runs it.
  - Each run starts in `/` with a small environment and its own process group, and no profile runs. A run ends with its main process, and B ends the rest of the group, so a background process never keeps a run open.
  - kitshn keeps each run in a table and relays each frame. An offline B ends the run at once. A daemon without `protocol-2` refuses it. History records each run at its end (K-1610).
  - Known limit: Windows has no process groups, so a kill ends only `powershell.exe`. Revisit when Windows runs exec in use.
