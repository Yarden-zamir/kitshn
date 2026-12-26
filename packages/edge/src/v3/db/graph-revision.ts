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

const ACTIONS = ["INSERT", "UPDATE", "DELETE"] as const;
/** An older kitshn that comes back looks for the trigger of the trust settings by this name. */
const TRUST = "graph_trust";
const nameOf = (table: GraphTable, action: (typeof ACTIONS)[number]) =>
  table === "trust_settings" && action === "UPDATE" ? TRUST : `graph_${table}_${action}`;

/**
 * In the statement of the change, so no writer can forget it, also not a cascade. A revision of another length, as after
 * a schema change or `forgetGraph`, says nothing about single tables: it is new for all of them, and so is the next one.
 */
export const graphTriggers = (table: GraphTable): string[] =>
  ACTIONS.flatMap((action) => {
    const name = nameOf(table, action);
    const at = GRAPH_TABLES.indexOf(table) * PART;
    return [
      `DROP TRIGGER IF EXISTS ${name}`,
      `CREATE TRIGGER ${name} AFTER ${action} ON ${table}
        BEGIN UPDATE meta SET value=CASE length(value) WHEN ${LENGTH}
          THEN substr(value,1,${at})||hex(randomblob(${PART / 2}))||substr(value,${at + PART + 1})
          ELSE hex(randomblob(${LENGTH / 2})) END WHERE key='graph_revision'; END`,
    ];
  });

/** Whether a trigger is there. It compiles the DROP without running it, which reads no row. */
function has(sql: SqlStorage, trigger: string): boolean {
  try {
    sql.exec("EXPLAIN DROP TRIGGER " + trigger).toArray();
    return true;
  } catch (error) {
    if (String(error).includes("no such trigger")) return false;
    throw error;
  }
}
const tell = (lost: readonly string[]) =>
  console.error(`v3 made lost triggers of the map again: ${lost.join(", ")}`);

/**
 * At each start. Without its trigger a table keeps its part, and then a share that ended can go on counting. The
 * triggers come from this code, so it makes them again. Nobody knows since when one is gone, so everything is new.
 */
export function repairGraphTriggers(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  tables: readonly GraphTable[],
): boolean {
  const { sql } = storage;
  const lost = tables.flatMap((table) =>
    ACTIONS.map((action) => ({ table, name: nameOf(table, action) })).filter(({ name }) => !has(sql, name)),
  );
  if (lost.length === 0) return false;
  storage.transactionSync(() => {
    for (const table of new Set(lost.map((each) => each.table)))
      for (const statement of graphTriggers(table)) sql.exec(statement);
    sql.exec("UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'");
  });
  tell(lost.map(({ name }) => name));
  return true;
}

/** An update makes every trigger again. It says so for the one that each version with these settings had. */
export const tellLostTrust = (sql: SqlStorage): void => {
  if (!has(sql, TRUST)) tell([TRUST]);
};

/** Whether a table holds the same rows at both revisions. */
export function sameRows(table: GraphTable, one: string, other: string): boolean {
  const at = GRAPH_TABLES.indexOf(table) * PART;
  return (
    one.length === LENGTH &&
    other.length === LENGTH &&
    one.slice(at, at + PART) === other.slice(at, at + PART)
  );
}
