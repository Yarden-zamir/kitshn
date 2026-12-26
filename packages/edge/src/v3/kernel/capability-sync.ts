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

/** The reconciler that applies the effects of a capability outside the Durable Object. `site`: the storage of a Site. */
export type Applier = "schedules" | "cloudflare" | "daemon" | "site";

/** Which reconciler applies a capability of a card, or null for one that applies on commit. */
export function applierOf(card: Card, key: CapabilityKey): Applier | null {
  if (key === "actions") return "schedules";
  if (key === "data") return "site";
  if (key === "zone" || key === "expose") return "cloudflare";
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
  store.forgetWaiting(sql);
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

const MINUTE = 60_000;
const NOT_TAKEN = /^The storage of this Site did not take its (.+)\. Tries: (\d+)$/;
/** From this failure in a row on, three minutes after the first, the card says it. */
const SAYS = 3;
/** The count stands in the row, because kitshn sleeps between two tries. */
const failureOf = (row: Pick<store.CapabilitySync, "error"> | undefined) => {
  const [, what = null, tries = 0] = NOT_TAKEN.exec(row?.error ?? "") ?? [];
  return { what, tries: Number(tries) };
};
/** What the card says that the storage of its Site did not take, or null. */
export const saysNotTaken = (row: Pick<store.CapabilitySync, "error">) => {
  const { what, tries } = failureOf(row);
  return tries >= SAYS ? what : null;
};
/** The newest change of the settings of a Site. Its row waits until the storage of the Site took it. */
export const dataSync = (sql: SqlStorage, cardId: CardId) =>
  store.capabilitySyncOf(sql, cardId).find(({ capability }) => capability === "data");
/**
 * Notes how the hand-over of `change` went. `missing`: what the storage did not take. That comes back after 1, 2, 4 …
 * minutes, then each hour, and after a day once a day. A newer change waits for its own answer. true: the card says
 * something else now.
 */
export function noteHandOver(
  sql: SqlStorage,
  cardId: CardId,
  change: string | undefined,
  missing: string | null,
) {
  const row = dataSync(sql, cardId);
  if (row?.generation !== change) return false;
  const { tries } = failureOf(row);
  if (missing === null) {
    settleCapabilitySync(
      sql,
      captureCapabilitySync(sql, "site").filter((each) => each.cardId === cardId),
    );
    return tries >= SAYS;
  }
  // 0: nobody knows what the storage has now, so also a change that needs nothing has to reach it.
  sql.exec(
    "UPDATE capability_sync SET applied_version=0, error=?, retry_at=? WHERE card_id=? AND capability='data'",
    `The storage of this Site did not take its ${missing}. Tries: ${tries + 1}`,
    Date.now() + MINUTE * (tries < 30 ? Math.min(2 ** tries, 60) : 24 * 60),
    cardId,
  );
  store.forgetWaiting(sql);
  return tries + 1 === SAYS;
}
