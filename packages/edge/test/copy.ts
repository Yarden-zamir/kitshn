import {
  bringBack,
  captureCopy,
  openCopy,
  sealCopy,
  type CopiedTable,
  type CopyOrigin,
} from "../src/v3/kernel/copy.ts";

/** Copies of an installation, for the tests. */

export const ORIGIN: CopyOrigin = { address: "home.example.com", account: "account-one" };
export const RECOVERY_KEY = "recovery-key-with-at-least-32-characters";
export const COPIED_AT = Date.UTC(2026, 11, 22, 3);

export const joined = (chunks: readonly Uint8Array[]) =>
  new Uint8Array(chunks.flatMap((chunk) => [...chunk]));

/** The finished document. It reads the database before it waits for anything. */
export async function copyOf(
  sql: SqlStorage,
  at = COPIED_AT,
  origin = ORIGIN,
  key = RECOVERY_KEY,
): Promise<Uint8Array> {
  return joined(await sealCopy(captureCopy(sql, origin), key, at));
}

export async function returnInto(
  storage: DurableObjectStorage,
  bytes: Uint8Array,
  account = ORIGIN.account,
  now = COPIED_AT,
): Promise<void> {
  bringBack(storage, await openCopy(bytes, RECOVERY_KEY), { account, now });
}

type Value = string | number | null | { base64: string };
type Rows = Record<CopiedTable, Record<string, Value>[]>;

/** The rows of a document by table, as objects. */
export function rowsOf(text: string): Rows {
  const { tables } = JSON.parse(text) as {
    tables: Record<string, { columns: string[]; rows: Value[][] }>;
  };
  return Object.fromEntries(
    Object.entries(tables).map(([name, { columns, rows }]) => [
      name,
      rows.map((values) => Object.fromEntries(columns.map((column, i) => [column, values[i]!]))),
    ]),
  ) as Rows;
}

/** What a copy of this database holds now. */
export const copiedRows = (sql: SqlStorage): Rows =>
  rowsOf(new TextDecoder().decode(joined(captureCopy(sql, ORIGIN).chunks)) + "}");
