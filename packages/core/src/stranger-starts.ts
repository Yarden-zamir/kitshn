// `access/signed-in`: an upload to a Site can start a command on a machine (`site.uploaded`), and strangers can upload to
// a Site that is open to them. One rule says who of them can start what, for the page of a request and for the map. Pure
// and free of `effect`.
import { uploadRulesOf } from "./active-features.ts";
import type { UploadsConfig } from "./active-site.ts";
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
  readonly where: Pick<SubscriptionSpec["where"], "subject">;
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
  /** A new Site that takes uploads without a limit. `who`: whoever gets a share of it without a condition. */
  | {
      readonly newSite: {
        readonly cardId: string;
        readonly roomId: string;
        readonly onEdge: boolean;
        readonly who: readonly string[];
      };
    };

/** `change`: also the finished map itself. */
function after(graph: Graph, change: StartChange | Graph): Graph {
  if ("cards" in change) return change;
  if ("uploads" in change) {
    const { cardId, create, maxTotalBytes } = change.uploads;
    const card = graph.cards.get(cardId as CardId);
    if (card === undefined) return graph;
    const uploads = { enabled: true, create, ...(maxTotalBytes !== undefined && { maxTotalBytes }) };
    const data = { version: 1, config: { uploads }, grantedBy: null };
    const next = { ...card, capabilities: { ...card.capabilities, data } };
    return { ...graph, cards: new Map(graph.cards).set(card.id, next) };
  }
  if ("newSite" in change) {
    const { cardId, roomId, onEdge, who } = change.newSite;
    const of = (config: object) => ({ version: 1, config, grantedBy: null });
    const capabilities = {
      workload: of({ driver: "site" }),
      data: of({ uploads: { enabled: true } }),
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
    const { create } = uploadRulesOf(uploads);
    const may = (level: Level | null) => level !== null && atLeast(level, create);
    const { grants } = effectiveAudience(graph, cardTarget(card.id), now);
    if (grants.some((each) => each.leafId === EVERYONE_MEMBER_ID && isFullGrant(each) && may(each.level)))
      sites.set(card.id, "everyone");
    else if (may(signedInLevel(graph, card.id, now))) sites.set(card.id, "signed-in");
  }
  return sites;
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

export interface StrangerStart<H> {
  readonly cardId: CardId;
  readonly who: Strangers;
  readonly handler: H;
}
/** Who of the strangers can start what, or with `change` what it newly lets them start. */
export function strangersStart<H extends UploadHandler>(
  graph: Graph,
  now: number,
  /** Runs only when strangers can upload: it reads the database. */
  handlers: () => readonly H[],
  change?: StartChange | Graph,
): readonly StrangerStart<H>[] {
  const next = change ? after(graph, change) : graph;
  const sites = reached(next, now, false);
  if (sites.size === 0) return [];
  const uploads = handlers().filter(({ on }) => on === "site.uploaded");
  const starts = (map: Graph, open: ReadonlyMap<CardId, Strangers>) =>
    [...open].flatMap(([cardId, who]) =>
      uploads
        .filter((handler) => startsFrom(map, map.cards.get(cardId)!, handler))
        .map((handler) => ({ cardId, who, handler })),
    );
  // A Site can also come to a Room whose handler it did not start before, with the same people.
  const had = next === graph ? [] : starts(graph, reached(graph, now, false));
  return starts(next, sites).filter(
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
/** One sentence, never shortened. `site`: its name, where the reader cannot tell which Site it is. */
export function startSaid(
  { who, handler }: Pick<StrangerStart<UploadRun>, "who" | "handler">,
  nameOf: MachineName,
  site: Said | null = null,
): Said {
  return said`${people(who)} can start ${starts(handler, nameOf)}, with a file that they upload${toSite(site)}.`;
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
/** The same for a handler that a recipe brings, whoever may upload: its first deploy can still change who that is. */
export const recipeStartSaid = (handler: UploadRun, nameOf: MachineName): Said =>
  said`A file that somebody uploads to this Site can start ${starts(handler, nameOf)}.`;
