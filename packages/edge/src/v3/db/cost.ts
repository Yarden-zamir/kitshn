import { AsyncLocalStorage } from "node:async_hooks";

// SQLite counts rows as a cursor is consumed. Inspect it at the end of the synchronous operation.
// Sampling wrappers share the underlying storage's identity for all per-object caches.
const sources = new WeakMap<SqlStorage, SqlStorage>();
export const storageKey = (sql: SqlStorage) => sources.get(sql) ?? sql;

/** The cursors of one metered request (`UsageMeter.run` of usage.ts). Their rows count when the request ends. */
export interface SqlScope {
  readonly cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[];
  /** The statement of each cursor, with a `?` for each value. */
  readonly statements?: string[];
  /** Set once the request has its answer: a statement that comes later still counts for it (`waitUntil`). */
  late?: () => void;
}
/** The request whose statements run now, across its awaits. */
export const sqlScope = new AsyncLocalStorage<SqlScope>();

/**
 * Makes `storage.sql` the one metered copy of itself for the life of the object: every statement adds its cursor to
 * the request that runs it (`sqlScope`), in memory only, or to `outside` when no request runs. Per-object caches still
 * key on the original (`storageKey`). Returns false where the storage takes no own property, and then nothing is metered.
 */
export function meterStorageSql(storage: DurableObjectStorage, outside?: SqlScope): boolean {
  const raw = storage.sql;
  if (sources.has(raw)) return true;
  const metered = new Proxy(raw, {
    get(target, key) {
      if (key !== "exec") {
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
      return (statement: string, ...args: SqlStorageValue[]) => {
        const cursor = target.exec(statement, ...args);
        const scope = sqlScope.getStore() ?? outside;
        scope?.cursors.push(cursor);
        scope?.statements?.push(statement);
        scope?.late?.();
        return cursor;
      };
    },
  });
  try {
    Object.defineProperty(storage, "sql", { value: metered, configurable: true, enumerable: true });
  } catch {
    return false;
  }
  if (storage.sql !== metered) return false;
  sources.set(metered, raw);
  return true;
}

export function trackSql(sql: SqlStorage) {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const ran: (readonly [statement: string, first: SqlStorageValue | undefined])[] = [];
  const tracked = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target);
      return (statement: string, ...args: SqlStorageValue[]) => {
        const cursor = target.exec(statement, ...args);
        cursors.push(cursor);
        ran.push([statement, args[0]]);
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
    /** For tests: each statement that wrote, after its rows and before its first value, which is the key in `meta`. */
    writes: () =>
      cursors.flatMap(({ rowsWritten }, at) => {
        const [statement, first] = ran[at]!;
        return rowsWritten > 0
          ? [
              `${rowsWritten} ${statement.replace(/\s+/g, " ").slice(0, 100)} | ${JSON.stringify(first)?.slice(0, 40)}`,
            ]
          : [];
      }),
  };
}

/** The same database for a look that waits in between. A statement that is no question throws, also in a transaction. */
export function readsOnly({ sql }: Pick<DurableObjectStorage, "sql">) {
  const only = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target);
      return (statement: string, ...args: SqlStorageValue[]) => {
        onlyReads(statement);
        return target.exec(statement, ...args);
      };
    },
  });
  sources.set(only, storageKey(sql));
  return { sql: only, transactionSync: <T>(look: () => T): T => look() };
}
/** Words in a text, a name in quotes or a comment say nothing about what a statement does. */
const SAID = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[^]*?\*\//g;
/** A `WITH` can lead to a write, and a second statement can follow. `replace()` is a function, `REPLACE INTO` a write. */
const WRITES = /\b(?:INSERT|UPDATE|DELETE)\b|\bREPLACE\s+INTO\b|;\s*\S/i;
function onlyReads(statement: string) {
  // For SQLite a comment is a space. A text or a name stays there as a quote mark.
  const bare = statement.replace(SAID, (part) => (/^(?:--|\/\*)/.test(part) ? " " : "'"));
  if (!/^\s*(?:SELECT|WITH)\b/i.test(bare) || WRITES.test(bare)) throw new Error("A look writes nothing");
}

/**
 * For one look at many things in a row, with no await and no write in it: the same question to SQLite is asked once. A
 * statement that is no question throws.
 */
export function onceSql(sql: SqlStorage): SqlStorage {
  const known = new Map<string, readonly Record<string, SqlStorageValue>[]>();
  const once = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target);
      return (statement: string, ...args: SqlStorageValue[]) => {
        onlyReads(statement);
        const question = JSON.stringify([statement, args]);
        let rows = known.get(question);
        if (!rows) known.set(question, (rows = target.exec(statement, ...args).toArray()));
        const answer = rows.map((row) => ({ ...row }));
        return {
          toArray: () => answer,
          one: () => {
            if (answer.length !== 1) throw new Error(`Expected one row, got ${answer.length}`);
            return answer[0];
          },
          [Symbol.iterator]: () => answer[Symbol.iterator](),
          rowsRead: 0,
          rowsWritten: 0,
        };
      };
    },
  });
  sources.set(once, storageKey(sql));
  return once;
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
