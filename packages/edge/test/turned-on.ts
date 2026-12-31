// A kitshn that has changed over to combined approvals, as every kitshn does right after its update.
import { createLocalJWKSet, type JSONWebKeySet } from "jose";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { getMeta, putMeta } from "../src/v3/db/store.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";

/** Does nothing where kitshn has said already whether they are on. */
export function turnOn(storage: DurableObjectStorage): void {
  const { sql } = storage;
  // As migrateV3 makes it, which has not run yet for a new kitshn.
  sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  if (getMeta(sql, IDENTITY_SWITCH_KEY) !== null) return;
  migrateV3(storage, "activate-identity");
  beginProjectionDrain(sql, 0, true);
  putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
}
/** The login of `https://kit.example.com`, and a passkey login that Cloudflare always confirms. */
export const testBindings = (keys: JSONWebKeySet) => ({
  installation: "home",
  origin: "https://kit.example.com",
  issuer: "https://team.example.com",
  adminAudience: "admin-aud",
  passkeyAudience: "step-aud",
  keys: createLocalJWKSet(keys),
  passkeyPolicyConfirmed: () => true,
});
