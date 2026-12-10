# Secret log masking (plan, deleted before the final commit)

1. `packages/core/src/secret-mask.ts` (+ test): `expandSecretVariants`, `scrubSecrets`, `createSecretScrubber`, `ghAddMaskLines`, exported from `index.ts`.
2. Daemon: scrub Job spool, Session streams, `WaitResult`, event command and recipe handler output, Compose deploy output (`jobs.ts`, `sessions.ts`, `event-command.ts`, `recipe-handler.ts`, `plugins/compose.ts`).
3. CLI: `kitshn vault run` emits `::add-mask::` under GitHub Actions and scrubs piped child output (`vault.ts`); `remote.ts` masks forwarded `KITSHN_*` secrets; `.github/workflows/kitshn-deploy.yml`.
4. Edge: `github.delete_run_logs` op (`plugins/github.ts`, `github-app.ts`, `github.test.ts`).
5. Docs: `docs/internals/logs-and-backups.md`, `docs/user/local-cli.md`.
