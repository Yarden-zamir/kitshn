// What Settings says about this installation (`GET /api/installation`) beyond the flags of `plugins.list`: whether a
// newer kitshn exists, and how old the backups are. Only an owner who opens Settings reads it.
import { Option, Schema } from "effect";
import { dailyBackupCards } from "./backup.ts";
import { historyKept } from "../db/store.ts";
import type { InstallationRead } from "../shared/reads.ts";

/** The manifest of the latest release, which is the supported version. Our own kitshn runs newer builds. */
const MANIFEST = "https://github.com/Yarden-zamir/kitshn/releases/latest/download/release.json";
const REVISION_CHARS = 12;
const ANSWER_MS = 5_000;
const KEEP_MS = 10 * 60_000;

const Manifest = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  /** When somebody made the commit, in seconds. A release from before this has none, so it is the older one. */
  at: Schema.optionalKey(Schema.Number),
});
const decodeManifest = Schema.decodeUnknownOption(Manifest);

interface Published {
  readonly version: string;
  readonly at: number;
}

/** Reads the supported version at most every 10 minutes. null: GitHub did not answer, so nobody knows. */
export function newestVersion(get: () => typeof fetch) {
  let last: { readonly read: number; readonly version: Published } | null = null;
  return async (now: number): Promise<Published | null> => {
    if (last !== null && now - last.read < KEEP_MS) return last.version;
    try {
      const response = await get()(MANIFEST, {
        headers: { "user-agent": "kitshn" },
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const manifest = decodeManifest(await response.json());
      if (Option.isNone(manifest)) return null;
      const { revision, at = 0 } = manifest.value;
      last = { read: now, version: { version: revision.slice(0, REVISION_CHARS), at } };
      return last.version;
    } catch {
      return null;
    }
  };
}

/** The last good backup of every card that the daily run backs up (K-1817). */
/** What Settings says of History. The ids of changes have no holes that matter, so nothing counts the rows. */
export function historyRead(sql: SqlStorage): InstallationRead["history"] {
  const { first, last } = sql
    .exec<{ first: number | null; last: number | null }>(
      "SELECT (SELECT id FROM changes ORDER BY id LIMIT 1) AS first, (SELECT id FROM changes ORDER BY id DESC LIMIT 1) AS last",
    )
    .one();
  return {
    kept: historyKept(sql),
    changes: first === null || last === null ? 0 : last - first + 1,
    bytes: sql.databaseSize,
  };
}

export function lastBackups(sql: SqlStorage): InstallationRead["backups"] {
  const good = new Map(
    sql
      .exec<{ card_id: string; at: number }>(
        "SELECT card_id, MAX(created_at) AS at FROM jobs WHERE kind = 'backup' AND state = 'succeeded' AND card_id IS NOT NULL GROUP BY card_id",
      )
      .toArray()
      .map((row) => [row.card_id, row.at] as const),
  );
  return dailyBackupCards(sql).map((cardId) => ({ cardId, at: good.get(cardId) ?? null }));
}
