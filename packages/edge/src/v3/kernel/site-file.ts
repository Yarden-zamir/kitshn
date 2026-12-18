import { hex } from "./parity.ts";
import { PluginError } from "../plugins/contract.ts";

// A request may resolve an address before a write and read R2 afterwards. Keep unverified objects outside
// the public prefix even on restart, a file rename or a rollback to a Worker without the pointer.
export const siteFilePrefix = (cardId: string) => `site-files/${cardId}/`;

interface SiteFileBucket {
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { sha256: string; httpMetadata: { contentType: string } },
  ): Promise<{ size: number; checksums?: Pick<R2Checksums, "sha256"> } | null>;
  delete(key: string): Promise<void>;
  list(options: { readonly prefix: string; readonly limit?: number }): Promise<{
    readonly objects: readonly { readonly key: string }[];
  }>;
}

/** Writes through this Worker, and a staged first publication. A card without a row has revision zero. */
export function siteFileState(sql: SqlStorage, cardId: string) {
  const row = sql
    .exec<{ revision: number; staging: string | null; active: string | null; logical_key: string | null }>(
      "SELECT revision,staging,active,logical_key FROM site_file_publications WHERE card_id=?",
      cardId,
    )
    .toArray()[0];
  return {
    revision: row?.revision ?? 0,
    staging: row?.staging ?? null,
    active: row?.active ?? null,
    logicalKey: row?.logical_key ?? null,
  };
}

export function publishedKey(sql: SqlStorage, cardId: string, key: string) {
  const state = siteFileState(sql, cardId);
  return state.logicalKey === key && state.active ? state.active : key;
}

export type SiteFileWrites = ReturnType<typeof siteFileWrites>;

export function siteFileWrites(sql: SqlStorage, cardId: string) {
  return {
    prefix: siteFilePrefix(cardId),
    key: (key: string) => publishedKey(sql, cardId, key),
    deleted() {
      sql.exec(
        "INSERT INTO site_file_publications(card_id,revision) VALUES (?,1) ON CONFLICT(card_id) DO UPDATE SET revision=revision+1,staging=NULL,active=NULL,logical_key=NULL",
        cardId,
      );
    },
    state: () => siteFileState(sql, cardId),
    /** Every direct write invalidates the reviews of earlier revisions, even when it fails. */
    bump() {
      sql.exec(
        `INSERT INTO site_file_publications(card_id,revision) VALUES (?,1)
         ON CONFLICT(card_id) DO UPDATE SET revision=revision+1`,
        cardId,
      );
    },
    stage(token: string, revision: number) {
      const current = siteFileState(sql, cardId);
      if (current.staging !== null || current.revision !== revision) return false;
      sql.exec(
        `INSERT INTO site_file_publications(card_id,revision,staging) VALUES (?,?,?)
         ON CONFLICT(card_id) DO UPDATE SET staging=excluded.staging`,
        cardId,
        revision,
        token,
      );
      return true;
    },
    activate(token: string, revision: number, key: string) {
      return (
        sql.exec(
          "UPDATE site_file_publications SET active=staging,logical_key=?,staging=NULL,revision=revision+1 WHERE card_id=? AND staging=? AND revision=?",
          key,
          cardId,
          token,
          revision,
        ).rowsWritten > 0
      );
    },
    clear(token: string) {
      sql.exec("UPDATE site_file_publications SET staging=NULL WHERE card_id=? AND staging=?", cardId, token);
    },
  };
}

/** R2 lists keys in order, so an exact key sorts before every longer key with the same prefix. */
export async function objectExists(bucket: Pick<SiteFileBucket, "list">, key: string) {
  const page = await bucket.list({ prefix: key, limit: 1 });
  return page.objects[0]?.key === key;
}

/** Hold filesPlugin's per-card exclusion. A staged object that nobody owns came from an interrupted publication. */
export async function discardStaged(bucket: Pick<SiteFileBucket, "delete">, writes: SiteFileWrites) {
  const { staging } = writes.state();
  if (staging === null) return;
  try {
    await bucket.delete(staging);
  } catch {
    throw new PluginError("refused", "An unfinished upload could not be removed. Retry the upload.");
  }
  writes.clear(staging);
}

interface FirstPublication {
  readonly key: string;
  readonly address?: string;
  readonly expectedRevision: number;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
}

/**
 * Hold filesPlugin's per-card exclusion from preparation through this promise, including cleanup. Recheck the original
 * caller, destination and audience synchronously. Only an explicit true permits the activation.
 */
export async function publishFirstFile(
  bucket: SiteFileBucket,
  writes: SiteFileWrites,
  body: ReadableStream<Uint8Array>,
  { key, address, expectedRevision, size, sha256, contentType }: FirstPublication,
  recheck: () => boolean,
) {
  if (!Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(sha256))
    throw new PluginError("invalid", "Invalid file size or SHA-256.");
  await discardStaged(bucket, writes);
  if (writes.state().revision !== expectedRevision)
    throw new PluginError("refused", "The file changed. Review its current destination.");
  if (writes.state().active !== null || (await objectExists(bucket, key)))
    throw new PluginError(
      "refused",
      "The file already has content. A one-time approval publishes only its first version.",
    );
  const token = writes.prefix + crypto.randomUUID();
  if (!writes.stage(token, expectedRevision))
    throw new PluginError("refused", "The file changed. Review its current destination.");
  const discard = async () => {
    try {
      await bucket.delete(token);
    } catch {
      throw new PluginError(
        "refused",
        "Publication failed. The unverified bytes stay hidden until the next upload.",
      );
    }
    writes.clear(token);
  };

  let written;
  try {
    written = await bucket.put(token, body, { sha256, httpMetadata: { contentType } });
  } catch {
    await discard();
    throw new PluginError("refused", "R2 could not confirm the upload. Check the connection and SHA-256.");
  }
  try {
    if (!written) throw new PluginError("invalid", "R2 did not store the file.");
    const digest = written.checksums?.sha256;
    if (written.size !== size || !digest || hex(new Uint8Array(digest)) !== sha256)
      throw new PluginError("invalid", "R2 did not confirm the file size and SHA-256.");
    if (recheck() !== true || !writes.activate(token, expectedRevision, key))
      throw new PluginError("refused", "The file or its access changed during upload.");
  } catch (error) {
    await discard();
    throw error;
  }
  return { key, revision: expectedRevision + 1, ...(address ? { address } : {}) };
}
