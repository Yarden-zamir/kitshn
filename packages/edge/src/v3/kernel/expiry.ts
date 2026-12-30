// The expiry of keys (`values_meta.keys.<KEY>.expiresAt`, docs/v3/architecture.md section 1.4). A reader computes the
// stage of a key from `expiresAt` (`keyExpiry` of `@kitshn/core`); only the alarm writes, into `value_expiry_state`,
// the last stage that it announced, so each crossing (`expiring_window`, `expiring_24h`, `expired`) is announced once.
// While no key crosses a stage the alarm reads a few rows and writes none.
import {
  capabilityConfig,
  keyExpiry,
  keyMetas,
  nextExpiryCrossing,
  type Card,
  type CardAlerts,
  type CardId,
  type ExpiryStage,
  type KeyExpiry,
  type KeyMeta,
} from "@kitshn/core";

/** A key with an `expiresAt` whose production value exists. */
interface WatchedKey {
  readonly cardId: CardId;
  readonly key: string;
  readonly meta: KeyMeta;
}

const idOf = (cardId: string, key: string) => JSON.stringify([cardId, key]);

/**
 * Every key with an `expiresAt` that holds a production value. A key that went (`secrets.delete`) or that lost its
 * `expiresAt` is no longer watched, so its row goes at the next sweep. It reads the `values_meta` rows through their
 * index and one `values` row per such key. A preview override row (`preview:<KEY>`) is never a key of its own, even
 * in a `values_meta` written before key names were checked.
 */
function watchedKeys(sql: SqlStorage): WatchedKey[] {
  return sql
    .exec<{ card_id: string; key: string; meta: string }>(
      `SELECT c.card_id, j.key, j.value AS meta
       FROM card_capabilities c, json_each(c.config, '$.keys') j
       WHERE c.capability = 'values_meta' AND j.type = 'object' AND j.key NOT LIKE 'preview:%'
         AND json_type(j.value, '$.expiresAt') IN ('integer', 'real')
         AND EXISTS (SELECT 1 FROM "values" v WHERE v.card_id = c.card_id AND v.key = j.key)`,
    )
    .toArray()
    .map((row) => ({ cardId: row.card_id as CardId, key: row.key, meta: JSON.parse(row.meta) as KeyMeta }));
}

/** The stage that the alarm last announced for each key that has a row. */
function storedStages(sql: SqlStorage): Map<string, ExpiryStage> {
  return new Map(
    sql
      .exec<{ card_id: string; key: string; last_warned_state: ExpiryStage }>(
        "SELECT card_id, key, last_warned_state FROM value_expiry_state",
      )
      .toArray()
      .map((row) => [idOf(row.card_id, row.key), row.last_warned_state]),
  );
}

/**
 * When the alarm has expiry work: `now` when a key is at a stage that its row does not hold (a new key, an
 * `expiresAt` that moved, a key that went), else the next time a watched key crosses a stage; null for none.
 */
export function nextExpiryDue(sql: SqlStorage, now: number): number | null {
  const watched = watchedKeys(sql);
  const stored = storedStages(sql);
  let next: number | null = null;
  for (const { cardId, key, meta } of watched) {
    const id = idOf(cardId, key);
    const stage = keyExpiry(meta, now)?.stage ?? "ok";
    if (stage !== (stored.get(id) ?? "ok")) return now;
    stored.delete(id);
    const crossing = nextExpiryCrossing(meta, now);
    if (crossing !== null && (next === null || crossing < next)) next = crossing;
  }
  // A row whose key is no longer watched goes at the next sweep.
  return stored.size > 0 ? now : next;
}

/** One stage that a key entered, for an event and a push. */
export interface ExpiryCrossing {
  readonly cardId: CardId;
  readonly key: string;
  readonly expiry: KeyExpiry;
}

/**
 * Brings `value_expiry_state` to the stage of each key at `now` and answers the crossings to announce. A key that moved
 * on (from `ok` to `expiring_window`, or straight to `expired`) announces its new stage once. A key whose stage went
 * back (its `expiresAt` moved later, as after a rotation) starts again from `ok`, so its next crossing warns again; a
 * key that went or lost its `expiresAt` loses its row. A key that stays at its stage writes nothing.
 */
export function sweepExpiry(sql: SqlStorage, now: number): ExpiryCrossing[] {
  const stored = storedStages(sql);
  const crossings: ExpiryCrossing[] = [];
  for (const { cardId, key, meta } of watchedKeys(sql)) {
    const id = idOf(cardId, key);
    const expiry = keyExpiry(meta, now);
    const stage = expiry?.stage ?? "ok";
    const last = stored.get(id) ?? "ok";
    stored.delete(id);
    if (stage === last) continue;
    if (stage === "ok") {
      sql.exec("DELETE FROM value_expiry_state WHERE card_id = ? AND key = ?", cardId, key);
      continue;
    }
    sql.exec(
      `INSERT INTO value_expiry_state (card_id, key, last_warned_state) VALUES (?, ?, ?)
       ON CONFLICT (card_id, key) DO UPDATE SET last_warned_state = excluded.last_warned_state`,
      cardId,
      key,
      stage,
    );
    // A stage that went back starts again from `ok`, so the stage that it is at now counts as a crossing too.
    if (expiry !== null) crossings.push({ cardId, key, expiry });
  }
  for (const id of stored.keys()) {
    const [cardId, key] = JSON.parse(id) as [string, string];
    sql.exec("DELETE FROM value_expiry_state WHERE card_id = ? AND key = ?", cardId, key);
  }
  return crossings;
}

/**
 * The alerts of each card that has any (`CardAlerts`): its keys that hold a value and expire soon or expired, as the
 * card shows them (a viewer's `shownCard` keeps only the keys that it may name), and its Actions that are failing.
 */
export function cardAlertsOf(
  sql: SqlStorage,
  cards: readonly Card[],
  now: number,
): Readonly<Record<string, CardAlerts>> {
  const failing = Map.groupBy(
    sql
      .exec<{ card_id: string; action_name: string }>(
        "SELECT card_id, action_name FROM action_schedules WHERE last_status = 'failing'",
      )
      .toArray(),
    (row) => row.card_id,
  );
  const result: Record<string, CardAlerts> = {};
  for (const card of cards) {
    let expiring = 0;
    let expired = 0;
    const dated = Object.entries(keyMetas(capabilityConfig(card, "values_meta"))).filter(
      ([, meta]) => meta.expiresAt !== undefined,
    );
    if (dated.length > 0) {
      const held = new Set(
        sql
          .exec<{ key: string }>(
            `SELECT key FROM "values" WHERE card_id = ? AND key NOT LIKE 'preview:%'`,
            card.id,
          )
          .toArray()
          .map((row) => row.key),
      );
      for (const [key, meta] of dated) {
        const status = held.has(key) ? keyExpiry(meta, now)?.status : undefined;
        if (status === "expiring") expiring += 1;
        else if (status === "expired") expired += 1;
      }
    }
    const actions = (failing.get(card.id) ?? []).map((row) => row.action_name);
    if (expiring + expired + actions.length > 0)
      result[card.id] = {
        expiring,
        expired,
        failing: actions.length,
        ...(actions.length > 0 ? { actions } : {}),
      };
  }
  return result;
}
