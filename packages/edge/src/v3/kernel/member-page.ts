// What a change of people says to whoever approves it, and who gets more by it. `member.set`, `member.delete` and
// `device.invite` share it, for one approver as for several.
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  cardTarget,
  roomTarget,
  childrenOf,
  isActive,
  line,
  said,
  type AskLine,
  type Graph,
  type Member,
  type MemberId,
  type OpInput,
  type CardId,
  type RoomId,
  type Said,
  type Target,
  type Wire,
} from "@kitshn/core";
import { automaticMemberships } from "../db/schema.ts";
import { approvalsOf, permission } from "./asks.ts";
import { cardTitle, nameOf, reviewGraph } from "./graph.ts";

type Members = ReadonlyMap<MemberId, Member>;
export type MemberChange = OpInput<"member.set"> | OpInput<"member.delete">;
/** Stands for a Member that has no ID yet. */
const NEW = "(new)" as MemberId;
const SHOWN = 4;

/**
 * Some names, and how many more there are. What not everybody who reads this may see only counts (`shows`). `after` says
 * more about one that shows.
 */
export function named(
  ids: Iterable<string>,
  name: (id: string) => Said,
  [one, many]: readonly [string, string],
  shows: (id: string) => boolean = () => true,
  after: (id: string) => Said = () => said``,
): Said | null {
  const all = [...new Set(ids)];
  const known = all.filter(shows);
  const shown = known.slice(0, SHOWN).map((id) => said`${name(id)}${after(id)}`);
  const more = all.length - shown.length;
  if (more === 0) return shown.length === 0 ? null : said`${shown}`;
  return shown.length === 0 ? said`${more} ${more === 1 ? one : many}` : said`${shown} and ${more} more`;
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
const targetOf = (graph: Graph, id: string): Target =>
  graph.rooms.has(id as RoomId) ? roomTarget(id as RoomId) : cardTarget(id as CardId);
const placeName = (graph: Graph) => (id: string) => {
  const card = graph.cards.get(id as CardId);
  return said`${card ? cardTitle(card) : (graph.rooms.get(id as RoomId)?.name ?? id)}`;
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
  );
};

/** The exact terms of each share, for the details. */
const termsOf = (graph: Graph, wires: Iterable<Wire>, sees: Sees): readonly AskLine[] =>
  [...wires]
    .filter((wire) => sees(targetOf(graph, wire.targetId)))
    .map((wire) =>
      line.detail(
        said`${placeName(graph)(wire.targetId)} through ${nameOf(graph, wire.who)}: `.text +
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
  readonly acts?: { readonly as: MemberId; readonly login: string };
}
interface Plan {
  readonly graph: Graph;
  readonly before: Members;
  readonly after: Members;
  readonly joins: Move | null;
  readonly leaves: readonly MemberId[];
  readonly deletes: MemberId | null;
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
    return { graph, before, after, joins: null, leaves: [id], deletes: id, full: null };
  }
  const previous = old ? childrenOf(old) : [];
  const children = input.kind === "set" ? input.memberIds : input.kind === "identity" ? input.leafIds : [];
  const added = children.filter((child) => !previous.includes(child));
  const leaves = previous.filter((child) => !children.includes(child));
  if (input.kind !== "leaf") {
    after.set(
      id,
      input.kind === "set"
        ? { kind: "set", id, name: input.name, memberIds: children }
        : { kind: "identity", id, name: input.name, leafIds: children },
    );
    const acts = input.kind === "identity" ? { acts: { as: id, login: "" } } : {};
    return {
      graph,
      before,
      after,
      joins: added.length > 0 ? { who: added, ...acts } : null,
      leaves,
      deletes: null,
      full: null,
    };
  }
  const guest = old?.kind === "leaf" && old.guest === true;
  const stays = guest && input.guest !== false;
  after.set(id, {
    kind: "leaf",
    id,
    name: input.name,
    verifier: input.verifier,
    externalId: input.externalId,
    ...(stays ? { guest: true } : {}),
  });
  const auto = new Set(automaticMemberships(sql, input.verifier, input.externalId, stays));
  for (const group of before.values())
    if (group.kind === "set" && group.managedBy?.plugin === "kernel")
      after.set(group.id, {
        ...group,
        memberIds: [...group.memberIds.filter((child) => child !== id), ...(auto.has(group.id) ? [id] : [])],
      });
  const moved =
    old?.kind === "leaf" && (old.externalId !== input.externalId || old.verifier !== input.verifier);
  return {
    graph,
    before,
    after,
    joins:
      old && !moved && !(guest && !stays)
        ? null
        : { who: [id], ...(moved ? { acts: { as: id, login: input.externalId } } : {}) },
    leaves: [],
    deletes: null,
    full: guest && !stays ? id : null,
  };
}

