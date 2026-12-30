// What each capability needs, excludes and lets write it. Pure and free of `effect`; apart from card.ts so a bundle that
// reads only the parts of a card (the `/ask` page) never carries the table.
import {
  BUILT_IN_CAPABILITIES,
  EDGE_ONLY_DRIVERS,
  MACHINE_ONLY_DRIVERS,
  WORKLOAD_DRIVERS,
  isBuiltInCapability,
  type BuiltInCapability,
  type CapabilityKey,
} from "./card.ts";
import { PLACE_EDGE_ID, type Level } from "./model.ts";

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
    ops: ["card.create", "card.set_capability", "deploy.*", "release.*"],
    externalSync: true,
  }),
  place: rules({
    conflictsWith: ["workload", "zone", "placeId"],
    ops: ["place.set_ingress", "place.set_mesh", "place.set_local_network", "place.set_build_cache"],
    externalSync: true,
  }),
  proxy: rules({
    conflictsWith: ["placeId", "workload", "place", "zone"],
    ops: ["card.create", "proxy.*"],
    externalSync: false,
  }),
  // Only an owner names the repo of a card, and kitshn takes its id from GitHub (`github.link_repo`), so OIDC runs
  // match it by that id alone. Undo could bring back a repo or a trust list that an owner took away: not undoable.
  repo: rules({ ops: ["github.link_repo"], externalSync: false }),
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
    ops: [
      "release.activate",
      "site.configure",
      "site.import",
      "site.export",
      "site.upload_add",
      "site.upload_read",
      "site.sql",
      "site.go_back",
      "site.undo_go_back",
    ],
    externalSync: true,
  }),
  hooks: rules({ ops: [], externalSync: false }),
  // Not undoable until its writer exists and checks the zone and hostnames of what Undo would bring back.
  expose: rules({ ops: [], externalSync: true }),
  screen: rules({ undoable: true, ops: ["card.create", "card.set_capability"], externalSync: false }),
  // Its Member and the Wires that it needs come with it (`access/card-view`). Undo takes all of them back together.
  view: rules({
    requires: ["workload"],
    undoable: true,
    ops: ["card.create", "card.set_capability", "deploy.ensure_card"],
    externalSync: false,
  }),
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

/**
 * Whether `op` may write the capability (`CapabilityRules.ops`). `card.remove_capability` removes what
 * `card.set_capability` may set, so it reads as that op.
 */
export const opWritesCapability = (key: CapabilityKey, op: string) => {
  const asOp = op === "card.remove_capability" ? "card.set_capability" : op;
  return rulesOf(key).ops.some((pattern) => opMatches(pattern, asOp));
};

/** The built-in capability whose writing ops hold `op`, other than the generic card ops; null for none. */
export function capabilityWrittenBy(op: string): BuiltInCapability | null {
  if (op === "card.create" || op === "card.set_capability" || op === "card.remove_capability") return null;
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

/** The place of a new card that names none: `place-edge` for a workload that runs on the edge, else none. */
export function defaultPlaceOf(capabilities: {
  readonly workload?: { readonly driver?: unknown };
}): string | null {
  const driver = capabilities.workload?.driver;
  return driver === "site" || (EDGE_ONLY_DRIVERS as readonly unknown[]).includes(driver)
    ? PLACE_EDGE_ID
    : null;
}

/**
 * Why a workload of `driver` cannot run on `placeId`, or null. `cf-worker` runs on `place-edge` only, `compose`,
 * `service`, `local-port` and `port` on a machine only, and `site` on either.
 */
export function workloadPlaceProblem(driver: unknown, placeId: string | null): string | null {
  if (typeof driver !== "string" || !(WORKLOAD_DRIVERS as readonly string[]).includes(driver)) return null;
  if (placeId === null) return `A ${driver} workload needs a place: place-edge or a machine.`;
  if ((EDGE_ONLY_DRIVERS as readonly string[]).includes(driver) && placeId !== PLACE_EDGE_ID)
    return `A ${driver} workload runs on place-edge only.`;
  if ((MACHINE_ONLY_DRIVERS as readonly string[]).includes(driver) && placeId === PLACE_EDGE_ID)
    return `A ${driver} workload runs on a machine, not on place-edge.`;
  return null;
}

/** Evidence about a release, independent of the configured place. A successful deploy does not prove current health. */
export interface Placement {
  readonly lastDeploy: string | null;
  readonly tunnelReported?: boolean;
  readonly unconfirmed?: boolean;
  /** Another computer took over the machine, and this app is not on it yet. */
  readonly missing?: boolean;
  /** It ran on another machine last, which this viewer does not see. */
  readonly hidden?: boolean;
  readonly busy: boolean;
  readonly deployed: boolean;
}

export function placementProblem(placement: Placement, target: string | null): string | null {
  if (placement.busy) return "Wait for the deployment or cleanup to finish before changing place.";
  if (placement.unconfirmed)
    return "Service activation was not confirmed. Retry the deployment or remove the service on the configured machine before changing place.";
  if (placement.tunnelReported && !placement.deployed)
    return "The machine reported a tunnel for this Card. Verify a separate Card on the destination before switching traffic.";
  if (!placement.deployed || (target !== null && target === placement.lastDeploy)) return null;
  return "Changing place cannot transfer a deployment. Deploy a separate Card on the new place and verify it before switching traffic.";
}
