import { storageKey } from "../db/cost.ts";
import {
  buildGraph,
  buildWirePolicy,
  externalProjection,
  normalizeWireRequirements,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core/client";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { getMeta, type Wire, type StoredPolicyWire } from "../db/store.ts";
export { projectedSessionDuration } from "../reconcile/plan.ts";
import { awaitsResume, closedRows, ownersLeft } from "./closed.ts";
import { graphEntities, wholeGraph } from "./graph.ts";

/** Use the same snapshot for preview and compilation, including inside changeIdentity's review. */
export function projectIdentity(
  snapshot: ReturnType<typeof identitySnapshot>,
  /** Every share in the database, which `snapshot` holds less of while kitshn waits for Resume. */
  stored = snapshot.wires,
) {
  const { wires, trust } = snapshot;
  const input = { ...graphEntities(snapshot), wires: wires.map(toPolicyWire) };
  const p = externalProjection(input, trust.defaultAgeMs);
  // Only source Wires without conditions can authorize offline operations. Keep
  // this index private to external compilation, separate from kernel decisions.
  const offline = buildGraph({
    ...input,
    wires: input.wires
      .filter((w) => p.unconditional(w.id))
      .map((wire) => {
        const { requirements: _, ...scope } = wire;
        return { ...scope, asks: null, needsPasskey: false };
      }),
  });
  // Passkeys count as given, for `pushGraph` only. Each Wire keeps `needsPasskey`, so only people receive it.
  let verified: Graph | undefined;
  const passkeysGiven = () =>
    (verified ??= buildGraph({
      ...input,
      wires: input.wires.flatMap((wire) => {
        const rows = normalizeWireRequirements(wire);
        if (rows.some((row) => row.kind !== "verification")) return [];
        const { requirements: _, ...scope } = wire;
        return [{ ...scope, asks: null, needsPasskey: rows.length > 0 }];
      }),
    }));
  const facts = buildGraph({ ...input, wires: [] });
  const policy = buildWirePolicy(input, { defaultAgeMs: trust.defaultAgeMs, methods: () => [] });
  return {
    ...p,
    revision: snapshot.revision,
    // The alarm wakes for each of them, so it has to end each of them.
    expired: (now: number) => stored.filter((wire) => wire.endsAt !== null && wire.endsAt <= now),
    // The v2 library has separately configured login apps and no provider binding for new conditions.
    /**
     * The next time at which a share ends, also one that needs an approval or a passkey. Between two changes of the map
     * nothing else in here depends on the time.
     */
    nextEnd: (now: number) =>
      stored.reduce(
        (next, { endsAt }) => (endsAt !== null && endsAt > now ? Math.min(next, endsAt) : next),
        Infinity,
      ),
    legacyLibraryAccess: (id: CardId, now: number) =>
      externalProjection(
        { ...input, wires: input.wires.filter((w) => !("requirements" in w)) },
        trust.defaultAgeMs,
      ).access(id, now, "off"),
    facts,
    passkeysGiven,
    compileOffline: <T>(compile: (index: typeof offline) => T) => compile(offline),
    permits(caller: MemberId, requirements: readonly Requirement[], now: number) {
      if (facts.members.get(caller)?.kind !== "leaf") return false;
      return (
        policy.evaluate(
          {
            caller,
            requirements,
            verified: () => false,
            answerVerified: () => false,
            signedCheck: () => "unavailable",
          },
          now,
        ).verdict === "run"
      );
    },
    freshPasskey: input.wires.filter((w) =>
      normalizeWireRequirements(w).some(
        (row) => row.kind === "verification" && row.methods.includes("access-passkey"),
      ),
    ),
  };
}
export type Projection = ReturnType<typeof projectIdentity>;
// SQLite rotates graph_revision on graph and trust changes, including inside review transactions.
const projections = new WeakMap<SqlStorage, Projection>();
export function currentProjection(sql: SqlStorage): Projection {
  const prior = projections.get(storageKey(sql));
  if (prior && prior.revision === getMeta(sql, "graph_revision")) return prior;
  const snapshot = identitySnapshot(sql);
  const returned = awaitsResume(sql);
  const next = projectIdentity(
    returned === null ? snapshot : closedRows(snapshot, ownersLeft(returned, wholeGraph(sql), Date.now())),
    snapshot.wires,
  );
  projections.set(storageKey(sql), next);
  return next;
}

/** Only for external compilation. Kernel authorization needs the original policy. */
export function externalFacts(sql: SqlStorage) {
  return currentProjection(sql).facts;
}

export type TimedWire = Wire | StoredPolicyWire;
export function expiredForReconcile(sql: SqlStorage, now: number): readonly TimedWire[] {
  return currentProjection(sql).expired(now);
}
