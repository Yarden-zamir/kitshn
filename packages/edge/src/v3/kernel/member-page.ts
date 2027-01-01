// What a change of people says to whoever approves it, and who gets more by it. `member.set`, `member.delete` and
// `device.invite` share it, for one approver as for several.
import {
  OTHERS,
  UNSEEN,
  withoutUnseen,
  type ById,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  rebuild,
  canUsePasskey,
  coversGrant,
  effectiveWires,
  isApprover,
  cardTarget,
  roomTarget,
  childrenAfter,
  childrenOf,
  isActive,
  leavesOf,
  line,
  Said,
  said,
  utcTime,
  type AskLine,
  type Grant,
  type Graph,
  type JsonObject,
  type LeafMember,
  type Member,
  type MemberId,
  type OpInput,
  type CardId,
  type RoomId,
  type Target,
  type Verifier,
  type Wire,
} from "@kitshn/core";
import { changeText } from "@kitshn/core/change-text";
import { CHANGES_MEMBERS, automaticMemberships } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { allSee, askNames } from "./ask-names.ts";
import { approvalsOf, permission, requirementsOf } from "./asks.ts";
import { FEW } from "./crowd.ts";
import { movedLogin, type RowPatch } from "./changes.ts";
import {
  memberText,
  cardTitle,
  findLeaf,
  nameOf,
  namedGraph,
  reviewGraph,
  serviceTokenIdOf,
} from "./graph.ts";
import { shownGraph } from "./shown-members.ts";
import { holdsTopRoom, READ_MAP } from "./top-room.ts";
import type { Reviewed } from "../plugins/contract.ts";

type Members = ById<MemberId, Member>;
export type MemberChange = OpInput<"member.set"> | OpInput<"member.delete">;
/** Stands for a Member that has no ID yet. */
const NEW = "(new)" as MemberId;
const SHOWN = FEW;
/** Who gets power has a name in the open. Above this many, the page says how many, and the details name each one. */
const NAMED = 10;

/**
 * A few by name, or how many they are. Who gets power, or loses it, has a name up to `most`, and then a number of the
 * others. What not everybody who reads this may see only counts (`shows`). `after` says more about one that shows.
 */
export function named(
  ids: Iterable<string>,
  name: (id: string) => Said,
  [one, many]: readonly [string, string],
  shows: (id: string) => boolean = () => true,
  after: (id: string) => Said = () => said``,
  most?: number,
): Said | null {
  const all = [...new Set(ids)];
  const names = withoutUnseen(all.map(name));
  if (names.at(-1) === OTHERS) return said`${names}`;
  if (most === undefined && all.length > SHOWN) return said`${all.length} ${many}`;
  const known = all.filter(shows);
  const shown = known.slice(0, most ?? SHOWN).map((id) => said`${name(id)}${after(id)}`);
  const more = all.length - shown.length;
  if (more === 0) return shown.length === 0 ? null : said`${shown}`;
  return shown.length === 0 ? said`${more} ${more === 1 ? one : many}` : said`${shown} and ${more} more`;
}

/** The names behind a number of `named`, for the details. */
export function behind(
  what: Said,
  ids: Iterable<string>,
  name: (id: string) => Said,
  shows: (id: string) => boolean = () => true,
): readonly AskLine[] {
  const all = [...new Set(ids)];
  if (all.length <= SHOWN || withoutUnseen(all.map(name)).at(-1) === OTHERS) return [];
  const known = all.filter(shows).map(name);
  const hidden = all.length - known.length;
  return known.length === 0
    ? []
    : [line.detail(said`${what}: ${[...known, ...(hidden > 0 ? [said`${hidden} more`] : [])]}`.text)];
}

/** The strongest share for each place. */
export function strongest(wires: Iterable<Wire>): ReadonlyMap<string, Wire> {
  const best = new Map<string, Wire>();
  for (const wire of wires) {
    const old = best.get(wire.targetId);
    if (!old || !atLeast(old.level, wire.level) || (old.level === wire.level && wire.ops === null))
      best.set(wire.targetId, wire);
  }
  return best;
}
export type Sees = (target: Target) => boolean;
/** What everybody who reads a page may know: which places, and the map with the names and addresses that they see. */
export interface Reads {
  readonly sees: Sees;
  /** Whether they all read the whole map. */
  readonly map: boolean;
  readonly shown: (graph: Graph) => Graph;
}
export function readsOf(
  sql: SqlStorage,
  graph: Graph,
  { op, readers, caller }: { op: string; readers: MemberId | readonly MemberId[]; caller: MemberId },
  now: number,
): Reads {
  // Of a group of approvers, only the ones who can give this approval read what it does. Whoever confirms it reads it too.
  const leaves = [readers]
    .flat()
    .flatMap((id) => [...leavesOf(graph, id)])
    .filter((leaf) => leaf === caller || holdsTopRoom(graph, leaf, op, now));
  // Whoever manages all Members sees them all, with their addresses.
  const manages = leaves.length > 0 && leaves.every((leaf) => holdsTopRoom(graph, leaf, "member.set", now));
  return {
    sees: allSee(graph, readers, now),
    map: leaves.length > 0 && leaves.every((leaf) => holdsTopRoom(graph, leaf, READ_MAP, now)),
    shown: (map) =>
      manages ? map : namedGraph(shownGraph(map, readers, now), askNames(sql, graph, readers, now, caller)),
  };
}
const targetOf = (graph: Graph, id: string): Target =>
  graph.rooms.has(id) ? roomTarget(id as RoomId) : cardTarget(id as CardId);
const placeName = (graph: Graph) => (id: string) => {
  const card = graph.cards.get(id);
  return said`${card ? cardTitle(card) : (graph.rooms.get(id)?.name ?? id)}`;
};
/** `Garden (control), Shop (view, in part) and 2 more` */
export const places = (graph: Graph, wires: Iterable<Wire>, sees: Sees): Said | null => {
  const best = strongest(wires);
  return named(
    best.keys(),
    placeName(graph),
    ["place", "places"],
    (id) => sees(targetOf(graph, id)),
    (id) => {
      const wire = best.get(id)!;
      const asks = approvalsOf(graph, wire).length > 0 ? said`, with approvals` : said``;
      return said` (${wire.level}${wire.ops === null ? said`` : said`, in part`}${asks})`;
    },
    SHOWN,
  );
};

/** The lines of a one-time review, for these readers. */
export const reviewedFor = (review: Reviewed | undefined, reads: () => Reads): readonly AskLine[] =>
  typeof review === "function" ? review(reads()) : (review ?? []);

/** The exact terms of each share, for the details. */
export const shareTerms = (graph: Graph, wires: Iterable<Wire>, sees: Sees): readonly AskLine[] =>
  [...wires]
    .filter((wire) => sees(targetOf(graph, wire.targetId)))
    .map((wire) =>
      line.detail(
        said`${placeName(graph)(wire.targetId)} through ${memberText(graph, wire.who)}: `.text +
          permission(graph, wire),
      ),
    );

