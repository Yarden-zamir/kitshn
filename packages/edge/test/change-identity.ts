// Writes shares and settings straight into the tables, past every operation and rule, to set up a map for a test.
import { checkWireWrite, type WireRequirement } from "@kitshn/core";
import { identitySnapshot, putTrust, type TrustSettings } from "../src/v3/db/identity-store.ts";
import {
  connectionsWithoutShare,
  deleteMember,
  dropGuestsWithoutShare,
  identityEnabled,
  insertExtendedWire,
  putWire,
  type StoredPolicyWire,
} from "../src/v3/db/store.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type Snapshot = ReturnType<typeof identitySnapshot>;
export interface IdentityChange {
  readonly revision: string;
  readonly wires?: readonly ({ readonly id: string; readonly delete: true } | StoredPolicyWire)[];
  readonly trust?: TrustSettings;
}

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
    if (change.trust) putTrust(sql, change.trust);
    const losers = [...seen].flatMap((id) => current.get(id)?.who ?? []);
    dropGuestsWithoutShare(sql, losers);
    for (const id of connectionsWithoutShare(sql, losers)) deleteMember(sql, id);
    const after = identitySnapshot(sql);
    if (policy.authorize(before, after) !== true) throw new Error("Identity change refused");
    return after;
  });
}
