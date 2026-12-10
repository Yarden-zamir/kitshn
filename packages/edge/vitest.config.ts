import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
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
        test: { name: "v3-db", include: ["test/v3-db.test.ts", "test/v3-events.test.ts"] },
      },
      {
        // WP1.4: the in-place v2 to v3 importer, in a SQLite Durable Object that each test fills from the v2 migrations.
        plugins: [
          cloudflareTest({
            main: "./test/v3-migrate-worker.ts",
            miniflare: {
              // A copy of the date in wrangler.v3.jsonc: keep the two the same.
              compatibilityDate: "2026-10-20",
              durableObjects: { V3_MIGRATE: { className: "V3Migrate", useSQLite: true } },
            },
          }),
        ],
        test: { name: "v3-migrate", include: ["test/v3-migrate.test.ts"] },
      },
      {
        // WP2.1: the v3 kernel (router, Durable Object, alarm, WebSocket) with a stand-in identity verifier.
        plugins: [
          cloudflareTest({
            main: "./test/v3-kernel-worker.ts",
            miniflare: {
              // A copy of the date in wrangler.v3.jsonc: keep the two the same.
              compatibilityDate: "2026-10-20",
              durableObjects: { KITSHN_V3: { className: "TestKitshnV3", useSQLite: true } },
            },
          }),
        ],
        test: {
          name: "v3-kernel",
          include: [
            "test/v3-kernel.test.ts",
            "test/v3-devices.test.ts",
            "test/v3-recipe.test.ts",
            "test/v3-deploys.test.ts",
            "test/v3-http-actions.test.ts",
            "test/v3-key-expiry.test.ts",
            "test/v3-driver-move.test.ts",
          ],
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
                // Only a request on the real host bootstraps owners; a localhost request seeds the demo first.
                OWNER_EMAILS: "Owner@Example.com, second@example.com",
              },
            },
          }),
        ],
        test: {
          name: "v3-e2e",
          include: [
            "test/v3-e2e.test.ts",
            "test/v3-active-site.test.ts",
            "test/v3-endpoint.test.ts",
            "test/v3-clipboard.test.ts",
            "test/v3-drops.test.ts",
            "test/v3-events-connect.test.ts",
            "test/v3-scheduled-actions.test.ts",
            "test/v3-github-webhook.test.ts",
          ],
        },
      },
    ],
  },
});
