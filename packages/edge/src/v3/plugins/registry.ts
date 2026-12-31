// The plugin registry: one table of plugin kinds, card kinds and `<plugin>.<op>` names, checked once at start, so a
// clash fails the Worker at deploy instead of shadowing an op at run time.
import {
  KERNEL_NAMESPACES,
  workloadDriver,
  type WorkloadDriver,
  type CardLook,
  type Level,
  type Requirement,
  isRecord,
} from "@kitshn/core";
import { DRIVERS } from "@kitshn/core/plugin-names";
import { Schema } from "effect";
import {
  EDGE_EXPOSURES,
  PluginError,
  checksCallerItself,
  type CardLookSpec,
  type Exposure,
  type OpContext,
  type Plugin,
  type PluginCard,
  type Need,
  type PluginOp,
  type VerifiedIdentity,
  type WorkloadAdapter,
  type IdentityVerifier,
} from "./contract.ts";

const PUBLISH = "Update kitshn, then run: kitshn publish <file or folder> --to <card>";
const WORKER = "Update kitshn on this computer, then deploy again.";
const ACCOUNTS = "kitshn keeps no accounts any more. Sign in and out on the machine itself.";
export const PROXIES =
  "kitshn has no proxies any more. Give the key to the app as a secret, or make an http Action that calls the API.";
const RETIRED = new Map([
  ["files.publish", `files.publish is gone. ${PUBLISH}`],
  ["compose.deploy", `compose.deploy is gone. ${WORKER}`],
  ["deploy.job_status", "deploy.job_status is gone. Use jobs.get and jobs.output."],
  ["cf-app.storage", `cf-app.storage is gone. ${WORKER}`],
  ["cf-app.assets_session", `cf-app.assets_session is gone. ${WORKER}`],
  ["state.file_destination", `state.file_destination is gone. ${PUBLISH}`],
  [
    "identity.set",
    "identity.set is gone. kitshn turns combined approvals on by itself. Health on the map says what it waits for.",
  ],
  ...["configure", "login", "logout"].map(
    (op) => [`accounts.${op}`, `accounts.${op} is gone. ${ACCOUNTS}`] as const,
  ),
  ...["configure", "issue_token", "revoke_token", "list_tokens"].map(
    (op) => [`proxy.${op}`, `proxy.${op} is gone. ${PROXIES}`] as const,
  ),
]);
/** What an older client reads of an op that is gone, or null. */
export const retiredOp = (name: string) => RETIRED.get(name) ?? null;

/** The same shape as the op names in `@kitshn/core` ops.ts. registry.test.ts checks that the kernel accepts them. */
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const isName = (text: string, rest: string) =>
  text.length > 0 && LOWER.includes(text[0]!) && [...text].every((char) => rest.includes(char));
const isPluginKind = (kind: string) => isName(kind, `${LOWER}0123456789-`);
const isShortOpName = (name: string) => isName(name, `${LOWER}0123456789_`);

/** The parts of an input schema that `readinessProblem` reads: a Struct, a Union or a Literal. */
interface SchemaShape {
  readonly fields?: Readonly<Record<string, Schema.Top>>;
  readonly members?: readonly Schema.Top[];
  readonly literal?: unknown;
}
const shapeOf = (schema: Schema.Top) => schema as unknown as SchemaShape;
/** Whether `value` decodes as the struct field `field`; with no value, whether the field may be left out. */
const fits = (field: Schema.Top, ...value: [unknown?]) =>
  Schema.is(Schema.Struct({ value: field }) as unknown as Schema.Codec<unknown>)(
    value.length === 0 ? {} : { value: value[0] },
  );
/** The fields of a Struct, or of every member of a Union of Structs, each with the schemas that it may match. */
type Fields = Readonly<Record<string, readonly Schema.Top[]>>;
const fieldsOf = (schema: Schema.Top): Fields => {
  const { fields, members } = shapeOf(schema);
  if (fields !== undefined)
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, [field]]));
  const merged: Record<string, Schema.Top[]> = {};
  for (const member of members ?? [])
    for (const [key, field] of Object.entries(fieldsOf(member))) (merged[key] ??= []).push(...field);
  return merged;
};
const fitsAny = (fields: readonly Schema.Top[], ...value: [unknown?]) =>
  fields.some((field) => fits(field, ...value));