/** This Member and every group or account that it is in, also through another group. */
function holdersOf(members: Members, id: MemberId): ReadonlySet<MemberId> {
  const found = new Set([id]);
  for (const each of found)
    for (const member of members.values()) if (childrenOf(member).includes(each)) found.add(member.id);
  return found;
}
/** The logins behind a Member. */
function loginsOf(members: Members, id: MemberId): readonly MemberId[] {
  const found = new Set([id]);
  for (const each of found) for (const child of childrenOf(members.get(each) ?? NOBODY)) found.add(child);
  return [...found].filter((each) => members.get(each)?.kind === "leaf");
}
const NOBODY = { kind: "set", id: NEW, name: "", memberIds: [] } as const satisfies Member;

/** Somebody who joins or leaves, and where. `acts`: they count as this account or person from then on. */
interface Move {
  readonly who: readonly MemberId[];
  readonly acts?: { readonly as: MemberId } & (
    | { readonly login?: undefined }
    /** Whoever signs in with this counts from then on, `instead` of the login from before. */
    | { readonly login: Said; readonly instead: Said }
  );
}
interface Plan {
  readonly graph: Graph;
  readonly before: Members;
  readonly after: Members;
  readonly joins: Move | null;
  readonly leaves: readonly MemberId[];
  readonly deletes: MemberId | null;
  readonly changed: MemberId;
  /** The guest who becomes a full Member. */
  readonly full: MemberId | null;
}

function planOf(sql: SqlStorage, ordinary: Graph, input: MemberChange): Plan {
  const graph = reviewGraph(ordinary);
  const before = graph.members;
  const id = input.memberId ?? NEW;
  const old = before.get(id);
  const after = new Map(before);
  if (!("kind" in input)) {
    after.delete(id);
    return { graph, before, after, joins: null, leaves: [id], deletes: id, changed: id, full: null };
  }
  const previous = old ? childrenOf(old) : [];
  const children = input.kind === "leaf" ? [] : childrenAfter(old, input);
  const added = children.filter((child) => !previous.includes(child));
  const leaves = previous.filter((child) => !children.includes(child));
  if (input.kind !== "leaf") {
    const name = input.name ?? old?.name ?? "";
    after.set(
      id,
      input.kind === "set"
        ? { kind: "set", id, name, memberIds: children }
        : { kind: "identity", id, name, leafIds: children },
    );
    const acts = input.kind === "identity" ? { acts: { as: id } } : {};
    return {
      graph,
      before,
      after,
      joins: added.length > 0 ? { who: added, ...acts } : null,
      leaves,
      deletes: null,
      changed: id,
      full: null,
    };
  }
  // Left out, the login stays (`member.set`).
  const externalId = input.externalId ?? (old?.kind === "leaf" ? old.externalId : "");
  const guest = old?.kind === "leaf" && old.guest === true;
  const stays = guest && input.guest !== false;
  after.set(id, {
    kind: "leaf",
    id,
    name: input.name,
    verifier: input.verifier,
    externalId,
    ...(stays ? { guest: true } : {}),
  });
  const auto = new Set(automaticMemberships(sql, input.verifier, externalId, stays));
  for (const group of before.values())
    if (group.kind === "set" && group.managedBy?.plugin === "kernel")
      after.set(group.id, {
        ...group,
        memberIds: [...group.memberIds.filter((child) => child !== id), ...(auto.has(group.id) ? [id] : [])],
      });
  const moved = old?.kind === "leaf" && (old.externalId !== externalId || old.verifier !== input.verifier);
  return {
    graph,
    before,
    after,
    joins:
      old && !moved && !(guest && !stays)
        ? null
        : {
            who: [id],
            ...(moved ? { acts: signsIn(id, old, { verifier: input.verifier, externalId }) } : {}),
          },
    leaves: [],
    deletes: null,
    changed: id,
    full: guest && !stays ? id : null,
  };
}

type Login = { readonly verifier: Verifier; readonly externalId: string };
/** Another login for the same Member. */
const signsIn = (as: MemberId, old: Login, next: Login) => ({
  as,
  login: loginText(next),
  instead: old.externalId === "" ? said`` : said`, and ${loginText(old)} no longer does`,
});
/** How somebody signs in, and what the login is where it is no person. */
const loginText = ({
  verifier,
  externalId,
}: {
  readonly verifier: Verifier;
  readonly externalId: string;
}): Said => {
  const kind = kindOf(verifier);
  return kind === null ? said`${externalId}` : said`${externalId} (${kind})`;
};

/** These Members in place of the ones with their IDs. */
export const withMembers = (members: Members, changed: readonly Member[]): Members =>
  new Map([...members, ...changed.map((member) => [member.id, member] as const)]);

/** `*` is every operation, so the page says the same of it. */
const controlsAll = (wire: Wire) => isRoot(wire) && (wire.ops === null || wire.ops.includes("*"));
const wiresOf = (graph: Graph, ids: ReadonlySet<MemberId>, now: number) =>
  [...graph.wires.values()].filter((wire) => isActive(wire, now) && ids.has(wire.who));
/** The shares for whose requests these Members give an approval. */
const dutiesOf = (graph: Graph, ids: ReadonlySet<MemberId>, now: number) =>
  [...graph.wires.values()].filter(
    (wire) => isActive(wire, now) && approvalsOf(graph, wire).some(({ memberId }) => ids.has(memberId)),
  );
const free = (graph: Graph, wire: Wire) => approvalsOf(graph, wire).length === 0;

/** What this Member gets that it did not have. Whoever moves to another address brings all of it to somebody new. */
function newFor(plan: Pick<Plan, "graph" | "before" | "after">, who: MemberId, all: boolean, now: number) {
  const had = all || !plan.before.has(who) ? new Set<MemberId>() : holdersOf(plan.before, who);
  const has = holdersOf(plan.after, who);
  const isNew = (wire: Wire) => !had.has(wire.who);
  return {
    wires: wiresOf(plan.graph, has, now).filter(isNew),
    duties: dutiesOf(plan.graph, has, now).filter(
      // Whoever gives one approval of a share already can get another one of it.
      (wire) => approvalsOf(plan.graph, wire).some(({ memberId }) => has.has(memberId) && !had.has(memberId)),
    ),
  };
}

/**
 * Who can approve requests through this share for `approval`, with the people as they are `then` (`aloneMap`): they are in
 * it, may do it for somebody who asks, and hold themselves what the share gives. `some`: whoever holds only a part of it.
 */
