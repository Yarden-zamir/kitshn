// What each capability needs, excludes and lets write it. Pure and free of `effect`; apart from card.ts so a bundle that
// reads only the parts of a card (the `/ask` page) never carries the table.
import {
  BUILT_IN_CAPABILITIES,
  isBuiltInCapability,
  type BuiltInCapability,
  type CapabilityKey,
} from "./card.ts";
import type { Level } from "./model.ts";

/** What a capability needs beside it, what it excludes, and how it changes. capabilities.ts adds its config schema. */
export interface CapabilityRules {
  /** Capabilities that the card must hold too. */
  readonly requires: readonly CapabilityKey[];
  /** Capabilities that the card may not hold too; `placeId` refuses a card that runs on a place. */
  readonly conflictsWith: readonly (CapabilityKey | "placeId")[];
  /** The level on the card that attaching, changing or removing it needs (`card.set_capability`). */
  readonly configureLevel: Level;
  /** Undo may restore an earlier config of it. Undo checks `configureLevel` again before it does. */
  readonly undoable: boolean;
  /** An Active Site op button may run the ops that write it. */
  readonly allowInSiteButton: boolean;
  /**
   * The ops of the capability that change it or read what it guards (`<plugin>.*` covers a namespace). `card.create`
   * may attach it at creation, and `card.set_capability` may set or remove it, only when they are listed: every other
   * config comes from its own op. With `allowInSiteButton` false, no Active Site op button runs any of them.
   */
  readonly ops: readonly string[];
  /** Its effects live outside the Durable Object, so `capability_sync` tracks what is applied. */
  readonly externalSync: boolean;
}

// Pure, so a bundle that never reads CAPABILITY_RULES (the `/ask` page) drops the table.
const rules = /* @__NO_SIDE_EFFECTS__ */ (
  partial: Partial<CapabilityRules> & Pick<CapabilityRules, "ops" | "externalSync">,
): CapabilityRules => ({
  requires: [],
  conflictsWith: [],
  configureLevel: "control",
  undoable: false,
  allowInSiteButton: false,
  ...partial,
});

export const CAPABILITY_RULES: { readonly [K in BuiltInCapability]: CapabilityRules } = {
  workload: rules({
    conflictsWith: ["place", "zone"],
    ops: ["card.create", "card.set_capability", "deploy.*"],
    externalSync: true,
  }),
  place: rules({
    conflictsWith: ["workload", "zone", "placeId"],
    ops: ["place.set_labels"],
    externalSync: true,
  }),
  proxy: rules({ ops: ["card.create", "proxy.*"], externalSync: false }),
  repo: rules({ undoable: true, ops: ["card.create", "card.set_capability"], externalSync: false }),
  zone: rules({ conflictsWith: ["place", "workload"], ops: [], externalSync: true }),
  values_meta: rules({
    undoable: true,
    ops: ["card.create", "card.set_capability", "secrets.*", "values.*"],
    externalSync: false,
  }),
  actions: rules({ ops: ["actions.*"], externalSync: true }),
  // The ops that rewrite or move its data; the runtime ops (`site.kv_set`, ...) stay open to op buttons.
  data: rules({
    requires: ["workload"],
    ops: ["site.configure", "site.import", "site.export", "site.sql"],
    externalSync: true,
  }),
  hooks: rules({ ops: [], externalSync: false }),
  // Not undoable until its writer exists and checks the zone and hostnames of what Undo would bring back.
  expose: rules({ ops: [], externalSync: true }),
};

/** The rules of an `external:<plugin>` capability: its plugin and the owners of the card write it. */
export const externalRules = (declared: {
  readonly requires?: readonly CapabilityKey[];
  readonly conflictsWith?: readonly (CapabilityKey | "placeId")[];
}): CapabilityRules =>
  rules({
    requires: declared.requires ?? [],
    conflictsWith: declared.conflictsWith ?? [],
    ops: ["card.create", "card.set_capability"],
    externalSync: true,
  });

/** The rules of a key: built-in, or the default of an external plugin that declared nothing. */
export const rulesOf = (key: CapabilityKey): CapabilityRules =>
  isBuiltInCapability(key) ? CAPABILITY_RULES[key] : externalRules({});

const opMatches = (pattern: string, op: string) =>
  pattern === op || (pattern.endsWith(".*") && op.startsWith(pattern.slice(0, -1)));

/** Whether `op` may write the capability (`CapabilityRules.ops`). */
export const opWritesCapability = (key: CapabilityKey, op: string) =>
  rulesOf(key).ops.some((pattern) => opMatches(pattern, op));

/** The built-in capability whose writing ops hold `op`, other than the generic card ops; null for none. */
export function capabilityWrittenBy(op: string): BuiltInCapability | null {
  if (op === "card.create" || op === "card.set_capability") return null;
  return BUILT_IN_CAPABILITIES.find((key) => opWritesCapability(key, op)) ?? null;
}

/**
 * Why a card with these capabilities and this place is invalid (`requires`, `conflictsWith`), or null. `rulesFor`
 * gives the rules of each key, so the kernel can pass the rules that an external plugin declared.
 */
export function capabilitySetProblem(
  keys: readonly CapabilityKey[],
  placeId: string | null,
  rulesFor: (key: CapabilityKey) => CapabilityRules = rulesOf,
): string | null {
  const held = new Set<string>(keys);
  for (const key of [...keys].sort()) {
    const { requires, conflictsWith } = rulesFor(key);
    const missing = requires.find((need) => !held.has(need));
    if (missing !== undefined)
      return `The ${key} capability needs the ${missing} capability on the same card.`;
    for (const other of conflictsWith) {
      if (other === "placeId" && placeId !== null)
        return `A card with the ${key} capability runs on no place.`;
      if (other !== "placeId" && held.has(other))
        return `A card cannot hold both the ${key} and the ${other} capabilities.`;
    }
  }
  return null;
}
