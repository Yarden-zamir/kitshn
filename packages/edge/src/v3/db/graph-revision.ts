// `graph_revision` in `meta` says which moment of the map a reader holds. It is one value with a random part for each
// table that a rule reads, in the order of this list, so a change of one table leaves the parts of the others alone.
// A counter would let another transaction use the part of a write that was taken back.

/** The tables that decide who may do what. A new one here gets its triggers with the next update. */
export const GRAPH_TABLES = [
  "rooms",
  "cards",
  "card_capabilities",
  "card_links",
  "card_tags",
  "members",
  "member_edges",
  "wires",
  "wire_requirements",
  "trust_settings",
] as const;
export type GraphTable = (typeof GRAPH_TABLES)[number];

const PART = 16;
const LENGTH = GRAPH_TABLES.length * PART;

/**
 * In the statement of the change, so no writer can forget it, also not a cascade. A revision of another length, as after
 * a schema change or `forgetGraph`, says nothing about single tables: it is new for all of them, and so is the next one.
 */
export const graphTriggers = (table: GraphTable): string[] =>
  ["INSERT", "UPDATE", "DELETE"].flatMap((action) => {
    // An older kitshn that comes back looks for the trigger of the trust settings by this name.
    const name =
      table === "trust_settings" && action === "UPDATE" ? "graph_trust" : `graph_${table}_${action}`;
    const at = GRAPH_TABLES.indexOf(table) * PART;
    return [
      `DROP TRIGGER IF EXISTS ${name}`,
      `CREATE TRIGGER ${name} AFTER ${action} ON ${table}
        BEGIN UPDATE meta SET value=CASE length(value) WHEN ${LENGTH}
          THEN substr(value,1,${at})||hex(randomblob(${PART / 2}))||substr(value,${at + PART + 1})
          ELSE hex(randomblob(${LENGTH / 2})) END WHERE key='graph_revision'; END`,
    ];
  });

/** Whether a table holds the same rows at both revisions. */
export function sameRows(table: GraphTable, one: string, other: string): boolean {
  const at = GRAPH_TABLES.indexOf(table) * PART;
  return (
    one.length === LENGTH &&
    other.length === LENGTH &&
    one.slice(at, at + PART) === other.slice(at, at + PART)
  );
}
