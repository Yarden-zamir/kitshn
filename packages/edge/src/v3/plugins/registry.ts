// The plugin registry: one table of plugin kinds, card kinds and `<plugin>.<op>` names, checked once at start, so a
// clash fails the Worker at deploy instead of shadowing an op at run time.
import {
  KERNEL_NAMESPACES,
  workloadDriver,
  type WorkloadDriver,
  type CardLook,
  type Requirement,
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

/** The same shape as the op names in `@kitshn/core` ops.ts. registry.test.ts checks that the kernel accepts them. */
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const isName = (text: string, rest: string) =>
  text.length > 0 && LOWER.includes(text[0]!) && [...text].every((char) => rest.includes(char));
const isPluginKind = (kind: string) => isName(kind, `${LOWER}0123456789-`);
const isShortOpName = (name: string) => isName(name, `${LOWER}0123456789_`);

/** Looks of cards whose capability the kernel owns. */
const KERNEL_LOOKS: ReadonlySet<CardLook> = new Set(["place", "zone"]);

/**
 * Op names that only a Wire names, never a handler: `accounts.use.<slotId>` is checked by the daemon from its lease
 * (`clientGrants`), so no plugin may serve an op of that name and turn the Wire into a call.
 */
const WIRE_ONLY_OPS: ReadonlySet<string> = new Set(["accounts.use"]);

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
      if (WIRE_ONLY_OPS.has(name)) throw new RegistryError(`The op name ${name} belongs to Wires only.`);
      if (op.oneTimeReview && (op.read || op.gate || op.ownSlotOnly || op.unbound || op.body))
        throw new RegistryError(
          `One-time review requires a rule-gated write with fully bound input: ${name}.`,
        );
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
      if (!registered) throw new PluginError("not-found", `No op ${name}.`);
      const { op } = registered;
      let input: unknown;
      try {
        input = Schema.decodeUnknownSync(
          op.input as Schema.Decoder<unknown>,
          name === "state.readiness" ? { onExcessProperty: "error" } : {},
        )(rawInput);
      } catch (error) {
        if (name === "state.readiness")
          throw new PluginError(
            "invalid",
            "Use only the listed readiness fields. Never send credentials or command contents.",
          );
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
        if (need.op === undefined) return name;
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
      const owner = driver === null ? undefined : adapters.get(driver);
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
