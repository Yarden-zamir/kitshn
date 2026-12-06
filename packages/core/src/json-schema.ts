// The JSON Schema subset that an external plugin declares for its recipe config (docs/v3/architecture.md section 1.4,
// `register`). One small interpreter, with no `eval` or `new Function`, so the Worker (workerd), the daemon and the CLI
// check a config the same way, and `kitshn types` turns the same schema into TypeScript.

/** A schema of the subset: `object`, `string`, `number`, `integer`, `boolean`, `array`, or an `enum` of scalars. */
export type JsonSchema =
  | {
      readonly type: "object";
      readonly properties?: { readonly [name: string]: JsonSchema };
      readonly required?: readonly string[];
      /** Default true, as in JSON Schema. */
      readonly additionalProperties?: boolean | JsonSchema;
      readonly description?: string;
      readonly enum?: never;
    }
  | {
      readonly type: "array";
      readonly items?: JsonSchema;
      readonly description?: string;
      readonly enum?: never;
    }
  | {
      readonly type: "string" | "number" | "integer" | "boolean";
      readonly enum?: readonly (string | number | boolean)[];
      readonly description?: string;
    }
  | { readonly enum: readonly (string | number | boolean)[]; readonly description?: string };

export interface JsonSchemaIssue {
  /** Dot path, empty for the whole value. */
  readonly path: string;
  readonly message: string;
}

const SCALARS = ["string", "number", "integer", "boolean"] as const;
/** Bounds the work of one check: a plugin sends the schema, so it must not be able to make the Worker loop. */
const MAX_DEPTH = 16;
const MAX_NODES = 2000;

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const join = (path: string, key: string | number) => (path === "" ? String(key) : `${path}.${key}`);

/** Why a value is no schema of the subset, or null. Unknown keywords are refused, so nothing is silently ignored. */
export function jsonSchemaProblem(schema: unknown): string | null {
  let nodes = 0;
  const visit = (node: unknown, path: string, depth: number): string | null => {
    nodes++;
    if (nodes > MAX_NODES) return `the schema has more than ${MAX_NODES} nodes`;
    if (depth > MAX_DEPTH) return `${path || "the schema"} nests deeper than ${MAX_DEPTH}`;
    const at = path === "" ? "the schema" : path;
    if (!isPlain(node)) return `${at} is not an object`;
    const allowed = new Set(["type", "description", "enum"]);
    if (node["description"] !== undefined && typeof node["description"] !== "string")
      return `${at}.description is not a string`;
    if (node["enum"] !== undefined) {
      const values = node["enum"];
      if (!Array.isArray(values) || values.length === 0 || values.length > 200)
        return `${at}.enum needs 1 to 200 values`;
      if (!values.every((value) => ["string", "number", "boolean"].includes(typeof value)))
        return `${at}.enum holds only strings, numbers and booleans`;
    }
    const type = node["type"];
    if (type === "object") {
      for (const key of ["properties", "required", "additionalProperties"]) allowed.add(key);
      const properties = node["properties"];
      if (properties !== undefined) {
        if (!isPlain(properties)) return `${at}.properties is not an object`;
        for (const [name, child] of Object.entries(properties)) {
          const problem = visit(child, join(path, name), depth + 1);
          if (problem !== null) return problem;
        }
      }
      const required = node["required"];
      if (required !== undefined) {
        if (!Array.isArray(required) || !required.every((name) => typeof name === "string"))
          return `${at}.required is not a list of names`;
        const known = isPlain(properties) ? properties : {};
        const missing = required.find((name) => !Object.hasOwn(known, name));
        if (missing !== undefined) return `${at}.required names ${missing}, which has no property`;
      }
      const extra = node["additionalProperties"];
      if (extra !== undefined && typeof extra !== "boolean") {
        const problem = visit(extra, join(path, "*"), depth + 1);
        if (problem !== null) return problem;
      }
      if (node["enum"] !== undefined) return `${at} is an object and cannot have enum`;
    } else if (type === "array") {
      allowed.add("items");
      if (node["items"] !== undefined) {
        const problem = visit(node["items"], join(path, "[]"), depth + 1);
        if (problem !== null) return problem;
      }
      if (node["enum"] !== undefined) return `${at} is an array and cannot have enum`;
    } else if (type === undefined) {
      if (node["enum"] === undefined) return `${at} needs a type or an enum`;
    } else if (!(SCALARS as readonly unknown[]).includes(type)) {
      return `${at}.type ${JSON.stringify(type)} is not one of object, array, ${SCALARS.join(", ")}`;
    }
    const unknown = Object.keys(node).find((key) => !allowed.has(key));
    return unknown === undefined ? null : `${at} has the keyword ${unknown}, which kitshn does not support`;
  };
  return visit(schema, "", 0);
}

