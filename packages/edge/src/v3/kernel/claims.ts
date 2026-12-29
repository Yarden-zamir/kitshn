// What a computer says an app is (`deploys/claim`): the repository of its Git remote, or a folder. It names a card, so
// that the next deploy finds it. It proves nothing, so no rule about access reads it, and it never stands in `repoId`.
import {
  cardTarget,
  capabilityConfig,
  deployingRepo,
  effectiveAudience,
  isFullGrant,
  PLACE_EDGE_ID,
  previewOf,
  repoIdOf,
  roomTarget,
  runtimeConfig,
  type Card,
  type CardId,
  type Grant,
  type Graph,
  type MemberId,
  type Requirement,
  type RoomId,
  type Target,
} from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { Writer } from "./changes.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { commit } from "./op.ts";

export const ClaimSchema = Schema.Union([
  /** `owner/name` on GitHub. */
  Schema.Struct({
    repo: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/)),
  }),
  /** A digest of the folder and of a number that only this computer knows, and the name of the folder. */
  Schema.Struct({
    folder: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  }),
]);
export type Claim = typeof ClaimSchema.Type;

/** GitHub names are case-insensitive. */
export const claimOfRepo = (repo: string) => `github:${repo.toLowerCase()}`;
export const claimText = (claim: Claim) =>
  "repo" in claim ? claimOfRepo(claim.repo) : `folder:${claim.folder}`;
/** As a repository is called, so that the card gets its name in the same way. */
export const claimedName = (claim: Claim) =>
  "repo" in claim ? claim.repo : `folder/${claim.name.replaceAll("/", " ")}`;
const claimOf = (card: Card): unknown => capabilityConfig(card, "workload")?.["claim"];

/** The cards that say this of themselves, for this app of the recipe. */
export const claimedCards = (graph: Graph, claim: string, key: string): Card[] =>
  [...graph.cards.values()].filter(
    (card) => claimOf(card) === claim && runtimeConfig(card)?.["appKey"] === key && previewOf(card) === null,
  );

/** Why a card that names the repository of a run is not the one that it gets. */
export type NotUsed = "several" | "repository" | "kind" | "place" | "approver";
/**
 * The card that a computer made for the repository of this run, or why none of them is used. `fits`: whether a new card
 * of this recipe could go to this place.
 */
export function claimedByComputer(
  graph: Graph,
  { repo, repoId }: { readonly repo: string; readonly repoId: string },
  { key, driver }: { readonly key: string; readonly driver: string },
  fits: (placeId: CardId) => boolean,
): { readonly card: Card } | { readonly cards: readonly Card[]; readonly why: NotUsed } | null {
  const all = claimedCards(graph, claimOfRepo(repo), key);
  const free = all.filter((each) => deployingRepo(each) === null && [null, repoId].includes(repoIdOf(each)));
  const [card, another] = free;
  if (another) return { cards: free, why: "several" };
  if (!card) return all.length > 0 ? { cards: all, why: "repository" } : null;
  if (capabilityConfig(card, "workload")?.["driver"] !== driver) return { cards: [card], why: "kind" };
  return fits((card.placeId ?? PLACE_EDGE_ID) as CardId) ? { card } : { cards: [card], why: "place" };
}

/** All of the control of a card. What a person needs to give it to a repository. */
export const wholeCard = (cardId: CardId): Requirement => ({
  ...cardTarget(cardId),
  level: "control",
  op: null,
});

/** Alone and at any time. The review graph shows a share with several requirements as if it had none. */
const isWhole = (graph: Graph, grant: Grant) =>
  isFullGrant(grant) && combinedRequirements(graph, grant.source.wireId) === undefined;

/** Everybody who controls this now, also through a share with a condition, which `limited` says. */
export function controllersOf(graph: Graph, target: Target, now: number) {
  const found = new Map<MemberId, boolean>();
  for (const grant of effectiveAudience(reviewGraph(graph), target, now).grants)
    if (grant.level === "control")
      found.set(grant.leafId, (found.get(grant.leafId) ?? true) && !isWhole(graph, grant));
  return [...found].map(([id, limited]) => ({ id, limited })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Everybody who only opens this, and so what runs there. */
export function openersOf(graph: Graph, target: Target, now: number): MemberId[] {
  const { grants } = effectiveAudience(reviewGraph(graph), target, now);
  const controls = new Set(grants.flatMap(({ level, leafId }) => (level === "control" ? [leafId] : [])));
  return [...new Set(grants.map(({ leafId }) => leafId))].filter((id) => !controls.has(id)).sort();
}

/**
 * Whether somebody controls this card who would not control a new one in this Room as much. A share of the Room itself
 * reaches both. Whoever controls only a part of the Room, asks first or loses it earlier can hold all of a card that they made.
 */
export function othersControl(graph: Graph, cardId: CardId, roomId: RoomId, caller: MemberId, now: number) {
  const review = reviewGraph(graph);
  const controls = (target: Target) =>
    effectiveAudience(review, target, now).grants.filter(({ level }) => level === "control");
  const usual = controls(roomTarget(roomId));
  const shares = new Set(usual.map(({ source }) => source.wireId));
  /** Until when each of them controls all of the Room, and so a new card. */
  const until = new Map<MemberId, number>([[caller, Infinity]]);
  for (const grant of usual)
    if (isWhole(graph, grant))
      until.set(grant.leafId, Math.max(until.get(grant.leafId) ?? 0, grant.endsAt ?? Infinity));
  return controls(cardTarget(cardId)).some(
    ({ leafId, source, endsAt }) =>
      !shares.has(source.wireId) && (until.get(leafId) ?? 0) < (endsAt ?? Infinity),
  );
}

/** Somebody said no to giving this card to the repository that it names, so it names none any more. */
export function dropClaim(sql: SqlStorage, cardId: CardId, by: MemberId, now: number): void {
  const card = store.getCard(sql, cardId);
  const workload = card?.capabilities.workload;
  if (!card || !workload || workload.config["claim"] === undefined || deployingRepo(card) !== null) return;
  const { claim: _claim, ...config } = workload.config;
  const writer = new Writer(sql);
  writer.capability(cardId, "workload", { config, grantedBy: workload.grantedBy });
  commit(sql, writer, by, `deploy.ensure_card ${cardId}: names no repository any more`, now, null);
}
