// What a change of shares does to people, in words. It names a place where the share stands, and never each card below it.
// Whoever keeps the same is in no line.
import {
  ageLabel,
  asTarget,
  type AskLine,
  type AskNames,
  canonicalJson,
  capabilityConfig,
  cardHostnames,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  type Grant,
  inheritanceChain,
  type Level,
  LEVELS,
  line,
  machinePlace,
  type MemberId,
  normalizeWireRequirements,
  type PolicyWire,
  type Target,
  type Wire,
  targetKey,
  utcTime,
  workloadDriver,
} from "@kitshn/core";
import { FEW, inOrder, people, places as listed, targetText, told } from "../kernel/crowd.ts";
import { methods } from "../requests/methods.ts";
import type { PolicyMap } from "./map.ts";
import { impactTargets } from "./review-graphs.ts";

export type ReviewGraphs = Pick<PolicyMap, "display" | "projection">;
export type Names = Pick<AskNames, "card" | "room" | "member">;

/** Where a share stands, with all that it covers. */
export const placeText = (names: Pick<AskNames, "card" | "room">, on: Target): string =>
  on.targetKind === "card"
    ? names.card(on.targetId).text
    : on.targetId === KITSHN_ROOM_ID
      ? "everything in kitshn"
      : `the Room ${names.room(on.targetId).text} and all in it`;

/** What somebody needs for a share besides the share itself, or null. */
export function needsText(
  wire: PolicyWire,
  defaultAgeMs: number,
  name: (id: MemberId) => string,
): string | null {
  const parts = normalizeWireRequirements(wire).map((row) => {
    switch (row.kind) {
      case "approval":
        return `a yes of ${name(row.memberId)}${row.self ? "" : " (never their own)"}`;
      case "page":
        return "a yes on the page of kitshn";
      case "signed-check":
        return `a signed check of ${row.predicate}`;
      case "verification": {
        const device = row.methods.includes(methods.native);
        const passkey = row.methods.some((id) => id !== methods.native);
        const age = row.maxAgeMs ?? defaultAgeMs;
        const what = [passkey && "a passkey", device && "a trusted device"].filter(Boolean).join(" or ");
        return `${what} ${age === 0 ? "each time" : `of the last ${ageLabel(age)}`}`;
      }
    }
  });
  return parts.length === 0 ? null : parts.join(" and ");
}

/** Everybody whom a way in lets through without a name. */
type Open = "internet" | "login" | null;
const fill = (text: string, what: string) => text.replace("$", () => what);
interface Way {
  /** After "can", with `$` for what it is. */
  readonly does: string;
  readonly open: Open;
  readonly who: ReadonlySet<MemberId>;
  /** All of it, as the review binds it. */
  readonly exact: string;
}
/**
 * Who gets in by each way that checks a login outside the kernel. They depend on the shares that count there (`like`) and on
 * what kind of card it is, so `known` keeps each for the next card that has the same.
 */
