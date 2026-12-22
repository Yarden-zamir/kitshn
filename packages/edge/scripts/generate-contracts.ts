import { readinessOperations } from "../src/v3/kernel/readiness.ts";
// Load the same factories as the Worker. Generation only reads schemas, never a binding or an operation result.
import { URL } from "node:url";
import { machineContracts } from "../src/v3/plugins/machine-contracts.ts";
import { RecipeAction, FIELD_TARGETS, APP_FIELD_NAMES, PLUGIN_FIELDS } from "../../kitshn/src/v3/recipe.ts";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { Codegen, Schema } from "effect";
import {
  ActiveConfigSchema,
  HookConfigSchema,
  OpButtonConfigSchema,
  InboundConfigSchema,
} from "@kitshn/core/active-site";
import {
  OutcomeSchema,
  RunOnTargetSchema,
  HealthcheckSchema,
  DeployStrategySchema,
  BUILT_IN_EVENTS,
  EventEnvelopeSchema,
  composeOps,
  eventOps,
  execOps,
  kernelOps,
  statsOps,
} from "@kitshn/core";
import { EDGE_BUILT_IN_PLUGINS } from "@kitshn/core/plugin-names";
import { tracks } from "../src/v3/kernel/commands.ts";
import { backups } from "../src/v3/kernel/backup.ts";
import { releasePlugin } from "../src/v3/kernel/release.ts";
import { deployPlugin } from "../src/v3/kernel/deploy.ts";
import { devicePlugin } from "../src/v3/kernel/devices.ts";
import { identityPlugin } from "../src/v3/kernel/identity-switch.ts";
import { introspectionPlugins } from "../src/v3/kernel/introspect.ts";
import { mcpTools } from "../src/v3/kernel/mcp.ts";
import { accountsPlugin } from "../src/v3/plugins/accounts.ts";
import { actionsPlugin } from "../src/v3/plugins/actions.ts";
import { cfAccessPlugin } from "../src/v3/plugins/cf-access.ts";
import { cfAppPlugin } from "../src/v3/plugins/cf-app.ts";
import { clipboardPlugin } from "../src/v3/plugins/clipboard.ts";
import { filesPlugin } from "../src/v3/plugins/files.ts";
import { githubPlugin } from "../src/v3/plugins/github.ts";
import { proxyPlugin } from "../src/v3/plugins/proxy.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { sitePlugin } from "../src/v3/plugins/site.ts";
import { valuesPlugins } from "../src/v3/plugins/stores.ts";

const inert = {} as never;
const registry = createRegistry([
  cfAccessPlugin({ teamDomain: "example.invalid", audiences: ["web"], passkeyAudiences: [] }),
  githubPlugin({ verify: { ownerIds: ["1"], audiences: ["web"] } } as never),
  ...valuesPlugins({ apps: {} } as never),
  cfAppPlugin(inert),
  filesPlugin({ drops: {} } as never),
  sitePlugin(inert),
  proxyPlugin(inert),
  accountsPlugin(inert),
  clipboardPlugin(inert),
  actionsPlugin(inert),
  backups(inert).plugin,
  deployPlugin(inert),
  releasePlugin(inert),
  devicePlugin({ storage: {} } as never),
  ...introspectionPlugins(inert),
  identityPlugin(inert),
]);
for (const kind of EDGE_BUILT_IN_PLUGINS)
  if (!registry.plugins.has(kind)) throw new Error(`Missing edge provider ${kind}`);

for (const kind of registry.plugins.keys())
  if (!EDGE_BUILT_IN_PLUGINS.includes(kind)) throw new Error(`Unreserved edge provider ${kind}`);
const edge = Object.fromEntries([...registry.ops].map(([name, { op }]) => [name, op]));
const adapters = { ...machineContracts, ...edge };
const all = { ...kernelOps, ...statsOps, ...execOps, ...eventOps, ...adapters };
const count = [kernelOps, statsOps, execOps, eventOps, machineContracts, edge].reduce(
  (n, ops) => n + Object.keys(ops).length,
  0,
);
if (Object.keys(all).length !== count) throw new Error("A built-in operation has two owners");
for (const { deploy } of Object.values(FIELD_TARGETS))
  if (!Object.hasOwn(all, deploy)) throw new Error(`Missing recipe target ${deploy}`);
