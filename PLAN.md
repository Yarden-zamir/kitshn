# PLAN: v3 `kitshn try`, build flag, v3 skill

Owner: `packages/kitshn/**` only.

1. `packages/kitshn/src/v3/try.ts`: run one compose, cf-app or site app locally; local store values from `.env.local` and `--env KEY=VALUE`; clean Ctrl-C and double Ctrl-C; injected process runner.
2. Wire `try` into `packages/kitshn/src/v3/cli.ts` (`--app`, `--port`, `--env`, `--check`).
3. `packages/kitshn/scripts/build.ts --v3` builds `src/v3/bin.ts` to `dist/kitshn-v3.mjs`; the default v2 build stays.
4. `packages/kitshn/skill/SKILL.md` for v3 recipes, commands and exit code 3.
5. `packages/kitshn/src/v3/try.test.ts`.
6. `pnpm run check` green, delete this file.
