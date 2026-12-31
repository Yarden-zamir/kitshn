// Where deploys and event handlers run (`RunOnTarget`), and deterministic app card ID derivation for v3 deploys.
import {
  DEPLOY_SET_ID,
  line,
  showValue,
  type AskLine,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RunOnTarget,
  capabilityConfig,
  deployingRepo,
  repoIdOf,
  runtimeConfig,
  isRecord,
  machineLeaf,
  resolveRunOnRef,
} from "@kitshn/core";
import { createHash } from "node:crypto";
import { Schema } from "effect";
import { PluginError } from "../plugins/contract.ts";
import { cardTitle, repoNumberOf } from "./graph.ts";

/** Direct deploys also accept legacy keys starting with a digit or ending in a hyphen. */
export const DeployAppKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));

export interface PlaceRuntimeInfo {
  readonly online: boolean;
  /** Offline, because it says nothing on a connection that is still open. */
  readonly silent?: true;
  readonly version: string | null;
  readonly os?: string | null;
  readonly composeGuard?: boolean;
}

export interface PlaceCandidate {
  readonly id: CardId;
  readonly name: string;
  readonly online: boolean;
  readonly os: string | null;
  readonly order: number;
  /** The names of the Member sets that hold the machine, automated sets included, sorted. */
  readonly sets: readonly string[];
  /** Whether the connected daemon enforces the Compose containment guard (`K-818`, protocol 4.6). */
  readonly composeGuard?: boolean;
}

/** Reads the display/placement priority order of a place card (lower comes first). */
export function placeOrder(body: unknown): number {
  if (!isRecord(body)) return 999;
  const machine = isRecord(body["machine"]) ? body["machine"] : null;
  const order = machine?.["order"] ?? body["order"];
  return typeof order === "number" && Number.isFinite(order) ? order : 999;
}

/** The names of the sets that hold the leaf, through other sets too. */
export function setsOf(graph: Graph, leafId: MemberId | null): string[] {
  if (leafId === null) return [];
  const names = [...graph.members.values()].flatMap((member) =>
    member.kind === "set" && graph.leavesOf.get(member.id)?.has(leafId) === true ? [member.name] : [],
  );
  return names.toSorted((a, b) => a.localeCompare(b));
}

/** Summarizes a place card: its sets, online state, and placement order. */
export function describePlace(graph: Graph, card: Card, runtime: PlaceRuntimeInfo): PlaceCandidate {
  return {
    id: card.id,
    name: cardTitle(card),
    online: runtime.online,
    os: runtime.os ?? null,
    order: placeOrder(capabilityConfig(card, "place")),
    sets: setsOf(graph, machineLeaf(graph, card)),
    ...(runtime.composeGuard === undefined ? {} : { composeGuard: runtime.composeGuard }),
  };
}

const byOrder = (graph: Graph) => (a: CardId, b: CardId) =>
  placeOrder(capabilityConfig(graph.cards.get(a)!, "place")) -
    placeOrder(capabilityConfig(graph.cards.get(b)!, "place")) || a.localeCompare(b);

/**
 * The machines that a `RunOnTarget` names, in priority order: one Member's machines by order (K-609), a list group by
 * group, or the machines in every Member of `allOf`. Only machines of the Member `within` count (null: every
 * machine); with no target, every machine of `within`. `{ problem }` names an entry that resolves to no Member.
 * `without`: leaves such an entry out of a list instead, so a machine that is gone takes nothing from the others.
 */