function approversOf(
  then: Graph,
  wire: Wire,
  { memberId, self }: ReturnType<typeof approvalsOf>[number],
  now: number,
): { readonly all: readonly MemberId[]; readonly some: boolean } {
  const askers = loginsOf(then.members, wire.who);
  const may = loginsOf(then.members, memberId).filter((leaf) =>
    askers.some((asker) => isApprover(then, leaf, memberId, asker, self)),
  );
  const verifies = (leaf: MemberId) => {
    const member = then.members.get(leaf);
    return member?.kind === "leaf" && canUsePasskey(member.verifier);
  };
  const held = effectiveWires(then, targetOf(then, wire.targetId)).filter((each) => isActive(each, now));
  return {
    all: may.filter((leaf) =>
      coversGrant(
        then,
        leaf,
        { ...wire, endsAt: now },
        now,
        ({ needsPasskey }) => !needsPasskey || verifies(leaf),
      ),
    ),
    some: may.some((leaf) =>
      held.some((each) => leavesOf(then, each.who).has(leaf) && (!each.needsPasskey || verifies(leaf))),
    ),
  };
}
/** The map with these people, and only with the shares that let somebody act alone. */
const aloneMap = (graph: Graph, members: Members): Graph =>
  rebuild(graph, {
    // Whoever is deleted can still stand in a group here.
    members: [...members.values()].map((member) =>
      member.kind === "set"
        ? { ...member, memberIds: member.memberIds.filter((id) => members.has(id)) }
        : member.kind === "identity"
          ? { ...member, leafIds: member.leafIds.filter((id) => members.has(id)) }
          : member,
    ),
    wires: [...graph.wires.values()].filter(
      (wire) =>
        members.has(wire.who) &&
        (requirementsOf(graph, wire)?.every(({ kind }) => kind === "verification") ?? wire.asks === null),
    ),
  });

/**
 * Who of them can no longer approve something, and whether somebody else still can. Fewer people then watch those shares,
 * so it never folds.
 */
function stopLines(
  { graph, before, after }: Pick<Plan, "graph" | "before" | "after">,
  who: readonly MemberId[],
  sees: Sees,
  now: number,
): readonly AskLine[] {
  const name = nameIn(graph, before);
  const lost = who.flatMap((id) => {
    const had = holdersOf(before, id);
    // Whoever is deleted can still stand in a group here.
    const has = after.has(id) ? holdersOf(after, id) : new Set<MemberId>();
    const own = personOf({ before }, id);
    // An agent or a device never approves for its own person.
    const member = before.get(id);
    const alone = member?.kind === "leaf" && member.verifier !== "person";
    return dutiesOf(graph, had, now).flatMap((wire) => {
      const theirs = approvalsOf(graph, wire).filter(({ memberId }) => had.has(memberId));
      const ends = theirs.filter(({ memberId }) => !has.has(memberId));
      // Nobody loses what they could never give.
      const could =
        (!alone && ends.some(({ self }) => self)) ||
        loginsOf(before, wire.who).some((login) => !own.includes(login));
      // Whoever still gives another approval of the share goes on, but the group has one person less.
      return ends.length > 0 && could ? [{ id, wire, ends, whole: ends.length === theirs.length }] : [];
    });
  });
  if (lost.length === 0) return [];
  const stopped = lost.filter(({ whole }) => whole);
  const wiresIn = (some: typeof lost) => new Set(some.map(({ wire }) => wire));
  const groups = [...new Set(lost.flatMap(({ ends }) => ends.map(({ memberId }) => memberId)))];
  const of = (id: MemberId) => lost.filter(({ ends }) => ends.some(({ memberId }) => memberId === id));
  const then = aloneMap(graph, after);
  return [
    ...(stopped.length === 0
      ? []
      : [
          line.power(
            said`${named(
              stopped.map(({ id }) => id),
              name,
              ["person", "people"],
              undefined,
              undefined,
              NAMED,
            )!} can no longer approve requests for: ${placesOf(graph, [...wiresIn(stopped)], sees)!}`.text,
          ),
        ]),
    ...groups.flatMap((id) => {
      const parts = of(id).filter(({ whole }) => !whole);
      const less = parts.map((each) => each.id);
      const wires = [...wiresIn(of(id))];
      const each = wires.map((wire) =>
        approversOf(
          then,
          wire,
          approvalsOf(graph, wire).find(({ memberId }) => memberId === id)!,
          now,
        ),
      );
      const rest = each[0]!.all.filter((login) => each.every(({ all }) => all.includes(login)));
      return [
        ...(less.length === 0
          ? []
          : [
              line.power(
                said`${name(id)} has ${sizeOf(less, name)} less to approve requests for: ${placesOf(graph, [...wiresIn(parts)], sees)!}`
                  .text,
              ),
            ]),
        line.power(
          (rest.length > 0
            ? said`In ${name(id)}, these can still approve them: ${named(rest, name, ["person", "people"], undefined, undefined, NAMED)!}`
            : each.some(({ some }) => some)
              ? said`Nobody else in ${name(id)} can approve all of them.`
              : said`Nobody else in ${name(id)} can approve them.`
          ).text,
        ),
      ];
    }),
    ...[...wiresIn(stopped)]
      .filter((wire) => sees(targetOf(graph, wire.targetId)))
      .map((wire) =>
        line.detail(
          said`No longer approves for ${placeName(graph)(wire.targetId)}: requests of ${memberText(graph, wire.who)}`
            .text,
        ),
      ),
  ];
}

/**
 * The people who get more by it. They do not approve it themselves. Somebody who controls everything alone gets nothing
 * more, and neither does somebody whose place is no stronger than before.
 */
export function memberGains(sql: SqlStorage, ordinary: Graph, input: MemberChange, now: number): MemberId[] {
  const plan = planOf(sql, ordinary, input);
  return [...(plan.joins === null ? [] : gainersOf(plan, plan.joins.who, now)), ...partGainers(plan, now)];
}
const partGainers = (plan: Plan, now: number) =>
  [
    ...partsOf(plan, now).map(({ approver }) => approver),
    ...pairsOf(plan, now).flatMap(({ one, other }) => [one, other]),
  ].filter((login) => !ownsAll(plan, login, now));
/** The other logins of this person count too, and one login alone where there is no account. */
const accountOf = (members: Members, login: MemberId) =>
  [...members.values()].find((each) => each.kind === "identity" && each.leafIds.includes(login));
const personOf = ({ before }: Pick<Plan, "before">, login: MemberId) =>
  loginsOf(before, accountOf(before, login)?.id ?? login);
const heldBy = (plan: Pick<Plan, "graph" | "before">, login: MemberId, now: number) =>
  personOf(plan, login)
    .flatMap((id) => wiresOf(plan.graph, holdersOf(plan.before, id), now))
    .filter((wire) => free(plan.graph, wire) && wire.ops === null);
const isRoot = (wire: Wire) => wire.targetId === KITSHN_ROOM_ID && wire.level === "control";
const ownsAll = (plan: Pick<Plan, "graph" | "before">, login: MemberId, now: number) =>
  heldBy(plan, login, now).some((wire) => isRoot(wire) && wire.endsAt === null);
