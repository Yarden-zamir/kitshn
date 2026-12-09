# CLI usability pass (temporary plan, deleted before merge)

- [ ] Command registry (`packages/kitshn/src/v3/commands.ts`): groups, synopsis, flags, examples, completion kinds
- [ ] Grouped `kitshn --help`, per-command `kitshn <cmd> --help` / `kitshn help <cmd>`, TTY colors, never auth first
- [ ] Actionable errors: not signed in (with exact `--as-machine` re-run), unknown command suggestion, per-command usage on bad args, Ask/passkey/expired login/missing server next steps
- [ ] `findCloudflared()` (KITSHN_CLOUDFLARED, PATH, kitshn data dir, package-manager dirs) + login audit
- [ ] `kitshn completion zsh|bash|fish` + hidden `kitshn __complete` with cached, silent remote completion
- [ ] Daemon binary: route help/completion/`--as-machine` placement, read commands accept `kitshn login`
- [ ] Docs: docs/user/local-cli.md, packages/kitshn/skill/SKILL.md
- [ ] Tests + `TZ=UTC pnpm run check`

Files: packages/kitshn/src/v3/{commands,help,completion,cloudflared,cli,login,remote,common}.ts, packages/daemon/src/v3/{main,machine-cli,cli-shared,setup-cli}.ts, docs.