const descriptors = mcpTools(registry);
const tools = new Set(descriptors.map((tool) => tool.name));
if (tools.size !== descriptors.length) throw new Error("Duplicate MCP descriptor");
for (const name of tools) if (!Object.hasOwn(all, name)) throw new Error(`Missing operation ${name}`);

function types(name: string, schema: Schema.Top) {
  const document = Schema.toRepresentation(schema);
  // Value checks such as a path predicate have no effect on a TypeScript declaration.
  const omitChecks = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(omitChecks)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key, key === "checks" ? [] : omitChecks(child)]),
          )
        : value;
  const { representation, references } = omitChecks(document) as typeof document;
  const module = new Codegen.Module();
  module.addSchemas({ [name]: representation }, { references, typeOnly: true });
  return module.print();
}

const root = new URL("../../../", import.meta.url);
const check = process.argv.includes("--check");
async function emit(path: string, source: string) {
  const target = new URL(path, root);
  // Format the generated Markdown tables too. The repository-wide formatter skips Markdown.
  const content = execFileSync(
    process.execPath,
    ["fmt", "--ignore-path", ".gitignore", "--stdin-filepath", path],
    {
      cwd: root,
      input: source,
      encoding: "utf8",
    },
  );
  const current = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (content === current) return;
  if (check)
    throw new Error(`Stale contracts in ${path}. Run bun packages/edge/scripts/generate-contracts.ts`);
  await writeFile(target, content);
}

const origin = "Generated by bun packages/edge/scripts/generate-contracts.ts";
for (const name of readinessOperations)
  if (!Object.hasOwn(all, name)) throw new Error("No contract for " + name);
const passiveStateOps = descriptors
  .filter((t) => t.name.startsWith("state.") && t._meta?.["kitshn.com/passive"] === 1)
  .map((t) => t.name)
  .sort();
await emit(
  "packages/edge/src/v3/passive.generated.ts",
  "// " + origin + "\nexport const passiveStateOps = " + JSON.stringify(passiveStateOps) + " as const;\n",
);
await emit(
  "packages/core/src/readiness.generated.ts",
  "// " +
    origin +
    "\nexport const readinessOperations = " +
    JSON.stringify(readinessOperations) +
    " as const;\n",
);
const entries = Object.entries(all).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
await emit(
  "packages/edge/src/v3/builtins.generated.ts",
  `// ${origin}
export const builtinOperations: ReadonlySet<string> = new Set(${JSON.stringify(entries.map(([name]) => name))});
`,
);
await emit(
  "packages/core/src/recipe-fields.generated.ts",
  `// ${origin}
export const APP_FIELDS:readonly string[]=${JSON.stringify(APP_FIELD_NAMES)};
`,
);
await emit(
  "packages/core/src/receipts.generated.ts",
  `// ${origin}
export const receiptOperations: ReadonlySet<string> = new Set(${JSON.stringify(entries.map(([name]) => name).filter((name) => tracks(name, { registry })))});
`,
);
const operations = types(
  "AdapterOperations",
  Schema.Struct(
    Object.fromEntries(
      entries
        .filter(([name]) => Object.hasOwn(adapters, name) && !Object.hasOwn(composeOps, name))
        .map(([name, op]) => [
          name,
          Schema.Struct({
            input: op.input,
            output: Schema.toType(op.output),
            ...("passive" in op && op.passive ? { passive: Schema.Literal(true) } : {}),
            ...("body" in op && op.body === "bytes" ? { body: Schema.Literal("bytes") } : {}),
          }),
        ]),
    ),
  ),
);
await emit(
  "packages/core/src/operations.generated.ts",
  `// ${origin}
${operations.replace("import * as Schema", "import type * as Schema")}`,
);

