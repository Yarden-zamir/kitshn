// Schema 9: every card of schema 8 (`kind`, `body`) becomes capabilities, links and tags, in place and in one
// transaction with the rest of the schema step (`migrateV3`). The Wires keep their reach: a store op of a Wire becomes
// the `secrets.*` / `values.*` op that does the same, and a Wire that read a store gets the narrow `control` that a
// read needs now. History keeps its card rows in the new shape, so Undo still works on changes from before.
import {
  CAPABILITY_RULES,
  KITSHN_ROOM_ID,
  isBuiltInCapability,
  isJsonObject,
  type JsonObject,
} from "@kitshn/core/client";
import {
  convertLegacyCard,
  convertLegacyOps,
  LEGACY_STORE_KINDS,
  type ConvertedCard,
} from "./legacy-cards.ts";

type LegacyRow = { id: string; kind: string; place_id: string | null; room_id: string; body: string };
type WireRow = {
  id: string;
  target_kind: string;
  target_id: string;
  who: string;
  level: string;
  ops: string | null;
  needs_passkey: number;
  asks: string | null;
  ends_at: number | null;
};

/** The plugin names that a daemon or plugin state of this map names (`<placeId>/<plugin>` or `<plugin>`). */
function seenPlugins(sql: SqlStorage): string[] {
  const rows = sql
    .exec<{ plugin_kind: string; scope_key: string }>(
      `SELECT plugin_kind, scope_key FROM plugin_kv
       WHERE plugin_kind IN ('plugin-state', 'plugin-state-shared', 'daemon-exposures')`,
    )
    .toArray();
  const names = rows.flatMap((row) => {
    if (row.plugin_kind === "plugin-state-shared") return [row.scope_key];
    const slash = row.scope_key.indexOf("/");
    return slash < 0 ? [] : [row.scope_key.slice(slash + 1)];
  });
  return [...new Set(names)].filter((name) => name !== "" && name !== "legacy");
}

const exists = (sql: SqlStorage, table: "cards" | "members", id: string) =>
  sql.exec(`SELECT 1 FROM ${table} WHERE id = ?`, id).toArray().length > 0;

const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
};

/** A card of schema 8 in a History patch, as the card entry and capability entries of schema 9 (changes.ts). */
export function convertPatchCard(id: string, before: unknown, plugins: readonly string[]): JsonObject[] {
  if (before === null || !isJsonObject(before)) return [{ table: "cards", id, before: null }];
  const converted = convertLegacyCard(
    {
      id,
      kind: typeof before["kind"] === "string" ? before["kind"] : "",
      placeId: typeof before["placeId"] === "string" ? before["placeId"] : null,
      roomId: typeof before["roomId"] === "string" ? before["roomId"] : "private",
      body: before["body"],
    },
    plugins,
  );
  return [
    { table: "cards", id, before: cardState(converted) },
    ...converted.capabilities.map(({ capability, config, grantedBy }) => ({
      table: "card_capabilities",
      id: `${id}/${capability}`,
      cardId: id,
      capability,
      before: { version: 1, config, grantedBy },
      after: null,
    })),
  ];
}

const cardState = (card: ConvertedCard): JsonObject => ({
  id: card.id,
  roomId: card.roomId,
  placeId: card.placeId,
  name: card.name,
  icon: null,
  notes: "",
  links: card.links.map((link) => ({ ...link })),
  tags: [],
});

