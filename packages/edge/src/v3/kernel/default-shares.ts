// The shares that kitshn makes by itself, once: with the owners of a new kitshn, or with the update of an older one. They
// are ordinary Wires. Whoever changes or removes one decides, and kitshn never makes it again.
import {
  KERNEL_SETS,
  PLACE_EDGE_ID,
  cardTarget,
  coversScope,
  effectiveWires,
  isActive,
  normalizeWireRequirements,
  type MemberId,
  type Requirement,
  type WireId,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { DEFAULT_SHARES_KEY } from "../db/schema.ts";
import { loadGraph, reviewGraph } from "./graph.ts";
import { pickApprover } from "./op.ts";
import { askOwner } from "./person-gate.ts";

/** What every Member can ask for. Asking for the list of domains is a request of its own, so nobody needs a name. */
export const MEMBER_ASKS = [
  "domains.add",
  "domains.list",
  "storage.check",
  "storage.create_bucket",
  "storage.test",
] as const;

/** Inside the transaction that made the owners, or that found the update. */
export function makeDefaultShares(sql: SqlStorage, now: number): void {
  store.putMeta(sql, DEFAULT_SHARES_KEY, "made");
  const graph = loadGraph(sql);
  const needs = MEMBER_ASKS.map((op): Requirement => ({
    ...cardTarget(PLACE_EDGE_ID),
    level: "control",
    op,
  }));
  // Shares only add. So beside one that asks for more than one yes, this one would be the easier way.
  const stricter = effectiveWires(reviewGraph(graph), cardTarget(PLACE_EDGE_ID)).some(
    (wire) =>
      isActive(wire, now) &&
      normalizeWireRequirements(wire).length > 1 &&
      needs.some((need) => coversScope({ level: wire.level, ops: wire.ops }, need.level, need.op)),
  );
  const asks = pickApprover(askOwner(graph, needs, now).pending);
  if (stricter || asks === null) return;
  store.putWire(sql, {
    id: crypto.randomUUID() as WireId,
    ...cardTarget(PLACE_EDGE_ID),
    who: KERNEL_SETS.members.id as MemberId,
    level: "control",
    ops: [...MEMBER_ASKS],
    needsPasskey: false,
    asks,
    endsAt: null,
  });
}

/** After an update. It costs one read of a row at each start. */
export function dueDefaultShares(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  now: number,
) {
  if (store.getMeta(storage.sql, DEFAULT_SHARES_KEY) !== "due") return;
  storage.transactionSync(() => makeDefaultShares(storage.sql, now));
}