/** These Members in place of the ones with their IDs. */
export const withMembers = (members: Members, changed: readonly Member[]): Members =>
  new Map([...members, ...changed.map((member) => [member.id, member] as const)]);

const controlsAll = (wire: Wire) =>
  wire.targetId === KITSHN_ROOM_ID && wire.level === "control" && wire.ops === null;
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
      (wire) => !approvalsOf(plan.graph, wire).some(({ memberId }) => had.has(memberId)),
    ),
  };
}

/**
 * The people who get more by it. They do not approve it themselves. Somebody who controls everything alone gets nothing
 * more, and neither does somebody whose place is no stronger than before.
 */
export function memberGains(sql: SqlStorage, ordinary: Graph, input: MemberChange, now: number): MemberId[] {
  const plan = planOf(sql, ordinary, input);
  return plan.joins === null ? [] : gainersOf(plan, plan.joins.who, now);
}
export function gainersOf(
  plan: Pick<Plan, "graph" | "before" | "after">,
  joins: readonly MemberId[],
  now: number,
): MemberId[] {
  return [...new Set(joins.flatMap((id) => loginsOf(plan.after, id)))].filter((login) => {
    if (!plan.before.has(login)) return false;
    const held = wiresOf(plan.graph, holdersOf(plan.before, login), now).filter((wire) =>
      free(plan.graph, wire),
    );
    if (held.some(controlsAll)) return false;
    const { wires, duties } = newFor(plan, login, false, now);
    const covered = (wire: Wire) =>
      held.some(
        (own) => own.targetId === wire.targetId && own.ops === null && atLeast(own.level, wire.level),
      );
    return duties.length > 0 || wires.some((wire) => !covered(wire));
  });
}

/**
 * The name of a Member, also of one that is not there yet. Whoever approves this manages all Members and sees them. Two of
 * one name show their ID too.
 */
const nameIn =
  (graph: Graph, members: Members) =>
  (id: string): Said => {
    if (!graph.members.has(id as MemberId)) return said`${members.get(id as MemberId)?.name ?? ""}`;
    const name = nameOf(graph, id);
    const twice = [...graph.members.keys()].some((each) => each !== id && nameOf(graph, each) === name);
    return twice ? said`${name} (${id})` : said`${name}`;
  };