function waysIn(
  { projection: p, display }: ReviewGraphs,
  target: Target,
  like: string,
  now: number,
  known: Map<string, Way>,
): readonly Way[] {
  if (target.targetKind !== "card") return [];
  const id = target.targetId;
  const card = display.cards.get(id);
  if (card === undefined) return [];
  const data = workloadDriver(card) === "site" ? capabilityConfig(card, "data") : null;
  const kind = canonicalJson([like, workloadDriver(card), card.placeId ?? null, data]);
  type Pass = readonly [Open, readonly { readonly leafId: MemberId }[]];
  const way = (does: string, read: () => Pass): Way => {
    const key = `${does}\n${kind}`;
    const same = known.get(key);
    if (same) return same;
    const [open, allow] = read();
    const each = allow.map((entry) => JSON.stringify(entry)).sort();
    const made = {
      does,
      open,
      who: new Set(allow.map(({ leafId }) => leafId)),
      exact: JSON.stringify([open, each]),
    };
    known.set(key, made);
    return made;
  };
  return [
    ...(cardHostnames(card).length > 0
      ? [
          way("open the website of $", () => {
            const { bypass, anyLogin, allow } = p.access(id, now, "off");
            return [bypass ? "internet" : anyLogin ? "login" : null, allow];
          }),
        ]
      : []),
    // A page at Cloudflare has neither a machine nor a port.
    ...(machinePlace(card) === null
      ? []
      : [
          way("reach $ on its machine", () => {
            const daemon = p.daemon(id, now, "off");
            return [daemon.public ? "internet" : null, daemon.rows];
          }),
          way("open the port of $", () => {
            const doors = p.doors(id, now, "off");
            return doors.openToAll ? ["internet", []] : [null, doors.people];
          }),
        ]),
    ...(data !== null
      ? [
          way("sign in to the Site of $", () => {
            const { plain } = p.siteLogins(id, now, "off");
            return [plain?.anyLogin ? "login" : null, plain?.allow ?? []];
          }),
          way("sign in with a passkey to the Site of $", () => [
            null,
            p.siteLogins(id, now, "off").passkey?.allow ?? [],
          ]),
        ]
      : []),
  ];
}
/** Why a share opens no website, port or Site: those check a login, and never a requirement like this. */
const NO_ADDRESS = {
  approval: "a website cannot wait for approvals",
  page: "a website cannot ask on a page of kitshn",
  "signed-check": "a website cannot read a signed check",
  "access-excluded": "a website knows no other passkey than the one at Cloudflare",
  freshness: "a website cannot ask for a passkey more than once a day",
  "operation-scope": "it covers only some operations",
} satisfies Record<ReturnType<PolicyMap["projection"]["omitted"]["get"]> & string, string>;

/** A share of some operations gives none of its level, so it never counts as that level. */
const SOME = "some operations";
type Has = Level | typeof SOME | null;
const RANKS: readonly Has[] = [null, SOME, ...LEVELS];
const covers = (has: Has, other: Has) => RANKS.indexOf(has) >= RANKS.indexOf(other);
export const givesOf = ({ level, ops }: Pick<Grant, "level" | "ops">): Level | typeof SOME =>
  ops === null ? level : SOME;
/** What somebody has to do or wait for each time, and when it ends, of the easiest way to have this. */
function limitsOf(grants: readonly Grant[], has: Has) {
  const all = grants
    .filter((grant) => covers(givesOf(grant), has))
    .map((grant) => ({
      asks: grant.asks !== null,
      passkey: grant.needsPasskey,
      endsAt: grant.endsAt ?? Infinity,
    }));
  const count = (each: (typeof all)[number]) => Number(each.asks) * 2 + Number(each.passkey);
  return all.sort((a, b) => count(a) - count(b) || b.endsAt - a.endsAt)[0];
}
type Limits = ReturnType<typeof limitsOf>;
const limitText = (limits: Limits, ends: (at: number) => string) =>
  limits === undefined
    ? ""
    : [
        limits.asks && "after a yes",
        limits.passkey && "with a passkey",
        limits.endsAt < Infinity && ends(limits.endsAt),
      ]
        .filter(Boolean)
        .join(" and ");

const until = (end: number) => `until ${utcTime(end)}`;

/** Also what somebody new has below that level without its limit, such as view after the hour of use is over. */
function withLower(limit: string, was: Has, is: Has, grants: readonly Grant[]) {
  const free = LEVELS.findLast(
    (level) => is !== level && covers(is, level) && limitText(limitsOf(grants, level), until) === "",
  );
  return limit && was === null && free ? `${limit}, and ${free} without that limit` : limit;
}

type Shown = ReviewGraphs["display"];
const isOn = (graph: Shown, on: Target) =>
  on.targetKind === "card" ? graph.cards.has(on.targetId) : graph.rooms.has(on.targetId);

/** The Room that something is in, by its key. */
function roomAbove(graph: Shown, on: Target): string | undefined {
  const [, above] = isOn(graph, on) ? inheritanceChain(graph, on) : [];
  return above && targetKey(above);
}

/**
 * Which places are as the one above them, so that nobody has to look there again. What somebody has at a place comes from
 * the shares on it and on the Rooms above it. So a card without a share of its own gives exactly what its Room gives, and one
 * with such shares differs only for the people whom these reach (`own`).
 */
