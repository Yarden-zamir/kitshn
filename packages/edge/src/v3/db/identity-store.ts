import {
  INITIAL_VERIFICATION_AGE_MS,
  cardTarget,
  roomTarget,
  type CardId,
  type RoomId,
  type WireId,
  type MemberId,
  type PolicyWire,
} from "@kitshn/core/client";
import type { CheckTrust } from "../plugins/signed-check.ts";
import { storageKey } from "./cost.ts";
import { getMeta, identityEnabled, policyGraphRows, type StoredPolicyWire } from "./store.ts";

type Provider = Omit<CheckTrust, "revision">;
export interface TrustSettings {
  readonly defaultAgeMs: number;
  readonly providers: readonly Provider[];
}

/** So many issuers of signed checks can be trusted. */
export const MOST_ISSUERS = 128;
function validate(settings: TrustSettings) {
  const { defaultAgeMs, providers } = settings;
  if (
    !Number.isSafeInteger(defaultAgeMs) ||
    defaultAgeMs < 0 ||
    !Array.isArray(providers) ||
    providers.length > MOST_ISSUERS
  )
    throw new Error("Invalid trust settings");
  const ids = new Set<string>();
  for (const provider of providers as readonly Provider[]) {
    const { id, issuer, algorithm, predicate, subject, maxLifetimeMs, publicKey: key } = provider;
    const fields: ("x" | "y" | "n" | "e")[] =
      algorithm === "ES256" ? ["x", "y"] : algorithm === "RS256" ? ["n", "e"] : ["x"];
    if (
      Object.keys(provider).length !== 7 ||
      ids.has(id) ||
      ![id, issuer, predicate, subject].every((v) => typeof v === "string" && v.trim() && v.length <= 400) ||
      !Number.isSafeInteger(maxLifetimeMs) ||
      maxLifetimeMs <= 0 ||
      !(
        (algorithm === "ES256" && key.kty === "EC" && key.crv === "P-256") ||
        (algorithm === "RS256" && key.kty === "RSA") ||
        (algorithm === "EdDSA" && key.kty === "OKP" && key.crv === "Ed25519")
      ) ||
      Object.keys(key).some(
        (k) => !["kty", ...(algorithm === "RS256" ? [] : ["crv"]), ...fields].includes(k),
      ) ||
      fields.some((k) => typeof key[k] !== "string" || !/^[a-zA-Z0-9_-]{1,2048}$/.test(key[k]))
    )
      throw new Error("Invalid public signed-check provider");
    ids.add(id);
  }
}

export function memberGeneration(sql: SqlStorage, member: string) {
  if (!identityEnabled(sql)) return null;
  return (
    sql
      .exec<{ generation: string }>("SELECT generation FROM member_generations WHERE member=?", member)
      .toArray()[0]?.generation ?? null
  );
}

export function trustSettings(sql: SqlStorage): TrustSettings & { revision: string } {
  if (!identityEnabled(sql))
    return { revision: "legacy", defaultAgeMs: INITIAL_VERIFICATION_AGE_MS, providers: [] };
  const row = sql
    .exec<{ revision: string; default_age_ms: number; providers: string }>(
      "SELECT * FROM trust_settings WHERE id=1",
    )
    .one();
  const value = {
    revision: row.revision,
    defaultAgeMs: row.default_age_ms,
    providers: JSON.parse(row.providers) as Provider[],
  };
  validate(value);
  return value;
}

/** Each write is a new version, which ends every login, and each open request and each verification of a login that rests on them. */
export function putTrust(sql: SqlStorage, trust: TrustSettings) {
  validate(trust);
  sql.exec(
    "UPDATE trust_settings SET revision=hex(randomblob(16)), default_age_ms=?, providers=? WHERE id=1",
    trust.defaultAgeMs,
    JSON.stringify(trust.providers),
  );
}

/** Preserve the source conditions when adapting a storage row for buildWirePolicy. */
export function toPolicyWire(row: StoredPolicyWire): PolicyWire {
  const target =
    row.targetKind === "room" ? roomTarget(row.targetId as RoomId) : cardTarget(row.targetId as CardId);
  const base = {
    ...target,
    id: row.id as WireId,
    who: row.who as MemberId,
    ops: row.ops,
    endsAt: row.endsAt,
    level: row.level,
  };
  if (row.requirements?.length === 0) return { ...base, asks: null, needsPasskey: false };
  return { ...row, ...base };
}

const readSnapshot = (sql: SqlStorage) => ({ ...policyGraphRows(sql), trust: trustSettings(sql) });
type Snapshot = Readonly<ReturnType<typeof readSnapshot>>;
// Each change of the graph or the trust gives a new random `graph_revision`, also inside a transaction, and one that is
// taken back gives the old one again. So many requests that are checked at once read the map once.
const snapshots = new WeakMap<SqlStorage, Snapshot>();
export function identitySnapshot(sql: SqlStorage): Snapshot {
  const prior = snapshots.get(storageKey(sql));
  if (prior && prior.revision === getMeta(sql, "graph_revision")) return prior;
  const next = readSnapshot(sql);
  snapshots.set(storageKey(sql), next);
  return next;
}