/** The rows of somebody who joins: the ones that always show first, then what they get. */
export function joinRows(
  plan: Pick<Plan, "graph" | "before" | "after">,
  joins: Move,
  who: Said,
  caller: MemberId,
  sees: Sees,
  now: number,
): readonly AskLine[] {
  const all = joins.acts?.login ? true : false;
  const news = joins.who.map((id) => newFor(plan, id, all, now));
  const wires = [...new Set(news.flatMap((each) => each.wires))];
  const duties = [...new Set(news.flatMap((each) => each.duties))];
  const whole = wires.filter(controlsAll);
  const gets = places(
    plan.graph,
    wires.filter((wire) => !controlsAll(wire)),
    sees,
  );
  const waits = named(
    duties.map(({ targetId }) => targetId),
    placeName(plan.graph),
    ["place", "places"],
    (id) => sees(targetOf(plan.graph, id)),
  );
  const asker = nameIn(plan.graph, plan.before)(caller);
  /** Whether an approval of theirs counts for what the caller asks. The caller may know them well. */
  const answersCaller = (wires: readonly Wire[]) =>
    wires.some((wire) => loginsOf(plan.before, wire.who).includes(caller));
  // Whoever did not sign in gets it too.
  const open = joins.who.some((id) => loginsOf(plan.after, id).includes(EVERYONE_MEMBER_ID));
  return [
    ...(whole.length === 0
      ? []
      : [
          line.power(
            whole.some((wire) => free(plan.graph, wire))
              ? said`${who} can then do everything here.`.text
              : said`${who} can then ask to do everything here.`.text,
          ),
        ]),
    ...(joins.acts === undefined
      ? []
      : [
          line.power(
            said`${joins.acts.login === "" ? who : said`Whoever signs in as ${joins.acts.login}`} then acts as ${nameIn(plan.graph, plan.after)(joins.acts.as)}.`
              .text,
          ),
        ]),
    ...(waits === null
      ? []
      : [
          line.power(
            said`${who} can then approve requests${answersCaller(duties) ? said`, also those of ${asker},` : said``} for: ${waits}`
              .text,
          ),
        ]),
    // The lines above say the rest.
    ...(gets !== null
      ? [
          line[open ? "open" : "change"](
            said`${who} ${joins.who.length === 1 ? "gets" : "get"}: ${gets}`.text,
          ),
        ]
      : whole.length > 0 || waits !== null || joins.acts !== undefined
        ? []
        : [line.change(said`${who} ${joins.who.length === 1 ? "gets" : "get"} nothing yet.`.text)]),
    ...termsOf(plan.graph, wires, sees),
  ];
}

/**
 * Who of them came here, or signs in with something else, because the caller or another login of the same person asked
 * for it. The caller may have the login itself, so whoever approves should know. History tells it, for as long as it
 * keeps changes. Whoever approves this manages all Members, so the page gives the address too.
 */
function broughtLines(
  sql: SqlStorage,
  { graph, before }: Plan,
  who: readonly MemberId[],
  caller: MemberId,
): readonly AskLine[] {
  const logins = [...new Set(who.flatMap((id) => loginsOf(before, id)))];
  const askers = loginsOf(before, graph.identityOf.get(caller) ?? caller);
  const rows = sql
    .exec<{ asker: MemberId; id: MemberId; was: string | null }>(
      `SELECT c.member AS asker, row.value->>'$.id' AS id, row.value->>'$.before.member.externalId' AS was
       FROM changes c, json_each(c.patch) row
       WHERE c.member IN (SELECT value FROM json_each(?)) AND row.value->>'$.table'='members'
         AND row.value->>'$.id' IN (SELECT value FROM json_each(?)) ORDER BY c.id`,
      JSON.stringify(askers),
      JSON.stringify(logins),
    )
    .toArray();
  const name = nameIn(graph, before);
  const address = (id: string) => {
    const member = before.get(id as MemberId);
    return member?.kind === "leaf" && member.verifier === "person" && member.externalId !== ""
      ? said` (${member.externalId})`
      : said``;
  };
  const says = (asker: MemberId, came: boolean) => {
    const ids = rows.filter((row) => {
      const member = before.get(row.id);
      const moved = member?.kind === "leaf" && row.was !== member.externalId;
      return row.asker === asker && (came ? row.was === null : row.was !== null && moved);
    });
    const list = named(
      ids.map(({ id }) => id),
      name,
      ["login", "logins"],
      () => true,
      address,
    );
    if (list === null) return [];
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
        : joins.who.flatMap(
            (id) => newFor(plan, id, joins.acts !== undefined && joins.acts.login !== "", now).wires,
          ),
  };
}

