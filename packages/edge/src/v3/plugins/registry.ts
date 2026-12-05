// The plugin registry: one table of plugin kinds, card kinds and `<plugin>.<op>` names, checked once at start, so a
// clash fails the Worker at deploy instead of shadowing an op at run time.
import { PLACE_KIND, opNames, routeOpNames, type Requirement } from "@kitshn/core";
import { Schema } from "effect";
import {
  PluginError,
  checksCallerItself,
  type CardKind,
  type Exposure,
  type OpContext,
  type Plugin,
  type PluginCard,
  type PluginOp,
  type VerifiedIdentity,
} from "./contract.ts";

/** The same shape as the op names in `@kitshn/core` ops.ts. registry.test.ts checks that the kernel accepts them. */
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const isName = (text: string, rest: string) =>
  text.length > 0 && LOWER.includes(text[0]!) && [...text].every((char) => rest.includes(char));
const isPluginKind = (kind: string) => isName(kind, `${LOWER}0123456789-`);
const isShortOpName = (name: string) => isName(name, `${LOWER}0123456789_`);

/** Namespaces and card kinds that the kernel owns: of its ops, and of the names that its routes check. */
const KERNEL_NAMESPACES = new Set([...opNames, ...routeOpNames].map((name) => name.split(".")[0]!));
const KERNEL_CARD_KINDS = new Set([PLACE_KIND]);

export class RegistryError extends Error {
  override readonly name = "RegistryError";
}

export interface RegisteredOp {
  readonly name: string;
  readonly plugin: Plugin;
  readonly op: PluginOp;
}

/** A decoded call: what the one rule checks, and how to run it after the rule says Run. */
export interface PreparedCall {
  readonly name: string;
  readonly op: PluginOp;
  readonly input: unknown;
  readonly requirements: readonly Requirement[];
}

export interface Registry {
  readonly plugins: ReadonlyMap<string, Plugin>;
  readonly ops: ReadonlyMap<string, RegisteredOp>;
  readonly cardKinds: ReadonlyMap<string, { readonly plugin: Plugin; readonly card: CardKind }>;
  /** Decodes the input of a plugin op and lists its requirements. Throws a `PluginError`. */
  prepare(name: string, rawInput: unknown): PreparedCall;
  /** Runs a prepared call. Call it only after the one rule said Run for its requirements. */
  run(call: PreparedCall, context: OpContext): Promise<unknown>;
  /** Capability 8: the first verifier that proves the request, in plugin order. */
  verify(request: Request): Promise<VerifiedIdentity | null>;
  /** The desired exposures of a card, from the plugin of its kind. */
  exposuresOf(card: PluginCard): readonly Exposure[];
}

export function createRegistry(list: readonly Plugin[]): Registry {
  const plugins = new Map<string, Plugin>();
  const ops = new Map<string, RegisteredOp>();
  const cardKinds = new Map<string, { plugin: Plugin; card: CardKind }>();

  for (const plugin of list) {
    if (!isPluginKind(plugin.kind)) throw new RegistryError(`The plugin kind "${plugin.kind}" is not valid.`);
    if (plugins.has(plugin.kind)) throw new RegistryError(`Two plugins have the kind "${plugin.kind}".`);
    if (KERNEL_NAMESPACES.has(plugin.kind))
      throw new RegistryError(`The plugin kind "${plugin.kind}" is a kernel op namespace.`);
    plugins.set(plugin.kind, plugin);

    for (const [short, op] of Object.entries(plugin.ops ?? {})) {
      if (!isShortOpName(short))
        throw new RegistryError(`The op name "${plugin.kind}.${short}" is not valid.`);
      const name = `${plugin.kind}.${short}`;
      // Unreachable while kinds are unique; it guards a future plugin source that names ops in full.
      if (ops.has(name)) throw new RegistryError(`Two plugins declare the op "${name}".`);
      ops.set(name, { name, plugin, op });
    }

    for (const card of plugin.cards ?? []) {
      if (KERNEL_CARD_KINDS.has(card.kind))
        throw new RegistryError(`The card kind "${card.kind}" belongs to the kernel.`);
      const other = cardKinds.get(card.kind);
      if (other)
        throw new RegistryError(
          `The plugins "${other.plugin.kind}" and "${plugin.kind}" both declare the card kind "${card.kind}".`,
        );
      cardKinds.set(card.kind, { plugin, card });
    }
  }

  const verifiers = list.flatMap((plugin) => (plugin.verifier ? [plugin.verifier] : []));

  return {
    plugins,
    ops,
    cardKinds,
    prepare(name, rawInput) {
      const registered = ops.get(name);
      if (!registered) throw new PluginError("not-found", `No op ${name}.`);
      const { op } = registered;
      let input: unknown;
      try {
        input = Schema.decodeUnknownSync(op.input as Schema.Decoder<unknown>)(rawInput);
      } catch (error) {
        throw new PluginError("invalid", error instanceof Error ? error.message : String(error));
      }
      const needs = op.requires(input);
      // A call with no requirement would run unchecked; only an op that checks the caller itself names none.
      if ((needs.length === 0) !== checksCallerItself(op))
        throw new Error(
          checksCallerItself(op)
            ? `The op ${name} checks the caller itself but names a requirement.`
            : `The op ${name} names no requirement.`,
        );
      return { name, op, input, requirements: needs.map((need) => ({ ...need, op: name })) };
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
      const owner = cardKinds.get(card.kind);
      const exposures = owner?.plugin.exposures;
      if (!exposures) return [];
      const desired = exposures.desired(card);
      for (const exposure of desired)
        if (!exposures.kinds.includes(exposure.target.kind))
          throw new Error(`The plugin ${owner.plugin.kind} declared no ${exposure.target.kind} exposure.`);
      return desired;
    },
  };
}
