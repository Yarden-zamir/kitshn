// `access/signed-in`: an upload to a Site can start a command on a machine (`site.uploaded`), and so can a new row
// (`site.submitted`). Strangers can add both to a Site that is open to them. One rule says who of them can start what, for
// the page of a request and for the map. Pure and free of `effect`.
import { hasActiveFeatures, uploadRulesOf } from "./active-features.ts";
import type { ActiveConfig, CollectionConfig, DEFAULT_ROW_RULES, UploadsConfig } from "./active-site.ts";
import { joined, said, sizeText, type Said } from "./ask-inputs.ts";
import { effectiveAudience, isFullGrant } from "./audience.ts";
import { KERNEL_SETS } from "./auto-sets.ts";
import { capabilityConfig } from "./card.ts";
import type { SubscriptionSpec } from "./event-ops.ts";
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  cardTarget,
  isMachineCard,
  machinePlace,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type Target,
  type Wire,
  type WireId,
} from "./model.ts";
import { resolveRunOnRef } from "./run-on.ts";
import { signedInLevel, takesSignedIn } from "./signed-in.ts";
import { quotaOf } from "./usage.ts";
import { noDayLimit, visitorLimitsOf, visitorLimitsSaid, type VisitorLimits } from "./visitor-limits.ts";

type CreateRule = NonNullable<NonNullable<CollectionConfig["rules"]>["create"]>;
/** As `DEFAULT_ROW_RULES`, which needs `effect`. */
const DEFAULT_CREATE: (typeof DEFAULT_ROW_RULES)["create"] = "use";

/** `everyone` needs no login, so it covers `signed-in` too. */
export type Strangers = "everyone" | "signed-in";

/** What a handler runs, and where. */
export interface UploadRun {
  readonly handler:
    | { readonly kind: "command"; readonly run: string }
    | { readonly kind: "recipe"; readonly export: string }
    | { readonly kind: "op"; readonly op: string };
  readonly runOn?: SubscriptionSpec["runOn"] | undefined;
}
/** What decides about a handler that stands on the map. */
export interface UploadHandler extends UploadRun {
  readonly on: SubscriptionSpec["on"];
  readonly where: Pick<SubscriptionSpec["where"], "subject" | "match">;
}

/** A change of the map before somebody makes it. A grant has no limits: one with limits gives strangers no Site. */
export type StartChange =
  | {
      readonly grant: {
        readonly targetKind: Target["targetKind"];
        readonly targetId: string;
        readonly who: readonly string[];
        readonly level: Level;
      };
    }
  | {
      readonly uploads: {
        readonly cardId: string;
        readonly create: Level;
        readonly maxTotalBytes?: number | undefined;
      };
    }
  /** `create`: who may add a row, by collection. */
  | {
      readonly rows: {
        readonly cardId: string;
        readonly create: Readonly<Record<string, CreateRule>>;
      };
    }
  /** A new Site. `who`: whoever gets a share of it without a condition. */
  | {
      readonly newSite: {
        readonly cardId: string;
        readonly roomId: string;
        readonly onEdge: boolean;
        readonly who: readonly string[];
        /** It takes uploads, and nothing limits all of them together. */
        readonly unlimited: boolean;
        /** It is an Active Site, with these limits. */
        readonly limits?: VisitorLimits | undefined;
      };
    };

/** `change`: also the finished map itself. */
function after(graph: Graph, change: StartChange | Graph): Graph {
  if ("cards" in change) return change;
  if ("uploads" in change || "rows" in change) {
    const { cardId } = "rows" in change ? change.rows : change.uploads;
    const card = graph.cards.get(cardId as CardId);
    if (card === undefined) return graph;
    let more: object;
    if ("rows" in change) {
      const rules = Object.entries(change.rows.create).map(([name, create]) => [name, { rules: { create } }]);
      more = { collections: Object.fromEntries(rules) };
    } else {
      const { create, maxTotalBytes } = change.uploads;
      more = { uploads: { enabled: true, create, ...(maxTotalBytes !== undefined && { maxTotalBytes }) } };
    }
    const data = { version: 1, config: { ...capabilityConfig(card, "data"), ...more }, grantedBy: null };
    const next = { ...card, capabilities: { ...card.capabilities, data } };
    return { ...graph, cards: new Map(graph.cards).set(card.id, next) };
  }
  if ("newSite" in change) {
    const { cardId, roomId, onEdge, who, unlimited, limits } = change.newSite;
    const of = (config: object) => ({ version: 1, config, grantedBy: null });
    const capabilities = {
      workload: of({ driver: "site" }),
      data: of({
        ...(unlimited && { uploads: { enabled: true } }),
        ...(limits && { state: true, visitorLimits: limits }),
      }),
    };
    const card = { id: cardId, roomId, placeId: onEdge ? null : "a machine", links: [], capabilities };
    const cards = new Map(graph.cards).set(cardId as CardId, card as unknown as Card);
    const grant = { targetKind: "card", targetId: cardId, who, level: "use" } as const;
    return after({ ...graph, cards }, { grant });
  }
  const { targetKind, targetId, level } = change.grant;
  const on = { targetKind, targetId } as Target;
  const wires = change.grant.who
    .filter((id) => graph.members.has(id as Wire["who"]))
    .map((id): Wire => ({
      ...on,
      id: `(new) ${id}` as WireId,
      who: id as Wire["who"],
      level,
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    }));
  const key = targetKey(on);
  return {
    ...graph,
    wiresOn: new Map(graph.wiresOn).set(key, [...(graph.wiresOn.get(key) ?? []), ...wires]),
  };
}

