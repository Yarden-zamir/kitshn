# WP3.1 + WP3.2: daemon v3 (`/connect`, local socket, machine plugins, backup)

Owned files: `packages/daemon/src/v3/**` (plus the `@kitshn/core` workspace dependency in `packages/daemon/package.json`).

1. `protocol.ts`, `frames.ts`: typed `/connect` and local-socket messages, binary stream frames.
2. `grants.ts`: grant table from `placeGrantTable`, `check`, change listeners.
3. `connect.ts`: challenge answer, op dispatch (call + stream), grants sync, state relay, legacy subset.
4. `link.ts`: Path A peer proxy (reach list + machine token).
5. `socket.ts`: Unix socket / named pipe plugin server (`register`, `check`, `link`, `state`, `grants-changed`, external ops such as `logs`).
6. `plugins/`: `compose`, `localhost`, `ports`, `exec` with an injected command runner.
7. `backup.ts`: restic engine (`dump` path, two-pass `quiesce`/`resume` with crash marker, restore with `before-restore`).
8. Tests for each part, `pnpm run check` green.
