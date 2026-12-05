# Plan: bump dependencies and add Dependabot

1. Bump every workspace dependency to the latest version that passes the pnpm release-age policy.
2. Keep the Cloudflare packages on one `workerd`.
3. Remove stale `minimumReleaseAgeExclude` entries and unused dependencies.
4. Add `.github/dependabot.yml` (npm at `/`, github-actions at `/`).
5. Run `pnpm run check` and `pnpm --filter @kitshn/ui build`.

Files: `package.json`, `packages/*/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.github/dependabot.yml`.