/** Every way that `value` breaks `schema`. Call it on a schema that `jsonSchemaProblem` accepted. */
export function validateJsonSchema(schema: JsonSchema, value: unknown): JsonSchemaIssue[] {
  const issues: JsonSchemaIssue[] = [];
  const check = (node: JsonSchema, item: unknown, path: string) => {
    const issue = (message: string) => issues.push({ path, message });
    if (node.enum !== undefined && !node.enum.some((each) => each === item)) {
      issue(`must be one of ${node.enum.map((each) => JSON.stringify(each)).join(", ")}`);
      return;
    }
    if (!("type" in node)) return;
    switch (node.type) {
      case "string":
      case "boolean":
        if (typeof item !== node.type) issue(`must be a ${node.type}`);
        return;
      case "number":
        if (typeof item !== "number" || !Number.isFinite(item)) issue("must be a number");
        return;
      case "integer":
        if (typeof item !== "number" || !Number.isSafeInteger(item)) issue("must be an integer");
        return;
      case "array":
        if (!Array.isArray(item)) return issue("must be a list");
        if (node.items !== undefined) {
          const items = node.items;
          item.forEach((each, index) => check(items, each, join(path, index)));
        }
        return;
      case "object": {
        if (!isPlain(item)) return issue("must be an object");
        const properties = node.properties ?? {};
        for (const name of node.required ?? [])
          if (!Object.hasOwn(item, name)) issues.push({ path: join(path, name), message: "is required" });
        for (const [name, each] of Object.entries(item)) {
          const known = Object.hasOwn(properties, name) ? properties[name] : undefined;
          if (known !== undefined) check(known, each, join(path, name));
          else if (node.additionalProperties === false)
            issues.push({ path: join(path, name), message: "is not a known field" });
          else if (typeof node.additionalProperties === "object")
            check(node.additionalProperties, each, join(path, name));
        }
        return;
      }
    }
  };
  check(schema, value, "");
  return issues;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const literal = (value: string | number | boolean) => JSON.stringify(value);
const comment = (text: string | undefined, indent: string) =>
  text === undefined ? "" : `${indent}/** ${text.replaceAll("*/", "* /")} */\n`;

/** The TypeScript type of a schema of the subset, for `kitshn-env.d.ts`. */
export function jsonSchemaToTs(schema: JsonSchema, indent = ""): string {
  if (schema.enum !== undefined) return schema.enum.map(literal).join(" | ");
  if (!("type" in schema)) return "unknown";
  switch (schema.type) {
    case "string":
    case "boolean":
      return schema.type;
    case "number":
    case "integer":
      return "number";
    case "array": {
      const items = schema.items === undefined ? "unknown" : jsonSchemaToTs(schema.items, indent);
      return `ReadonlyArray<${items}>`;
    }
    case "object": {
      const inner = `${indent}  `;
      const required = new Set(schema.required ?? []);
      const lines = Object.entries(schema.properties ?? {}).map(([name, child]) => {
        const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
        const optional = required.has(name) ? "" : "?";
        return `${comment(child.description, inner)}${inner}readonly ${key}${optional}: ${jsonSchemaToTs(child, inner)};\n`;
      });
      const extra = schema.additionalProperties;
      // A typed index signature must fit every named property too, so it is typed only when there is none.
      if (typeof extra === "object" && lines.length === 0)
        lines.push(`${inner}readonly [key: string]: ${jsonSchemaToTs(extra, inner)};\n`);
      else if (extra !== false) lines.push(`${inner}readonly [key: string]: unknown;\n`);
      return lines.length === 0 ? "{}" : `{\n${lines.join("")}${indent}}`;
    }
  }
}
