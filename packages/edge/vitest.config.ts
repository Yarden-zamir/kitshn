import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A GitHub App key for the tests; the tests stub every GitHub call, so it signs only test tokens. */
const githubAppKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

export default defineConfig({
  test: {
    projects: [
      {
        // The UI tests render Preact components (menu.test.ts).
        oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
        test: { name: "node", include: ["src/**/*.test.ts"] },
      },
      {
        // The Worker and its Durable Object, in workerd through Miniflare.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // The tests check real Access tokens, so they turn off DEV_IDENTITY of a local .dev.vars.
            miniflare: {
              bindings: {
                KITSHN_HOST: "kit.example.com",
                KITSHN_ZONE: "example.com",
                ACCESS_TEAM_DOMAIN: "team.example.com",
                ACCESS_ADMIN_AUD: "admin-aud",
                ACCESS_AGENT_AUD: "agent-aud",
                ACCESS_DEVICE_AUD: "device-aud",
                KITSHN_HELP_PAGES: "1",
                ACCESS_CONNECT_AUD: "connect-aud",
                KITSHN_BACKUP_KEY: "test-backup-key",
                DEV_IDENTITY: "",
                DEV_DEMO: "",
                GITHUB_APP_ID: "1",
                GITHUB_APP_KEY: githubAppKey,
              },
            },
          }),
        ],
        test: {
          name: "workers",
          include: ["test/**/*.test.ts"],
          exclude: ["test/deploy-worker.test.ts", "test/v3-*.test.ts"],
        },
      },
      {
        // WP1.3: the v3 schema in its own SQLite Durable Object, without the v2 tables of the Kitshn class.
        plugins: [
          cloudflareTest({
            main: "./test/v3-db-worker.ts",
            miniflare: {
              // Known limit: a copy of the date in wrangler.jsonc. Revisit when the v3 Worker gets its own config.
              compatibilityDate: "2026-10-20",
              durableObjects: { V3_DB: { className: "V3Db", useSQLite: true } },
            },
          }),
        ],
        test: { name: "v3-db", include: ["test/v3-db.test.ts"] },
      },
      {
        // WP1.4: the in-place v2 to v3 importer, in a SQLite Durable Object that each test fills from the v2 migrations.
        plugins: [
          cloudflareTest({
            main: "./test/v3-migrate-worker.ts",
            miniflare: {
              // Known limit: a copy of the date in wrangler.jsonc. Revisit when the v3 Worker gets its own config.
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
              // Known limit: a copy of the date in wrangler.jsonc. Revisit when the v3 Worker gets its own config.
              compatibilityDate: "2026-10-20",
              durableObjects: { KITSHN_V3: { className: "TestKitshnV3", useSQLite: true } },
            },
          }),
        ],
        test: { name: "v3-kernel", include: ["test/v3-kernel.test.ts", "test/v3-devices.test.ts"] },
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
                KITSHN_BACKUP_KEY: "test-backup-key",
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
        test: { name: "v3-e2e", include: ["test/v3-e2e.test.ts"] },
      },
      {
        // K-806: Worker deploys through the deploy steps, against a fake of the Cloudflare API, so this project
        // has an API token and a trusted GitHub owner, which the other tests must not have.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                KITSHN_HOST: "kit.example.com",
                KITSHN_ZONE: "example.com",
                ACCESS_TEAM_DOMAIN: "team.example.com",
                ACCESS_ADMIN_AUD: "admin-aud",
                ACCESS_AGENT_AUD: "agent-aud",
                ACCESS_CONNECT_AUD: "connect-aud",
                KITSHN_BACKUP_KEY: "test-backup-key",
                DEV_IDENTITY: "",
                DEV_DEMO: "",
                CLOUDFLARE_API_TOKEN: "test-token",
                // K-1209: these deploys run during a host move.
                KITSHN_OLD_HOST: "old.example.com",
                CLOUDFLARE_ACCOUNT_ID: "acct",
                CLOUDFLARE_ZONE_ID: "zone",
                DEPLOY_OWNER_IDS: "1",
              },
            },
          }),
        ],
        test: { name: "deploys", include: ["test/deploy-worker.test.ts"] },
      },
    ],
  },
});
