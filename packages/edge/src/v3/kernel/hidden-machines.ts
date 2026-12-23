// `map/hidden-machine`: kitshn never names a machine to somebody who may not see it. An app on such a machine still says
// that it runs on one. The Cloudflare edge is no secret, so it keeps its name for everybody.
import {
  HIDDEN_PLACE,
  HIDDEN_PLACE_ID,
  cardTarget,
  isMachineCard,
  isRecord,
  type Card,
  type CardId,
  type DeliveryView,
  type Graph,
  type Member,
  type MemberId,
} from "@kitshn/core";
import { cardTitle, nameOf } from "./graph.ts";
import { READ_MAP, holdsTopRoom, reachesTarget } from "./top-room.ts";

export interface Hidden {
  has(placeId: string | null | undefined): boolean;
  /** The id of a place as the reader gets it. */
  place<T extends string | null>(placeId: T): T | CardId;
  /** A card of the map as the reader gets it. */
  card(card: Card): Card;
  /** A machine or an agent on it, as a Member: who has access stays visible, but not which machine it is. */
  member(member: Member): Member;
  /** The name of a Member (`nameOf`), such as the caller of a Job. */
  name(id: string): string;
  /** A Job, whose machine it names twice: as its place and as the owner of its execution (`jobExecution`). */
  job<T extends { readonly placeId: string | null; readonly summary?: string | null }>(job: T): T;
  /** A delivery, whose machine stands in its lease, in its attempts and in an event about a Job of the card. */
  delivery(delivery: DeliveryView): DeliveryView;
  /** A text that can name a machine by its id, such as an error of its daemon. `known`: what the reader sent. */
  text(text: string, known?: string): string;
}

const nothing = (graph: Graph): Hidden => ({
  has: () => false,
  place: (placeId) => placeId,
  card: (card) => card,
  member: (member) => member,
  name: (id) => nameOf(graph, id),
  job: (job) => job,
  delivery: (delivery) => delivery,
  text: (text) => text,
});

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** An id stands between characters that no id holds. */
const asWord = (id: string) => new RegExp(`(?<![\\w-])${escaped(id)}(?![\\w-])`, "g");
/** The words that a text puts before the id, such as "The machine", go with it. */
const withWords = (id: string) => new RegExp(`((?:\\b(?:the|its) )?\\bmachine )?${asWord(id).source}`, "gi");

/** Whether one of several readers of the same text may not see this machine. */
export const hiddenFromAny = (graph: Graph, readers: Iterable<MemberId>, placeId: string, now: number) =>
  [...readers].some((reader) => hiddenFrom(graph, reader, now).has(placeId));

/** The machines that this reader may not see. Without a viewer, kitshn itself reads. */
export function hiddenFrom(graph: Graph, viewer: MemberId | undefined, now: number): Hidden {
  if (viewer === undefined || holdsTopRoom(graph, viewer, READ_MAP, now)) return nothing(graph);
  const machines = new Map<string, Card>();
  for (const card of graph.cards.values())
    if (isMachineCard(card) && !reachesTarget(graph, viewer, cardTarget(card.id), now))
      machines.set(card.id, card);
  if (machines.size === 0) return nothing(graph);
  const has = (placeId: string | null | undefined) => placeId != null && machines.has(placeId);
  const withoutId = (text: string, id: string) =>
    text.replace(withWords(id), (_, words?: string) =>
      /^[TIM]/.test(words ?? "") ? HIDDEN_PLACE[0]!.toUpperCase() + HIDDEN_PLACE.slice(1) : HIDDEN_PLACE,
    );
  const text = (from: string, known = "") =>
    [...machines.keys()].filter((id) => !asWord(id).test(known)).reduce(withoutId, from);
  return {
    has,
    place: (placeId) => (has(placeId) ? HIDDEN_PLACE_ID : placeId),
    card(card) {
      const links = card.links.filter((link) => !machines.has(link.toCardId));
      if (!has(card.placeId) && links.length === card.links.length) return card;
      return { ...card, links, placeId: has(card.placeId) ? HIDDEN_PLACE_ID : card.placeId };
    },
    member,
    name(id) {
      const found = graph.members.get(id as MemberId);
      return found === undefined ? id : member(found).name;
    },
    job: (job) => ({
      ...job,
      ...(has(job.placeId) && { placeId: HIDDEN_PLACE_ID }),
      ...(job.summary && { summary: text(job.summary) }),
    }),
    delivery({ event, executions, placeId, ...rest }) {
      const { data } = event;
      const about = isRecord(data) && typeof data["placeId"] === "string" ? data["placeId"] : null;
      const source = event.source.replace(/^place:/, "");
      return {
        ...rest,
        placeId: has(placeId) ? HIDDEN_PLACE_ID : placeId,
        executions: executions.map((each) => (has(each.owner) ? { ...each, owner: HIDDEN_PLACE_ID } : each)),
        event: {
          ...event,
          ...(has(source) && { source: `place:${HIDDEN_PLACE_ID}` }),
          ...(has(about) && { data: { ...(data as object), placeId: HIDDEN_PLACE_ID } }),
        },
      };
    },
    text,
  };

  /** A Member, whose name and external id can hold a machine. */
  function member(member: Member): Member {
    if (member.id === viewer) return member;
    const leaf = member.kind === "leaf" && member.verifier === "place" ? member : null;
    // `<machine>` is the machine itself, `<machine>/<plugin>:<subject>` an agent on it. A group of agents has such a name.
    const id = (leaf?.externalId ?? member.name).split("/", 1)[0]!;
    const machine = machines.get(id);
    if (leaf !== null && machine !== undefined) {
      const rest = leaf.externalId.slice(id.length);
      const name = rest === "" ? HIDDEN_PLACE : withoutMachine(leaf.name, machine);
      return { ...leaf, name, externalId: HIDDEN_PLACE_ID + rest };
    }
    if (member.kind !== "set") return member;
    const name = [...machines.values()].reduce(withoutMachine, member.name);
    return name === member.name ? member : { ...member, name };
  }

  /** kitshn writes "… on <machine>" for the agents of a machine (`threadName`). Another name is what somebody chose. */
  function withoutMachine(name: string, machine: Card): string {
    const on = ` on ${cardTitle(machine)}`;
    return withoutId(
      name.endsWith(on) ? `${name.slice(0, -on.length)} on ${HIDDEN_PLACE}` : name,
      machine.id,
    );
  }
}
