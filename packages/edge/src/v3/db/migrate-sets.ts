// Schema 12: the machine labels of `place.set_labels` become Member sets, in place and in one transaction with the rest
// of the schema step (`migrateV3`). A label that names an automated set (`LEGACY_LABEL_SETS`) puts the machine in that
// set; every other label becomes an ordinary set `label:<label>` that the owner edits, so no grouping is lost. Then
// the labels leave the `place` config.
import {
  AUTO_SETS,
  DEPLOY_SET_ID,
  DEPLOY_SET_NAME,
  LEGACY_LABEL_SETS,
  PLACE_SETS,
  isJsonObject,
  labelSetId,
  type AutoSet,
} from "@kitshn/core/client";

/** The labels of a `place` config as `place.set_labels` wrote them: `machine.labels`, else `labels`. */
export function legacyPlaceLabels(config: unknown): string[] {
  if (!isJsonObject(config)) return [];
  const machine = config["machine"];
  const raw =
    isJsonObject(machine) && Array.isArray(machine["labels"]) ? machine["labels"] : config["labels"];
  if (!Array.isArray(raw)) return [];
  const labels = raw.flatMap((item) => (typeof item === "string" ? [item.trim().toLowerCase()] : []));
  return [...new Set(labels.filter((label) => label !== ""))];
}

/** The set that schema 12 puts a machine with this label in. */
export function setOfLabel(label: string): { readonly id: string; readonly name: string } {
  const key = LEGACY_LABEL_SETS[label];
  if (key !== undefined) return PLACE_SETS[key];
  if (labelSetId(label) === DEPLOY_SET_ID) return { id: DEPLOY_SET_ID, name: DEPLOY_SET_NAME };
  return { id: labelSetId(label), name: label };
}

/** Writes an automated set row. A row that already holds its id fails the migration loudly. */
export const insertAutoSet = (set: AutoSet) =>
  `INSERT INTO members (id, kind, verifier, external_id, identity, body, managed_by)
   VALUES ('${set.id}', 'set', NULL, NULL, 0, '${JSON.stringify({ name: set.name })}', '${JSON.stringify(set.managedBy)}')`;

export const AUTO_SET_ROWS = AUTO_SETS.map(insertAutoSet);

/** Moves the labels of every `place` card into sets, then drops them from the config. */
export function migratePlaceLabels(sql: SqlStorage): void {
  const ensureSet = (id: string, name: string) =>
    sql.exec(
      `INSERT INTO members (id, kind, verifier, external_id, identity, body) VALUES (?, 'set', NULL, NULL, 0, ?)
       ON CONFLICT (id) DO NOTHING`,
      id,
      JSON.stringify({ name }),
    );
  // K-610: the consent set exists in every store, so an owner offers a machine to deploys by adding it.
  ensureSet(DEPLOY_SET_ID, DEPLOY_SET_NAME);
  const places = sql
    .exec<{ card_id: string; config: string }>(
      "SELECT card_id, config FROM card_capabilities WHERE capability = 'place' ORDER BY card_id",
    )
    .toArray();
  for (const place of places) {
    const config: unknown = JSON.parse(place.config);
    const labels = legacyPlaceLabels(config);
    const leaf = sql
      .exec<{ id: string }>(
        "SELECT id FROM members WHERE kind = 'leaf' AND verifier = 'place' AND external_id = ?",
        place.card_id,
      )
      .toArray()[0];
    if (leaf !== undefined)
      for (const label of labels) {
        const set = setOfLabel(label);
        ensureSet(set.id, set.name);
        sql.exec(
          "INSERT INTO member_edges (set_id, member_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
          set.id,
          leaf.id,
        );
      }
    sql.exec(
      `UPDATE card_capabilities SET config = json_remove(config, '$.machine.labels', '$.labels')
       WHERE card_id = ? AND capability = 'place'
         AND (json_type(config, '$.machine.labels') IS NOT NULL OR json_type(config, '$.labels') IS NOT NULL)`,
      place.card_id,
    );
  }
}
