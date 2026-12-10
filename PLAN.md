# Per-card mesh socket and LAN door fixes

1. LanDoors: retry a failed door on the next sync; close removed doors (and their connections) before new ones listen; serialize syncs.
2. Worker (`kernel/connect.ts`): `meshProxies` on the grant table of each Compose card: the `proxy` cards it links with `uses` that the place leaf reaches (`proxyPeer`), none during a Pause.
3. Daemon: `CardMeshSockets` (mesh.ts) serves `$KITSHN_MESH_SOCKET` per card; routes only to its `meshProxies` that are in the live reach list; strips `cf-*` and `x-kitshn-*` headers.
4. Compose rollout injects `KITSHN_MESH_SOCKET` and bind-mounts its folder.
5. Tests, docs (`docs/user/proxies.md`, `docs/v3/architecture.md`).

Files: edge `kernel/connect.ts`(+test), daemon `protocol.ts`, `grants.ts`, `mesh.ts`(+test), `apphost.ts`, `plugins/compose-release.ts`(+test), `lan-doors.ts`(+test), `link.ts` (header filter), `daemon.ts` (wiring).