export function gainersOf(
  plan: Pick<Plan, "graph" | "before" | "after">,
  joins: readonly MemberId[],
  now: number,
): MemberId[] {
  return [...new Set(joins.flatMap((id) => loginsOf(plan.after, id)))].filter((login) => {
    if (!plan.before.has(login) || ownsAll(plan, login, now)) return false;
    const held = heldBy(plan, login, now);
    const { wires, duties } = newFor(plan, login, false, now);
    const covered = (wire: Wire) =>
      held.some(
        (own) =>
          (isRoot(own) ||
            (own.targetId === wire.targetId &&
              atLeast(own.level, wire.level) &&
              (!own.needsPasskey || wire.needsPasskey))) &&
          // For an hour is less than for good.
          (own.endsAt === null || (wire.endsAt !== null && wire.endsAt <= own.endsAt)),
      );
    return duties.length > 0 || wires.some((wire) => !covered(wire));
  });
}

/**
 * The logins that count as two people from then on, where one of them then approves what the other one asks. One person
 * never could.
 */
function partsOf({ graph, before, after, leaves, deletes, changed }: Plan, now: number) {
  const account = before.get(changed);
  if (account?.kind !== "identity") return [];
  const apart = deletes === account.id ? account.leafIds : leaves;
  return account.leafIds.flatMap((approver) => {
    // Whoever leaves the account loses what they had through it.
    const mine = holdersOf(after, approver);
    return account.leafIds.flatMap((asker) => {
      if (asker === approver || !(apart.includes(asker) || apart.includes(approver))) return [];
      const duties = wiresOf(graph, holdersOf(after, asker), now).filter((wire) =>
        approvalsOf(graph, wire).some(({ memberId }) => mine.has(memberId)),
      );
      return duties.length === 0 ? [] : [{ approver, asker, duties }];
    });
  });
}

/** The pairs of logins that then count as two people, who together give two approvals of one share. */
function pairsOf({ graph, before, after, leaves, deletes, changed }: Plan, now: number) {
  const account = before.get(changed);
  if (account?.kind !== "identity") return [];
  const apart = deletes === account.id ? account.leafIds : leaves;
  return account.leafIds.flatMap((one, at) =>
    account.leafIds.slice(at + 1).flatMap((other) => {
      if (!apart.includes(one) && !apart.includes(other)) return [];
      const [mine, theirs] = [holdersOf(after, one), holdersOf(after, other)];
      const duties = [...graph.wires.values()].filter((wire) => {
        const approvers = approvalsOf(graph, wire).map(({ memberId }) => memberId);
        return (
          isActive(wire, now) &&
          approvers.some((a, i) => mine.has(a) && approvers.some((b, j) => i !== j && theirs.has(b)))
        );
      });
      return duties.length === 0 ? [] : [{ one, other, duties }];
    }),
  );
}

/** Two of one name, or a name that reads like another person, says nothing about who it is. */
function isUnclear(graph: Graph, id: string, name: string): boolean {
  // An account has the name of its person, and so does a login in it.
  const person = (each: string) => graph.identityOf.get(each) ?? each;
  return (
    name === "you" ||
    name.includes("@") ||
    [...graph.members.keys()].some((each) => person(each) !== person(id) && nameOf(graph, each) === name)
  );
}
/**
 * The name of a Member, also of one that is not there yet. Whoever approves this manages all Members and sees them. A
 * name that is not clear alone has the address of a person with it, or how a new one signs in, or an ID.
 */
export const nameIn =
  (graph: Graph, members: Members) =>
  (id: string): Said => {
    const member = members.get(id);
    const known = graph.members.has(id);
    if (memberText(graph, id) === UNSEEN) return UNSEEN;
    const name = known ? nameOf(graph, id) : (member?.name ?? "");
    // A device that is not there yet has nothing else.
    if (!(known || id === NEW) || !isUnclear(graph, id, name)) return said`${name}`;
    if (member?.kind === "leaf" && member.externalId !== "" && (!known || member.verifier === "person"))
      return said`${name} (${member.externalId})`;
    return known ? said`${name} (${id})` : member?.kind === "leaf" ? said`${name}` : said`a new ${name}`;
  };

const KINDS: Partial<Record<Verifier, string>> = {
  token: "an agent or a device",
  repo: "a repository",
  place: "a machine",
  oauth: "a connected app",
};
/** What a login is, for one that is no person. */
const kindOf = (verifier: Verifier): Said | null => {
  const kind = KINDS[verifier];
  return kind === undefined ? null : oneOf(kind);
};
/** Words of kitshn, which `said` would mark as a value. */
const oneOf = (words: string): Said => Said.of([words], []);
/** Who somebody is, for a page that gives them power: the address of a person, and what any other login is. */
const whoIs =
  (graph: Graph, members: Members) =>
  (id: string): Said => {
    const member = members.get(id);
    const name = nameIn(graph, members)(id);
    if (member?.kind !== "leaf" || !graph.members.has(member.id) || member.verifier === "everyone")
      return name;
    const kind = kindOf(member.verifier);
    if (kind !== null) return said`${name} (${kind})`;
    return member.externalId === "" ? name : said`${member.name} (${member.externalId})`;
  };

/** Everybody by name after these words, or how many they are. Then the details name each one (`eachOf`). */
const allOf = (ids: readonly MemberId[], name: (id: string) => Said, words: Said): string =>
  ids.length > NAMED
    ? said`${words}. The details name each one.`.text
    : said`${words}: ${ids.map(name)}`.text;
const eachOf = (ids: readonly MemberId[], most: number, name: (id: string) => Said): readonly AskLine[] =>
  ids.length > most ? ids.map((id) => line.detail(said`Joins: ${name(id)}`.text)) : [];
/** "3 people", where everybody who reads it may know who they are. */
const sizeOf = (ids: Iterable<string>, name: (id: string) => Said): Said => {
  const names = withoutUnseen([...new Set(ids)].map(name));
  return names.at(-1) === OTHERS ? OTHERS : many(names.length, "person", "people");
};
/** `Crew (3 people)`, so that nobody takes a group for one of them. */
const sized =
  (graph: Graph, members: Members) =>
  (id: string): Said => {
    const name = nameIn(graph, members)(id);
    if (members.get(id)?.kind !== "set") return name;
    return said`${name} (${sizeOf(loginsOf(members, id as MemberId), nameIn(graph, members))})`;
  };
