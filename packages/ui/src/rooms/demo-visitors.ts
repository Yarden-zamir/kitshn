// A Site for anyone who signs in, in the demo: `/?demo=1&visitors=<state>#card/trek-site` with one of `VISITOR_STATES`.
import { KERNEL_SETS, type CardId, type GraphInput, type Wire, type WireId } from "@kitshn/core/client";
import type { SitesSource, SiteVisitors } from "../viewers/active-site.ts";

/** `some`: two of them blocked. `many`: more than a page. `lost`: a Block that the Site does not confirm. */
export const VISITOR_STATES = ["some", "none", "many", "lost"] as const;
export type VisitorState = (typeof VISITOR_STATES)[number];

export const visitorState = (): VisitorState | null => {
  const asked = new URLSearchParams(window.location.search).get("visitors");
  return VISITOR_STATES.find((state) => state === asked) ?? null;
};

/** The demo map with trek-site open to anyone who signs in, or as it is. */
export function withStrangers(graph: GraphInput, state: VisitorState | null): GraphInput {
  if (state === null) return graph;
  const wire: Wire = {
    id: "w-trek-signed-in" as WireId,
    targetKind: "card",
    targetId: "trek-site" as CardId,
    who: KERNEL_SETS.signedIn.id,
    level: "use",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  return { ...graph, wires: [...graph.wires, wire] };
}

/** 40 characters that differ by number, as the hash of the Worker. */
const idOf = (n: number) =>
  `visitor-${Array.from({ length: 5 }, (_, i) => (Math.imul(n + 7, 2654435761 + i * 97) >>> 0).toString(16).padStart(8, "0")).join("")}`;

export function demoVisitors(
  wait: () => Promise<unknown>,
  /** Refuses a missing card or a Pause. */
  site: (cardId: CardId) => unknown,
  record: (cardId: CardId, summary: string) => void,
  state: VisitorState | null = visitorState(),
): Pick<SitesSource, "visitors" | "blockVisitor" | "unblockVisitor"> & {
  readonly authors: readonly string[];
  readonly blocked: () => readonly string[];
} {
  const people =
    state === "none"
      ? []
      : state === "many"
        ? Array.from({ length: 50 }, (_, i) => ({ id: idOf(i), rows: 120 - 2 * i, files: i % 3, today: 0 }))
        : [
            { id: idOf(1), rows: 184, files: 12, today: 200 },
            { id: idOf(2), rows: 9, files: 1, today: 3 },
            { id: idOf(3), rows: 0, files: 0, today: 1 },
            { id: idOf(4), rows: 31, files: 0, today: 0 },
          ];
  const ids = people.map(({ id }) => id);
  let list: SiteVisitors = {
    visitors: people.slice(0, state === "many" ? 50 : 3),
    blocked: people.slice(3, 4).map((each) => ({ ...each, at: Date.now() - 26 * 60 * 60_000 })),
    more: state === "many",
    today: state === "none" ? 0 : 1_204,
  };
  if (state === "many") list = { ...list, blocked: [] };
  return {
    /** Two of them wrote an entry, and one of the two is blocked. */
    authors: state === null ? [] : [ids[0], ids[3]].flatMap((id) => id ?? []),
    blocked: () => list.blocked.map(({ id }) => id),
    async visitors(cardId) {
      await wait();
      site(cardId);
      return list;
    },
    async blockVisitor(cardId, visitorId) {
      await wait();
      site(cardId);
      const found = list.visitors.find(({ id }) => id === visitorId);
      if (found === undefined) return true;
      list = {
        ...list,
        visitors: list.visitors.filter((each) => each !== found),
        blocked: [{ ...found, at: Date.now() }, ...list.blocked],
      };
      record(cardId, `site.block_visitor ${cardId} ${visitorId}`);
      return state !== "lost";
    },
    async unblockVisitor(cardId, visitorId) {
      await wait();
      site(cardId);
      const found = list.blocked.find(({ id }) => id === visitorId);
      if (found === undefined) return;
      const { at: _at, ...visitor } = found;
      const weight = (each: { rows: number; files: number; today: number }) =>
        each.rows + each.files + each.today;
      list = {
        ...list,
        visitors: [...list.visitors, visitor].sort((a, b) => weight(b) - weight(a)),
        blocked: list.blocked.filter((each) => each !== found),
      };
      record(cardId, `site.unblock_visitor ${cardId} ${visitorId}`);
    },
  };
}
