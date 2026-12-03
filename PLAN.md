# v3 plugin contract: attestation, plugin socket, Worker pushes

Owner files: packages/edge/src/core/machine.ts, packages/core/src/compile.ts, packages/daemon/src/v3/{protocol,socket,daemon,link,grants,connect,machine-cli,main}.ts,
packages/kitshn/src/v3/client.ts, packages/edge/src/v3/kernel/{connect,do}.ts, packages/edge/src/v3/worker.ts, docs/v3/architecture.md, tests.

1. Shared attestation helpers (sign/verify, subject/plugin/ttl rules) in @kitshn/edge/machine.
2. Daemon plugin socket: allowlist, attest, call-op (bare restriction), reach-changed, register peers, check place+reason.
3. Worker: attested sub-identity on /op and /mcp (auto leaf), machine token caller, plugin header restriction.
4. Worker ConnectBridge: access + reach pushes, state-set in plugin_kv with rev.
5. CLI gate: KITSHN_ATTEST / KITSHN_TOKEN / --as-machine.
6. Docs + tests, pnpm run check, builds.