const events = Object.entries(BUILT_IN_EVENTS);
const { type: _type, data: _data, ...envelope } = EventEnvelopeSchema.fields;
// The kernel stamps authority and webhook nonces after it accepts a recipe.
const { grantedBy: _by, webhookNonce: _nonce, ...actionFields } = RecipeAction.fields;
function authored({ grantedBy: _stamp, ...fields }: Schema.Struct.Fields) {
  return Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct(fields)));
}
const recipes = Object.entries({
  EventPayloads: Schema.Struct(Object.fromEntries(events.map(([name, event]) => [name, event.payload]))),
  EventFields: Schema.Struct(envelope),
  Outcome: OutcomeSchema,
  RecipeAction: Schema.Struct(actionFields),
  SiteConfig: Schema.Struct({
    ...ActiveConfigSchema.fields,
    hooks: authored(HookConfigSchema.fields),
    ops: authored(OpButtonConfigSchema.fields),
    inbound: authored(InboundConfigSchema.fields),
  }),
  RunOn: RunOnTargetSchema,
  Healthcheck: HealthcheckSchema,
  DeployStrategy: DeployStrategySchema,
})
  .map(([name, schema]) =>
    types(name, schema)
      .replace('import * as Schema from "effect/Schema"', "")
      .replaceAll("Schema.Json", "Json")
      .replaceAll("globalThis.ReadonlyArray", "ReadonlyArray"),
  )
  .join("\n")
  .replace("export type SiteConfig =", "type SiteConfig =")
  .replace("export type RecipeAction =", "type RecipeAction =")
  .replace("export type EventFields =", "type EventFields =");
if (recipes.includes("import ") || recipes.includes("Schema."))
  throw new Error("Recipe declarations must be self-contained.");
const path = "packages/kitshn/src/index.ts";
const source = await readFile(new URL(path, root), "utf8");
const begin = "// BEGIN generated recipe contracts";
const end = "// END generated recipe contracts";
if (!source.includes(begin) || !source.includes(end))
  throw new Error("Cannot locate generated recipe contracts");
const generated = `// ${origin}
${recipes}
export type RecipeField = ${PLUGIN_FIELDS.map((field) => JSON.stringify(field)).join(" | ")};
export type EventType = keyof EventPayloads;
export type LocalEventType = ${events
  .filter(([, event]) => event.local)
  .map(([name]) => JSON.stringify(name))
  .join(" | ")};
export type PayloadField<E extends EventType> = keyof EventPayloads[E] & string;
export interface EventEnvelope<E extends EventType = EventType> extends EventFields {
  readonly type:E;
  readonly data: EventPayloads[E];
}
const ACTIVE_KEYS = ${JSON.stringify(Object.keys(ActiveConfigSchema.fields))} as const satisfies readonly (keyof ActiveSite)[];
`;
await emit(
  path,
  source.slice(0, source.indexOf(begin) + begin.length) +
    "\n" +
    generated +
    source.slice(source.indexOf(end)),
);

const rows = (values: readonly string[][]) =>
  values
    .map((row) => `| ${row.map((text) => text.replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ")} |`)
    .join("\n");
await emit(
  "docs/reference/operations.md",
  `# Built-in operations

<!-- ${origin} -->

The [client contracts](../../packages/core/src/builtin-client.ts) combine the core schemas with [generated adapter types](../../packages/core/src/operations.generated.ts).
The table includes optional providers. The installed providers determine which calls work.
External integrations declare their own operations at registration.

| Operation | MCP | Description |
| --- | --- | --- |
${rows(entries.map(([name, op]) => [name, tools.has(name) ? "yes" : "no", op.description]))}

## Recipe targets

| Field | Operation | Environment | Backup |
| --- | --- | --- | --- |
${rows(Object.entries(FIELD_TARGETS).map(([name, target]) => [name, target.deploy, target.env ? "yes" : "no", target.backup ? "yes" : "no"]))}

## Events

| Type | Publisher | Level | Description |
| --- | --- | --- | --- |
${rows(events.map(([name, event]) => [name, event.publishedBy, event.level, event.description]))}
`,
);
console.log(`${entries.length} operations, ${tools.size} MCP tools, ${events.length} events`);
