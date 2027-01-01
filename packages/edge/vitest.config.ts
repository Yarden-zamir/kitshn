import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Default to the production Worker so renaming a test cannot silently drop it from the suite.
// Only the tests that need a stand-in Worker opt out.
const dbTests = [
  "test/v3-trigger-levels.test.ts",
  "test/v3-db.test.ts",
  "test/v3-copy.test.ts",
  "test/v3-events.test.ts",
  "test/v3-schema-update.test.ts",
];
const kernelTests = [
  "test/v3-read-budget.test.ts",
  "test/v3-kernel.test.ts",
  "test/v3-devices.test.ts",
  "test/v3-guests.test.ts",
  "test/v3-hidden-machines.test.ts",
  "test/v3-outdated-calls.test.ts",
  "test/v3-panel-reads.test.ts",
  "test/v3-signed-in.test.ts",
  "test/v3-stranger-starts.test.ts",
  "test/v3-recipe.test.ts",
  "test/v3-env-check-rate.test.ts",
  "test/v3-preview-access.test.ts",
  "test/v3-deploys.test.ts",
  "test/v3-first-deploy.test.ts",
  "test/v3-new-app.test.ts",
  "test/v3-older-kitshn.test.ts",
  "test/v3-hidden-repository.contract.test.ts",
  "test/v3-builds.test.ts",
  "test/v3-repo-settings.test.ts",
  "test/v3-own-requests.test.ts",
  "test/v3-run-restarts.test.ts",
  "test/v3-http-actions.test.ts",
  "test/v3-commit-checks.test.ts",
  "test/v3-github-hook.test.ts",
  "test/v3-key-expiry.test.ts",
  "test/v3-live-updates.test.ts",
  "test/v3-passkey-pushes.test.ts",
  "test/v3-driver-move.test.ts",
  "test/v3-cloudflare-waits.test.ts",
  "test/v3-publish.test.ts",
  "test/v3-release-says.test.ts",
  "test/v3-side-by-side.test.ts",
  "test/v3-worker-deploy.test.ts",
  "test/v3-deploy-meets-update.contract.test.ts",
  "test/v3-usage.test.ts",
  "test/v3-connect-again.test.ts",
  "test/v3-held-tunnel.test.ts",
  "test/v3-copies.test.ts",
  "test/v3-return.test.ts",
  "test/v3-history-says.test.ts",
];

// The first test of a file also waits for the start of its Worker, which took more than 5 s on a slow runner.
const testTimeout = 20_000;

export default defineConfig({
  test: {
    // People and agents share a computer. Vitest would take one worker for each processor.
    ...(process.env.CI ? {} : { maxWorkers: 4 }),
    projects: [
      {
        test: { name: "node", include: ["src/**/*.test.ts"] },
      },
      {
        // WP1.3: the v3 schema in its own SQLite Durable Object, without the v2 tables of the Kitshn class.
        plugins: [
          cloudflareTest({
            main: "./test/v3-db-worker.ts",
            miniflare: {
              // A copy of the date in wrangler.v3.jsonc: keep the two the same.
              compatibilityDate: "2026-10-20",
              durableObjects: { V3_DB: { className: "V3Db", useSQLite: true } },
            },
          }),
        ],
        test: { name: "v3-db", include: dbTests, testTimeout },
      },
      {
        // WP2.1: the v3 kernel (router, Durable Object, alarm, WebSocket) with a stand-in identity verifier.
        plugins: [
          cloudflareTest({
            main: "./test/v3-kernel-worker.ts",
            miniflare: {
              // A copy of the date in wrangler.v3.jsonc: keep the two the same.
              compatibilityDate: "2026-10-20",
              r2Buckets: ["RELEASE_BUCKET"],
              durableObjects: { KITSHN_V3: { className: "TestKitshnV3", useSQLite: true } },
              // The name of the version that leaves its database (scripts/older-database.mjs).
              bindings: { LEAVES: process.env.KITSHN_LEAVES ?? "" },
            },
          }),
        ],
        test: {
          name: "v3-kernel",
          setupFiles: ["./test/no-samples.ts", "./test/whole-reads.ts"],
          include: kernelTests,
          testTimeout,
        },
      },
      {
        // WP5.2A: the production v3 Worker with its own config, the localhost demo, real Access tokens and `/connect`.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.v3.jsonc" },
            miniflare: {
              bindings: {
                KITSHN_HOST: "kit.example.com",
                KITSHN_ZONE: "example.com",
                KITSHN_VERSION: "3.0.1",
                KITSHN_V3_BACKUP: "1",
                KITSHN_BACKUP_KEY: "test-backup-key",
                KITSHN_STORES_KEY: "test-stores-key-with-at-least-32-characters",
                ACCESS_TEAM_DOMAIN: "team.example.com",
                ACCESS_ADMIN_AUD: "admin-aud",
                ACCESS_CONNECT_AUD: "connect-aud",
                ACCESS_AGENT_AUD: "agent-aud",
                DEV_IDENTITY: "owner@example.com",
                DEV_DEMO: "1",
                // A longer run of v3-gives-what-it-holds.test.ts: how many maps, and the seed.
                GIVES: process.env.GIVES ?? "",
                MORE: process.env.MORE ?? "",
                LEAVES: process.env.KITSHN_LEAVES ?? "",
                // Only a request on the real host bootstraps owners; a localhost request seeds the demo first.
                OWNER_EMAILS: "Owner@Example.com, second@example.com",
              },
            },
          }),
        ],
        test: {
          name: "v3-e2e",
          setupFiles: ["./test/no-samples.ts", "./test/whole-reads.ts"],
          include: ["test/**/*.test.ts"],
          exclude: [...dbTests, ...kernelTests],
          testTimeout,
        },
      },
    ],
  },
});
