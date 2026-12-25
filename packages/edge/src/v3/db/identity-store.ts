import {
  INITIAL_VERIFICATION_AGE_MS,
  checkWireWrite,
  cardTarget,
  roomTarget,
  type CardId,
  type RoomId,
  type WireId,
  type MemberId,
  type PolicyWire,
  type WireRequirement,
} from "@kitshn/core/client";
import type { CheckTrust } from "../plugins/signed-check.ts";
import { storageKey } from "./cost.ts";
import {
  IDENTITY_SWITCH_KEY,
  PRIVATE_IDENTITY_TABLES,
  PROJECTION_DRAIN_KEY,
  SHARING_SYNC_KEY,
} from "./identity-migration.ts";
import {
  deleteMember,
  putWire,
  deleteMeta,
  dropGuestsWithoutShare,
  getMeta,
  identityEnabled,
  insertExtendedWire,
  policyGraphRows,
  type StoredPolicyWire,
} from "./store.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type Provider = Omit<CheckTrust, "revision">;
export interface TrustSettings {
  readonly defaultAgeMs: number;
  readonly providers: readonly Provider[];
}

function validate(settings: TrustSettings) {
  const { defaultAgeMs, providers } = settings;
  if (
    !Number.isSafeInteger(defaultAgeMs) ||
    defaultAgeMs < 0 ||
    !Array.isArray(providers) ||
    providers.length > 128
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

type Review = (snapshot: Snapshot) => boolean;

// Only the last Wire retires the credential. A connection may still cover other
// cards. Retain its audit record and revoke the entire token family before
// deleting the leaf (the foreign key clears member_id on deletion).
function retireCredential(sql: SqlStorage, before: Snapshot, who: string) {
  const member = before.members.find((m) => m.id === who);
  if (member?.kind !== "leaf" || (member.verifier !== "oauth" && member.verifier !== "proxy_token")) return;
  if (sql.exec("SELECT 1 FROM wires WHERE who=? LIMIT 1", who).toArray().length) return;
  if (member.verifier === "oauth") {
    const now = Date.now();
    sql.exec(
      "UPDATE oauth_tokens SET revoked_at=? WHERE connection_id IN (SELECT id FROM oauth_connections WHERE member_id=?) AND revoked_at IS NULL",
      now,
      who,
    );
    sql.exec(
      "UPDATE oauth_connections SET state='revoked', revoked_at=?, revoked_reason='Last grant removed' WHERE member_id=? AND state='connected'",
      now,
      who,
    );
  }
  deleteMember(sql, who);
}

export interface IdentityChange {
  readonly revision: string;
  readonly wires?: readonly ({ readonly id: string; readonly delete: true } | StoredPolicyWire)[];
  readonly trust?: TrustSettings;
}

// The caller supplies server policy, never client flags. Review sees the proposed graph inside
// the transaction and must check authority against the original as well as post-edit viability.
export function changeIdentity(
  storage: Storage,
  change: IdentityChange,
  policy: {
    extendedWrites: boolean;
    supported: (wire: StoredPolicyWire, row: WireRequirement) => boolean;
    authorize: (before: Snapshot, after: Snapshot) => boolean;
  },
) {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    if (policy.extendedWrites !== true || !identityEnabled(sql)) throw new Error("Identity writes disabled");
    const before = identitySnapshot(sql);
    if (change.revision !== before.revision) throw new Error("Stale graph revision");
    const current = new Map(before.wires.map((w) => [w.id, w]));
    const seen = new Set<string>();
    for (const next of change.wires ?? []) {
      if (seen.has(next.id)) throw new Error("Duplicate Wire edit");
      seen.add(next.id);
      const old = current.get(next.id);
      if ("delete" in next) {
        if (!old || next.delete !== true || Object.keys(next).length !== 2)
          throw new Error("Invalid Wire deletion");
        sql.exec("DELETE FROM wires WHERE id=?", next.id);
        retireCredential(sql, before, old.who);
        continue;
      }
      if (!("requirements" in next)) throw new Error("Explicit requirements required");
      const rows = checkWireWrite(old ? { conditions: old, revision: before.revision } : null, next, {
        expectedRevision: old ? change.revision : null,
        extendedWrites: true,
        supported: (row) => policy.supported(next, row) === true,
      });
      if (rows.some((row) => row.kind === "approval" && !before.members.some((m) => m.id === row.memberId)))
        throw new Error("Unknown approval Member");
      if (old) sql.exec("DELETE FROM wires WHERE id=?", next.id);
      // Empty requirements are losslessly representable for every legacy reader.
      if (!rows.length) {
        const { requirements: _, ...scope } = next;
        putWire(sql, { ...scope, asks: null, needsPasskey: false });
        continue;
      }
      insertExtendedWire(sql, next, rows);
    }
    if (change.trust) {
      validate(change.trust);
      sql.exec(
        "UPDATE trust_settings SET revision=hex(randomblob(16)), default_age_ms=?, providers=? WHERE id=1",
        change.trust.defaultAgeMs,
        JSON.stringify(change.trust.providers),
      );
    }
    dropGuestsWithoutShare(
      sql,
      [...seen].flatMap((id) => current.get(id)?.who ?? []),
    );
    const after = identitySnapshot(sql);
    if (policy.authorize(before, after) !== true) throw new Error("Identity change refused");
    return after;
  });
}

/** Only on an isolated restore candidate. Reconfirm every pin against current revocations
 * and check owner viability without enrolled keys before allowing cutover. */
export function prepareIdentityRestore(
  storage: Storage,
  review: { confirmTrust: Review; ownerViable: Review },
) {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    if (!identityEnabled(sql)) throw new Error("Identity schema required");
    for (const table of PRIVATE_IDENTITY_TABLES) sql.exec("DELETE FROM " + table);
    deleteMeta(sql, IDENTITY_SWITCH_KEY);
    deleteMeta(sql, PROJECTION_DRAIN_KEY);
    deleteMeta(sql, SHARING_SYNC_KEY);
    sql.exec("UPDATE member_generations SET generation=hex(randomblob(16))");
    sql.exec("DELETE FROM asks");
    sql.exec("DELETE FROM command_receipts WHERE scope GLOB 'ask:*'");
    sql.exec("UPDATE trust_settings SET revision=hex(randomblob(16)) WHERE id=1");
    const candidate = identitySnapshot(sql);
    if (review.confirmTrust(candidate) !== true || review.ownerViable(candidate) !== true)
      throw new Error("Restore refused");
    return candidate;
  });
}