/** The widest group of strangers with this level on the Site, or null. */
function strangersWith(graph: Graph, id: CardId, now: number, level: Level): Strangers | null {
  const may = (held: Level | null) => held !== null && atLeast(held, level);
  const { grants } = effectiveAudience(graph, cardTarget(id), now);
  if (grants.some((each) => each.leafId === EVERYONE_MEMBER_ID && isFullGrant(each) && may(each.level)))
    return "everyone";
  return may(signedInLevel(graph, id, now)) ? "signed-in" : null;
}

/**
 * The Sites that strangers can upload to, with the widest group of them. `unlimited`: only those where nothing limits
 * all uploads together.
 */
function reached(graph: Graph, now: number, unlimited: boolean): Map<CardId, Strangers> {
  const sites = new Map<CardId, Strangers>();
  for (const card of graph.cards.values()) {
    const uploads = capabilityConfig(card, "data")?.["uploads"] as UploadsConfig | undefined;
    if (uploads?.enabled !== true) continue;
    if (unlimited && uploads.maxTotalBytes !== undefined) continue;
    const who = strangersWith(graph, card.id, now, uploadRulesOf(uploads).create);
    if (who !== null) sites.set(card.id, who);
  }
  return sites;
}

/** What strangers can add to a Site, by which event it starts something. `collection`: for a new row. */
interface Door {
  readonly cardId: CardId;
  readonly who: Strangers;
  readonly on: "site.uploaded" | "site.submitted";
  readonly collection?: string;
}
function doors(graph: Graph, now: number): readonly Door[] {
  const open: Door[] = [...reached(graph, now, false)].map(([cardId, who]) => ({
    cardId,
    who,
    on: "site.uploaded",
  }));
  for (const card of graph.cards.values()) {
    const collections = capabilityConfig(card, "data")?.["collections"] as ActiveConfig["collections"];
    for (const [collection, { rules }] of Object.entries(collections ?? {})) {
      const create = rules?.create ?? DEFAULT_CREATE;
      const who = create === "none" ? null : strangersWith(graph, card.id, now, create);
      if (who !== null) open.push({ cardId: card.id, who, on: "site.submitted", collection });
    }
  }
  return open;
}
/** The Sites where `change` lets more strangers add a file or a row. Only there it can start something new. */
export function opensDoors(graph: Graph, now: number, change: StartChange): ReadonlySet<CardId> {
  const before = doors(graph, now);
  const had = (door: Door) =>
    before.some(
      ({ cardId, on, collection, who }) =>
        cardId === door.cardId &&
        on === door.on &&
        collection === door.collection &&
        (who === "everyone" || who === door.who),
    );
  return new Set(doors(after(graph, change), now).flatMap((door) => (had(door) ? [] : [door.cardId])));
}

/** The Sites that strangers can upload to, or with `change` only the ones that it opens to more of them. */
export function openUploads(
  graph: Graph,
  now: number,
  change?: StartChange | Graph,
  unlimited = false,
): ReadonlyMap<CardId, Strangers> {
  const before = reached(graph, now, unlimited);
  if (change === undefined) return before;
  const sites = reached(after(graph, change), now, unlimited);
  for (const [id, who] of before) if (who === "everyone" || who === sites.get(id)) sites.delete(id);
  return sites;
}

/** Whether a subject covers the card: the card itself, or its Room or the Room of its Folder. */
export function coversCard(
  graph: Graph,
  { id, roomId }: Card,
  subject: SubscriptionSpec["where"]["subject"],
): boolean {
  if (typeof subject === "string") return subject === id;
  return roomId === subject.room || graph.rooms.get(roomId)?.parentRoomId === subject.room;
}

