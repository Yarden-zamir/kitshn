// SQLite counts rows as a cursor is consumed. Inspect it at the end of the synchronous operation.
// Sampling wrappers share the underlying storage's identity for all per-object caches.
const sources = new WeakMap<SqlStorage, SqlStorage>();
export const storageKey = (sql: SqlStorage) => sources.get(sql) ?? sql;

export function trackSql(sql: SqlStorage) {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const tracked = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target);
      return (statement: string, ...args: SqlStorageValue[]) => {
        const cursor = target.exec(statement, ...args);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  sources.set(tracked, storageKey(sql));
  return {
    sql: tracked,
    cost: () => ({
      statements: cursors.length,
      rowsRead: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
      rowsWritten: cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
      truncated: false,
    }),
  };
}

type Operation =
  | "wake"
  | "graph.load"
  | "policy.push"
  | "content"
  | "map"
  | "state.read"
  | "diagnostics.system"
  | "diagnostics.card"
  | "history"
  | "history.failed"
  | "history.deploys"
  | "alarm.schedule"
  | "alarm.expiry"
  | "alarm.deliveries";

/** Use the original storage for cached graph loads. The proxy lives only for this call. */
export function sampleSql<T>(
  sql: SqlStorage,
  operation: Operation,
  run: (sql: SqlStorage, json: (data: unknown) => Response) => T,
): T {
  if (Math.random() >= 1 / 16) return run(sql, (data) => Response.json(data));
  const sample = trackSql(sql);
  let responseBytes: number | undefined;
  const result = run(sample.sql, (data) => {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    responseBytes = bytes.byteLength;
    return new Response(bytes, { headers: { "content-type": "application/json" } });
  });
  console.log({ event: "kitshn-sql", operation, ...sample.cost(), responseBytes });
  return result;
}
