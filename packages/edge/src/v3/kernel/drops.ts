// The SQLite side of offline drops (`offline_drops`, plugins/drops.ts): the quota of a machine, the list and the ack
// of its daemon, and the alarm sweep of expired drops and of drops whose machine is gone.
import type { CardId } from "@kitshn/core";
import { MAX_PENDING_DROP_BYTES, MAX_PENDING_DROPS, type PendingDrop } from "kitshn/beam";
import { PluginError } from "../plugins/contract.ts";
import { dropKey, type DropQueue, type QueuedDrop } from "../plugins/drops.ts";

/**
 * An upload that has not ended after this long went with a restart of the object, so the alarm frees its slot. A
 * slower upload then fails its commit and is told to send again.
 */
export const DROP_UPLOAD_STALE_MS = 60 * 60_000;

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
 * The drops that the alarm deletes at `now`: expired ones, stale uploads, and every drop of a card that is no machine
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
       WHERE (?3 IS NULL OR d.place_id = ?3) AND (
         d.expires_at <= ?1
         OR (d.state = 'uploading' AND d.created_at <= ?1 - ?2)
         OR NOT EXISTS (SELECT 1 FROM card_capabilities p WHERE p.card_id = d.place_id AND p.capability = 'place'))`,
      now,
      DROP_UPLOAD_STALE_MS,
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
    .exec<{ due: number | null }>(
      `SELECT min(CASE state WHEN 'uploading' THEN min(expires_at, created_at + ?) ELSE expires_at END) AS due
       FROM offline_drops`,
      DROP_UPLOAD_STALE_MS,
    )
    .toArray();
  return row?.due ?? null;
}

/** The `DropQueue` of the files plugin over `offline_drops`. */
export function sqlDropQueue(
  sql: SqlStorage,
  senderOf: DropQueue["senderOf"],
  wake: DropQueue["wake"],
  reserved: () => void,
): DropQueue {
  return {
    senderOf,
    wake,
    // No await between the read and the insert, so two uploads cannot both take the last slot.
    reserve(drop: QueuedDrop, now: number) {
      const used = sql
        .exec<{ count: number; bytes: number }>(
          `SELECT count(*) AS count, coalesce(sum(size), 0) AS bytes FROM offline_drops
           WHERE place_id = ? AND expires_at > ?`,
          drop.placeId,
          now,
        )
        .one();
      if (used.count >= MAX_PENDING_DROPS)
        throw new PluginError(
          "refused",
          `The machine has ${used.count} files waiting already, the most it holds; it takes them when it connects.`,
        );
      if (used.bytes + drop.size > MAX_PENDING_DROP_BYTES)
        throw new PluginError(
          "refused",
          `The machine has ${used.bytes} bytes waiting already; with this file it would pass the ${MAX_PENDING_DROP_BYTES} that it holds.`,
        );
      sql.exec(
        `INSERT INTO offline_drops (id, place_id, filename, size, sha256, sender, state, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?)`,
        drop.id,
        drop.placeId,
        drop.filename,
        drop.size,
        drop.sha256,
        drop.sender,
        drop.createdAt,
        drop.expiresAt,
      );
      reserved();
    },
    commit: (dropId) =>
      sql.exec("UPDATE offline_drops SET state = 'ready' WHERE id = ? AND state = 'uploading'", dropId)
        .rowsWritten > 0,
    forget: (dropId) => deleteDrop(sql, dropId),
  };
}
