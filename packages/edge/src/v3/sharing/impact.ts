// What a change of shares does to people, in words. It names a place where the share stands, and never each card below it.
// Whoever keeps the same is in no line.
import {
  ageLabel,
  asTarget,
  type AskLine,
  type AskNames,
  atLeast,
  canonicalJson,
  cardHostnames,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  type Level,
  LEVELS,
  line,
  machinePlace,
  type MemberId,
  normalizeWireRequirements,
  type PolicyWire,
  type Target,
  targetKey,
} from "@kitshn/core";
import { targetText } from "../kernel/ask-names.ts";
import { crowd, inOrder, people, things, told } from "../kernel/crowd.ts";
import { methods } from "../requests/evidence.ts";
import { impactTargets, type PolicyMap } from "./map.ts";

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
/** Who gets in by each way that checks a login outside the kernel. */
function waysIn({ projection: p, display }: ReviewGraphs, target: Target, now: number): readonly Way[] {
  if (target.targetKind !== "card") return [];
  const id = target.targetId;
  const card = display.cards.get(id);
  if (card === undefined) return [];
  const [access, daemon, doors] = [
    p.access(id, now, "off"),
    p.daemon(id, now, "off"),
    p.doors(id, now, "off"),
  ];
  const way = (does: string, open: Open, allow: readonly { readonly leafId: MemberId }[]): Way => ({
    does,
    open,
    who: new Set(allow.map(({ leafId }) => leafId)),
    exact: canonicalJson([does, open, allow.map(canonicalJson).sort()]),
  });
  const site = daemon.activeSite ? p.siteLogins(id, now, "off") : null;
  return [
    ...(cardHostnames(card).length > 0
      ? [
          way(
            "open the website of $",
            access.bypass ? "internet" : access.anyLogin ? "login" : null,
            access.allow,
          ),
        ]
      : []),
    // A page at Cloudflare has neither a machine nor a port.
    ...(machinePlace(card) === null
      ? []
      : [
          way("reach $ on its machine", daemon.public ? "internet" : null, daemon.rows),
          way("open the port of $", doors.openToAll ? "internet" : null, doors.openToAll ? [] : doors.people),
        ]),
    ...(site
      ? [
          way("sign in to the Site of $", site.plain?.anyLogin ? "login" : null, site.plain?.allow ?? []),
          way("sign in with a passkey to the Site of $", null, site.passkey?.allow ?? []),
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

/** What the change does to one person at one place. `stays`: it takes the share, and another one still gives something. */
type Does = { readonly was: Level | null; readonly is: Level | null; readonly stays: boolean };
const gains = ({ was, is }: Does) => is !== null && (was === null || !atLeast(was, is));
const nothing = ({ was, is, stays }: Does) => was === is && !stays;

/**
 * What changes for people, in words. `bound`: exactly who gets in where by which share, which the words leave out.
 * `edited`: the share that somebody writes now, so what it cannot open is news also where that was so before. `said`: what
 * the line about the share itself says already.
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
  }: {
    readonly edited: string | null;
    readonly said: { readonly who: MemberId; readonly was: Level | null; readonly is: Level | null } | null;
  },
) {
  const lines: AskLine[] = [];
  const bound: string[] = [];
  const name = (id: MemberId) => names.member(id).text;
  const graph = { ...after.display, members: new Map([...before.display.members, ...after.display.members]) };
  const who = (ids: Iterable<MemberId>) => people(graph, ids, name);
  const best = (grants: readonly { readonly level: Level }[]) =>
    LEVELS.findLast((level) => grants.some((grant) => grant.level === level)) ?? null;
  const top = new Set(roots.map(targetKey));
  const places = impactTargets(before.display, [...roots], null);
  /** For each person, what happens where the share stands and below it. */
  const at = new Map<MemberId, Map<string, Does>>();
  const opened: { readonly way: Way; readonly place: Target; readonly was: Open }[] = [];
  const passed = new Map<string, { readonly ids: Set<MemberId>; readonly places: Set<string> }>();
  for (const place of places) {
    const key = targetKey(place);
    const [prior, next] = [
      effectiveAudience(before.display, place, now).grants,
      effectiveAudience(after.display, place, now).grants,
    ];
    const touched = new Set(
      [...prior, ...next].filter((grant) => affected.has(grant.source.wireId)).map(({ leafId }) => leafId),
    );
    for (const id of touched) {
      const [had, has] = [
        prior.filter(({ leafId }) => leafId === id),
        next.filter(({ leafId }) => leafId === id),
      ];
      const paths = (grants: typeof prior) => grants.map((grant) => [grant.source.wireId, grant.level]);
      bound.push(canonicalJson([key, id, paths(had), paths(has)]));
      const [was, is] = [best(had), best(has)];
      const share = (grants: typeof prior) =>
        best(grants.filter((grant) => affected.has(grant.source.wireId)));
      const [held, holds] = [share(had), share(has)];
      // The change takes something of the share, and does not show, because another one gives it too.
      const less = held !== null && (holds === null || !atLeast(holds, held));
      const row = at.get(id) ?? new Map<string, Does>();
      row.set(key, { was, is, stays: less && was === is });
      at.set(id, row);
    }
    const old = new Map(waysIn(before, place, now).map((way) => [way.does, way]));
    for (const way of waysIn(after, place, now)) {
      const prev = old.get(way.does);
      if (prev?.exact === way.exact) continue;
      bound.push(canonicalJson([key, prev?.exact ?? null, way.exact]));
      if ((prev?.open ?? null) !== way.open) opened.push({ way, place, was: prev?.open ?? null });
      // Whom the share itself gives or takes something is in the lines about people.
      for (const [verb, from, to] of [
        ["can now", way, prev],
        ["can no longer", prev, way],
      ] as const)
        for (const id of from?.who ?? []) {
          const does = at.get(id)?.get(key);
          if (to?.who.has(id) || (does && !nothing(does) && !does.stays)) continue;
          const text = `${verb} ${way.does}`;
          const row = passed.get(text) ?? { ids: new Set(), places: new Set() };
          row.ids.add(id);
          row.places.add(names.card(place.targetId).text);
          passed.set(text, row);
        }
    }
  }

  // ── Who gains and who loses ──
  const verb = ({ was, is }: Does, many: boolean) =>
    is === null
      ? `${many ? "lose" : "loses"} ${was} on`
      : was === null
        ? `${many ? "gain" : "gains"} ${is} on`
        : `${many ? "go" : "goes"} from ${was} to ${is} on`;
  type Group = { readonly does: Does; readonly on: Set<string>; readonly ids: Set<MemberId> };
  const groups = new Map<string, Group>();
  const still = new Map<MemberId, Map<string, Level>>();
  const put = (does: Does, on: string, id: MemberId) => {
    // Those who get the same at the same place stand together, and so do the places of one person.
    const key = canonicalJson([does.was, does.is, top.has(on) ? on : id]);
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
        const mine = still.get(id) ?? new Map<string, Level>();
        mine.set(on, does.is);
        still.set(id, mine);
      }
      if (does.was === does.is || keeps) continue;
      // Below the place of the share, only something else gets a line.
      const same = above.some(
        (each) => each.was !== each.is && each.is === does.is && gains(each) === gains(does),
      );
      if (top.has(on) || !same) put(does, on, id);
    }
  }
  const placed = new Map(places.map((place) => [targetKey(place), place]));
  const where = (keys: Iterable<string>) => {
    const all = [...new Set(keys)];
    return all.every((key) => top.has(key))
      ? { text: all.map((key) => placeText(names, placed.get(key)!)).join(" and "), many: false, names: [] }
      : crowd(
          all.map((key) => targetText(names, key)),
          things("place"),
        );
  };
  const order = (group: Group) => (gains(group.does) ? 0 : 1);
  const below = new Map<string, Group[]>();
  for (const group of [...groups.values()].sort((a, b) => order(a) - order(b))) {
    if (![...group.on].some((key) => top.has(key))) {
      const key = canonicalJson([group.does.was, group.does.is]);
      below.set(key, [...(below.get(key) ?? []), group]);
      continue;
    }
    const place = where(group.on);
    if (said !== null && group.does.was === said.was && group.does.is === said.is && group.ids.size === 1)
      group.ids.delete(said.who);
    if (group.ids.delete(EVERYONE_MEMBER_ID))
      lines.push(
        (gains(group.does) ? line.open : line.change)(
          `Anyone on the internet ${verb(group.does, false)} ${place.text}.`,
        ),
      );
    if (group.ids.size === 0) continue;
    const them = who(group.ids);
    lines.push(...told(`${them.text} ${verb(group.does, them.many)} ${place.text}.`, [them]));
  }
  // The same thing at places of their own: a few with their places, more as one number.
  for (const all of below.values()) {
    const each = all.flatMap(({ does, on, ids }) => {
      const [them, place] = [who(ids), where(on)];
      const text = `${them.text} ${verb(does, them.many)} ${place.text}.`;
      return ids.has(EVERYONE_MEMBER_ID) && gains(does)
        ? [line.open(`Anyone on the internet ${verb(does, false)} ${place.text}.`)]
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
      lines.push(line.change(`${them.text} ${verb(all[0]!.does, true)} ${at.text}.`));
      lines.push(...rest.filter(({ kind }) => kind === "change").map(({ text }) => line.detail(text)));
    }
  }
  // Else the press would not do what somebody expects.
  if (still.size > 0) {
    const own = [...still].map(([id, row]) => {
      const level = LEVELS.findLast((each) => [...row.values()].includes(each))!;
      // Where the share stands, this covers all below it.
      const on = [...row.keys()].filter((key) => top.has(key));
      const place = where(on.length > 0 ? on : row.keys());
      return `${name(id)} still has ${on.length > 0 || row.size === 1 ? level : "access"} on ${place.text} through another share.`;
    });
    if (own.length <= 3) lines.push(...own.map(line.change));
    else {
      const them = who(still.keys());
      const all = new Set([...still.values()].flatMap((row) => [...row.keys()]));
      const whole = [...all].filter((key) => top.has(key));
      const place = whole.length > 0 ? where(whole).text : where(all).text;
      lines.push(line.change(`${them.text} still have access through other shares, on ${place}.`));
      lines.push(...own.map(line.detail));
    }
  }

  // ── Websites, ports and Sites ──
  const strangers = { internet: "Anyone on the internet", login: "Anyone who signs in" };
  const doors = new Map<string, { readonly opens: boolean; readonly at: string[] }>();
  for (const { way, place, was } of opened) {
    const card = after.display.cards.get(place.targetId as never)!;
    const hosts = way.does.includes("website") ? cardHostnames(card) : [];
    const whom = strangers[way.open ?? was!];
    const text = `${whom} can ${way.open === null ? "no longer " : ""}${hosts.length > 0 ? "open $" : way.does}`;
    const row = doors.get(text) ?? { opens: way.open !== null, at: [] };
    row.at.push(...(hosts.length > 0 ? hosts : [names.card(place.targetId).text]));
    doors.set(text, row);
  }
  for (const [text, { opens, at }] of doors)
    // What opens to strangers has its name, however many there are.
    if (opens) lines.push(line.open(`${fill(text, inOrder(at).join(", "))}.`));
    else {
      const what = crowd(at, things("address", "addresses"));
      lines.push(...told(`${fill(text, what.text)}.`, [what]));
    }
  const omitted = new Map<
    string,
    { readonly who: MemberId; readonly why: string; readonly sites: Set<string> }
  >();
  const cannot = new Set<string>();
  for (const [id, reason] of after.projection.omitted) {
    if (!affected.has(id)) continue;
    bound.push(id);
    const wire = after.display.wires.get(id)!;
    // Without a website there is nothing that somebody would miss.
    const sites = impactTargets(after.display, [asTarget(wire)], null).flatMap((target) => {
      const card = target.targetKind === "card" ? after.display.cards.get(target.targetId) : undefined;
      return card ? cardHostnames(card) : [];
    });
    for (const leaf of after.display.leavesOf.get(wire.who) ?? []) cannot.add(leaf);
    if (sites.length === 0 || (id !== edited && before.projection.omitted.get(id) === reason)) continue;
    const key = canonicalJson([wire.who, reason]);
    const row = omitted.get(key) ?? { who: wire.who, why: NO_ADDRESS[reason], sites: new Set() };
    for (const site of sites) row.sites.add(site);
    omitted.set(key, row);
  }
  for (const { who: id, why, sites } of omitted.values()) {
    const what = crowd(sites, things("website"));
    lines.push(
      ...told(`${name(id)} cannot open ${what.text} with this share: ${why}. Everything in kitshn works.`, [
        what,
      ]),
    );
  }
  for (const [text, { ids, places }] of passed) {
    // The line above says already why.
    if (text.startsWith("can no longer")) for (const id of ids) if (cannot.has(id)) ids.delete(id);
    if (ids.size === 0) continue;
    const [them, what] = [who(ids), crowd(places, things("card"))];
    lines.push(...told(`${them.text} ${fill(text, what.text)}.`, [them, what]));
  }
  return { lines, bound };
}