export function resolveRunOn(
  graph: Graph,
  target: RunOnTarget | undefined,
  within: MemberId | null,
  gone: "refuse" | "without" = "refuse",
): { readonly places: readonly CardId[] } | { readonly problem: string } {
  const allowed = within === null ? null : (graph.leavesOf.get(within) ?? new Set<MemberId>());
  const machines = [...graph.cards.values()].flatMap((card) => {
    const leaf = machineLeaf(graph, card);
    return leaf !== null && (allowed === null || allowed.has(leaf)) ? [{ id: card.id, leaf }] : [];
  });
  const placesOf = (member: MemberId) => {
    const leaves = graph.leavesOf.get(member) ?? new Set<MemberId>();
    return machines.filter((machine) => leaves.has(machine.leaf)).map((machine) => machine.id);
  };
  const resolveAll = (
    refs: readonly string[],
  ): { readonly members: readonly MemberId[] } | { readonly problem: string } => {
    const members: MemberId[] = [];
    for (const ref of refs) {
      const resolved = resolveRunOnRef(graph, ref);
      if ("problem" in resolved) return resolved;
      members.push(resolved.member);
    }
    return { members };
  };
  if (target === undefined) return { places: machines.map((machine) => machine.id).toSorted(byOrder(graph)) };
  if (typeof target === "string" || Array.isArray(target)) {
    const refs: readonly string[] = typeof target === "string" ? [target] : target;
    const known = refs.filter((ref) => gone === "refuse" || !("problem" in resolveRunOnRef(graph, ref)));
    const resolved = resolveAll(known);
    if ("problem" in resolved) return resolved;
    const places: CardId[] = [];
    for (const member of resolved.members)
      for (const place of placesOf(member).toSorted(byOrder(graph)))
        if (!places.includes(place)) places.push(place);
    return { places };
  }
  const resolved = resolveAll((target as { readonly allOf: readonly string[] }).allOf);
  if ("problem" in resolved) return resolved;
  const [first = [], ...rest] = resolved.members.map(placesOf);
  return {
    places: first.filter((place) => rest.every((other) => other.includes(place))).toSorted(byOrder(graph)),
  };
}

/** A `RunOnTarget` as one line of text for an Ask and an error. */
export const runOnText = (target: RunOnTarget | undefined): string =>
  target === undefined
    ? "any machine"
    : typeof target === "string"
      ? target
      : Array.isArray(target)
        ? (target as readonly string[]).join(", then ")
        : (target as { readonly allOf: readonly string[] }).allOf.join(" and ");

/**
 * K-610: the machines of `Deploy machines` that a deploy's `runsOn` names, in priority order, with their live state.
 * Evaluated live, so a machine added to a set after an Ask was made shows at once. An entry that names no Member, or
 * two, fails the call as invalid.
 */
export function matchingPlaces(
  graph: Graph,
  runsOn: RunOnTarget | undefined,
  statusOf: (placeId: CardId) => PlaceRuntimeInfo,
): PlaceCandidate[] {
  const resolved = resolveRunOn(graph, runsOn, DEPLOY_SET_ID);
  if ("problem" in resolved) throw new PluginError("invalid", `runsOn: ${resolved.problem}`);
  return resolved.places.map((id) => describePlace(graph, graph.cards.get(id)!, statusOf(id)));
}

/**
 * Why a Site cannot run on this machine, or null (K-624). It holds for a machine that said what it is: one that never
 * connected gets the check when it does, before the upload.
 */
export const siteProblem = ({ name, os }: Pick<PlaceCandidate, "name" | "os">) =>
  os?.startsWith("win32")
    ? `A Site runs at Cloudflare or on a Mac or Linux machine, and ${name} runs Windows. Choose another place for it.`
    : null;

/**
 * The machines that can run a new app. A Site needs no Windows machine. The deploy, its request, the page
 * and the answer all ask here, so nobody can pick a machine that the deploy then refuses.
 */
export const fittingPlaces = (
  graph: Graph,
  { runsOn, site }: { readonly runsOn?: RunOnTarget; readonly site?: boolean },
  statusOf: (placeId: CardId) => PlaceRuntimeInfo,
): PlaceCandidate[] =>
  matchingPlaces(graph, runsOn, statusOf).filter((place) => !site || siteProblem(place) === null);

/** What to do when no machine fits. */
export const addMachineText = ({ site }: { readonly site?: boolean } = {}) =>
  `Add one to those sets first.${site ? " A Site needs a Mac or Linux machine." : ""}`;

// ── Deterministic app card IDs (matches all existing migrated v2 app cards) ──

export const cleanSlug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const fnv1a = (text: string): string => {
  let hash = 0x811c9dc5;
  for (const ch of text) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
};

/** What `deploy.ensure_card` answers a call with no card and no repo, such as one from a laptop. */
export const NO_REPO_CARD = "Name a cardId, or call from a GitHub Actions run of the repo.";

