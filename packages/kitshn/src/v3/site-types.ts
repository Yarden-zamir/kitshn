// Only emit names and types. Never copy SQL, fixed inputs, secrets or cron payloads into a browser contract.
import { compileQuery, OP_TARGET_KEY } from "@kitshn/core/active-site";
import { KV_SCHEMA, ROWS_SCHEMA, UPLOADS_SCHEMA } from "../../../edge/src/v3/shared/site-data.ts";
import type { Apps } from "./recipe.ts";

const literal = (name: string) => JSON.stringify(name);
function fields<T>(values: Readonly<Record<string, T>> | undefined, render: (value: T) => string) {
  return (
    "{ " +
    Object.entries(values ?? {})
      .map(([key, value]) => literal(key) + ": " + render(value))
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
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec([KV_SCHEMA, ROWS_SCHEMA, UPLOADS_SCHEMA].join(";"));
    function columns(sql: string) {
      const compiled = compileQuery(sql);
      if ("problem" in compiled) throw new Error(compiled.problem);
      // Prepare against empty tables. Do not execute the query or emit unnamed SQL expressions.
      const statement = db.prepare(compiled.text);
      if (typeof statement.columns !== "function")
        throw new Error("Use Node 22.16 or later for kitshn types --sites.");
      const names = statement.columns().map((column) => column.name);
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
        (query) => `{ params: ${properties(query.params ?? [], scalar)}; row: ${columns(query.sql)} }`,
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
