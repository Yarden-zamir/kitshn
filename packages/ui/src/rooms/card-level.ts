// How a card is, for every view: the level and the words. It comes from the list of Health, so the Map, the List and
// Health never say different things. Health says each problem once, on the card where somebody fixes it.
import {
  PLACE_EDGE_ID,
  isMachineCard,
  workloadDriver,
  type Card,
  type CardId,
  type Graph,
  type ViewAdvice,
  type ViewHealth,
} from "@kitshn/core/client";
import { createContext, useContext } from "react";
import type { DotState } from "../primitives/Dot.tsx";
import { issueLine, type Issue } from "../views/health.ts";
import { cardFace } from "./face.ts";
import { effectiveStatus, healthOf } from "./health.ts";
import { HIDDEN_PLACE, placementWarning } from "./placement.ts";
import type { RoomsSnapshot } from "./source.ts";

export interface CardLevel {
  readonly level: ViewHealth;
  /** What is wrong, in a few words. It never names another card or a person. null: nothing to say. */
  readonly words: string | null;
  /** What to do about it. null: nothing is wrong, or Health says it on another card. */
  readonly advice: ViewAdvice | null;
  /** It does not run, or its machine is off, so its address answers nothing. */
  readonly down?: true;
}
export const NO_LEVEL: CardLevel = { level: "unknown", words: null, advice: null };
/** The levels for the tiles of the Map. */
export const CardLevels = createContext<ReadonlyMap<CardId, CardLevel>>(new Map());
export const useCardLevel = (cardId: CardId): CardLevel => useContext(CardLevels).get(cardId) ?? NO_LEVEL;

export type CardIssue = Pick<Issue, "kind" | "when" | "text" | "cardId">;
/** How the machines of the page are connected now: the dot and the words that their tiles show. */
export type MachineBadges = ReadonlyMap<CardId, { readonly dot: DotState; readonly label: string }>;

const LEVEL: Readonly<Record<DotState, ViewHealth>> = {
  online: "ok",
  // Health does not name it, so nobody has to run.
  offline: "attention",
  stopped: "off",
  unknown: "unknown",
};
/** The status dot of a level. null: nothing watches the card, so a dot would say nothing. */
export const LEVEL_DOT: Readonly<Record<ViewHealth, DotState | null>> = {
  ok: "online",
  attention: "unknown",
  problem: "offline",
  off: "stopped",
  unknown: null,
};

/** Nothing watches these, so "well" would say nothing: files and pages that Cloudflare serves, and Cloudflare itself. */
export const cannotBeIll = (card: Card) => card.id === PLACE_EDGE_ID || workloadDriver(card) === "site";

export function cardLevels<Known extends CardIssue>({
  graph,
  snapshot,
  machines,
  issues,
  advise,
}: {
  readonly graph: Graph;
  readonly snapshot: Pick<RoomsSnapshot, "cardHealth" | "emptySites" | "placements">;
  readonly machines: MachineBadges;
  /** What Health says now, "Fix now" first. */
  readonly issues: readonly Known[];
  readonly advise: (issue: Known) => ViewAdvice | null;
}): ReadonlyMap<CardId, CardLevel> {
  /** The first of each card is the worst one. */
  const ill = new Map<CardId, Known>();
  for (const issue of issues)
    if (issue.cardId !== null && !ill.has(issue.cardId)) ill.set(issue.cardId, issue);
  const statusOf = (card: Card) =>
    isMachineCard(card)
      ? (machines.get(card.id)?.dot ?? "unknown")
      : effectiveStatus(cardFace(card).status, healthOf(snapshot.cardHealth, card.id));
  const hostIsOff = (card: Card) =>
    card.placeId !== null &&
    ill.get(card.placeId)?.kind === "machine_offline" &&
    workloadDriver(card) !== null;
  const signOf = (card: Card): Omit<CardLevel, "advice" | "down"> & { readonly issue?: Known } => {
    const issue = ill.get(card.id);
    if (issue?.when === "now") return { level: "problem", words: issueLine(issue), issue };
    if (hostIsOff(card)) return { level: "attention", words: "Its machine is offline" };
    if (issue) return { level: "attention", words: issueLine(issue), issue };
    if (snapshot.emptySites?.includes(card.id)) return { level: "attention", words: "No file yet" };
    const misplaced = placementWarning(card, snapshot.placements);
    // Another person looks after that machine, and nobody here can say how the app is.
    if (misplaced !== null)
      return { level: misplaced === HIDDEN_PLACE ? "unknown" : "attention", words: misplaced };
    const status = statusOf(card);
    if (status === "offline") return { level: "attention", words: "Offline" };
    if (status === "stopped") return { level: "off", words: "Stopped" };
    return { level: cannotBeIll(card) ? "unknown" : LEVEL[status], words: null };
  };
  return new Map(
    [...graph.cards.values()].map((card) => {
      const { issue, ...sign } = signOf(card);
      return [
        card.id,
        {
          ...sign,
          advice: issue ? advise(issue) : null,
          ...(hostIsOff(card) || ["offline", "stopped"].includes(statusOf(card)) ? { down: true } : {}),
        },
      ];
    }),
  );
}