/** Who gets the power, for each group that gets it too. Nobody approves it for somebody whom the page only counts. */
function insideOf({ graph, after }: Pick<Plan, "graph" | "after">, ids: readonly MemberId[]) {
  const who = whoIs(graph, after);
  return ids.flatMap((id) => {
    if (after.get(id)?.kind === "leaf") return [];
    const inside = loginsOf(after, id);
    return [
      line.power(
        inside.length === 0
          ? said`Nobody is in ${who(id)} now. Whoever joins it later gets the same.`.text
          : allOf(
              inside,
              who,
              inside.length > NAMED
                ? said`In ${who(id)} now are ${sizeOf(inside, who)}`
                : said`In ${who(id)} now`,
            ),
      ),
      ...eachOf(inside, NAMED, who),
    ];
  });
}

/** The rows of somebody who joins: the ones that always show first, then what they get. */
export function joinRows(
  plan: Pick<Plan, "graph" | "before" | "after">,
  joins: Move,
  caller: MemberId,
  sees: Sees,
  now: number,
  /** Lines about the same people, after the ones that say what they can do. */
  more: () => readonly AskLine[] = () => [],
): readonly AskLine[] {
  const { who, acts } = joins;
  const news = who.map((id) => newFor(plan, id, acts?.login !== undefined, now));
  const wires = [...new Set(news.flatMap((each) => each.wires))];
  const duties = [...new Set(news.flatMap((each) => each.duties))];
  const whole = wires.filter(controlsAll);
  const gets = places(
    plan.graph,
    wires.filter((wire) => !controlsAll(wire)),
    sees,
  );
  const waits = placesOf(plan.graph, duties, sees);
  const name = nameIn(plan.graph, plan.after);
  const full = whoIs(plan.graph, plan.after);
  const [one] = who;
  const single = who.length === 1;
  /** Whether an approval of theirs counts for what the caller asks. The caller may know them well. */
  const answersCaller = duties.some((wire) => loginsOf(plan.before, wire.who).includes(caller));
  // Whoever did not sign in gets it too.
  const open = who.some((id) => loginsOf(plan.after, id).includes(EVERYONE_MEMBER_ID));
  const as = acts && name(acts.as);
  const can = [
    ...(whole.length === 0
      ? []
      : [
          whole.some((wire) => free(plan.graph, wire))
            ? said`can then do everything here.`
            : said`can then ask to do everything here.`,
        ]),
    ...(acts === undefined || acts.login !== undefined
      ? []
      : [single ? said`then acts as ${as!}.` : said`then act as ${as!}.`]),
    ...(waits === null
      ? []
      : [
          said`can then approve requests${answersCaller ? said`, also those of ${nameIn(plan.graph, plan.before)(caller)},` : said``} for: ${waits}`,
        ]),
  ];
  const power = can.length > 0 || acts !== undefined;
  const list = named(who, power ? name : sized(plan.graph, plan.after), ["person", "people"])!;
  // One person has a name in each line, and the address in the first one.
  const says = (text: Said, at: number) =>
    line.power(
      said`${single ? (at === 0 && !acts?.login ? full : name)(one!) : oneOf(`These ${who.length}`)} ${text}`
        .text,
    );
  return [
    ...(acts?.login === undefined
      ? []
      : [line.power(said`Whoever signs in as ${acts.login} then acts as ${as!}${acts.instead}.`.text)]),
    ...can.map(says),
    // One line for each of them, or the details name them.
    ...(!power || single
      ? []
      : who.length > NAMED
        ? [line.power("The details name each one.")]
        : who.map((id) => line.power(full(id).text))),
    ...(power ? insideOf(plan, who) : []),
    ...(power ? more() : []),
    // The lines above say the rest.
    ...(gets !== null
      ? [line[open ? "open" : "change"](said`${list} ${single ? "gets" : "get"}: ${gets}`.text)]
      : power
        ? []
        : [line.change(said`${list} ${single ? "gets" : "get"} nothing yet.`.text)]),
    ...eachOf(who, power ? NAMED : SHOWN, full),
    // The people of a group that gets no power stand in the details.
    ...(power
      ? []
      : who.flatMap((id) =>
          plan.after.get(id)?.kind === "leaf"
            ? []
            : loginsOf(plan.after, id).map((each) => line.detail(said`In ${name(id)}: ${full(each)}`.text)),
        )),
    ...shareTerms(plan.graph, wires, sees),
    ...dutyLines(plan.graph, duties, sees),
  ];
}
/** All the places of these duties, by name. */
const placesOf = (graph: Graph, duties: readonly Wire[], sees: Sees) =>
  named(
    duties.map(({ targetId }) => targetId),
    placeName(graph),
    ["place", "places"],
    (id) => sees(targetOf(graph, id)),
    undefined,
    NAMED,
  );
const dutyLines = (graph: Graph, duties: readonly Wire[], sees: Sees): readonly AskLine[] =>
  duties
    .filter((wire) => sees(targetOf(graph, wire.targetId)))
    .map((wire) =>
      line.detail(
        said`Approves for ${placeName(graph)(wire.targetId)}: requests of ${memberText(graph, wire.who)}`
          .text,
      ),
    );

/**
 * Who of them came here, or signs in with something else, because the caller or another login of the same person asked
 * for it. The caller may have the login itself, so whoever approves should know. History tells it, for as long as it
 * keeps changes. What an Undo brought back came from somebody else before.
 */
function broughtLines(
  sql: SqlStorage,
  { graph, before }: Plan,
  who: readonly MemberId[],
  caller: MemberId,
): readonly AskLine[] {
  const logins = [...new Set(who.flatMap((id) => loginsOf(before, id)))];
  const askers = personOf({ before }, caller);
  const rows = sql
    .exec<{ asker: MemberId; id: MemberId; was: string | null }>(
      `SELECT c.member AS asker, row.value->>'$.id' AS id, row.value->>'$.before.member.externalId' AS was
       FROM changes c, json_each(c.patch) row
       WHERE c.member IN (SELECT value FROM json_each(?)) AND ${CHANGES_MEMBERS} AND c.undoes IS NULL AND row.value->>'$.table'='members'
         AND row.value->>'$.id' IN (SELECT value FROM json_each(?)) ORDER BY c.id`,
      JSON.stringify(askers),
      JSON.stringify(logins),
    )
    .toArray();
  const name = nameIn(graph, before);
  const says = (asker: MemberId, came: boolean) => {
    const ids = rows.filter((row) => {
      const member = before.get(row.id);
      const moved = member?.kind === "leaf" && row.was !== member.externalId;
      return row.asker === asker && (came ? row.was === null : row.was !== null && moved);
    });
    if (ids.length === 0) return [];
    const list = said`${[...new Set(ids.map(({ id }) => id))].map(name)}`;
    return [
      line.power(
        (came
          ? said`${list} came here on a request of ${name(asker)}.`
          : said`The sign-in of ${list} changed on a request of ${name(asker)}.`
        ).text,
      ),
    ];
  };
  return askers.flatMap((asker) => [...says(asker, true), ...says(asker, false)]);
}

