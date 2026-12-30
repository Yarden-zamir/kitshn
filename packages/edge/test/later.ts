/** Gives a card a capability as a later version writes it: that one builds the table again, so that it takes the name. */
export function writeLater(sql: SqlStorage, cardId: string, key: "screen" | "view", config: object) {
  const table = "card_capabilities";
  const triggers = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND instr(sql, ?) > 0",
      table,
    )
    .toArray();
  const { sql: made } = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name=?", table).one();
  if (!made.includes(`'${key}'`)) {
    for (const { name } of triggers) sql.exec(`DROP TRIGGER "${name}"`);
    sql.exec(made.replace(table, "later").replace("'workload'", "'workload','screen','view'"));
    sql.exec(`INSERT INTO later SELECT * FROM ${table}`);
    sql.exec(`DROP TABLE ${table}`);
    sql.exec(`ALTER TABLE later RENAME TO ${table}`);
    for (const trigger of triggers) sql.exec(trigger.sql);
  }
  sql.exec(
    `INSERT INTO ${table}(card_id,capability,config) VALUES (?,?,?)`,
    cardId,
    key,
    JSON.stringify(config),
  );
}
