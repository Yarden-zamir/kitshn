// Who or what a sentence is about, before somebody presses: a few by name, more as a number. The names behind a number
// come as a line for Details, right after it.
import {
  type AskLine,
  type AskNames,
  type Graph,
  line,
  type MemberId,
  OTHERS,
  Said,
  withoutUnseen,
} from "@kitshn/core";

/** So many stand by name. */
export const FEW = 3;
export interface Crowd {
  readonly text: string;
  readonly many: boolean;
  /** Everybody, where the text only counts them. */
  readonly names: readonly string[];
}
const and = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
export const inOrder = (names: Iterable<string>) => [...new Set(names)].sort(byName);
/** `names`: one for each of them, also where two have the same. `count`: what so many of them are, such as "12 cards". */
export function crowd(names: Iterable<string>, count: (n: number) => string): Crowd {
  const seen = withoutUnseen([...names].sort(byName).map((name) => Said.of([name], [])));
  const all = seen.map(({ text }) => text);
  // A number would tell how many they are.
  if (seen.at(-1) === OTHERS) return { text: and(all), many: true, names: [] };
  return all.length > FEW
    ? { text: count(all.length), many: true, names: all }
    : { text: and(all), many: all.length !== 1, names: [] };
}
/** Places are what somebody decides about, so the first ones always stand by name. */
export function places(names: Iterable<string>): Crowd {
  const all = inOrder(names);
  return all.length > FEW
    ? { text: `${all.slice(0, FEW).join(", ")} and ${all.length - FEW} more`, many: true, names: all }
    : { text: and(all), many: all.length !== 1, names: [] };
}

/** A program signs in with a token, or as somebody whom a machine names. */
const kindOf = (graph: Graph, id: MemberId) => {
  const member = graph.members.get(id);
  if (member?.kind !== "leaf" || member.verifier === "person") return "person";
  return member.verifier === "place" && !member.externalId.includes("/") ? "machine" : "agent";
};
const KINDS = {
  person: ["person", "people"],
  agent: ["agent", "agents"],
  machine: ["machine", "machines"],
} as const;
/** "12 people and 30 agents" */
export function people(graph: Graph, ids: Iterable<MemberId>, name: (id: MemberId) => string): Crowd {
  const all = [...new Set(ids)];
  const kinds = all.map((id) => kindOf(graph, id));
  return crowd(all.map(name), () =>
    and(
      Object.entries(KINDS).flatMap(([kind, [one, many]]) => {
        const n = kinds.filter((each) => each === kind).length;
        return n === 0 ? [] : [`${n} ${n === 1 ? one : many}`];
      }),
    ),
  );
}

/** The sentence, and the names that it only counts. */
export function told(
  text: string,
  crowds: readonly Crowd[],
  as: (text: string) => AskLine = line.change,
): readonly AskLine[] {
  const names = crowds.filter((each) => each.names.length > 0).map((each) => each.names.join(", "));
  return [
    as(text.replace(/^people(?= whom)/, "People")),
    ...(names.length === 0 ? [] : [line.detail(`${text.replace(/\.$/, "")}: ${names.join(" · ")}`)]),
  ];
}

/** What a `targetKey` names, in a few words. Anything else stays as it is. */
export function targetText(names: Pick<AskNames, "card" | "room">, key: string): string {
  if (key.startsWith("card:")) return names.card(key.slice(5)).text;
  return key.startsWith("room:") ? "Room " + names.room(key.slice(5)).text : key;
}
