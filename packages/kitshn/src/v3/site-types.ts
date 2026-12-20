// Only emit names and types. Never copy SQL, fixed inputs, secrets or cron payloads into a browser contract.
import { compileQuery, OP_TARGET_KEY } from "@kitshn/core/active-site";
import { KV_SCHEMA, ROWS_SCHEMA, UPLOADS_SCHEMA } from "../../../edge/src/v3/shared/site-data.ts";
import type { Apps } from "./recipe.ts";
import { CliError } from "../cli-error.ts";

const literal = (name: string) => JSON.stringify(name);
function fields<T>(
  values: Readonly<Record<string, T>> | undefined,
  render: (value: T, name: string) => string,
) {
  return (
    "{ " +
    Object.entries(values ?? {})
      .map(([key, value]) => literal(key) + ": " + render(value, key))
      .join("; ") +
    " }"
  );
}
const scalar = "string | number | boolean | null";
const properties = (names: readonly string[], type: string, optional = false) =>
  names.length
    ? "{ " +
      [...new Set(names)].map((name) => literal(name) + (optional ? "?" : "") + ": " + type).join("; ") +
      " }"
    : "Record<string, never>";

export async function siteTypes(apps: Apps): Promise<string> {
  let db: import("node:sqlite").DatabaseSync;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(":memory:");
  } catch {
    throw new CliError("kitshn types --sites needs node:sqlite. Use Node 22.16 or later.");
  }
  try {
    db.exec([KV_SCHEMA, ROWS_SCHEMA, UPLOADS_SCHEMA].join(";"));
    function columns(sql: string, name: string) {
      const compiled = compileQuery(sql);
      if ("problem" in compiled) throw new CliError(`Check the SQL of ${name}. ${compiled.problem}`);
      // Prepare against empty tables. Do not execute the query or emit unnamed SQL expressions.
      let names: string[];
      try {
        const statement = db.prepare(compiled.text);
        if (typeof statement.columns !== "function")
          throw new CliError(`Use Node 22.16 or later to read columns of ${name} with kitshn types --sites.`);
        names = statement.columns().map((column) => column.name);
      } catch (error) {
        if (error instanceof CliError) throw error;
        throw new CliError(`Cannot read columns of ${name}. Check the SQL and its table and column names.`);
      }
      return names.every((name) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(name))
        ? properties(names, "string | number | null")
        : "Record<string, string | number | null>";
    }
    const contracts = Object.entries(apps).map(([key, app]) => {
      const active = app.site?.active;
      if (!active) return "";
      const collections = fields(active.collections, ({ shape }) => {
        if (!shape) return "JsonObject";
        const members = Object.entries(shape.fields).map(
          ([field, spec]) =>
            literal(field) + (spec.optional ? "?" : "") + ": " + spec.type + (spec.nullable ? " | null" : ""),
        );
        return "{ " + members.join("; ") + " }" + (shape.allowExtra ? " & JsonObject" : "");
      });
      const queries = fields(
        active.queries,
        (query, name) =>
          `{ params: ${properties(query.params ?? [], scalar)}; row: ${columns(query.sql, key + ".queries." + name)} }`,
      );
      const keys = Object.values(active.inbound ?? {}).flatMap(({ target }) =>
        target.kind === "kv" ? [target.key] : [],
      );
      const ops = fields(active.ops, (button) =>
        properties(
          (button.allowInputKeys ?? []).filter(
            (name) => name !== OP_TARGET_KEY && !Object.hasOwn(button.fixedInput ?? {}, name),
          ),
          "Json",
          true,
        ),
      );
      return `    ${literal(key)}: {
      collections: ${collections};
      compoundIndexes: ${fields(active.collections, ({ compoundIndexes }) => JSON.stringify(compoundIndexes?.map(({ where, sort }) => ({ where, sort })) ?? []))};
      queuedHooks: ${
        Object.entries(active.hooks ?? {})
          .filter(([, hook]) => hook.delivery === "queue")
          .map(([name]) => literal(name))
          .join(" | ") || "never"
      };
      queries: ${queries};
      keys: ${[...new Set(keys)].map(literal).join(" | ") || "never"};
      hooks: ${fields(active.hooks, () => "Json")};
      ops: ${ops};
    };\n`;
    });
    return "  export interface KitshnSites {\n" + contracts.join("") + "  }";
  } finally {
    db.close();
  }
}