const fieldList = (fields: Fields) =>
  `{ ${Object.entries(fields)
    .map(([key, field]) => (fitsAny(field) ? `${key}?` : key))
    .join(", ")} }`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * Why a `state.readiness` input does not decode, and the shape it needs. It names only fields and operations from the
 * schema and counts the fields it does not list, so no value or unlisted key of the caller reaches the message.
 */
export function readinessProblem(input: Schema.Top, raw: unknown): string {
  const top = fieldsOf(input);
  const calls = shapeOf(top.call![0]!).members!;
  const literal = (call: Schema.Top) => shapeOf(shapeOf(call).fields!.op!).literal;
  const supported = calls.filter((call) => typeof literal(call) === "string");
  const other = calls.find((call) => !supported.includes(call));
  const checked = `Checked operations: ${supported.map(literal).join(", ")}.`;
  const problems: string[] = [];
  let expected = "Send { _passive: true, call: { op, input } }.";
  const unlisted = (record: Record<string, unknown>, fields: Fields, where: string) => {
    const count = Object.keys(record).filter((key) => !Object.hasOwn(fields, key)).length;
    if (count > 0) problems.push(`remove ${plural(count, "unlisted field")} ${where}`);
  };
  const invalid = (record: Record<string, unknown>, fields: Fields, path: string) => {
    for (const [key, field] of Object.entries(fields)) {
      if (!Object.hasOwn(record, key)) {
        if (!fitsAny(field)) problems.push(`add ${path}${key}`);
      } else if (!fitsAny(field, record[key])) problems.push(`${path}${key} has the wrong type or format`);
    }
  };
  if (!isRecord(raw)) problems.push("the input must be an object");
  else {
    unlisted(raw, top, "at the top level");
    if (raw._passive !== true) problems.push("set _passive to true");
    const call = raw.call;
    if (!isRecord(call)) problems.push("call must be an object { op, input }");
    else {
      const op = call.op;
      const match = supported.find((each) => literal(each) === op);
      const chosen =
        match ?? (other !== undefined && fits(shapeOf(other).fields!.op!, op) ? other : undefined);
      if (chosen === undefined) problems.push("call.op must name an operation");
      else {
        const { op: _op, input: inputSchema, ...rest } = shapeOf(chosen).fields!;
        const callFields = fieldsOf(chosen);
        const inputFields = fieldsOf(inputSchema!);
        expected =
          match === undefined
            ? `An operation without a passive check takes only call.input ${fieldList(inputFields)} and answers unsupported.`
            : `${String(op)} takes call ${fieldList(callFields)} with call.input ${fieldList(inputFields)}.`;
        unlisted(call, callFields, "from call");
        invalid(call, fieldsOf(Schema.Struct(rest)), "call.");
        if (!isRecord(call.input)) problems.push("call.input must be an object");
        else {
          unlisted(call.input, inputFields, "from call.input");
          invalid(call.input, inputFields, "call.input.");
        }
      }
    }
  }
  const found = problems.length === 0 ? "" : ` To fix: ${problems.join("; ")}.`;
  return `Use only the listed readiness fields.${found} ${expected} ${checked} Never send credentials or command contents.`;
}

/** Looks of cards whose capability the kernel owns. */
const KERNEL_LOOKS: ReadonlySet<CardLook> = new Set(["place", "zone"]);

export class RegistryError extends Error {
  override readonly name = "RegistryError";
}

export interface RegisteredOp {
  readonly name: string;
  readonly op: PluginOp;
}

/** A decoded call: what the one rule checks, and how to run it after the rule says Run. */
export interface PreparedCall {
  readonly name: string;
  readonly op: PluginOp;
  readonly input: unknown;
  readonly requirements: readonly Requirement[];
  /** The requirements are those of `OpBase.wants`. */
  readonly wanted?: { readonly level: Level; readonly unready: PluginError | undefined };
}

