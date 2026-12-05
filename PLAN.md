# Plan: remove the legacy kitshn 2 code (#382)

- [ ] Map every v3 import of kitshn 2 code
- [ ] edge: move the helpers that v3 uses, delete `src/worker`, `src/ui`, `src/core`, the v2 tests, configs and scripts
- [ ] daemon: keep `join`, `rekey`, `service`, `skill`, `servers`; delete the rest of the kitshn 2 daemon
- [ ] kitshn: delete the kitshn 2 CLI files that v3 does not import
- [ ] delete `packages/local`, `packages/contract`, `.github/workflows/kitshn2-deploy.yml`
- [ ] dependencies, lockfile, `pnpm run build` builds v3
- [ ] AGENTS.md and docs
