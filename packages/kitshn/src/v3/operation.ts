// `kitshn ops <name>`: the input of one operation in lines, and an example that a person can change and send.
import { isRecord } from "@kitshn/core/client";
import { shellLine } from "./help.ts";

type Schema = Readonly<Record<string, unknown>>;
/** Every tool takes these for its request. `kitshn op` has flags for them. */
const FLAGS: ReadonlySet<string> = new Set(["_requestId", "_intent", "_duration", "_passive"]);
/** A schema can name itself, so an example ends somewhere. */
const MAX_DEPTH = 6;

/** The schema behind `$ref`, and of a union the first form that has a value. */
function resolved(schema: unknown, root: Schema): Schema {
  let node = isRecord(schema) ? schema : {};
  for (let step = 0; step < MAX_DEPTH; step++) {
    const ref = typeof node["$ref"] === "string" ? /^#\/\$defs\/(.+)$/.exec(node["$ref"])?.[1] : undefined;
    const known = isRecord(root["$defs"]) ? root["$defs"] : {};
    // A name in a JSON pointer writes `/` and `~` in another way.
    const next = ref === undefined ? null : known[ref.replaceAll("~1", "/").replaceAll("~0", "~")];
    if (!isRecord(next)) break;
    node = next;
  }
  return node;
}

const formsOf = (schema: Schema, root: Schema): readonly Schema[] => {
  const forms = [schema["anyOf"], schema["oneOf"]].find((each) => Array.isArray(each)) as
    unknown[] | undefined;
  return forms?.map((form) => resolved(form, root)) ?? [];
};

/** The type of a value in a few words, such as `text`, `view, use or control` or `list of text`. */
function typeText(value: unknown, root: Schema, depth = 0): string {
  const schema = resolved(value, root);
  if (Array.isArray(schema["enum"])) return schema["enum"].map(String).join(" or ");
  if ("const" in schema) return JSON.stringify(schema["const"]);
  const forms = formsOf(schema, root);
  if (forms.length > 0)
    return depth >= 2
      ? "one of several"
      : [...new Set(forms.map((form) => typeText(form, root, depth + 1)))].join(" or ");
  switch (schema["type"]) {
    case "string":
      return "text";
    case "integer":
      return "whole number";
    case "boolean":
      return "true or false";
    case "array":
      return depth >= 2 ? "list" : `list of ${typeText(schema["items"], root, depth + 1)}`;
    case "object":
      return "object";
    case "null":
      return "null";
    case "number":
      return "number";
    default:
      return "any JSON";
  }
}

/** A value of the right shape. A text says what belongs there, so nobody sends it by mistake. */
function exampleOf(name: string, value: unknown, root: Schema, depth = 0): unknown {
  const schema = resolved(value, root);
  if (Array.isArray(schema["enum"])) return schema["enum"][0] as unknown;
  if ("const" in schema) return schema["const"];
  const forms = formsOf(schema, root);
  if (forms.some((form) => form["type"] === "null")) return null;
  if (forms[0] !== undefined && depth < MAX_DEPTH) return exampleOf(name, forms[0], root, depth + 1);
  switch (schema["type"]) {
    case "string":
      return `<${name}>`;
    case "integer":
    case "number":
      return typeof schema["minimum"] === "number" ? schema["minimum"] : 1;
    case "boolean":
      return true;
    case "array":
      return depth < MAX_DEPTH && schema["items"] !== undefined
        ? [exampleOf(name, schema["items"], root, depth + 1)]
        : [];
    case "object":
      return depth < MAX_DEPTH ? exampleInput(schema, root, depth + 1) : {};
    default:
      return null;
  }
}

function fieldsOf(schema: Schema) {
  const fields = isRecord(schema["properties"]) ? schema["properties"] : {};
  const required = new Set(Array.isArray(schema["required"]) ? schema["required"].map(String) : []);
  return (
    Object.entries(fields)
      // `not` stands for a field that no value fits.
      .filter(([name, field]) => !FLAGS.has(name) && !(isRecord(field) && isRecord(field["not"])))
      .map(([name, field]) => ({ name, field, required: required.has(name) }))
      .toSorted((a, b) => Number(b.required) - Number(a.required))
  );
}

const exampleInput = (schema: Schema, root: Schema, depth = 0): Record<string, unknown> =>
  Object.fromEntries(
    fieldsOf(schema)
      .filter(({ required }) => required)
      .map(({ name, field }) => [name, exampleOf(name, field, root, depth)]),
  );

function fieldLines(schema: Schema, root: Schema): string[] {
  const fields = fieldsOf(schema);
  if (fields.length === 0) return ["  no input"];
  const width = Math.max(...fields.map(({ name }) => name.length)) + 2;
  return fields.map(({ name, field, required }) => {
    const about = isRecord(field)
      ? (field["description"] ?? resolved(field, root)["description"])
      : undefined;
    const note = typeof about === "string" ? `  ${about}` : "";
    return `  ${name.padEnd(width)}${typeText(field, root)}${required ? "" : " (optional)"}${note}`;
  });
}

/** `file`: the operation takes the bytes of a file besides its input. */
export function operationText(
  tool: { readonly name: string; readonly description?: unknown; readonly inputSchema?: unknown },
  file: boolean,
): string {
  const root = resolved(tool.inputSchema, {});
  // A union at the root: each form is an input of its own.
  const forms = formsOf(root, root);
  const shown = forms.length > 0 ? forms : [root];
  const input = exampleInput(shown[0]!, root);
  const words = [
    "kitshn",
    "op",
    tool.name,
    ...(Object.keys(input).length > 0 ? [JSON.stringify(input)] : []),
  ];
  return [
    tool.name,
    ...(typeof tool.description === "string" ? [tool.description] : []),
    ...shown.flatMap((form, index) => [
      "",
      shown.length > 1 ? `Input, form ${index + 1} of ${shown.length}:` : "Input:",
      ...fieldLines(form, root),
    ]),
    "",
    "Example:",
    `  ${shellLine(words)}${file ? " --body <file>" : ""}`,
  ].join("\n");
}