/** Whom the change names, so that the request ends when one of them is another one, and which shares it gives. */
export function memberReview(sql: SqlStorage, graph: Graph, input: MemberChange, now: number) {
  const plan = planOf(sql, graph, input);
  const children = [plan.before, plan.after].flatMap((members) =>
    childrenOf(members.get(input.memberId ?? NEW) ?? NOBODY),
  );
  const { joins } = plan;
  const auto =
    "kind" in input && input.kind === "leaf"
      ? [...holdersOf(plan.after, input.memberId ?? NEW)].filter((id) => id !== NEW)
      : [];
  return {
    subjects: [...new Set([...(input.memberId ? [input.memberId] : []), ...children, ...auto])],
    gained:
      joins === null
        ? []
        : joins.who.flatMap((id) => newFor(plan, id, joins.acts?.login !== undefined, now).wires),
  };
}

/** The Access token that the call gives to a login, or null when it is the one from before. */
function newToken(sql: SqlStorage, input: MemberChange): string | null {
  if (!("kind" in input) || input.kind !== "leaf" || input.serviceTokenId === undefined) return null;
  const stored = input.memberId === null ? null : store.getMember(sql, input.memberId);
  return stored !== null && serviceTokenIdOf(stored.body) === input.serviceTokenId
    ? null
    : input.serviceTokenId;
}
function leafHeadline(sql: SqlStorage, plan: Plan, input: Extract<MemberChange, { kind: "leaf" }>): string {
  const id = plan.changed;
  const who = nameIn(plan.graph, plan.before)(id);
  if (plan.joins !== null) return said`Change the sign-in of ${who}`.text;
  const token = newToken(sql, input) !== null;
  if (plan.before.get(id)?.name === input.name)
    return (token ? said`Change the Access token of ${who}` : said`Save ${who} as it is`).text;
  return said`Rename ${who} to ${input.name}${token ? said`, with another Access token` : said``}`.text;
}

/** The title of the request: all that the caller chose. */
export function memberHeadline(sql: SqlStorage, graph: Graph, input: MemberChange): string {
  const plan = planOf(sql, graph, input);
  const name = nameIn(plan.graph, plan.before);
  // The lines name each one. A title with some of them would hide the others.
  const list = (ids: readonly MemberId[]) =>
    ids.length > 2 ? oneOf(`${ids.length} people`) : (named(ids, name, ["person", "people"]) ?? said`nobody`);
  if (!("kind" in input)) return said`Delete ${name(input.memberId)}`.text;
  if (input.memberId === null) {
    if (input.kind === "leaf") return said`Add ${nameIn(plan.graph, plan.after)(NEW)}`.text;
    const who = plan.joins === null ? said`` : said` with ${list(plan.joins.who)}`;
    return said`Create the ${input.kind === "set" ? "group" : "account"} ${input.name ?? ""}${who}`.text;
  }
  if (plan.full !== null) return said`Make ${name(plan.full)} a full Member`.text;
  if (input.kind === "leaf") return leafHeadline(sql, plan, input);

  const what = name(input.memberId);
  if (plan.joins && plan.leaves.length > 0) return said`Change who is in ${what}`.text;
  if (plan.joins) return said`Add ${list(plan.joins.who)} to ${what}`.text;
  if (plan.leaves.length > 0) return said`Take ${list(plan.leaves)} out of ${what}`.text;
  // The same group again is no change, and the call then only says so.
  return input.name === undefined || plan.before.get(input.memberId)?.name === input.name
    ? said`Save ${what} as it is`.text
    : said`Rename ${what} to ${input.name}`.text;
}

function apartLines(plan: Plan, sees: Sees, now: number): readonly AskLine[] {
  const name = nameIn(plan.graph, plan.before);
  const full = whoIs(plan.graph, plan.before);
  const pairs = pairsOf(plan, now).flatMap(({ one, other, duties }) => [
    line.power(
      said`${full(one)} and ${full(other)} then count as two people, and can give two approvals for: ${placesOf(plan.graph, duties, sees)!}`
        .text,
    ),
    ...dutyLines(plan.graph, duties, sees),
  ]);
  const parts = partsOf(plan, now).flatMap(({ approver, asker, duties }) => [
    line.power(
      said`${full(approver)} then counts as somebody else than ${name(asker)}, and can approve requests of ${name(asker)} for: ${placesOf(plan.graph, duties, sees)!}`
        .text,
    ),
    ...dutyLines(plan.graph, duties, sees),
  ]);
  return [...parts, ...pairs];
}

/** What an Undo does to people, read from the map before and after it. */
const undone = (map: Graph, finished: Graph) => {
  const graph = reviewGraph(finished);
  return { graph, before: reviewGraph(map).members, after: graph.members };
};
type Undone = ReturnType<typeof undone>;
/** The accounts that lose a login which stays, each as a change of its own. */
const splitsOf = ({ graph, before, after }: Undone): readonly Plan[] =>
  [...before.values()].flatMap((account) => {
    if (account.kind !== "identity") return [];
    const now = after.get(account.id);
    const leaves = account.leafIds.filter((id) => after.has(id) && !(now && childrenOf(now).includes(id)));
    const deletes = now ? null : account.id;
    return leaves.length === 0
      ? []
      : [{ graph, before, after, joins: null, leaves, deletes, changed: account.id, full: null }];
  });
/** How a login comes to count as somebody by the Undo, or undefined. */
function actsAgain({ before, after }: Undone, login: LeafMember): Move["acts"] {
  const was = before.get(login.id);
  if (was?.kind === "leaf" && (was.externalId !== login.externalId || was.verifier !== login.verifier))
    return signsIn(login.id, was, login);
  const account = accountOf(after, login.id);
  return account === undefined || accountOf(before, login.id)?.id === account.id
    ? undefined
    : { as: account.id };
}
const loginsIn = (members: Members) =>
  [...members.values()].filter(
    (each): each is LeafMember => each.kind === "leaf" && each.id !== EVERYONE_MEMBER_ID,
  );
/** The people who get more by an Undo. As for the change itself, they do not approve it. */
export function undoGains(map: Graph, finished: Graph, now: number): MemberId[] {
  const plan = undone(map, finished);
  return [
    ...gainersOf(
      plan,
      loginsIn(plan.after).map(({ id }) => id),
      now,
    ),
    ...splitsOf(plan).flatMap((split) => partGainers(split, now)),
  ];
}
/** The people of kitshn itself keep their groups, and a guest comes and goes with a share, which says so itself. */
const isOwn = (member: Member) =>
  !(member.kind === "set" && member.managedBy !== undefined) && !(member.kind === "leaf" && member.guest);