function placesAsAbove(before: Shown, after: Shown, places: readonly Target[], top: ReadonlySet<string>) {
  const above = new Map<string, { readonly key: string; readonly own: ReadonlySet<MemberId> }>();
  /** The place whose shares are all that count at this one, by its key. */
  const like = new Map<string, string>();
  for (const place of places) {
    const key = targetKey(place);
    const [room, then] = [roomAbove(before, place), roomAbove(after, place)];
    const wires = [before, after].flatMap((map) => map.wiresOn.get(key) ?? []);
    const own = wires.flatMap(({ who }) =>
      [before, after].flatMap((map) => [...(map.leavesOf.get(who) ?? [])]),
    );
    const same = !top.has(key) && room !== undefined && room === then ? like.get(room) : undefined;
    if (same !== undefined) above.set(key, { key: room!, own: new Set(own) });
    like.set(key, same !== undefined && wires.length === 0 ? same : key);
  }
  /** What holds for somebody at a place, also where nobody looked. */
  const find = <T>(
    all: ReadonlyMap<MemberId, ReadonlyMap<string, T>>,
    id: MemberId,
    key: string,
  ): T | undefined => {
    const base = above.get(key);
    return base && !base.own.has(id) ? find(all, id, base.key) : all.get(id)?.get(key);
  };
  return { above, like, find };
}

/** What the change does to one person at one place. `stays`: it takes the share, and another one still gives something. */
type Does = {
  readonly was: Has;
  readonly is: Has;
  readonly stays: boolean;
  /** What limits a gain, where no line about a share says it. */
  readonly how?: string;
};
const gains = ({ was, is }: Does) => !covers(was, is);
const NOTHING: Does = { was: null, is: null, stays: false };
const nothing = ({ was, is, stays }: Does) => was === is && !stays;

/**
 * What changes for people, in words. `bound`: exactly who gets in where by which share, which the words leave out.
 * `edited`: the share that somebody writes now, so what it cannot open is news also where that was so before. `said`: what
 * the line about the share itself says already. `unsaid`: no line names the shares, so each gain says its limits, and so
 * does whoever keeps a level under other ones. Single operations have lines of their own there. `skip`: other words name
 * this grant already. `loses`: somebody has less by it, whatever a line says. `addresses`: a line can depend on them.
 */
