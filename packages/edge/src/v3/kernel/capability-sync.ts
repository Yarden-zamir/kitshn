// The post-commit half of the capability lifecycle: each write marks the version that its reconciler must apply
// (`capability_sync.desired_version`, capability-hooks.ts), and the reconciler that applies it settles the row here. A
// crash or an offline machine leaves the row pending, so the next run of the same reconciler applies it.
import {
  machinePlace,
  externalPluginOf,
  workloadDriver,
  type CapabilityKey,
  type Card,
  type CardId,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { externalFacts } from "./external-projection.ts";

/** The reconciler that applies the effects of a capability outside the Durable Object. */
export type Applier = "schedules" | "cloudflare" | "daemon";

/** Which reconciler applies a capability of a card, or null for one that applies on commit. */
export function applierOf(card: Card, key: CapabilityKey): Applier | null {
  if (key === "actions") return "schedules";
  if (key === "data" || key === "zone" || key === "expose") return "cloudflare";
  if (key === "place" || externalPluginOf(key) !== null) return "daemon";
  if (key !== "workload") return null;
  const driver = workloadDriver(card);
  return driver === "compose" || driver === "port" || driver === "local-port" ? "daemon" : "cloudflare";
}

/** Capture before dispatch. A capability can return to version 1 after removal, so the version alone cannot fence a reply. */
export function captureCapabilitySync(sql: SqlStorage, applier: Applier, placeId?: CardId) {
  const pending = store.pendingCapabilitySync(sql);
  if (!pending.length) return [];
  const graph = externalFacts(sql);
  return pending.flatMap((row) => {
    const card = graph.cards.get(row.cardId as CardId);
    if (!card) return [];
    const target = machinePlace(card);
    if (placeId !== undefined && target !== placeId) return [];
    const key = row.capability as CapabilityKey;
    const owner =
      key === "workload" && row.desiredVersion === null && target !== null ? "daemon" : applierOf(card, key);
    if (owner !== applier) return [];
    return [{ ...row, target, applier }];
  });
}
export type CapabilityDispatch = ReturnType<typeof captureCapabilitySync>;

function observe(
  sql: SqlStorage,
  dispatched: CapabilityDispatch,
  failure?: { error: string; retryAt: number | null },
) {
  if (!dispatched.length) return 0;
  const graph = externalFacts(sql);
  let settled = 0;
  for (const row of dispatched) {
    const card = graph.cards.get(row.cardId as CardId);
    if (!card || machinePlace(card) !== row.target) continue;
    const where =
      "WHERE card_id=? AND capability=? AND generation=? AND desired_version IS ? AND (desired_version IS NULL OR applied_version IS NOT desired_version)";
    const params = [row.cardId, row.capability, row.generation, row.desiredVersion];
    const result =
      failure !== undefined
        ? sql.exec(
            "UPDATE capability_sync SET error=?, retry_at=? " + where,
            failure.error,
            failure.retryAt,
            ...params,
          )
        : sql.exec(
            (row.desiredVersion === null
              ? "DELETE FROM capability_sync "
              : "UPDATE capability_sync SET applied_version=desired_version, error=NULL, retry_at=NULL ") +
              where,
            ...params,
          );
    settled += result.rowsWritten;
  }
  return settled;
}
export const settleCapabilitySync = (sql: SqlStorage, dispatched: CapabilityDispatch) =>
  observe(sql, dispatched);
export const failCapabilitySync = (
  sql: SqlStorage,
  dispatched: CapabilityDispatch,
  error: string,
  retryAt: number | null,
) => observe(sql, dispatched, { error, retryAt });