type Handler = Pick<UploadHandler, "on" | "where"> & { readonly handler: { readonly kind: string } };

/**
 * Whether the handler covers the card and gets none of its new files: a Site on a machine keeps them there, and one
 * `runOn` cannot follow a whole Room to the machine of each Site.
 */
export const missesFiles = (graph: Graph, card: Card, { on, where: { subject }, handler }: Handler) =>
  on === "site.uploaded" &&
  handler.kind !== "op" &&
  typeof subject !== "string" &&
  machinePlace(card) !== null &&
  coversCard(graph, card, subject);
/** What to do instead. The reader can be somebody who does not see the machine. */
export const missedFilesText = (cardIds: readonly string[]) =>
  `${cardIds.join(", ")} ${cardIds.length === 1 ? "keeps its" : "keep their"} new files on a machine, so a handler of a whole Room gets none of them. Make a handler for each such Site: where.subject names the Site, and runOn its machine.`;

/** Whether an event of the card can start the handler. */
export const startsFrom = (graph: Graph, card: Card, handler: Handler): boolean =>
  coversCard(graph, card, handler.where.subject) && !missesFiles(graph, card, handler);

/** Whether a file or a row that comes this way starts the handler. */
const opensTo = (graph: Graph, door: Door, handler: UploadHandler) => {
  const wanted = handler.where.match?.["collection"];
  return (
    handler.on === door.on &&
    (door.collection === undefined || wanted === undefined || wanted === door.collection) &&
    startsFrom(graph, graph.cards.get(door.cardId)!, handler)
  );
};

export interface StrangerStart<H> {
  readonly cardId: CardId;
  readonly who: Strangers;
  readonly handler: H;
}
/** Who of the strangers can start what, or with `change` what it newly lets them start. */
export function strangersStart<H extends UploadHandler>(
  graph: Graph,
  now: number,
  /** Runs only when strangers can add something: it reads the database. */
  handlers: () => readonly H[],
  change?: StartChange | Graph,
): readonly StrangerStart<H>[] {
  const next = change ? after(graph, change) : graph;
  const open = doors(next, now);
  if (open.length === 0) return [];
  const all = handlers();
  const starts = (map: Graph, open: readonly Door[]) => {
    const found: StrangerStart<H>[] = [];
    // Several collections can start the same handler. The widest group counts, and it is said once.
    for (const door of open.toSorted((a, b) => Number(b.who === "everyone") - Number(a.who === "everyone")))
      for (const handler of all.filter((each) => opensTo(map, door, each)))
        if (!found.some((each) => each.cardId === door.cardId && each.handler === handler))
          found.push({ cardId: door.cardId, who: door.who, handler });
    return found;
  };
  // A Site can also come to a Room whose handler it did not start before, with the same people.
  const had = next === graph ? [] : starts(graph, doors(graph, now));
  return starts(next, open).filter(
    (each) =>
      !had.some(
        ({ cardId, who, handler }) =>
          cardId === each.cardId && handler === each.handler && (who === "everyone" || who === each.who),
      ),
  );
}

/** A command that this reader may not read (K-2111). Who controls the card still sees that it is one. */
export const HIDDEN_RUN = "(a command that you cannot read)";

/** A machine or a group of machines by its name. null: the reader may not see it. */
export type MachineName = (ref: string) => { readonly name: Said; readonly group: boolean } | null;

/**
 * The names of the machines that `runOn` holds, found as a run finds them. Both functions answer null for what stays
 * hidden. The map of a person can hold a machine without its Member, so its card counts first.
 */
export const machineNames =
  (
    graph: Graph,
    cardName: (id: string) => Said | null,
    groupName: (id: string) => Said | null,
  ): MachineName =>
  (ref) => {
    const card = graph.cards.get(ref as CardId);
    const found = resolveRunOnRef(graph, ref);
    const member = "problem" in found ? undefined : graph.members.get(found.member);
    let id = card && isMachineCard(card) ? card.id : null;
    if (member?.kind === "leaf" && member.verifier === "place") id = member.externalId as CardId;
    const name = id !== null ? cardName(id) : member ? groupName(member.id) : null;
    return name && { name, group: id === null };
  };

