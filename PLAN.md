# WP5.1 — `kitshn/v3` recipe helpers and `/op` CLI

Owned files: `packages/kitshn/src/v3/**`, the `./v3` export in `packages/kitshn/package.json`.

1. [ ] `v3/recipe.ts`: `defineApp` / `defineApps`, one typed field per built-in plugin (`compose`, `cfApp`, `site`, `ports`, `stores`), opaque `plugin: { kind, config }`, `backup`, `validateRecipe`.
2. [ ] `v3/client.ts`: `/op/<name>` and `/op/passkey/<name>`, Run / Ask (`/ask/<askId>` link) / Refuse, byte uploads, byte streams.
3. [ ] `v3/cli.ts`: `check`, `deploy`, `logs`, `share`, `op`.
4. [ ] Tests for the recipe, the client and the CLI against a fake HTTP server.
5. [ ] `pnpm run check` green, delete this file.