/**
 * Derives the deterministic production card ID for a GitHub repo + app key (`app-<slug>-<repoId>[-<key>]-prod`).
 * Matches every migrated v2 card ID so recipes never need raw numeric repo IDs. `deleted` (`appsDeleted`): a new card
 * never gets the ID of a deleted one, because a machine can still hold the data of that app.
 */
export function deriveAppCardId(repoId: string, repo: string, key = "app", deleted = "0"): CardId {
  // Same steps as v2 `environmentNames` (worker/deploys.ts), cut and all, so every migrated card id matches.
  const slug = cleanSlug(repo.split("/")[1] ?? repo).slice(0, 20);
  const named = key === "app" ? "prod" : `${key}-prod`;
  const full = cleanSlug(`app-${slug}-${repoId}-${named}`);
  const hashed = (key === "app" ? "prod" : `${key}/prod`) + (deleted === "0" ? "" : `/${deleted}`);
  const resourceId = full.length <= 56 && deleted === "0" ? full : `app-${slug}-${repoId}-${fnv1a(hashed)}`;
  return resourceId as CardId;
}

/**
 * The ID of the card that a computer makes. The same call gets the same one, so it finds its own request again after a
 * lost answer, until somebody deletes an app: then a new card gets a new one, as above. `taken`: a card with this ID is there, and nothing says that it is this app, so it is never that card.
 */
export function claimedCardId(
  of: {
    readonly caller: MemberId;
    readonly claim: string;
    readonly name: string;
    readonly key: string;
    readonly deleted: string;
  },
  taken: (id: CardId) => boolean,
): CardId {
  const slug = cleanSlug(of.name.split("/")[1] ?? of.name).slice(0, 20) || "app";
  for (let n = 0; ; n++) {
    const digest = createHash("sha256")
      .update(JSON.stringify([of.caller, of.claim, of.key, n, of.deleted]))
      .digest("hex");
    const id = `app-${slug}-${digest.slice(0, 16)}` as CardId;
    if (!taken(id)) return id;
  }
}

/** The names of the apps that this repository has here, by its GitHub number. */
export const appsOfRepo = (graph: Graph, repoId: string): string[] =>
  [...graph.cards.values()]
    .filter((card) => deployingRepo(card) === repoId)
    .map(cardTitle)
    .toSorted((a, b) => a.localeCompare(b));

/** How well kitshn knows a repository, for the owner that answers. The number counts, because a name can look right. */
export function knownRepo(
  graph: Graph,
  { repo, repoId }: { readonly repo: string; readonly repoId: string },
): AskLine {
  const apps = appsOfRepo(graph, repoId);
  const names = apps.slice(0, 3).map(showValue).join(", ");
  const more = apps.length > 3 ? ` and ${apps.length - 3} more` : "";
  return line.change(
    apps.length === 0
      ? `${showValue(repo)} has no app here yet. Check that the name is yours. Its GitHub number is ${repoId}.`
      : `${showValue(repo)} already has ${names}${more} here, under the same GitHub number ${repoId}.`,
  );
}

/** A repo rename keeps the production card. Site previews also record the repo ID and app key on activation. */
export function findCardByRepoKey(graph: Graph, repoId: string, key: string): CardId | null {
  for (const card of graph.cards.values())
    if (deployingRepo(card) === repoId && runtimeConfig(card)?.["appKey"] === key) return card.id;
  return null;
}

/**
 * The card that this app of a repository deploys to. An app from before kitshn wrote down whose it is does not say so, but
 * its ID does, as kitshn made it then, however many apps somebody deleted since.
 */
export function cardOfRepo(graph: Graph, repoId: string, repo: string, key: string): CardId | null {
  const older = graph.cards.get(deriveAppCardId(repoId, repo, key));
  return findCardByRepoKey(graph, repoId, key) ?? (older && deployingRepo(older) === null ? older.id : null);
}

/**
 * The number of the repository of a card, when this Member is that repository, or null. The number decides, because a
 * name can move. A repository needs no share for its own checks, workflows and read tokens (`events/own-repo`): its
 * workflows can do all of that already.
 */
export function ownRepoId(graph: Graph, memberId: MemberId, cardId: string): string | null {
  const card = graph.cards.get(cardId);
  const repoId = repoNumberOf(graph.members.get(memberId));
  return card !== undefined && repoIdOf(card) === repoId ? repoId : null;
}
