// How an Active Site names a person. Pages show the name to other visitors, so it never holds an email address, and two
// people who would read alike get a number.
import { isActive } from "./audience.ts";
import { KERNEL_SETS } from "./auto-sets.ts";
import {
  EVERYONE_MEMBER_ID,
  cardTarget,
  effectiveWires,
  leavesOf,
  principalOf,
  wholeMap,
  type CardId,
  type Graph,
  type MemberId,
} from "./model.ts";

/**
 * What has the form of an email address. `left-pad@1.3.0`, `root@10.0.0.5`, `app@sha256:abc` and `git@github.com:a/b`
 * have not, so a command still says what somebody approved.
 */
export const EMAIL_FORM =
  /(?!')([^\s@<>()[\]{}",;:=/\\|`]{1,64})@((?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]*)(?![\p{L}\p{N}-]|\.\p{L}|:[^\s:]*\/)/gu;
/** kitshn also takes an address without a dot. */
export const ANY_LOGIN = /([^\s@<>()",;:]+)@[^\s@<>()",;:]+/g;

/** `dana` for `dana@example.com`: a guest is named by their address until somebody gives them a name. */
export const withoutAddress = (name: string, isPerson = false): string =>
  name.replace(isPerson ? ANY_LOGIN : EMAIL_FORM, "$1");

function publicName(graph: Graph, leafId: MemberId): string {
  // It takes the address off itself.
  const principal = wholeMap(graph).members.get(principalOf(graph, leafId).id)!;
  return withoutAddress(principal.name, principal.kind !== "leaf" || principal.verifier === "person");
}

const folded = (name: string) => name.trim().toLowerCase();
/** The people of each name that several have. Each graph is one state of the map in memory, so a visit reads nothing. */
const alike = new WeakMap<Graph, ReadonlyMap<string, readonly MemberId[]>>();
function namesakes(graph: Graph, name: string): readonly MemberId[] {
  let found = alike.get(graph);
  if (!found) {
    const all = new Map<string, Set<MemberId>>();
    for (const { id, kind } of graph.members.values()) {
      if (kind !== "leaf" || id === EVERYONE_MEMBER_ID) continue;
      const key = folded(publicName(graph, id));
      all.set(key, (all.get(key) ?? new Set()).add(principalOf(graph, id).id));
    }
    found = new Map([...all].flatMap(([key, ids]) => (ids.size > 1 ? [[key, [...ids]] as const] : [])));
    alike.set(graph, found);
  }
  return found.get(folded(name)) ?? [];
}

/** Whether the principal can open the card. On a Site for everybody or for anyone who signs in, everybody can. */
function openers(graph: Graph, cardId: CardId, now: number): (principal: MemberId) => boolean {
  const ids = new Set<MemberId>();
  for (const wire of effectiveWires(graph, cardTarget(cardId))) {
    if (!isActive(wire, now) || wire.ops !== null) continue;
    if (wire.who === EVERYONE_MEMBER_ID || wire.who === KERNEL_SETS.signedIn.id) return () => true;
    for (const leaf of leavesOf(graph, wire.who)) ids.add(principalOf(graph, leaf).id);
  }
  return (principal) => ids.has(principal);
}

/** FNV-1a. The ID of a guest comes from their address through a secret key, so the number tells nothing about either. */
function digest(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
  // The last characters of an ID barely reach the high bits without this.
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
  return (hash ^ (hash >>> 13)) >>> 0;
}
const numberOf = (id: string, digits: number) => {
  const least = 10 ** (digits - 1);
  return least + (digest(id) % (9 * least));
};

/**
 * The name of this login on this Site: in `me`, presence, hooks and on a machine. Two people who can open the Site and
 * would read alike both get a number of their ID, so it stays the same when they leave and come back.
 * `everyWire`: the map with each share, whatever it asks for. `graph` can hold fewer of them.
 */
export function siteName(
  graph: Graph,
  everyWire: () => Graph,
  leafId: MemberId,
  cardId: CardId,
  now: number,
): string {
  const name = publicName(graph, leafId);
  const same = namesakes(graph, name);
  if (same.length === 0) return name;
  const { id } = principalOf(graph, leafId);
  const opens = openers(everyWire(), cardId, now);
  const others = same.filter((each) => each !== id && opens(each));
  if (others.length === 0) return name;
  const group = [id, ...others];
  // As many digits as keep all of them apart, so everybody of one name has as many.
  const digits = [2, 4, 6, 8].find(
    (n) => new Set(group.map((each) => numberOf(each, n))).size === group.length,
  );
  return `${name} (${numberOf(id, digits ?? 8)})`;
}