export function impactOf(
  before: ReviewGraphs,
  after: ReviewGraphs,
  roots: readonly Target[],
  affected: ReadonlySet<string>,
  now: number,
  names: Names,
  {
    edited,
    said,
    unsaid = false,
    skip = () => false,
  }: {
    readonly unsaid?: boolean;
    readonly skip?: (grant: Grant) => boolean;
    readonly edited: string | null;
    readonly said: { readonly who: MemberId; readonly was: Has; readonly is: Has } | null;
  },
) {
  const lines: AskLine[] = [];
  const bound: string[] = [];
  const name = (id: MemberId) => names.member(id).text;
  const graph = { ...after.display, members: new Map([...before.display.members, ...after.display.members]) };
  const who = (ids: Iterable<MemberId>) => people(graph, ids, name);
  const best = (grants: readonly Grant[]): Has =>
    RANKS.findLast((has) => grants.some((grant) => givesOf(grant) === has)) ?? null;
  /** Nobody has anything at a place that is not there yet, or no more. */
  const audience = ({ display }: ReviewGraphs, on: Target): readonly Grant[] =>
    isOn(display, on) ? effectiveAudience(display, on, now).grants : [];
  /** Whoever passes with all strangers needs no name for it. */
  const strangersPass = (way: Way | undefined, id: MemberId) => {
    const member = graph.members.get(id);
    return (
      way?.open === "internet" ||
      (way?.open === "login" && member?.kind === "leaf" && member.verifier === "person")
    );
  };
  const top = new Set(roots.map(targetKey));
  const places = impactTargets(before.display, [...roots], null);
  const { above, like, find } = placesAsAbove(before.display, after.display, places, top);
  /** For each person, what happens where the share stands and below it. */
  const at = new Map<MemberId, Map<string, Does>>();
  const opened: { readonly way: Way; readonly place: Target; readonly was: Open }[] = [];
  /** By what they can do now: each person with the places where it holds. */
  const passed = new Map<string, Map<MemberId, Set<string>>>();
  /** Whoever keeps a level and gets rid of a limit of it, by place. `fromNow`: what limits it then. */
  const freed = new Map<
    MemberId,
    Map<string, { readonly has: Has; readonly limit: string; readonly fromNow: string }>
  >();
  /** What still limits somebody afterwards, for the lines about those who still have something. */
  const limited = new Map<MemberId, Map<string, string>>();
  /** Whom the change touches at each place, and for whom each place below says it again. */
  const touches = new Map<string, boolean>();
  const again = new Map<string, readonly MemberId[]>();
  /** Who gets in now or no more, for each two ways that differ. */
  type News = readonly (readonly [text: string, id: MemberId])[];
  const passing = new Map<Way, Map<Way | undefined, News>>();
  const [knownBefore, knownAfter] = [new Map<string, Way>(), new Map<string, Way>()];
  for (const place of places) {
    const key = targetKey(place);
    const [group, base] = [like.get(key)!, above.get(key)];
    const seen = base && base.own.size === 0 ? [] : look(place, key, base?.own);
    const same = (base ? again.get(base.key)! : []).filter((id) => !base!.own.has(id));
    for (const id of same) {
      const [does, free] = [at.get(id)?.get(base!.key), freed.get(id)?.get(base!.key)];
      if (does) at.get(id)!.set(key, does);
      if (free) freed.get(id)!.set(key, free);
    }
    // Below the one place of a change, whoever gets the same as there reads nothing more.
    again.set(key, roots.length === 1 && top.has(key) ? [] : [...same, ...seen]);
    touches.set(key, seen.length > 0 || (base !== undefined && touches.get(base.key)!));
    if (base && touches.get(base.key)) bound.push(canonicalJson([key, base.key]));
    const old = new Map(waysIn(before, place, group, now, knownBefore).map((way) => [way.does, way]));
    for (const way of waysIn(after, place, group, now, knownAfter)) {
      const prev = old.get(way.does);
      if (prev?.exact === way.exact) continue;
      const pairs = passing.get(way) ?? new Map<Way | undefined, News>();
      const known = pairs.get(prev);
      bound.push(
        JSON.stringify(known ? [key, way.does, group] : [key, way.does, prev?.exact ?? null, way.exact]),
      );
      if ((prev?.open ?? null) !== way.open) opened.push({ way, place, was: prev?.open ?? null });
      // Whom the share itself gives or takes something is in the lines about people.
      const news =
        known ??
        (
          [
            ["can now", way, prev],
            ["can no longer", prev, way],
          ] as const
        ).flatMap(([verb, from, to]) =>
          [...(from?.who ?? [])].flatMap((id) => {
            const does = find(at, id, group);
            const said = does !== undefined && !nothing(does) && !does.stays;
            return to?.who.has(id) || strangersPass(to, id) || said
              ? []
              : [[`${verb} ${way.does}`, id] as const];
          }),
        );
      passing.set(way, pairs.set(prev, news));
      for (const [text, id] of news) {
        const row = passed.get(text) ?? new Map<MemberId, Set<string>>();
        row.set(id, (row.get(id) ?? new Set()).add(names.card(place.targetId).text));
        passed.set(text, row);
      }
    }
  }
  /** `only`: the others have what they have above. */
  function look(place: Target, key: string, only?: ReadonlySet<MemberId>): readonly MemberId[] {
    const [prior, next] = [audience(before, place), audience(after, place)];
    const byPerson = (grants: readonly Grant[]) => Map.groupBy(grants, ({ leafId }) => leafId);
    const [hadBy, hasBy] = [byPerson(prior), byPerson(next)];
    const touched = new Set(
      [...prior, ...next]
        .filter((grant) => affected.has(grant.source.wireId) && (!only || only.has(grant.leafId)))
        .map(({ leafId }) => leafId),
    );
    for (const id of touched) {
      const [had, has] = [hadBy.get(id) ?? [], hasBy.get(id) ?? []];
      const paths = (grants: typeof prior) => grants.map((grant) => [grant.source.wireId, grant.level]);
      bound.push(canonicalJson([key, id, paths(had), paths(has)]));
      const [was, is] = [best(had), best(has)];
      const share = (grants: typeof prior) =>
        best(grants.filter((grant) => affected.has(grant.source.wireId)));
      const [held, holds] = [share(had), share(has)];
      // The change takes something of the share, and does not show, because another one gives it too.
      const less = held !== null && !covers(holds, held);
      const ends = limitText(limitsOf(has, is), until);
      // Each level that somebody has before and after, because a lower one can get easier while the highest stays.
      const levels = RANKS.slice(1)
        .filter((level) => covers(was, level) && covers(is, level))
        .reverse()
        .map((level) => ({ level, old: limitsOf(had, level)!, now: limitsOf(has, level)! }));
      const harder =
        unsaid &&
        levels.some(
          ({ old: then, now: after }) =>
            (after.asks && !then.asks) || (after.passkey && !then.passkey) || after.endsAt < then.endsAt,
        );
      const elsewhere = has.filter((grant) => affected.has(grant.source.wireId) && !held);
      const row = at.get(id) ?? new Map<string, Does>();
      if (elsewhere.length === 0 || !elsewhere.every(skip))
        row.set(key, {
          was,
          is,
          // Where the map changes, whoever keeps the same in another way reads nothing.
          stays: was === is && (unsaid ? harder : less),
          ...(unsaid ? { how: withLower(ends, was, is, has) } : {}),
        });
      if (row.size > 0) at.set(id, row);
      limited.set(id, (limited.get(id) ?? new Map()).set(key, ends));
      // Of the share that somebody edits, the line about it says this.
      if (covers(was, is) && (held === null || unsaid))
        for (const { level, old: then, now: after } of levels) {
          const limit = limitText(
            {
              asks: then.asks && !after.asks,
              passkey: then.passkey && !after.passkey && !after.asks,
              endsAt: then.endsAt < after.endsAt ? then.endsAt : Infinity,
            },
            () => "for a time",
          );
          if (limit === "") continue;
          freed.set(
            id,
            (freed.get(id) ?? new Map()).set(key, { has: level, limit, fromNow: limitText(after, until) }),
          );
          break;
        }
    }
    return [...touched];
  }

  // ── Who gains and who loses ──
  const how = (does: Does) => (does.is !== null && does.how ? `, ${does.how}` : "");
  /** Single operations have their own lines where the map changes. */
  const small = (has: Has) => has === null || has === SOME;
  const verb = ({ was, is }: Does, many: boolean) =>
    is === null
      ? `${many ? "lose" : "loses"} ${was} on`
      : was === null
        ? `${many ? "gain" : "gains"} ${is} on`
        : `${many ? "go" : "goes"} from ${was} to ${is} on`;
  type Group = { readonly does: Does; readonly on: Set<string>; readonly ids: Set<MemberId> };
  const groups = new Map<string, Group>();
  const still = new Map<MemberId, Map<string, Exclude<Has, null>>>();
  /** The most that a line says somebody gets at a place, or gets without a limit. */
  const mostTold = new Map<string, Has>();
  const tell = (id: MemberId, on: string, has: Has) => {
    const key = `${id}\n${on}`;
    if (!covers(mostTold.get(key) ?? null, has)) mostTold.set(key, has);
  };
  const put = (does: Does, on: string, id: MemberId) => {
    // Those who get the same at the same place stand together, and so do the places of one person.
    const key = canonicalJson([does.was, does.is, how(does), top.has(on) ? on : id]);
    const group = groups.get(key) ?? { does, on: new Set(), ids: new Set() };
    group.on.add(on);
    group.ids.add(id);
    groups.set(key, group);
  };
  for (const [id, row] of at) {
    const main = roots.map((root) => [targetKey(root), row.get(targetKey(root))] as const);
    for (const [on, does] of row) {
      const above = main.flatMap(([root, each]) => (root !== on && each ? [each] : []));
      // Whoever loses the share and keeps something of its own below it.
      const keeps =
        !top.has(on) &&
        does.is !== null &&
        !gains(does) &&
        above.some((each) => each.was !== each.is && !gains(each) && each.is !== does.is);
      if ((does.stays || keeps) && does.is !== null) {
        const mine = still.get(id) ?? new Map<string, Exclude<Has, null>>();
        mine.set(on, does.is);
        still.set(id, mine);
      }
      if (does.was === does.is || keeps || (unsaid && small(does.was) && small(does.is))) continue;
      // Below the place of the share, only something else gets a line.
      const same = above.some(
        (each) =>
          each.was !== each.is &&
          each.is === does.is &&
          gains(each) === gains(does) &&
          how(each) === how(does),
      );
      if (gains(does)) tell(id, on, does.is);
      if (top.has(on) || !same) put(does, on, id);
    }
  }
  const placed = new Map(places.map((place) => [targetKey(place), place]));
  const where = (keys: Iterable<string>) => {
    const all = [...new Set(keys)];
    return all.length <= FEW && all.every((key) => top.has(key))
      ? { text: all.map((key) => placeText(names, placed.get(key)!)).join(" and "), many: false, names: [] }
      : listed(
          all.map((key) => (top.has(key) ? placeText(names, placed.get(key)!) : targetText(names, key))),
        );
  };
  // Several places that the same people get in the same way.
  const joined = new Map<string, Group>();
  for (const group of groups.values()) {
    const { does, on, ids } = group;
    const key = canonicalJson([
      does.was,
      does.is,
      how(does),
      [...on].some((key) => top.has(key)),
      [...ids].sort(),
    ]);
    const same = joined.get(key);
    if (same) for (const each of on) same.on.add(each);
    else joined.set(key, group);
  }
  // Whoever gets the most comes first, because a page folds what comes late. A loss comes after each gain.
  const order = ({ does }: Group) =>
    gains(does) ? (RANKS.length - RANKS.indexOf(does.is)) * 2 + Number(how(does) !== "") : Infinity;
  const below = new Map<string, Group[]>();
  for (const group of [...joined.values()].sort((a, b) => Math.sign(order(a) - order(b)) || 0)) {
    if (![...group.on].some((key) => top.has(key))) {
      const key = canonicalJson([group.does.was, group.does.is, how(group.does)]);
      below.set(key, [...(below.get(key) ?? []), group]);
      continue;
    }
    const place = where(group.on);
    if (said !== null && group.does.was === said.was && group.does.is === said.is && group.ids.size === 1)
      group.ids.delete(said.who);
    if (group.ids.delete(EVERYONE_MEMBER_ID))
      lines.push(
        (gains(group.does) ? line.open : line.change)(
          `Anyone on the internet ${verb(group.does, false)} ${place.text}${how(group.does)}.`,
        ),
      );
    if (group.ids.size === 0) continue;
    const them = who(group.ids);
    lines.push(
      ...told(`${them.text} ${verb(group.does, them.many)} ${place.text}${how(group.does)}.`, [them, place]),
    );
  }
  // The same thing at places of their own: a few with their places, more as one number.
  for (const all of below.values()) {
    const each = all.flatMap(({ does, on, ids }) => {
      const [them, place] = [who(ids), where(on)];
      const text = `${them.text} ${verb(does, them.many)} ${place.text}${how(does)}.`;
      return ids.has(EVERYONE_MEMBER_ID) && gains(does)
        ? [line.open(`Anyone on the internet ${verb(does, false)} ${place.text}${how(does)}.`)]
        : told(text, [place]);
    });
    const [open, rest] = [
      each.filter(({ kind }) => kind === "public"),
      each.filter(({ kind }) => kind !== "public"),
    ];
    lines.push(...open);
    if (all.length <= 3) lines.push(...rest);
    else {
      const them = who(all.flatMap(({ ids }) => [...ids]));
      const at = where(all.flatMap(({ on }) => [...on]));
      lines.push(line.change(`${them.text} ${verb(all[0]!.does, true)} ${at.text}${how(all[0]!.does)}.`));
      lines.push(...rest.filter(({ kind }) => kind === "change").map(({ text }) => line.detail(text)));
    }
  }
  // Somebody who has the same level already, and until now only with a limit.
  const freer = new Map<
    string,
    { has: Has; limit: string; fromNow: string; on: string; ids: Set<MemberId> }
  >();
  for (const [id, row] of freed)
    for (const [on, { has, limit, fromNow }] of row) {
      const above = roots.map(targetKey).filter((root) => root !== on);
      if (above.some((root) => row.has(root) || gains(at.get(id)?.get(root) ?? NOTHING))) continue;
      const key = canonicalJson([has, limit, fromNow, on]);
      const group = freer.get(key) ?? { has, limit, fromNow, on, ids: new Set() };
      group.ids.add(id);
      freer.set(key, group);
      tell(id, on, has);
    }
  const ends = [...freer.values()].map(({ has, limit, fromNow, on, ids }) => {
    const them = who(ids);
    const place = where([on]).text;
    return told(
      `${them.text} ${them.many ? "have" : "has"} ${has} on ${place} already, but only ${limit}. ${fromNow ? `From now on ${fromNow}` : "That limit goes"}.`,
      [them],
    );
  });
  if (ends.length <= 3) lines.push(...ends.flat());
  else {
    const all = [...freer.values()];
    const them = who(all.flatMap(({ ids }) => [...ids]));
    lines.push(
      line.change(
        `${them.text} ${them.many ? "have" : "has"} this already with a limit, on ${where(all.map(({ on }) => on)).text}. ${all.some(({ fromNow }) => fromNow) ? "It gets easier" : "That limit goes"}.`,
      ),
      ...ends.flatMap(([first, ...names]) => [line.detail(first!.text), ...names]),
    );
  }
  // Else the press would not do what somebody expects.
  if (still.size > 0) {
    const own = [...still].map(([id, row]) => {
      const level = RANKS.findLast((each) => each !== null && [...row.values()].includes(each))!;
      // Where the share stands, this covers all below it.
      const on = [...row.keys()].filter((key) => top.has(key));
      const place = where(on.length > 0 ? on : row.keys());
      const limits = new Set((on.length > 0 ? on : [...row.keys()]).map((key) => find(limited, id, key)));
      const only = limits.size === 1 ? [...limits][0] : "sometimes with a limit";
      return `${name(id)} still has ${on.length > 0 || row.size === 1 ? level : "access"} on ${place.text}${unsaid ? "" : " through another share"}${only ? `, ${only}` : ""}.`;
    });
    if (own.length <= 3) lines.push(...own.map(line.change));
    else {
      const them = who(still.keys());
      const all = new Set([...still.values()].flatMap((row) => [...row.keys()]));
      const whole = [...all].filter((key) => top.has(key));
      const place = whole.length > 0 ? where(whole).text : where(all).text;
      lines.push(
        line.change(`${them.text} still have access${unsaid ? "" : " through other shares"}, on ${place}.`),
      );
      lines.push(...own.map(line.detail));
    }
  }

  // ── Websites, ports and Sites ──
  const strangers = { internet: "Anyone on the internet", login: "Anyone who signs in" };
  const doors = new Map<string, { readonly opens: boolean; readonly rest: string; readonly at: string[] }>();
  for (const { way, place, was } of opened) {
    const card = after.display.cards.get(place.targetId as never)!;
    const hosts = way.does.includes("website") ? cardHostnames(card) : [];
    // From everybody to those who sign in is less than before.
    const closes = way.open === null || was === "internet";
    const whom = strangers[closes ? was! : way.open];
    const rest = closes && way.open === "login" ? ` ${strangers.login} still can.` : "";
    const text = `${whom} can ${closes ? "no longer " : ""}${hosts.length > 0 ? "open $" : way.does}`;
    const row = doors.get(text + rest) ?? { opens: !closes, rest, at: [] };
    row.at.push(...(hosts.length > 0 ? hosts : [names.card(place.targetId).text]));
    doors.set(text + rest, row);
  }
  for (const [whole, { opens, rest, at }] of doors) {
    const text = rest === "" ? whole : whole.slice(0, -rest.length);
    // What opens to strangers has its name, however many there are.
    if (opens) lines.push(line.open(`${fill(text, inOrder(at).join(", "))}.`));
    else {
      const what = listed(at);
      const [first, ...names] = told(`${fill(text, what.text)}.`, [what]);
      lines.push(line.change(first!.text + rest), ...names);
    }
  }
  const omitted = new Map<
    string,
    { readonly who: MemberId; readonly why: string; readonly sites: Set<string> }
  >();
  const cannot = new Set<MemberId>();
  for (const [id, reason] of after.projection.omitted) {
    if (!affected.has(id)) continue;
    bound.push(id);
    const wire = after.display.wires.get(id)!;
    // Without a website there is nothing that somebody would miss.
    const sites = impactTargets(after.display, [asTarget(wire)], null).flatMap((target) => {
      const card = target.targetKind === "card" ? after.display.cards.get(target.targetId) : undefined;
      return card ? cardHostnames(card) : [];
    });
    if (sites.length === 0 || (id !== edited && before.projection.omitted.has(id))) continue;
    for (const leaf of after.display.leavesOf.get(wire.who) ?? []) cannot.add(leaf);
    const key = canonicalJson([wire.who, reason]);
    const row = omitted.get(key) ?? { who: wire.who, why: NO_ADDRESS[reason], sites: new Set() };
    for (const site of sites) row.sites.add(site);
    omitted.set(key, row);
  }
  const refused = Map.groupBy(omitted.values(), ({ why }) => why);
  for (const [why, all] of refused) {
    const each = all.map(({ who: id, sites }) => {
      const what = listed(sites);
      return told(
        `${name(id)} cannot open ${what.text} with this share: ${why}. Everything in kitshn works.`,
        [what],
      );
    });
    if (each.length <= 3) lines.push(...each.flat());
    else {
      const what = listed(all.flatMap(({ sites }) => [...sites]));
      lines.push(
        line.change(
          `${each.length} shares do not open their websites, together ${what.text}: ${why}. Everything in kitshn works.`,
        ),
        ...each.flatMap(([first, ...names]) => [line.detail(first!.text), ...names]),
      );
    }
  }
  for (const [text, people] of passed) {
    // The line above says already why.
    if (text === "can no longer open the website of $") for (const id of cannot) people.delete(id);
    if (people.size === 0) continue;
    // Only those who get the same at the same places stand together.
    const groups = Map.groupBy(people, ([, places]) => canonicalJson([...places].sort()));
    const each = [...groups.values()].map((group) => {
      const [them, what] = [who(group.map(([id]) => id)), listed(group[0]![1])];
      return told(`${them.text} ${fill(text, what.text)}.`, [them, what]);
    });
    if (each.length <= 3) lines.push(...each.flat());
    else {
      const cards = new Set([...people.values()].flatMap((places) => [...places]));
      const what = `one or more of ${cards.size} cards`;
      lines.push(
        line.change(`Each of ${who(people.keys()).text} ${fill(text, what)}.`),
        ...each.flatMap(([first, ...names]) => [line.detail(first!.text), ...names]),
      );
    }
  }
  const loses =
    [...at.values()].some((row) =>
      [...row.values()].some(({ was, is, stays }) => stays || !covers(is, was)),
    ) ||
    [...passed.keys()].some((text) => text.startsWith("can no longer")) ||
    [...doors.values()].some(({ opens }) => !opens);
  const own = [...before.display.wires.values(), ...after.display.wires.values()].filter(({ id }) =>
    affected.has(id),
  );
  // Else a line about somebody says it already, whatever address the place has or gets.
  const addresses =
    own.some(({ who: id }) => id === KERNEL_SETS.signedIn.id) ||
    [...after.projection.omitted.keys()].some(
      (id) => affected.has(id) && (id === edited || !before.projection.omitted.has(id)),
    ) ||
    [...at].some(
      ([id, row]) =>
        id === EVERYONE_MEMBER_ID || [...row.values()].some((does) => nothing(does) || does.stays),
    );
  /** Whether a line says that the one whom this share names gets it. */
  const says = (wire: Wire) => covers(mostTold.get(`${wire.who}\n${targetKey(wire)}`) ?? null, givesOf(wire));
  return { lines, bound, loses, addresses, says };
}
