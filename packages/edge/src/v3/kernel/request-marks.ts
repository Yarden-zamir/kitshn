// Writes the lines of a request: the ID of each Member stands in place of the name. `request-names.ts` fills the names in.
import { EVERYONE_MEMBER_ID, type Graph, KERNEL_SETS, type MemberId } from "@kitshn/core";
import { withMembers } from "./graph.ts";
import { publicName } from "./shown-members.ts";

/** Everybody knows these. */
const PLAIN = new Set<string>([EVERYONE_MEMBER_ID, ...Object.values(KERNEL_SETS).map(({ id }) => id)]);
/** While kitshn writes the lines, a mark is one plain word that nobody can guess. Stored, it has characters that no typed text keeps. */
let secret: string | undefined;
const word = () => (secret ??= `m${crypto.randomUUID().replaceAll("-", "")}x`);
/** The map for whoever writes lines. A name that the call itself gives (`change`, or another one than `today`) stays a name. */
export const marked = (
  graph: Graph,
  change?: { readonly memberId?: string | null | undefined; readonly name?: string | undefined },
  today = graph,
): Graph => {
  const known = change === undefined && today === graph ? plain.get(graph) : undefined;
  if (known) return known;
  const map = withMembers(graph, (member) =>
    member.id === change?.memberId ||
    member.name === change?.name ||
    PLAIN.has(member.id) ||
    (today.members.get(member.id)?.name ?? member.name) !== member.name
      ? member
      : { ...member, name: `${word()}${Buffer.from(member.id).toString("hex")}z` },
  );
  real.set(map, graph);
  if (change === undefined && today === graph) plain.set(graph, map);
  return map;
};
const real = new WeakMap<Graph, Graph>();
/** Many requests in one look mark the same map. */
const plain = new WeakMap<Graph, Graph>();
/** The same map with its names, to look somebody up by name. */
export const unmarked = (graph: Graph): Graph => real.get(graph) ?? graph;
export const isMark = (name: string) => name.startsWith(word());
/** A number in place of these names. */
export const counted = (text: string, names: readonly string[]) =>
  names.some(isMark) ? `\u0004${[...names].sort().join(" ")}\u0005${text}\u0004` : text;

/** What kitshn stores of a page. `people`: the names of today, for when one of them is not on the map any more, or not yet. */
export function stored<T>(page: T, ...maps: readonly Graph[]) {
  const people: Record<string, string> = {};
  const text = JSON.stringify(page).replace(new RegExp(`${word()}([0-9a-f]+)z`, "g"), (_, code: string) => {
    const id = Buffer.from(code, "hex").toString();
    people[id] = publicName(maps.find(({ members }) => members.has(id as MemberId)) ?? maps[0]!, id);
    return JSON.stringify(`\u0003${id}\u0003`).slice(1, -1);
  });
  return { page: JSON.parse(text) as T, people };
}
