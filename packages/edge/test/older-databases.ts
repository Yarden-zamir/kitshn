// What the tests share that start from databases of older versions (v3-older-kitshn.test.ts, v3-older-site.test.ts).
import { env } from "cloudflare:workers";
import { tablesOf } from "./installation.ts";

/** The name of the version that leaves its databases now (scripts/older-database.mjs). Empty in an ordinary run. */
export const { LEAVES } = env as unknown as { LEAVES: string };

const [changelog] = Object.values(
  import.meta.glob<string>("../../../CHANGELOG.md", { query: "?raw", import: "default", eager: true }),
);
/** The last three supported versions, newest first. One whose text still has a part to write is not out yet. */
export const supported = changelog!
  .split(/^## (?=\d)/m)
  .slice(1)
  .filter((section) => !section.includes("<!--"))
  .map((section) => section.slice(0, section.indexOf("\n")).trim())
  .slice(0, 3);
/** The one that starts with kitshn 2 stays for good: only such an app does not say its repository. */
export const FROM_KITSHN_2 = "2026-12-23";
/** What has to be there: the last three supported versions, and the one that starts with kitshn 2. */
export const wanted = (folder: string) =>
  [FROM_KITSHN_2, ...supported].map((name) => `./databases/${folder}/${name}.sql`).toSorted();

/** Runs the statements of such a database. */
export const fill = (sql: SqlStorage, text: string) => {
  for (const statement of text.split("\n--\n")) sql.exec(statement).toArray();
};
/** All of a database as statements, with a line `--` between them, as `fill` takes it. */
export function databaseOf(sql: SqlStorage, of: string): string {
  const value = (each: SqlStorageValue) =>
    each instanceof ArrayBuffer
      ? `X'${[...new Uint8Array(each)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}'`
      : typeof each === "string"
        ? `'${each.replaceAll("'", "''")}'`
        : String(each);
  const made = (type: string) =>
    sql
      .exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type=? AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
        type,
      )
      .toArray()
      .map((row) => row.sql + ";");
  const rows = tablesOf(sql).flatMap((table) => {
    const columns = sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_xinfo('${table}') WHERE hidden = 0`)
      .toArray()
      .map(({ name }) => `"${name}"`)
      .join();
    return sql
      .exec(`SELECT ${columns} FROM "${table}"`)
      .toArray()
      .map((row) => `INSERT INTO "${table}" (${columns}) VALUES (${Object.values(row).map(value).join()});`);
  });
  const first = `-- ${of} in use, as kitshn ${LEAVES} left it. Never edit it.\nPRAGMA defer_foreign_keys = ON;`;
  return [first, ...made("table"), ...rows, ...made("index"), ...made("trigger")].join("\n--\n") + "\n";
}
