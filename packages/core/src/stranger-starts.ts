// `access/signed-in`: an upload to a Site can start a command on a machine (`site.uploaded`), and strangers can upload to
// a Site that is open to them. One rule says who of them can start what, for the page of a request and for the map. Pure
// and free of `effect`.
import { uploadRulesOf } from "./active-features.ts";
import type { UploadsConfig } from "./active-site.ts";
import { joined, said, type Said } from "./ask-inputs.ts";
import { effectiveAudience, isFullGrant } from "./audience.ts";
import { KERNEL_SETS } from "./auto-sets.ts";
import { capabilityConfig } from "./card.ts";
import type { SubscriptionSpec } from "./event-ops.ts";
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  cardTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "./model.ts";
import { signedInLevel, takesSignedIn } from "./signed-in.ts";

/** `everyone` needs no login, so it covers `signed-in` too. */
export type Strangers = "everyone" | "signed-in";

/** What decides about a handler here. The one of a recipe names no input, and no subject for the card of its app. */
export interface UploadHandler {
  readonly on: SubscriptionSpec["on"];
  readonly where: { readonly subject?: SubscriptionSpec["where"]["subject"] | undefined };
  readonly handler:
    | { readonly kind: "command"; readonly run: string }
    | { readonly kind: "recipe"; readonly export: string }
    | { readonly kind: "op"; readonly op: string };
  readonly runOn?: SubscriptionSpec["runOn"] | undefined;
  readonly fallback?: { readonly when: string; readonly op: string } | undefined;
}

type FullGrant = { readonly who: readonly string[]; readonly level: Level };
/** A change of the map before somebody makes it. A grant has no limits: one with limits gives strangers no Site. */
export type StartChange =
  | {
      readonly grant: { readonly targetKind: Target["targetKind"]; readonly targetId: string } & FullGrant;
    }
  | { readonly uploads: { readonly cardId: string; readonly create: Level } }
  /** The first deploy of a recipe. */
  | {
      readonly card: {
        readonly roomId: string;
        readonly create: Level;
        readonly wires: readonly FullGrant[];
        readonly handlers: readonly UploadHandler[];
      };
    };

const NEW_CARD = "(new)" as CardId;
const data = (create: Level) => ({
  data: { version: 1, config: { uploads: { enabled: true, create } }, grantedBy: null },
});

function withGrants(graph: Graph, on: Target, grants: readonly FullGrant[]): Graph {
  const wires = grants.flatMap(({ who, level }) =>
    who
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
      })),
  );
  const key = targetKey(on);
  return {
    ...graph,
    wiresOn: new Map(graph.wiresOn).set(key, [...(graph.wiresOn.get(key) ?? []), ...wires]),
  };
}

function after(graph: Graph, change: StartChange): Graph {
  if ("grant" in change) {
    const { targetKind, targetId, ...grant } = change.grant;
    return withGrants(graph, { targetKind, targetId } as Target, [grant]);
  }
  const put = (card: Card) => ({ ...graph, cards: new Map(graph.cards).set(card.id, card) });
  if ("uploads" in change) {
    const card = graph.cards.get(change.uploads.cardId as CardId);
    return card === undefined
      ? graph
      : put({ ...card, capabilities: { ...card.capabilities, ...data(change.uploads.create) } });
  }
  const { roomId, create, wires } = change.card;
  const capabilities = {
    workload: { version: 1, config: { driver: "site" }, grantedBy: null },
    ...data(create),
  };
  const card = { id: NEW_CARD, name: "", roomId: roomId as RoomId, placeId: null, links: [], capabilities };
  return withGrants(put(card as unknown as Card), cardTarget(NEW_CARD), wires);
}

/** The Sites that strangers can upload to, with the widest group of them. Only kitshn itself sends `site.uploaded`. */
function reached(graph: Graph, now: number): Map<CardId, Strangers> {
  const sites = new Map<CardId, Strangers>();
  for (const card of graph.cards.values()) {
    const uploads = capabilityConfig(card, "data")?.["uploads"] as UploadsConfig | undefined;
    if (uploads?.enabled !== true || !takesSignedIn(graph, cardTarget(card.id))) continue;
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
export function openUploads(graph: Graph, now: number, change?: StartChange): ReadonlyMap<CardId, Strangers> {
  if (change === undefined) return reached(graph, now);
  const before = reached(graph, now);
  const sites = reached(after(graph, change), now);
  for (const [id, who] of before) if (who === "everyone" || who === sites.get(id)) sites.delete(id);
  return sites;
}

/** Whether a subject covers the card: the card itself, or its Room or the Room of its Folder. */
export function coversCard(
  graph: Graph,
  { id, roomId }: Pick<Card, "id" | "roomId">,
  subject: SubscriptionSpec["where"]["subject"],
): boolean {
  if (typeof subject === "string") return subject === id;
  return roomId === subject.room || graph.rooms.get(roomId)?.parentRoomId === subject.room;
}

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
  change?: StartChange,
): readonly StrangerStart<H | UploadHandler>[] {
  const sites = openUploads(graph, now, change);
  if (sites.size === 0) return [];
  const news = change !== undefined && "card" in change ? change.card : null;
  const uploads = [...handlers(), ...(news?.handlers ?? [])].filter(({ on }) => on === "site.uploaded");
  return [...sites].flatMap(([cardId, who]) => {
    const card = graph.cards.get(cardId) ?? { id: cardId, roomId: news!.roomId as RoomId };
    return uploads
      .filter(({ where }) => coversCard(graph, card, where.subject ?? NEW_CARD))
      .map((handler) => ({ cardId, who, handler }));
  });
}

/** The command of a handler that only its subscriber reads (K-2111). Who controls the card still sees that it is one. */
export const HIDDEN_RUN = "(only its subscriber reads the command)";

/** A machine or a group of machines by its name. null: the reader may not see it. */
export type MachineName = (ref: string) => { readonly name: Said; readonly group: boolean } | null;

function machines(runOn: UploadHandler["runOn"], nameOf: MachineName): Said | null {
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

function what({ handler, runOn, fallback }: UploadHandler, nameOf: MachineName): Said | null {
  if (handler.kind === "op") return said`the operation ${handler.op} in kitshn`;
  const where = machines(runOn, nameOf);
  if (where === null) return null;
  const run =
    handler.kind === "recipe"
      ? said`the recipe function ${handler.export} on ${where}`
      : handler.run === HIDDEN_RUN
        ? said`a command on ${where} that only its subscriber can read`
        : said`${handler.run} on ${where}`;
  const offline = said`, or the operation ${fallback?.op ?? ""} in kitshn while no machine is online`;
  return fallback?.when === "all-offline" ? said`${run}${offline}` : run;
}

export const STRANGERS: Readonly<Record<Strangers, string>> = {
  everyone: "Anyone on the internet",
  "signed-in": KERNEL_SETS.signedIn.name,
};

/** One sentence, never shortened. `site`: its name, where the reader cannot tell which Site it is. */
export function startSaid(
  { who, handler }: Pick<StrangerStart<UploadHandler>, "who" | "handler">,
  nameOf: MachineName,
  site: Said | null = null,
): Said {
  const people = who === "everyone" ? said`Anyone on the internet` : said`Anyone who signs in`;
  const starts = what(handler, nameOf) ?? said`something that you cannot see`;
  return said`${people} can start ${starts}, with each file that they upload${site === null ? said`` : said` to ${site}`}.`;
}