interface Difference {
  readonly member: Member;
  /** Missing: this Member is new. */
  readonly was: Member | undefined;
  readonly joins: readonly MemberId[];
  readonly leaves: readonly MemberId[];
}
/** What is different about people between two maps. */
const differences = (before: Members, after: Members): readonly Difference[] =>
  [...after.values()].filter(isOwn).flatMap((member) => {
    const was = before.get(member.id);
    const inside = childrenOf(member);
    const previous = was ? childrenOf(was) : [];
    const joins = inside.filter((id) => !previous.includes(id));
    const leaves = previous.filter((id) => !inside.includes(id) && after.has(id));
    const same =
      was?.name === member.name &&
      joins.length + leaves.length === 0 &&
      !(member.kind === "leaf" && was.kind === "leaf" && loginText(member).text !== loginText(was).text);
    return same ? [] : [{ member, was, joins, leaves }];
  });
const gone = (before: Members, after: Members) =>
  [...before.values()].filter((member) => isOwn(member) && !after.has(member.id));

/** What the page of an Undo says about people, and who controls everything by it. */
export function undoLines(
  map: Graph,
  finished: Graph,
  caller: MemberId,
  { sees, shown }: Reads,
  now: number,
): readonly AskLine[] {
  const plan = undone(shown(map), shown(finished));
  const { graph, before, after } = plan;
  const name = nameIn(graph, after);
  const lines: AskLine[] = [];
  for (const login of loginsIn(after)) {
    const acts = actsAgain(plan, login);
    const joins: Move = { who: [login.id], ...(acts ? { acts } : {}) };
    const { duties } = newFor(plan, login.id, acts?.login !== undefined, now);
    lines.push(
      ...joinRows(plan, joins, caller, sees, now).filter(({ kind }) => kind === "power"),
      ...dutyLines(graph, duties, sees),
    );
  }
  for (const split of splitsOf(plan)) lines.push(...apartLines(split, sees, now));
  lines.push(
    ...stopLines(
      plan,
      loginsIn(before).map(({ id }) => id),
      sees,
      now,
    ),
  );
  const add = (text: Said) => lines.push(line.change(text.text));
  for (const { id } of gone(before, after)) add(said`Delete ${nameIn(reviewGraph(map), before)(id)}`);
  for (const { member, was, joins, leaves } of differences(before, after)) {
    if (was === undefined) add(said`Bring back ${name(member.id)}`);
    else if (was.name !== member.name) add(said`Rename ${was.name} to ${member.name}`);
    for (const [ids, says] of [
      [joins, said`Add to ${name(member.id)}`],
      [leaves, said`Take out of ${name(member.id)}`],
    ] as const) {
      if (ids.length === 0) continue;
      add(said`${says}: ${ids.length > SHOWN ? sizeOf(ids, name) : allBy(ids, name)}`);
      lines.push(...behind(says, ids, name));
    }
  }
  return lines;
}
/** Whether the red part of an Undo says this already: somebody who controls everything by it. */
export function saysInRed(map: Graph, finished: Graph, now: number): (grant: Grant) => boolean {
  const plan = undone(map, finished);
  const whole = new Set(
    loginsIn(plan.after).flatMap(({ id }) =>
      newFor(plan, id, false, now)
        .wires.filter(controlsAll)
        .map((wire) => `${id} ${wire.id}`),
    ),
  );
  return ({ leafId, source }) => whole.has(`${leafId} ${source.wireId}`);
}

/** `Ann, Ben and Cleo` */
const allBy = (ids: readonly MemberId[], name: (id: string) => Said): Said => {
  const names = withoutUnseen(ids.map(name));
  return names.length < 2 ? said`${names}` : said`${names.slice(0, -1)} and ${names.at(-1)!}`;
};

export const TIMES = { full: utcTime, clock: utcTime };
/** What a change did, for the title of its Undo: in the words for people, or else in the ones of History. */
export function changeWords(map: Graph, finished: Graph, summary: string): Said {
  // Before the Undo is after the change.
  const { graph: old, before: after, after: before } = undone(map, finished);
  const graph = reviewGraph(map);
  const name = (id: string) => (graph.members.has(id) ? nameIn(graph, after) : nameIn(old, before))(id);
  const several = (ids: readonly MemberId[]) => (ids.length > 2 ? sizeOf(ids, name) : allBy(ids, name));
  const away = gone(before, after);
  const changed = differences(before, after);
  const [first] = changed;
  if (away.length === 1) return said`Deleted ${name(away[0]!.id)}`;
  const added = changed.filter(({ was }) => was === undefined);
  if (added.length === 1) return said`Added ${name(added[0]!.member.id)}`;
  if (away.length + added.length > 0 || changed.length !== 1 || first === undefined)
    return said`${changeText(summary, graph, TIMES)}`;
  const { member, was, joins, leaves } = first;
  if (joins.length > 0 && leaves.length > 0) return said`Changed who is in ${name(member.id)}`;
  if (joins.length > 0) return said`Added ${several(joins)} to ${name(member.id)}`;
  if (leaves.length > 0) return said`Took ${several(leaves)} out of ${name(member.id)}`;
  return was!.name === member.name
    ? said`Changed the sign-in of ${name(member.id)}`
    : said`Renamed ${was!.name} to ${member.name}`;
}

/** The Access tokens that an Undo gives back to logins. */
export function tokensBack(sql: SqlStorage, graph: Graph, patch: readonly RowPatch[]): readonly AskLine[] {
  return patch.flatMap((entry) => {
    if (entry.table !== "members" || entry.before === null) return [];
    const { id, body } = entry.before.member;
    const was = (body as JsonObject)["name"];
    const token = serviceTokenIdOf(body as JsonObject);
    const stored = store.getMember(sql, id);
    if (token === null || (stored !== null && serviceTokenIdOf(stored.body) === token)) return [];
    const name =
      stored === null ? said`${typeof was === "string" ? was : id}` : nameIn(graph, graph.members)(id);
    return [line.power(said`Whoever holds the Access token ${token} then opens what ${name} opens.`.text)];
  });
}

const losesText = (who: Said, people: number, gone: Said | null) =>
  (gone === null
    ? said`${who} ${people === 1 ? "loses" : "lose"} nothing.`
    : said`${who} ${people === 1 ? "loses" : "lose"}: ${gone}`
  ).text;
const count = (sql: SqlStorage, query: string, ...values: SqlStorageValue[]) =>
  sql.exec<{ n: number }>(query, ...values).one().n;
const many = (n: number, one: string, more = one + "s") => said`${n} ${oneOf(n === 1 ? one : more)}`;

/** Whether another Member has the login that this change gives. */
export function loginTaken(graph: Graph, input: OpInput<"member.set">): boolean {
  if (input.kind !== "leaf" || input.externalId === undefined) return false;
  const holder = findLeaf(graph, input.verifier, input.externalId);
  return holder !== null && holder !== input.memberId;
}

