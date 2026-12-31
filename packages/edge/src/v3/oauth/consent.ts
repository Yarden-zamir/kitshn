// What a person can give an app on the consent page. Each choice stands for ordinary Wires, and the rule of `wire.set`
// says whether this person may make them. Nothing here is a permission of its own.
import {
  APP_DAYS,
  EVERYONE_MEMBER_ID,
  callerLeaves,
  coversScope,
  cardTarget,
  effectiveAudience,
  evaluateWireSet,
  everyoneViews,
  type AppKeeps,
  type AppMode,
  type CardId,
  type Graph,
  type MemberId,
  type OfferedCard,
  type PlainGrant,
} from "@kitshn/core";
import { evaluateRule } from "../kernel/acting.ts";
import { cardTitle } from "../kernel/graph.ts";
import { seesTarget } from "../kernel/state.ts";
import { guestApproverProblem } from "../kernel/suggest.ts";

export const DAY_MS = 86_400_000;

export interface AppChoice {
  readonly cardIds: readonly CardId[];
  readonly mode: AppMode;
  readonly endsAt: number;
}

/** The Wires of a choice. Their recipient is the app. */
export const appWires = ({ cardIds, mode, endsAt }: AppChoice, person: MemberId): PlainGrant[] =>
  cardIds.flatMap((cardId): PlainGrant[] => {
    const wire = { ...cardTarget(cardId), needsPasskey: false, endsAt };
    return [
      { ...wire, level: "view", ops: null, asks: null },
      ...(mode === "ask" ? [{ ...wire, level: "control", ops: ["wire.set"], asks: person } as const] : []),
    ];
  });

/** `others`: somebody else would have to approve it. */
export type Giving = "yes" | "others" | "no";

/** Whether this person can make these Wires at once. `passkey`: whether they proved one lately. */
export function mayGive(
  graph: Graph,
  person: MemberId,
  wires: readonly PlainGrant[],
  passkey: boolean,
  now: number,
): Giving {
  for (const wire of wires) {
    if (wire.targetKind === "card" ? !graph.cards.has(wire.targetId) : !graph.rooms.has(wire.targetId))
      return "no";
    const need = { ...wire, level: "control", op: "wire.set" } as const;
    const rule = evaluateRule(graph, { caller: person, passkey, requirements: [need] }, now);
    if (rule.verdict !== "run") return rule.verdict === "ask" ? "others" : "no";
    if (evaluateWireSet(graph, { caller: person, passkey, wire }, now).verdict !== "run") return "no";
    if (guestApproverProblem(graph, wire.asks) !== null) return "no";
  }
  return "yes";
}

/** The cards that this person can share, by name. The app never reads this list. */
export function offeredCards(
  graph: Graph,
  person: MemberId,
  now: number,
  /** Whether several people together decide about a share of this card. */
  several: (cardId: CardId) => boolean,
): OfferedCard[] {
  const offered = [...graph.cards.values()].flatMap((card): OfferedCard[] => {
    const shown = {
      cardId: card.id,
      name: cardTitle(card),
      roomName: graph.rooms.get(card.roomId)?.name ?? "",
    };
    let others = several(card.id);
    const daysOf = (mode: AppMode) =>
      APP_DAYS.filter((days) => {
        const wires = appWires({ cardIds: [card.id], mode, endsAt: now + days * DAY_MS }, person);
        // The page always asks for the passkey.
        const giving = mayGive(graph, person, wires, true, now);
        others ||= giving === "others";
        return giving === "yes";
      });
    const days = { see: daysOf("see"), ask: daysOf("ask") };
    if (days.see.length > 0) return [{ ...shown, days, others: false }];
    return others ? [{ ...shown, days, others: true }] : [];
  });
  return offered.sort((a, b) => a.name.localeCompare(b.name) || (a.cardId < b.cardId ? -1 : 1));
}

/** How many cards every signed-in caller sees, and so the app too, whatever the person chooses. */
export const everyoneSees = (graph: Graph, now: number) =>
  [...graph.cards.keys()].filter((id) => everyoneViews(effectiveAudience(graph, cardTarget(id), now))).length;

/** Who is signed in, for a page where they decide. Their own address is no secret to them. */
export function personOf(graph: Graph, id: MemberId): { readonly name: string; readonly address: string } {
  const member = graph.members.get(id);
  return { name: member?.name ?? id, address: member?.kind === "leaf" ? member.externalId : "" };
}

/** What this app sees before the choice, beside what everyone sees. A name shows only for a card that `person` sees. */
export function appKeeps(
  graph: Graph,
  app: MemberId,
  person: MemberId,
  now: number,
): Omit<AppKeeps, "ended"> {
  const mine = new Set([...callerLeaves(graph, app)].filter((id) => id !== EVERYONE_MEMBER_ID));
  const held = [...graph.cards.values()].flatMap((card) => {
    const audience = effectiveAudience(graph, cardTarget(card.id), now);
    const grants = audience.grants.filter(({ leafId }) => mine.has(leafId));
    return grants.length === 0 || everyoneViews(audience) ? [] : [{ card, grants }];
  });
  const shown = held.filter(({ card }) => seesTarget(graph, person, cardTarget(card.id), now));
  const ends = held.flatMap(({ grants }) => grants.map(({ endsAt }) => endsAt));
  return {
    names: shown.map(({ card }) => cardTitle(card)).sort((a, b) => a.localeCompare(b)),
    more: held.length - shown.length,
    until: ends.length === 0 || ends.includes(null) ? null : Math.max(...ends.map(Number)),
    asks: held.some(({ grants }) => grants.some((grant) => coversScope(grant, "control", "wire.set"))),
  };
}
