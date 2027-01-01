// The stored lines of a request hold the ID of each Member in place of the name, and each reader gets the names when they
// read. Whoever decides reads them all. Whoever asks reads those that their own map shows, and of the rest not even how
// many there are.
import { type Graph, type MemberId, type RequestView, showValue } from "@kitshn/core";
import { reviewGraph } from "./graph.ts";
import { nameIn } from "./member-page.ts";
import { type Hides, shownGraph, shownRequest } from "./shown-members.ts";
import { visibleGraph } from "./state.ts";
import { holdsTopRoom, READ_MAP } from "./top-room.ts";

const HIDDEN = "people whom you do not see";
const MARK = "\u0003([^\u0003]+)\u0003";
/** One of a list, such as `Ann (control)`. */
const ITEM = `${MARK}( \\([^()]*\\))?`;
const RUN = new RegExp(`${ITEM}(?:(?:, | and )${ITEM})*`, "g");
const [EDGE, THEN] = ["\u0004", "\u0005"];
const COUNT = new RegExp(`${EDGE}([^${THEN}]*)${THEN}([^${EDGE}]*)${EDGE}`, "g");
/** Fills the names in. `asks`: for whoever asks, who reads no more than on their own map. */
export function filled<T>(
  page: T,
  graph: Graph,
  viewer: MemberId,
  asks: boolean,
  now: number,
  people: Readonly<Record<string, string>> = {},
): T {
  if (!/\\u000[34]/.test(JSON.stringify(page))) return page;
  const shown = shownGraph(graph, viewer, now);
  const nameOf = nameIn(shown, shown.members);
  const seen =
    asks && !holdsTopRoom(graph, viewer, READ_MAP, now)
      ? new Set<string>(visibleGraph(reviewGraph(graph), viewer, now, graph).members.map(({ id }) => id))
      : null;
  const nameFor = (id: string) =>
    seen && !seen.has(id)
      ? null
      : shown.members.has(id as MemberId)
        ? nameOf(id).text
        : showValue(people[id] ?? id);
  /** Sorted here, because the place of a hidden name would tell something about it. `whole`: what stands there for whoever sees all of them. */
  const list = (items: string, whole: string | null = null) => {
    const all = [...items.matchAll(new RegExp(ITEM, "g"))].map(([, id, more = ""]) => {
      const name = nameFor(id!);
      return name === null ? null : name + more;
    });
    const known = all
      .filter((each) => each !== null)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (known.length === all.length && whole !== null) return whole;
    if (known.length < all.length) known.push(HIDDEN);
    return (whole !== null || items.includes(" and ")) && known.length > 1
      ? `${known.slice(0, -1).join(", ")} and ${known.at(-1)}`
      : known.join(", ");
  };
  const fill = (text: string) =>
    text
      .replace(COUNT, (_, all: string, count: string) => list(all, count))
      .replace(RUN, (run) => list(run))
      // One of them or several: the sentence does not tell.
      .replace(
        new RegExp(`(${HIDDEN}) (gain|lose|get|goe|need|decide)s\\b`, "g"),
        (_, who, does) => `${who} ${does === "goe" ? "go" : does}`,
      )
      .replace(`${HIDDEN} has `, `${HIDDEN} have `)
      // The names behind a number, which a line of its own gives.
      .replace(new RegExp(`(${HIDDEN}.*): ${HIDDEN}$`), "$1")
      .replace(/^people(?= whom)/, "People");
  /** Two lines about two hidden people read alike, and would count them. */
  const once = (lines: readonly (string | { readonly text: string })[]) => {
    const said = new Set<string>();
    return lines.filter((each) => {
      const text = typeof each === "string" ? each : each.text;
      return !said.has(text) && said.add(text);
    });
  };
  return JSON.parse(JSON.stringify(page), (key, value: unknown) =>
    typeof value === "string"
      ? fill(value)
      : key === "effects" || key === "lines"
        ? once(value as never)
        : value,
  ) as T;
}

/** `shownRequest`, with the names. */
export function requestFor(graph: Graph, viewer: MemberId, now: number) {
  const show = shownRequest(graph, viewer, now);
  return <V extends RequestView>({
    people,
    ...view
  }: V & Pick<Hides, "typed"> & { people?: Readonly<Record<string, string>> }) => {
    const { text, effects, decision, command } = view;
    const page = filled(
      { text, effects, decision, command },
      graph,
      viewer,
      view.caller === viewer,
      now,
      people,
    );
    return show({ ...view, ...(JSON.parse(JSON.stringify(page)) as typeof page) } as unknown as V &
      Pick<Hides, "typed">);
  };
}
