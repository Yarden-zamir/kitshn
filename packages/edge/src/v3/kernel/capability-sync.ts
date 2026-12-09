// The post-commit half of the capability lifecycle: each write marks the version that its reconciler must apply
// (`capability_sync.desired_version`, capability-hooks.ts), and the reconciler that applies it settles the row here. A
// crash or an offline machine leaves the row pending, so the next run of the same reconciler applies it.
import { externalPluginOf, workloadDriver, type CapabilityKey, type Card, type CardId } from "@kitshn/core";
import * as store from "../db/store.ts";
import { toCard } from "./graph.ts";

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

/**
 * Marks applied each pending capability of `applier` whose card `reached` (default: every card), and drops the rows of
 * capabilities that went. Returns how many rows settled.
 */
export function settleCapabilitySync(
  sql: SqlStorage,
  applier: Applier,
  reached: (card: Card) => boolean = () => true,
): number {
  let settled = 0;
  for (const row of store.pendingCapabilitySync(sql)) {
    const stored = store.getCard(sql, row.cardId);
    if (stored === null) continue;
    const card = toCard(stored);
    const key = row.capability as CapabilityKey;
    if (applierOf(card, key) !== applier || !reached(card)) continue;
    store.markCapabilityApplied(sql, row.cardId, row.capability, row.desiredVersion);
    settled++;
  }
  return settled;
}

/** Records that a run of `applier` failed, so each of its pending rows names why and when it tries again. */
export function failCapabilitySync(sql: SqlStorage, applier: Applier, error: string, retryAt: number): void {
  for (const row of store.pendingCapabilitySync(sql)) {
    const stored = store.getCard(sql, row.cardId);
    if (stored === null || applierOf(toCard(stored), row.capability as CapabilityKey) !== applier) continue;
    store.markCapabilityFailed(sql, row.cardId as CardId, row.capability, error, retryAt);
  }
}
