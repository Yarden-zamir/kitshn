// A delivery owns its attempts. Write the log in the same row as the lease, with no second table or index.
export function migrateExecutions(sql: SqlStorage): void {
  if (
    sql
      .exec("PRAGMA table_info(deliveries)")
      .toArray()
      .some((row) => row["name"] === "attempts")
  )
    return;
  sql.exec(
    "ALTER TABLE event_subscriptions ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)",
  );
  sql.exec("ALTER TABLE event_subscriptions ADD COLUMN retired_at INTEGER");
  sql.exec(
    "ALTER TABLE deliveries ADD COLUMN subscription_version INTEGER NOT NULL DEFAULT 1 CHECK (subscription_version > 0)",
  );
  sql.exec(
    "ALTER TABLE deliveries ADD COLUMN target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'edge-op', 'edge-fallback'))",
  );
  sql.exec(
    "ALTER TABLE deliveries ADD COLUMN attempts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts) AND json_type(attempts) = 'array')",
  );
  sql.exec("ALTER TABLE deliveries ADD COLUMN receipt TEXT");
  sql.exec("ALTER TABLE deliveries ADD COLUMN command_id TEXT");
  sql.exec("ALTER TABLE deliveries ADD COLUMN parent_execution_id TEXT");
  sql.exec(`UPDATE deliveries SET target = CASE WHEN fallback = 1 THEN 'edge-fallback' ELSE 'edge-op' END
    WHERE fallback = 1 OR subscription_id IN (SELECT id FROM event_subscriptions WHERE json_extract(spec,'$.handler.kind') = 'op')`);
}