/** Introspection only exposes data. No verifier, presenter or handler crosses this boundary. */
interface ProviderDescriptor {
  readonly kind: string;
  readonly looks: readonly CardLook[];
  readonly ops: readonly {
    readonly name: string;
    readonly level: PluginOp["level"];
    readonly mode: PluginOp["mode"];
  }[];
}
export interface Registry {
  readonly plugins: ReadonlyMap<string, ProviderDescriptor>;
  readonly ops: ReadonlyMap<string, RegisteredOp>;
  readonly looks: ReadonlyMap<CardLook, { readonly kind: string; readonly card: CardLookSpec }>;
  /** Decodes the input of a plugin op and lists its requirements. Throws a `PluginError`. */
  prepare(name: string, rawInput: unknown): PreparedCall;
  /** Runs a prepared call. Call it only after the one rule said Run for its requirements. */
  run(call: PreparedCall, context: OpContext): Promise<unknown>;
  /** The first platform provider that proves the request. */
  verify(request: Request): Promise<VerifiedIdentity | null>;
  /** The desired exposures of a card, from its workload driver. */
  exposuresOf(card: PluginCard): readonly Exposure[];
}

export function createRegistry(list: readonly Plugin[]): Registry {
  const plugins = new Map<string, ProviderDescriptor>();
  const ops = new Map<string, RegisteredOp>();
  const looks = new Map<CardLook, { readonly kind: string; readonly card: CardLookSpec }>();

  const adapters = new Map<WorkloadDriver, WorkloadAdapter>();
  const verifiers: IdentityVerifier[] = [];
  for (const plugin of list) {
    if (!isPluginKind(plugin.kind)) throw new RegistryError(`The plugin kind "${plugin.kind}" is not valid.`);
    if (plugins.has(plugin.kind)) throw new RegistryError(`Two plugins have the kind "${plugin.kind}".`);
    if (KERNEL_NAMESPACES.has(plugin.kind))
      throw new RegistryError(`The plugin kind "${plugin.kind}" is a kernel op namespace.`);
    const driver = Object.entries(DRIVERS).find(([, contract]) =>
      contract.edge.some((kind) => kind === plugin.kind),
    )?.[0] as WorkloadDriver | undefined;
    if (plugin.exposures !== undefined && plugin.verifier !== undefined)
      throw new RegistryError("A workload adapter cannot verify identities.");
    if (plugin.verifier !== undefined) {
      if (plugin.kind !== "cf-access" && plugin.kind !== "github")
        throw new RegistryError("Only platform identity providers can verify requests.");
      verifiers.push(plugin.verifier);
    }
    if (plugin.exposures !== undefined) {
      if (driver === undefined || adapters.has(driver))
        throw new RegistryError(`The adapter ${plugin.kind} has no exclusive workload for exposures.`);
      const allowed = EDGE_EXPOSURES[plugin.kind];
      if (plugin.exposures.kinds.length !== 1 || plugin.exposures.kinds[0] !== allowed)
        throw new RegistryError(`The adapter ${plugin.kind} cannot serve those exposure kinds.`);
      adapters.set(driver, plugin);
    }
    if (plugin.ops === undefined && plugin.verifier === undefined)
      throw new RegistryError("A presentation cannot register as a provider.");
    const advertised: ProviderDescriptor["ops"][number][] = [];

    for (const [short, op] of Object.entries(plugin.ops ?? {})) {
      if (!isShortOpName(short))
        throw new RegistryError(`The op name "${plugin.kind}.${short}" is not valid.`);
      if (driver !== undefined && (checksCallerItself(op) || op.ownSlotOnly !== undefined))
        throw new RegistryError(`Workload op ${plugin.kind}.${short} must go through the rule.`);
      const name = `${plugin.kind}.${short}`;
      if (op.oneTimeReview && (op.read || op.gate || op.ownSlotOnly || op.unbound || op.body))
        throw new RegistryError(
          `One-time review requires a rule-gated write with fully bound input: ${name}.`,
        );
      if (op.personPasskey && !op.oneTimeReview)
        throw new RegistryError(`A call that needs a person must have a one-time review: ${name}.`);
      if (op.passive && (op.read !== "caller" || op.gate || op.job || op.body || op.ownSlotOnly))
        throw new RegistryError(`Passive discovery requires a caller-scoped metadata read: ${name}.`);
      // Unreachable while kinds are unique; it guards a future plugin source that names ops in full.
      if (ops.has(name)) throw new RegistryError(`Two plugins declare the op "${name}".`);
      ops.set(name, { name, op });
      advertised.push({ name, level: op.level, mode: op.mode });
    }

    for (const card of plugin.cards ?? []) {
      if (KERNEL_LOOKS.has(card.look))
        throw new RegistryError(`The card look "${card.look}" belongs to the kernel.`);
      const other = looks.get(card.look);
      if (other)
        throw new RegistryError(
          `The plugins "${other.kind}" and "${plugin.kind}" both declare the card look "${card.look}".`,
        );
      looks.set(card.look, { kind: plugin.kind, card });
    }
    plugins.set(plugin.kind, {
      kind: plugin.kind,
      looks: plugin.cards?.map((card) => card.look) ?? [],
      ops: advertised,
    });
  }

  return {
    plugins,
    ops,
    looks,
    prepare(name, rawInput) {
      const registered = ops.get(name);
      if (!registered) throw new PluginError("not-found", retiredOp(name) ?? `No op ${name}.`);
      const { op } = registered;
      let input: unknown;
      try {
        input = Schema.decodeUnknownSync(
          op.input as Schema.Decoder<unknown>,
          name === "state.readiness" ? { onExcessProperty: "error" } : {},
        )(rawInput);
      } catch (error) {
        if (name === "state.readiness")
          throw new PluginError("invalid", readinessProblem(op.input, rawInput));
        throw new PluginError("invalid", error instanceof Error ? error.message : String(error));
      }
      const needs = op.requires(input);
      // A call with no requirement would run unchecked; only an op that checks the caller itself, or a call that
      // reaches only the caller's own data, names none.
      const unchecked = checksCallerItself(op) || op.ownSlotOnly?.(input) === true;
      if ((needs.length === 0) !== unchecked)
        throw new Error(
          unchecked
            ? `The op ${name} checks the caller itself but names a requirement.`
            : `The op ${name} names no requirement.`,
        );
      const prefixes = [name, ...(op.requirementOps ?? [])].map((each) => `${each}.`);
      const requirementOp = (need: Need): string | null => {
        if (need.op === null) return null;
        if (need.op === undefined) return op.continues ?? name;
        // A requirement op as is, such as `exec.run` on the machine of a host command (A1).
        if (op.requirementOps?.includes(need.op) === true) return need.op;
        const prefix = prefixes.find((each) => need.op!.startsWith(each));
        if (prefix === undefined || need.op.slice(prefix.length).includes("."))
          throw new Error(`The op ${name} names the requirement op ${need.op}, which it may not.`);
        return need.op;
      };
      return {
        name,
        op,
        input,
        requirements: needs.map((need) => {
          const { op: _, ...target } = need;
          return { ...target, op: requirementOp(need) };
        }),
      };
    },
    async run(call, context) {
      if ((call.op.body === "bytes") !== (context.body !== null))
        throw new PluginError(
          "invalid",
          call.op.body === "bytes" ? `${call.name} needs a request body.` : `${call.name} takes no raw body.`,
        );
      return call.op.run(context, call.input);
    },
    async verify(request) {
      for (const verifier of verifiers) {
        const identity = await verifier.verify(request);
        if (identity !== null) return identity;
      }
      return null;
    },
    exposuresOf(card) {
      const driver = workloadDriver(card);
      const owner = driver === null || driver === "unknown" ? undefined : adapters.get(driver);
      if (!owner) return [];
      const { exposures } = owner;
      const desired = exposures.desired(card);
      for (const exposure of desired)
        if (exposure.target.kind !== EDGE_EXPOSURES[owner.kind])
          throw new Error(`The plugin ${owner.kind} declared no ${exposure.target.kind} exposure.`);
      return desired;
    },
  };
}