/** The title of the request: all that the caller chose. */
export function memberHeadline(sql: SqlStorage, graph: Graph, input: MemberChange): string {
  const plan = planOf(sql, graph, input);
  const name = nameIn(plan.graph, plan.before);
  const list = (ids: readonly MemberId[]) => named(ids, name, ["person", "people"]) ?? said`nobody`;
  if (!("kind" in input)) return said`Delete ${name(input.memberId)}`.text;
  if (input.memberId === null) {
    if (input.kind === "leaf") return said`Add ${input.name}`.text;
    const who = plan.joins === null ? said`` : said` with ${list(plan.joins.who)}`;
    return said`Create the ${input.kind === "set" ? "group" : "account"} ${input.name}${who}`.text;
  }
  if (plan.full !== null) return said`Make ${name(plan.full)} a full Member`.text;
  if (input.kind === "leaf")
    return (
      plan.joins
        ? said`Change the sign-in of ${name(input.memberId)}`
        : said`Rename ${name(input.memberId)} to ${input.name}`
    ).text;
  const what = name(input.memberId);
  if (plan.joins && plan.leaves.length > 0) return said`Change who is in ${what}`.text;
  if (plan.joins) return said`Add ${list(plan.joins.who)} to ${what}`.text;
  if (plan.leaves.length > 0) return said`Take ${list(plan.leaves)} out of ${what}`.text;
  // The same group again is no change, and the call then only says so.
  return plan.before.get(input.memberId)?.name === input.name
    ? said`Save ${what} as it is`.text
    : said`Rename ${what} to ${input.name}`.text;
}

const losesText = (who: Said, people: number, gone: Said | null) =>
  (gone === null
    ? said`${who} ${people === 1 ? "loses" : "lose"} nothing.`
    : said`${who} ${people === 1 ? "loses" : "lose"}: ${gone}`
  ).text;
const count = (sql: SqlStorage, query: string, ...values: SqlStorageValue[]) =>
  sql.exec<{ n: number }>(query, ...values).one().n;
const many = (n: number, one: string, more = one + "s") => said`${n} ${n === 1 ? one : more}`;

export function memberLines(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  input: MemberChange,
  sees: Sees,
  now: number,
): readonly AskLine[] {
  const plan = planOf(sql, graph, input);
  const name = nameIn(plan.graph, plan.after);
  const old = nameIn(plan.graph, plan.before);
  const lines: AskLine[] = [];
  if (plan.joins !== null) {
    const { who } = plan.joins;
    if (who.includes(NEW) && "kind" in input && input.kind === "leaf")
      lines.push(line.change(said`Signs in as ${input.externalId}`.text));
    const rows = joinRows(plan, plan.joins, named(who, name, ["person", "people"])!, caller, sees, now);
    // Another sign-in for somebody says the new one itself.
    if (rows.some(({ kind }) => kind === "power") && !who.includes(plan.joins.acts?.as ?? NEW))
      lines.push(...broughtLines(sql, plan, who, caller));
    lines.push(...rows);
  }
  if (plan.full !== null)
    lines.unshift(
      line.power(
        said`${name(plan.full)} is a guest now. A full Member gets what everybody gets, and stays when shares end.`
          .text,
      ),
    );
  if ("kind" in input && input.memberId !== null) {
    const was = plan.before.get(input.memberId);
    if (was && was.name !== input.name && (plan.joins || plan.leaves.length > 0))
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
      lines.push(
        line.change(losesText(who, plan.leaves.length, gone)),
        ...termsOf(plan.graph, new Set(lose), sees),
      );
    }
    return lines;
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
  const asks = count(
    sql,
    "SELECT count(*) AS n FROM asks WHERE state='pending' AND (caller=?1 OR approver=?1)",
    id,
  );
  // The logins of one account go on without each other.
  const account = plan.graph.identityOf.get(id);
  const others = account === undefined ? [] : loginsOf(plan.before, account).filter((each) => each !== id);
  return [
    line.change(
      member?.kind === "set" && inside.length === 0
        ? said`Nobody is in it. Its shares end: ${gone ?? said`none`}`.text
        : losesText(who, member?.kind === "set" ? inside.length : 1, gone),
    ),
    ...(events > 0 ? [line.change(said`What they set up stops: ${many(events, "event")}`.text)] : []),
    ...(others.length > 0
      ? [line.change(said`Goes on for the same person: ${named(others, old, ["login", "logins"])!}`.text)]
      : []),
    ...(member?.kind === "identity"
      ? [
          line.change(
            said`Go on as Members of their own: ${named(inside, old, ["login", "logins"]) ?? said`nobody`}`
              .text,
          ),
        ]
      : []),
    ...(asks > 0
      ? [line.final(said`${many(asks, "open request")} of theirs end. Undo does not bring them back.`.text)]
      : []),
    ...termsOf(plan.graph, lost, sees),
  ];
}
