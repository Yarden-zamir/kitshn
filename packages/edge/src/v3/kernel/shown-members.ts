// `state/addresses`: whoever manages all Members reads their email addresses. Everybody else reads only their own.
import {
  type UnnamedMember,
  ANY_LOGIN,
  EMAIL_FORM,
  domainOf,
  leavesOf,
  wholeMap,
  withoutAddress,
  type Graph,
  type MapFor,
  type Member,
  type MemberId,
  type RequestView,
} from "@kitshn/core";
import { withMembers } from "./graph.ts";
import { holdsTopRoom } from "./top-room.ts";

export const readsAddresses = (graph: Graph, viewer: MemberId, now: number) =>
  holdsTopRoom(graph, viewer, "member.set", now);

/**
 * How a text reads for whoever may not see the addresses in it. `dana` alone would read as somebody who is here.
 * `domain`: "somebody at example.com", for whoever can say no to it. Only while a request waits: later the map names the
 * guest, and with the domain that is the whole address. `typed`: what stands where an address belongs, whatever its form.
 */
export interface Hides {
  readonly domain?: boolean;
  readonly typed?: readonly string[];
}
const hide = (text: string, { domain = false, typed = [] }: Hides) =>
  typed
    .reduce((said, each) => said.replaceAll(each, () => somebody(domain, domainOf(each))), text)
    .replace(EMAIL_FORM, (_, _name, at: string) => somebody(domain, at));
const somebody = (domain: boolean, at: string) => (domain ? `somebody at ${at}` : "somebody");
/** The same for every text inside, such as a whole answer. */
export const withoutAddresses = <T>(value: T, hides: Hides = {}): T =>
  JSON.parse(JSON.stringify(value), (_, each: unknown) =>
    typeof each === "string" ? hide(each, hides) : each,
  ) as T;
/** What stands where an address belongs in this part of a call, and does not look like one, such as `kim@intranet`. */
export function plainAddresses(part: unknown): string[] {
  const found = new Set<string>();
  JSON.stringify(part, (key, value: unknown) => {
    if ((key === "externalId" || key === "email") && typeof value === "string" && value.includes("@"))
      if (value.replace(EMAIL_FORM, "") === value) found.add(value);
    return value;
  });
  return [...found];
}

const isPerson = (member: Member) => member.kind === "leaf" && member.verifier === "person";
/** `dana` for `dana@example.com`: a guest is named by their address until somebody gives them a name. */
const shownName = (member: Member) =>
  withoutAddress(member.name, member.kind === "identity" || isPerson(member));
/** The name where kitshn does not know who will read it, such as on a clipboard or in the page of a request. */
export const publicName = (graph: Graph, id: string) => {
  const member = wholeMap(graph).members.get(id as MemberId);
  return member ? shownName(member) : id;
};

/** A Member as the others see it. The login of a repository or a machine is no address. */
function withoutLogin(member: Member): Member {
  const name = shownName(member);
  if (isPerson(member)) return { ...member, name, externalId: "" } as Member;
  return name === member.name ? member : { ...member, name };
}

/** A line of History, for these readers. A line about a Member can hold their name, and that can be any address. */
export const shownText = (
  graph: Graph,
  text: string,
  readers: MemberId | readonly MemberId[],
  now: number,
) =>
  allRead(graph, leavesIn(graph, readers), now)
    ? text
    : /^(member|device|oauth)\./.test(text)
      ? text.replace(ANY_LOGIN, "somebody")
      : hide(text, {});
/** The logins behind these readers. A group stands for everybody in it. */
const leavesIn = (graph: Graph, readers: MemberId | readonly MemberId[]) =>
  new Set([readers].flat().flatMap((id) => [...leavesOf(graph, id)]));
const allRead = (graph: Graph, leaves: ReadonlySet<MemberId>, now: number) =>
  leaves.size > 0 && [...leaves].every((leaf) => readsAddresses(graph, leaf, now));

/**
 * A refusal, for its caller. Every one passes here (`runOp`), so none can hold an address, not even the one that the
 * caller typed: a right guess would read in another way than a wrong one. Who it is about says `publicName`.
 */
export const shownRefusal = (graph: Graph, caller: MemberId, text: string, now: number) =>
  readsAddresses(graph, caller, now) ? text : hide(text, {});

/**
 * The page of a request of several people, for this reader. While it waits, whoever is asked can also approve it, so
 * they read a typed address whole.
 * Once it is over, only its caller and whoever reads addresses do. It stays for 90 days, as it was written, and who may
 * read addresses can change meanwhile, so this happens when somebody reads it.
 */
export function shownRequest(graph: Graph, viewer: MemberId, now: number) {
  const all = readsAddresses(graph, viewer, now);
  return <V extends RequestView>({ typed = [], ...view }: V & Pick<Hides, "typed">): Omit<V, "typed"> => {
    if (all || view.caller === viewer || view.state === "pending" || view.state === "ready") return view;
    const { text, effects, decision, command, intent, why } = view;
    return { ...view, ...withoutAddresses({ text, effects, decision, command, intent, why }, { typed }) };
  };
}

/** These Members as `viewer` sees them. */
export const shownMembers = (
  graph: Graph,
  members: readonly UnnamedMember[],
  viewer: MemberId,
  now: number,
): Member[] => {
  const all = readsAddresses(graph, viewer, now);
  // Only their type says that they have no names. This is the place that decides what of them shows.
  return (members as readonly Member[]).map((member) =>
    all || member.id === viewer ? member : withoutLogin(member),
  );
};

/**
 * The map for lines that `readers` read. Only for names: what an approval is bound to and who a login belongs to come
 * from the graph itself. A group stands for everybody in it.
 */
export function shownGraph(graph: Graph, readers: MemberId | readonly MemberId[], now: number): MapFor {
  const leaves = leavesIn(graph, readers);
  if (allRead(graph, leaves, now)) return wholeMap(graph);
  const shown = (member: Member) =>
    leaves.size === 1 && leaves.has(member.id) ? member : withoutLogin(member);
  const names = new Map<string, number>();
  for (const member of wholeMap(graph).members.values()) {
    const { name } = shown(member);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  // Without their addresses, two people can read alike. Then the ID tells them apart, as in `distinctName`.
  return withMembers(graph, (member) => {
    const each = shown(member);
    return each.name !== member.name && names.get(each.name)! > 1
      ? { ...each, name: `${each.name} · ${member.id}` }
      : each;
  });
}
