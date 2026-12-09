// The automated sets of the `place` plugin (`place:os-*`, `place:arch-*`, `place:docker`, `place:gpu`): each daemon
// status on `/connect` puts its machine's place leaf in the sets that the report names and takes it out of the rest of
// what the report knows. Outside History, as a reconciler writes: no person changed the map.
import { PLACE_SETS, placeSetsOf, type PlaceFacts } from "@kitshn/core";

/** Brings the `place` sets of one machine to its report. Writes only what changed; returns whether anything did. */
export function syncPlaceSets(sql: SqlStorage, placeId: string, facts: PlaceFacts): boolean {
  const leaf = sql
    .exec<{ id: string }>(
      "SELECT id FROM members WHERE kind = 'leaf' AND verifier = 'place' AND external_id = ?",
      placeId,
    )
    .toArray()[0];
  if (leaf === undefined) return false;
  const held = new Set(
    sql
      .exec<{ set_id: string }>("SELECT set_id FROM member_edges WHERE member_id = ?", leaf.id)
      .toArray()
      .map((row) => row.set_id),
  );
  const wanted = placeSetsOf(facts);
  let changed = false;
  for (const key of wanted.in) {
    const setId = PLACE_SETS[key].id;
    if (held.has(setId)) continue;
    sql.exec("INSERT INTO member_edges (set_id, member_id) VALUES (?, ?)", setId, leaf.id);
    changed = true;
  }
  for (const key of wanted.out) {
    const setId = PLACE_SETS[key].id;
    if (!held.has(setId)) continue;
    sql.exec("DELETE FROM member_edges WHERE set_id = ? AND member_id = ?", setId, leaf.id);
    changed = true;
  }
  return changed;
}
