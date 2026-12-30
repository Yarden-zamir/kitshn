// The files that somebody queued for a machine that was offline (`offline_drops`), before `kitshn send --offline` went:
// the list and the ack of its daemon, and the alarm sweep of expired ones and of those whose machine is gone. None comes
// new, and each ends after 14 days at most.
import type { CardId } from "@kitshn/core";
import type { PendingDrop } from "kitshn/beam";

/** Outside `files/`, so no files card ever lists or deletes one. */
export const dropKey = (placeId: string, dropId: string) => `_drops/${placeId}/${dropId}`;

type Row = {
  id: string;
  place_id: string;
  filename: string;
  size: number;
  sha256: string;
  sender: string;
  created_at: number;
  expires_at: number;
};

const pendingOf = (row: Row): PendingDrop => ({
  id: row.id,
  filename: row.filename,
  size: row.size,
  sha256: row.sha256,
  sender: row.sender,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

/** The drops of a machine that its daemon may take now, oldest first. */
export function readyDrops(sql: SqlStorage, placeId: CardId, now: number): PendingDrop[] {
  return sql
    .exec<Row>(
      `SELECT * FROM offline_drops WHERE place_id = ? AND state = 'ready' AND expires_at > ?
       ORDER BY created_at, id`,
      placeId,
      now,
    )
    .toArray()
    .map(pendingOf);
}

/** One drop that the daemon of `placeId` may take now, or null for a missing, expired or other machine's drop. */
export function readyDrop(sql: SqlStorage, placeId: CardId, dropId: string, now: number): PendingDrop | null {
  const [row] = sql
    .exec<Row>(
      "SELECT * FROM offline_drops WHERE id = ? AND place_id = ? AND state = 'ready' AND expires_at > ?",
      dropId,
      placeId,
      now,
    )
    .toArray();
  return row === undefined ? null : pendingOf(row);
}

/** Whether the drop `dropId` of `placeId` has a row, in any state. */
export const hasDrop = (sql: SqlStorage, placeId: CardId, dropId: string) =>
  sql.exec("SELECT 1 FROM offline_drops WHERE id = ? AND place_id = ?", dropId, placeId).toArray().length > 0;

export const deleteDrop = (sql: SqlStorage, dropId: string) =>
  void sql.exec("DELETE FROM offline_drops WHERE id = ?", dropId);

/**
 * The drops that the alarm deletes at `now`: expired ones, and every drop of a card that is no machine
 * any more (deleted, or of another kind). `placeId` limits it to one machine.
 */
export function staleDrops(
  sql: SqlStorage,
  now: number,
  placeId?: CardId,
): { readonly id: string; readonly key: string }[] {
  return sql
    .exec<{ id: string; place_id: string }>(
      `SELECT d.id, d.place_id FROM offline_drops d
       WHERE (?2 IS NULL OR d.place_id = ?2) AND (
         d.expires_at <= ?1
         OR NOT EXISTS (SELECT 1 FROM card_capabilities p WHERE p.card_id = d.place_id AND p.capability = 'place'))`,
      now,
      placeId ?? null,
    )
    .toArray()
    .map((row) => ({ id: row.id, key: dropKey(row.place_id, row.id) }));
}

/** When the alarm next has a drop to delete: now for a drop of a card that is no machine, or null for none. */
export function nextDropDue(sql: SqlStorage, now: number): number | null {
  const orphan = sql
    .exec(
      `SELECT 1 FROM offline_drops d
       WHERE NOT EXISTS (SELECT 1 FROM card_capabilities p WHERE p.card_id = d.place_id AND p.capability = 'place') LIMIT 1`,
    )
    .toArray();
  if (orphan.length > 0) return now;
  const [row] = sql
    .exec<{ due: number | null }>("SELECT min(expires_at) AS due FROM offline_drops")
    .toArray();
  return row?.due ?? null;
}
