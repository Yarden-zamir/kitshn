# WP2.3 — plugin contract and the 5 built-in edge plugins

Files owned: `packages/edge/src/v3/plugins/**` only.

1. `contract.ts`, `registry.ts`: the 8 capabilities, namespaced op names, duplicate checks.
2. `cf-access.ts`: Access JWT verifier (`person`, `token`, passkey AUD per K-1723).
3. `github.ts`: OIDC verifier with the preview `actor` gate, `github.mint_token`, `github.rerun_on_allow`.
4. `stores.ts`: AES-256-GCM `secret-store`, plain `value-store`, `list`/`read`/`inject`/`set`/`delete`, preview toggle and overrides.
5. `cf-app.ts`: card `cf-app`, exposure `worker`, `deploy`/`teardown`/`logs`/`logs_live` (direct tail URL).
6. `files.ts`: cards `file`/`site`, exposure `r2`, `publish` (stream to R2), `delete`.
7. Tests next to each file; `pnpm run check` green.
