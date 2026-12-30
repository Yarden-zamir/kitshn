// What this page does with a call from outside (`lib/screen-calls.ts`), in the words that its person reads.
import type { AskId, CardId, Graph, MemberId, ScreenDoes } from "@kitshn/core/client";
import type { ScreenBack, ScreenHost, ScreenWords } from "../lib/screen-calls.ts";
import type { HistoryFilterInit } from "../panels/HistoryPanel.tsx";
import { cardFace, memberName } from "../rooms/face.ts";
import { roomPath } from "../primitives/room-path.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";

export interface ScreenActs {
  readonly openCard: (id: CardId) => void;
  readonly openMember: (id: MemberId) => void;
  /** null: it is not in the Inbox of this person. */
  readonly openRequest: (id: AskId) => (() => void) | null;
  readonly openHistory: (init: HistoryFilterInit | null) => void;
  readonly select: (ids: ReadonlySet<CardId>) => void;
  readonly search: (text: string) => void;
  /** What stands on the page now, such as Health or an open card. null: the Rooms alone. */
  readonly here: () => ScreenBack | null;
}

const urlOf = (graph: Graph, id: CardId) => {
  const card = graph.cards.get(id);
  const address = card && cardFace(card).address;
  return address ? addressUrl(address) : null;
};

/** The words for it, or null where this person does not have it. Their map is all that this reads. */
export function wordsOf(
  graph: Graph,
  does: ScreenDoes,
  acts: Pick<ScreenActs, "openRequest">,
): ScreenWords | null {
  const opens = (what: string) => ({ want: `open ${what}`, did: `opened ${what}` });
  const card = (id: CardId) => {
    const found = graph.cards.get(id);
    return found ? cardFace(found).title : null;
  };
  if ("search" in does)
    return does.search === ""
      ? { want: "clear the search", did: "cleared the search" }
      : { want: `search for “${does.search}”`, did: `searched for “${does.search}”` };
  if ("select" in does) {
    const names = does.select.flatMap((id) => card(id) ?? []);
    if (names.length < does.select.length) return null;
    const what = names.length > 3 ? `${names.length} cards` : names.join(", ") || "nothing";
    return { want: `select ${what}`, did: `selected ${what}` };
  }
  const { open } = does;
  if ("cardId" in open) {
    const name = card(open.cardId);
    return name === null ? null : opens(name);
  }
  if ("memberId" in open)
    return graph.members.has(open.memberId) ? opens(memberName(graph, open.memberId)) : null;
  if ("askId" in open) return acts.openRequest(open.askId) ? opens("a request in the Inbox") : null;
  if ("address" in open) {
    const name = card(open.address);
    return name === null || urlOf(graph, open.address) === null ? null : opens(`the address of ${name}`);
  }
  const { history } = open;
  if (history === "all") return opens("the History");
  if ("cardId" in history) {
    const name = card(history.cardId);
    return name === null ? null : opens(`the History of ${name}`);
  }
  const room = graph.rooms.get(history.roomId);
  return room ? opens(`the History of ${roomPath(graph.rooms, room)}`) : null;
}

export function screenHost(
  graph: Graph,
  { screen, device, search }: Pick<ScreenHost, "screen" | "device"> & { readonly search: string },
  acts: ScreenActs,
): ScreenHost {
  return {
    screen,
    device,
    wordsOf: (does) => wordsOf(graph, does, acts),
    needsPress: (does) => "open" in does && "address" in does.open,
    takesSearch: (does) => "search" in does && search !== "",
    run(does) {
      if ("open" in does && "address" in does.open) {
        const url = urlOf(graph, does.open.address);
        // A new tab covers nothing of this page.
        if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
        return null;
      }
      const covers = acts.here();
      if ("search" in does) acts.search(does.search);
      else if ("select" in does) acts.select(new Set(does.select));
      else {
        const { open } = does;
        if ("cardId" in open) {
          acts.openCard(open.cardId);
          if (covers?.card === open.cardId) return null;
        }
        if ("memberId" in open) acts.openMember(open.memberId);
        else if ("askId" in open) acts.openRequest(open.askId)?.();
        else if ("history" in open) acts.openHistory(open.history === "all" ? null : open.history);
      }
      return covers;
    },
  };
}