function machines(runOn: UploadRun["runOn"], nameOf: MachineName): Said | null {
  if (runOn === undefined) return null;
  const all = typeof runOn === "object" && "allOf" in runOn;
  const refs: readonly string[] =
    typeof runOn === "string" ? [runOn] : all ? runOn.allOf : (runOn as string[]);
  const names = refs.map(nameOf);
  if (!names.every((each) => each !== null)) return null;
  return all
    ? said`a machine of ${joined(
        names.map(({ name }) => name),
        " and ",
      )}`
    : joined(
        names.map(({ name, group }) => (group ? said`a machine of ${name}` : name)),
        " or ",
      );
}

function starts({ handler, runOn }: UploadRun, nameOf: MachineName): Said {
  if (handler.kind === "op") return said`the operation ${handler.op} in kitshn`;
  const where = machines(runOn, nameOf);
  if (where === null) return said`something that you cannot see`;
  return handler.kind === "recipe"
    ? said`the recipe function ${handler.export} on ${where}`
    : handler.run === HIDDEN_RUN
      ? said`a command on ${where} that you cannot read`
      : said`${handler.run} on ${where}`;
}

export const STRANGERS: Readonly<Record<Strangers, string>> = {
  everyone: "Anyone on the internet",
  "signed-in": KERNEL_SETS.signedIn.name,
};

const people = (who: Strangers) =>
  who === "everyone" ? said`Anyone on the internet` : said`Anyone who signs in`;
const toSite = (site: Said | null) => (site === null ? said`` : said` to ${site}`);
/** What somebody adds to a Site to start the handler. */
type Started = UploadRun & { readonly on?: UploadHandler["on"] | undefined };
/** One sentence, never shortened. `site`: its name, where the reader cannot tell which Site it is. */
export function startSaid(
  { who, handler }: Pick<StrangerStart<Started>, "who" | "handler">,
  nameOf: MachineName,
  site: Said | null = null,
): Said {
  const what = handler.on === "site.submitted" ? said`a row that they add` : said`a file that they upload`;
  return said`${people(who)} can start ${starts(handler, nameOf)}, with ${what}${toSite(site)}.`;
}
/** One line for each Site that `change` first lets strangers fill. `siteOf`: as `site` of `startSaid`. */
export const unlimitedSaid = (
  graph: Graph,
  now: number,
  change: StartChange | Graph,
  siteOf: (id: CardId) => Said | null,
): readonly Said[] =>
  [...openUploads(graph, now, change, true)].map(([id, who]) => {
    const cost = takesSignedIn(after(graph, change), cardTarget(id))
      ? said`Cloudflare charges for storage above ${sizeText(quotaOf("r2Bytes").limit)}.`
      : said`They can fill the disk of its machine.`;
    return said`${people(who)} can upload files${toSite(siteOf(id))}, with no limit on all of them together. ${cost}`;
  });
/** The Active Sites where strangers can write, with the widest group of them. */
function writable(graph: Graph, now: number): Map<CardId, Strangers> {
  const sites = new Map<CardId, Strangers>();
  const add = (id: CardId, who: Strangers | null) => {
    if (who !== null && sites.get(id) !== "everyone") sites.set(id, who);
  };
  for (const card of graph.cards.values())
    if (hasActiveFeatures(capabilityConfig(card, "data") as ActiveConfig | null))
      add(card.id, strangersWith(graph, card.id, now, "use"));
  for (const { cardId, who } of doors(graph, now)) add(cardId, who);
  return sites;
}
/** One line for each Site that `change` first lets strangers write to: how much they can (`visitorLimits`). */
export function limitsSaid(
  graph: Graph,
  now: number,
  change: StartChange | Graph,
  siteOf: (id: CardId) => Said | null,
): readonly Said[] {
  const next = after(graph, change);
  const before = writable(graph, now);
  return [...writable(next, now)].flatMap(([id, who]) => {
    if (before.get(id) === "everyone" || before.get(id) === who) return [];
    const limits = visitorLimitsOf((capabilityConfig(next.cards.get(id)!, "data") ?? {}) as ActiveConfig);
    const cost =
      limits.perDay === false && takesSignedIn(next, cardTarget(id)) ? said` ${noDayLimit}` : said``;
    return [said`${people(who)} can write${toSite(siteOf(id))}. ${visitorLimitsSaid(limits)}${cost}`];
  });
}
/** The same for a handler that a recipe brings, whoever may add a file or a row: its first deploy can still change who that is. */
export const recipeStartSaid = (handler: Started, nameOf: MachineName): Said =>
  handler.on === "site.submitted"
    ? said`A row that somebody adds to this Site can start ${starts(handler, nameOf)}.`
    : said`A file that somebody uploads to this Site can start ${starts(handler, nameOf)}.`;