export function migrateCardsToCapabilities(sql: SqlStorage): void {
  const plugins = seenPlugins(sql);
  const rows = sql
    .exec<LegacyRow>("SELECT id, kind, place_id, room_id, body FROM cards ORDER BY id")
    .toArray();
  const storeCards = new Set(
    rows.filter((row) => LEGACY_STORE_KINDS.includes(row.kind)).map((row) => row.id),
  );
  for (const row of rows) {
    const card = convertLegacyCard(
      { id: row.id, kind: row.kind, placeId: row.place_id, roomId: row.room_id, body: parseBody(row.body) },
      plugins,
    );
    sql.exec("UPDATE cards SET name = ? WHERE id = ?", card.name, card.id);
    for (const { capability, config, grantedBy } of card.capabilities) {
      sql.exec(
        "INSERT INTO card_capabilities (card_id, capability, version, config, granted_by) VALUES (?, ?, 1, ?, ?)",
        card.id,
        capability,
        JSON.stringify(config),
        grantedBy !== null && exists(sql, "members", grantedBy) ? grantedBy : null,
      );
      // What runs now is what the card held, so its effects count as applied.
      if (isBuiltInCapability(capability) ? CAPABILITY_RULES[capability].externalSync : true)
        sql.exec(
          "INSERT INTO capability_sync (card_id, capability, desired_version, applied_version) VALUES (?, ?, 1, 1)",
          card.id,
          capability,
        );
    }
    // A link to a card that is gone has nothing to point at; the card keeps its other parts.
    for (const link of card.links)
      if (exists(sql, "cards", link.toCardId))
        sql.exec(
          "INSERT INTO card_links (from_card_id, relation, to_card_id, config) VALUES (?, ?, ?, ?)",
          card.id,
          link.relation,
          link.toCardId,
          JSON.stringify(link.config),
        );
  }
  migrateWires(sql, rows, storeCards);
  migrateHistory(sql, plugins);
}

const READS = ["secrets.read.*", "values.read.*"];

/** Whether a former store card inherits this Wire: on the card, its Room, the parent of its Room, or the top Room. */
function reachesStore(
  sql: SqlStorage,
  wire: WireRow,
  rows: readonly LegacyRow[],
  storeCards: ReadonlySet<string>,
) {
  if (wire.target_kind === "card") return storeCards.has(wire.target_id);
  if (wire.target_id === KITSHN_ROOM_ID) return storeCards.size > 0;
  const parents = new Map(
    sql
      .exec<{ id: string; parent_room_id: string | null }>("SELECT id, parent_room_id FROM rooms")
      .toArray()
      .map((room) => [room.id, room.parent_room_id]),
  );
  return rows.some(
    (row) =>
      storeCards.has(row.id) &&
      (row.room_id === wire.target_id || parents.get(row.room_id) === wire.target_id),
  );
}

function migrateWires(sql: SqlStorage, rows: readonly LegacyRow[], storeCards: ReadonlySet<string>): void {
  for (const wire of sql.exec<WireRow>("SELECT * FROM wires ORDER BY id").toArray()) {
    if (wire.ops !== null) {
      const before = JSON.parse(wire.ops) as string[];
      const { ops, readsOnly } = convertLegacyOps(before);
      const level = readsOnly ? "control" : wire.level;
      if (JSON.stringify(ops) !== JSON.stringify(before) || level !== wire.level)
        sql.exec("UPDATE wires SET ops = ?, level = ? WHERE id = ?", JSON.stringify(ops), level, wire.id);
      continue;
    }
    // A full `use` Wire read the stores below it; a read of a card's values needs `control` now, narrowed to reads.
    if (wire.level !== "use" || !reachesStore(sql, wire, rows, storeCards)) continue;
    sql.exec(
      `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
       VALUES (?, ?, ?, ?, 'control', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      `${wire.id}:reads`,
      wire.target_kind,
      wire.target_id,
      wire.who,
      JSON.stringify(READS),
      wire.needs_passkey,
      wire.asks,
      wire.ends_at,
    );
  }
}

function migrateHistory(sql: SqlStorage, plugins: readonly string[]): void {
  for (const change of sql.exec<{ id: number; patch: string }>("SELECT id, patch FROM changes").toArray()) {
    const patch = JSON.parse(change.patch) as unknown;
    if (!Array.isArray(patch)) continue;
    const next = patch.flatMap((entry: unknown) =>
      isJsonObject(entry) && entry["table"] === "cards" && typeof entry["id"] === "string"
        ? convertPatchCard(entry["id"], entry["before"] ?? null, plugins)
        : [entry],
    );
    sql.exec("UPDATE changes SET patch = ? WHERE id = ?", JSON.stringify(next), change.id);
  }
}
