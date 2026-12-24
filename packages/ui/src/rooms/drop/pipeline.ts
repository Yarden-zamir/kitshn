// The drop code that App.tsx loads with `import()` on the first drop on the map, so neither the first load of the map
// nor the `/ask` page pays for the matchers, the executors and the tar packer.
import {
  cardHostnames,
  isZoneCard,
  zoneOfCard,
  type CardId,
  type Graph,
  type RoomId,
  isMachineCard,
  isIncluded,
} from "@kitshn/core/client";
import type { PluginsList } from "@kitshn/edge/reads";
import { PluginOpRefused } from "../../lib/plugin-op.ts";
import { cardFace } from "../face.ts";
import { DropFailed, DropPaused } from "./deploy.ts";
import { canRunImmediately, dropMachinesOf, matchDropPayload, otherFormats } from "./matchers.ts";
import { normalizeTaken } from "./normalize.ts";
import type { TakenDrop } from "./take.ts";
import type { DropCandidate, DropFormat, DropOps, MatchContext } from "./types.ts";

export { deployVersion, httpDropOps, versionPages } from "./deploy.ts";
export { normalizeTaken } from "./normalize.ts";
export { defaultInput } from "./matchers.ts";

/** What a drop does: nothing takes it, the person picks or settles a choice, or its one choice runs at once. */
export type DropPlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "choose";
      readonly candidates: readonly DropCandidate[];
      readonly formats: readonly DropFormat[];
      /** What the same drop offers in another Room, where the person may have to ask. */
      readonly candidatesIn: (roomId: RoomId) => Promise<readonly DropCandidate[]>;
    }
  | { readonly kind: "run"; readonly choice: DropCandidate };

/** Reads a taken drop and matches it. `runAtOnce: false` (the demo map and file picker) always lets the person choose. */
export async function planDrop(
  taken: TakenDrop,
  ctx: MatchContext,
  runAtOnce: boolean,
  title?: string,
): Promise<DropPlan> {
  const payload = await normalizeTaken(taken);
  const candidatesIn = async (roomId: RoomId) => {
    const matched = await matchDropPayload(payload, { ...ctx, roomId, ...(title && { title }) });
    return title ? matched.map((choice) => ({ ...choice, defaultTitle: title })) : matched;
  };
  const candidates = await candidatesIn(ctx.roomId);
  if (candidates.length === 0) return { kind: "none" };
  const choice = runAtOnce ? canRunImmediately(candidates) : null;
  return choice === null
    ? { kind: "choose", candidates, formats: otherFormats(ctx, candidates), candidatesIn }
    : { kind: "run", choice };
}

/** A drop that can go on, or undefined. */
export const pausedOf = (error: unknown) => (error instanceof DropPaused ? error : undefined);

/** The cards that a failed drop made and could not take back. */
export const leftCardsOf = (error: unknown): readonly CardId[] =>
  error instanceof DropFailed ? error.leftCardIds : [];

/**
 * The context of a drop on `roomId`, from the live map. `plugins` is the `plugins.list` read, or null when the viewer
 * cannot list plugins (owners only): the machine cards stand in, and every built-in edge plugin counts as on.
 */
export function matchContextOf(
  graph: Graph,
  roomId: RoomId,
  plugins: PluginsList | null,
  adminHost?: string,
): MatchContext {
  const cards = [...graph.cards.values()];
  const places = cards.filter(isMachineCard).map((card) => {
    const face = cardFace(card);
    return { id: card.id, name: face.title, online: face.status === "online" };
  });
  const zones = visibleZones(graph);
  return {
    roomId,
    machines: dropMachinesOf(plugins, places),
    zones,
    occupiedHosts: new Set([
      ...cards.flatMap(cardHostnames),
      ...(adminHost ? [adminHost.toLowerCase()] : []),
    ]),
    edgePlugins:
      plugins === null
        ? null
        : new Set(plugins.edgePlugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.name)),
  };
}

/** An own domain comes before the one that Cloudflare gives the account, so it is the first suggestion. */
export const visibleZones = (graph: Graph) =>
  [...graph.cards.values()]
    .flatMap((card) => (isZoneCard(card) ? [zoneOfCard(card.id)] : []))
    .sort((a, b) => Number(isIncluded(a)) - Number(isIncluded(b)));

export const DEMO_DROP =
  "The demo map shows what a drop offers but deploys nothing. Run kitshn to deploy drops for real.";

/** The ops of a drop on the demo map (no Worker): every call refuses with `DEMO_DROP`, so nothing pretends to deploy. */
export const demoDropOps: DropOps = {
  kernel: () => Promise.reject(new PluginOpRefused(DEMO_DROP)),
  plugin: () => Promise.reject(new PluginOpRefused(DEMO_DROP)),
  deployBundle: () => Promise.reject(new Error(DEMO_DROP)),
};