/** The apps that end because their person goes, or signs in with something else from then on (`endAppsOfMovedLogins`). */
export function appsEnd(sql: SqlStorage, before: Members, after: Members, now: number): readonly AskLine[] {
  const ids = [...before.values()].filter((was) => {
    const is = after.get(was.id);
    return was.kind === "leaf" && (is === undefined || movedLogin(was, is));
  });
  if (ids.length === 0) return [];
  const apps = count(
    sql,
    "SELECT count(*) AS n FROM oauth_connections WHERE granted_by IN (SELECT value FROM json_each(?)) AND state='connected' AND expires_at>?",
    JSON.stringify(ids.map(({ id }) => id)),
    now,
  );
  return apps > 0 ? [line.final(said`Ends for good: ${many(apps, "connected app")} of theirs.`.text)] : [];
}

export function memberLines(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  input: MemberChange,
  { sees, shown, map }: Reads,
  now: number,
): readonly AskLine[] {
  const plan = planOf(sql, shown(graph), input);
  const name = nameIn(plan.graph, plan.after);
  const old = nameIn(plan.graph, plan.before);
  const lines: AskLine[] = [];
  // Its caller may not know it, so nobody told them.
  if ("kind" in input && loginTaken(graph, input))
    lines.push(
      line.power(
        "Somebody here has this sign-in already, so this change cannot be made. The caller does not know it.",
      ),
    );
  if (plan.joins !== null) {
    const { who } = plan.joins;
    if (who.includes(NEW) && "kind" in input && input.kind === "leaf")
      lines.push(
        line.change(
          said`Signs in as ${loginText({ verifier: input.verifier, externalId: input.externalId ?? "" })}`
            .text,
        ),
      );
    // Another sign-in for somebody says the new one itself.
    const brought = () => (plan.joins?.acts?.login === undefined ? broughtLines(sql, plan, who, caller) : []);
    lines.push(...joinRows(plan, plan.joins, caller, sees, now, brought));
  }
  const token = newToken(sql, input);
  if (token !== null)
    lines.push(
      line.power(
        said`Whoever holds the Access token ${token.slice(0, 8)}… then opens what ${name(plan.changed)} opens.`
          .text,
      ),
      line.detail(said`The whole ID of the Access token: ${token}`.text),
    );

  lines.push(...apartLines(plan, sees, now));
  if (plan.full !== null)
    lines.unshift(
      line.power(
        said`${name(plan.full)} is a guest now. A full Member gets what everybody gets, and stays when shares end.`
          .text,
      ),
    );
  if ("kind" in input && input.memberId !== null) {
    const was = plan.before.get(input.memberId);
    if (was && input.name !== undefined && was.name !== input.name && (plan.joins || plan.leaves.length > 0))
      lines.push(line.change(said`New name: ${input.name}`.text));
  }
  if (plan.deletes === null) {
    if (plan.leaves.length > 0) {
      const lose = plan.leaves.flatMap((id) => {
        const has = holdersOf(plan.after, id);
        return wiresOf(plan.graph, holdersOf(plan.before, id), now).filter((wire) => !has.has(wire.who));
      });
      const gone = places(plan.graph, new Set(lose), sees);
      const who = named(plan.leaves, old, ["person", "people"])!;
      // One line for each of them above says whom they then approve for. This is for the others.
      const apart = partsOf(plan, now);
      const alone = plan.leaves.filter(
        (id) =>
          !apart.some(({ approver, asker }) => approver === id || asker === id) &&
          !pairsOf(plan, now).some(({ one, other }) => one === id || other === id),
      );
      if (plan.before.get(plan.changed)?.kind === "identity" && alone.length > 0)
        lines.push(
          line.change(
            said`${named(alone, old, ["login", "logins"], undefined, undefined, NAMED)!} then ${oneOf(alone.length === 1 ? "counts" : "count")} as somebody else.`
              .text,
          ),
        );
      const stops = stopLines(plan, plan.leaves, sees, now);
      lines.push(
        ...stops,
        ...(gone === null && stops.length > 0 ? [] : [line.change(losesText(who, plan.leaves.length, gone))]),
        ...behind(said`Who leaves`, plan.leaves, old),
        ...shareTerms(plan.graph, new Set(lose), sees),
      );
    }
    // From the whole map: the readers of this page need not see the address before.
    const { before, after } = planOf(sql, graph, input);
    return [...lines, ...appsEnd(sql, before, after, now)];
  }
  const id = plan.deletes;
  const member = plan.before.get(id);
  const lost = wiresOf(plan.graph, holdersOf(plan.before, id), now);
  const gone = places(plan.graph, lost, sees);
  const inside = member ? childrenOf(member) : [];
  const who = (member?.kind === "set" ? named(inside, old, ["person", "people"]) : null) ?? old(id);
  const events = count(
    sql,
    "SELECT count(*) AS n FROM event_subscriptions WHERE owner=? AND retired_at IS NULL",
    id,
  );
  const several = count(
    sql,
    `SELECT count(*) AS n FROM request_parents p WHERE p.closed IS NULL AND p.expires_at>?2 AND (p.caller=?1 OR EXISTS
          (SELECT 1 FROM request_operation_refs r, json_each(r.projection,'$.review.readers') e WHERE r.parent=p.id AND e.value=?1))`,
    id,
    now,
  );
  // The logins of one account go on without each other.
  const account = plan.graph.identityOf.get(id);
  const others = account === undefined ? [] : loginsOf(plan.before, account).filter((each) => each !== id);
  // Whoever is in a deleted group stays, without what the group gave.
  const stops = stopLines(plan, member?.kind === "set" ? inside : [id], sees, now);
  return [
    ...lines,
    ...stops,
    ...(gone === null && stops.length > 0
      ? []
      : [
          line.change(
            member?.kind === "set" && inside.length === 0
              ? said`Nobody is in it. Its shares end: ${gone ?? said`none`}`.text
              : losesText(who, member?.kind === "set" ? inside.length : 1, gone),
          ),
        ]),
    ...(member?.kind === "set" ? behind(said`Who is in it`, inside, old) : []),
    ...(events > 0 ? [line.change(said`What they set up stops: ${many(events, "event")}`.text)] : []),
    ...appsEnd(sql, plan.before, plan.after, now),
    ...(others.length > 0
      ? [
          line.change(
            // Whoever only manages devices reads how many there are.
            said`Goes on for the same person: ${map ? named(others, old, ["login", "logins"])! : many(others.length, "login")}`
              .text,
          ),
        ]
      : []),
    ...(member?.kind === "identity"
      ? [
          line.change(
            said`Go on as Members of their own: ${named(inside, old, ["login", "logins"]) ?? said`nobody`}`
              .text,
          ),
        ]
      : []),
    ...(several > 0
      ? [
          line.final(
            said`${many(several, "open request")} of theirs end. Undo does not bring them back.`.text,
          ),
        ]
      : []),
    ...shareTerms(plan.graph, lost, sees),
  ];
}
