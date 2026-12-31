// The four views of the Rooms app (docs/v3/pillars.md, "Make ordinary tasks ordinary"): each answers one question
// about the same cards, Members and jobs. `map` is the home: the Rooms, as the Map or in another view (map-views/); the address keeps the open view (`#activity`), so a
// link or a reload lands on it.
import { REQUEST_ID, type AskId, type CardId, type RoomId } from "@kitshn/core/client";
import type { IconName } from "../primitives/Icons.tsx";
import { STORE_KEY, type MissingKey } from "../viewers/stores.ts";

export const VIEW_IDS = ["map", "inbox", "activity", "health"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

interface ViewMeta {
  readonly label: string;
  readonly icon: IconName;
  /** The question that the view answers, in the words of its heading. */
  readonly question: string;
  /** What else finds it in the palette. */
  readonly keywords?: string;
}

export const VIEWS: Readonly<Record<ViewId, ViewMeta>> = {
  map: { label: "Map", icon: "fit", question: "Where are my cards?" },
  inbox: { label: "Inbox", icon: "inbox", question: "What needs my decision?" },
  activity: {
    label: "Activity",
    icon: "clock",
    question: "What changed? What can I undo? Which releases are live?",
    keywords: "history jobs runs requests approvals audit",
  },
  health: {
    label: "Health",
    icon: "warn",
    question: "What needs attention?",
  },
};

/** Where a view opens, with an optional card on the map, or a card or Room in Activity. */
export interface ViewRoute {
  readonly view: ViewId;
  readonly cardId: CardId | null;
  readonly roomId?: RoomId;
  /** The keys that a deploy misses on the card. The address loses them once the card is open (`hashOfRoute`). */
  readonly add?: readonly MissingKey[];
  /** The run of an event, which the check of a commit links to. Its card opens with its log. */
  readonly run?: string;
}

export const MAP_ROUTE: ViewRoute = { view: "map", cardId: null };

const isViewId = (value: string): value is ViewId => (VIEW_IDS as readonly string[]).includes(value);

/** The keys of `?add=STRIPE_KEY,SITE_URL:plain`: names only, never a value. Anything else is left out. */
function missingKeys(query: string): readonly MissingKey[] {
  const keys = new Map<string, MissingKey>();
  for (const part of (new URLSearchParams(query).get("add") ?? "").split(",")) {
    const secret = !part.endsWith(":plain");
    const key = secret ? part : part.slice(0, -":plain".length);
    if (STORE_KEY.test(key) && !keys.has(key)) keys.set(key, { key, secret });
  }
  return [...keys.values()];
}

/**
 * The route of an address hash: `#card/riffle`, `#activity/riffle`, `#activity/room/games` or `#run/<id>`. The Inbox opens over the map,
 * so `#inbox` reads as the Inbox with no card. Anything else is the map.
 */
export function routeOfHash(hash: string): ViewRoute {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const slash = text.indexOf("/");
  const name = slash === -1 ? text : text.slice(0, slash);
  if (name === "run") {
    const run = text.slice(slash + 1);
    return slash !== -1 && REQUEST_ID.test(run) ? { ...MAP_ROUTE, run } : MAP_ROUTE;
  }
  if (name !== "card" && !isViewId(name)) return MAP_ROUTE;
  const [target = "", query = ""] = slash === -1 ? [] : text.slice(slash + 1).split("?", 2);
  let rest: string;
  try {
    rest = decodeURIComponent(name === "card" ? target : text.slice(name.length + 1));
  } catch {
    return MAP_ROUTE;
  }
  if (name === "card") {
    const add = missingKeys(query);
    return REQUEST_ID.test(rest)
      ? { view: "map", cardId: rest as CardId, ...(add.length > 0 && { add }) }
      : MAP_ROUTE;
  }
  if (name !== "activity" || rest === "") return { view: name, cardId: null };
  return rest.startsWith("room/")
    ? { view: name, cardId: null, roomId: rest.slice("room/".length) as RoomId }
    : { view: name, cardId: rest as CardId };
}

/** Only an explicit card link scopes the map. */
export function hashOfRoute(route: ViewRoute): string {
  if (route.run !== undefined) return `#run/${route.run}`;
  if (route.view === "map") return route.cardId === null ? "" : `#card/${encodeURIComponent(route.cardId)}`;
  if (route.roomId !== undefined) return `#${route.view}/room/${encodeURIComponent(route.roomId)}`;
  return route.cardId === null ? `#${route.view}` : `#${route.view}/${encodeURIComponent(route.cardId)}`;
}

/** What an address of this kitshn names: a request, a view or card of the map, or null for any other page. */
export function routeOfPath(
  url: URL,
): ViewRoute | { readonly askId: AskId; readonly account: boolean } | null {
  if (url.pathname === "/") return url.search === "" ? routeOfHash(url.hash) : null;
  const name = /^\/ask\/([^/]+)$/.exec(url.pathname)?.[1];
  // The consent of an app has a page of its own.
  if (name === undefined || /^(client|oauth)-/.test(name) || !["", "?request=1"].includes(url.search))
    return null;
  try {
    return { askId: decodeURIComponent(name) as AskId, account: url.search !== "" };
  } catch {
    return null;
  }
}
