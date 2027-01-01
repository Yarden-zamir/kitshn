// The stored lines of a request hold the ID of each Member in place of the name, and each reader gets the names when they
// read. Whoever decides reads them all. Whoever asks reads the lines about people of their own map, and one fixed line in
// place of all others, which tells neither who they are nor how many.
import { type Graph, type MemberId, type RequestView, showValue } from "@kitshn/core";
import { byName } from "./crowd.ts";
import { reviewGraph } from "./graph.ts";
import { nameIn } from "./member-page.ts";
import { type Hides, shownGraph, shownRequest } from "./shown-members.ts";
import { visibleGraph } from "./state.ts";
import { holdsTopRoom, READ_MAP } from "./top-room.ts";

const HIDDEN = "somebody whom you do not see";
export const ALSO_ABOUT = "Some of this is about people whom you do not see.";
const MARK = "\u0003([^\u0003]+)\u0003";
/** Names one after the other, such as `Ann (control), Bo and Cy`. */
const ITEM = `${MARK}(?: \\([^()\u0003]*\\))?`;
const LIST = new RegExp(`${ITEM}(?:(?:, | and )${ITEM})+`, "g");
const [EDGE, THEN] = ["\u0004", "\u0005"];
const COUNT = new RegExp(`${EDGE}[^${THEN}]*${THEN}([^${EDGE}]*)${EDGE}`, "g");
type People = Readonly<Record<string, string>>;
type Line = string | { readonly text: string; readonly row?: string };

/** Many requests share one reader, so each map is looked at once. */
const readers = new WeakMap<Graph, { readonly viewer: MemberId; readonly now: number; readonly of: Names }>();
type Names = ReturnType<typeof look>;
function look(graph: Graph, viewer: MemberId, now: number) {
  const shown = shownGraph(graph, viewer, now);
  const all = [...shown.members.values()].map(({ name }) => name);
  const twice = new Set(all.filter((name, at) => all.indexOf(name) !== at));
  const clear = nameIn(shown, shown.members);
  const own = holdsTopRoom(graph, viewer, READ_MAP, now)
    ? null
    : new Set<string>(visibleGraph(reviewGraph(graph), viewer, now, graph).members.map(({ id }) => id));
  /** null: this reader does not see them. */
  return (id: string, asks: boolean, people: People): string | null => {
    if (asks && own && !own.has(id)) return null;
    const name = shown.members.get(id as MemberId)?.name;
    return name !== undefined && twice.has(name) ? clear(id).text : showValue(name ?? people[id] ?? id);
  };
}

/** The names for this reader. `asks`: for whoever asks, who reads no more than on their own map. */
export function namesFor(graph: Graph, viewer: MemberId, now: number, asks: boolean, people: People = {}) {
  const name = (id: string) => {
    let known = readers.get(graph);
    if (known?.viewer !== viewer || known.now !== now)
      readers.set(graph, (known = { viewer, now, of: look(graph, viewer, now) }));
    return known.of(id, asks, people);
  };
  const hides = (text: string) =>
    [...text.matchAll(new RegExp(MARK, "g"))].some(([, id]) => name(id!) === null);
  const put = (text: string): string =>
    text
      .replace(COUNT, (all, count: string) => (hides(all) ? HIDDEN : count))
      .replace(LIST, (list) => {
        const items = list.match(new RegExp(ITEM, "g"))!.map(put).sort(byName);
        return list.includes(" and ")
          ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
          : items.join(", ");
      })
      .replace(new RegExp(MARK, "g"), (_, id: string) => name(id) ?? HIDDEN);
  const lines = (all: readonly Line[]) => {
    const seen = all.filter((each) => !hides(typeof each === "string" ? each : each.text + (each.row ?? "")));
    if (seen.length === all.length) return all;
    return [...seen, typeof all[0] === "string" ? ALSO_ABOUT : { text: ALSO_ABOUT, kind: "change" }];
  };
  return {
    name,
    fill: <T>(page: T): T =>
      JSON.parse(
        JSON.stringify(page, (key, value: unknown) =>
          typeof value === "string"
            ? put(value)
            : key === "effects" || key === "lines"
              ? lines(value as readonly Line[])
              : value,
        ),
      ) as T,
  };
}

/** `shownRequest`, with the names. */
export function requestFor(graph: Graph, viewer: MemberId, now: number) {
  const show = shownRequest(graph, viewer, now);
  return <V extends RequestView>({ people, ...view }: V & Pick<Hides, "typed"> & { people?: People }) => {
    const { text, effects, decision, command } = view;
    const page = people
      ? namesFor(graph, viewer, now, view.caller === viewer, people).fill({
          text,
          effects,
          decision,
          command,
        })
      : {};
    return show({ ...view, ...page } as unknown as V & Pick<Hides, "typed">);
  };
}
