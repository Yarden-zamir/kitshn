// The four views of the Rooms app (docs/v3/pillars.md, "Make ordinary tasks ordinary"): each answers one question
// about the same cards, Members and jobs. The Map stays the home; the address keeps the open view (`#activity`), so a
// link or a reload lands on it.
import { REQUEST_ID, type AskId, type CardId } from "@kitshn/core/client";
import type { IconName } from "../primitives/Icons.tsx";

export const VIEW_IDS = ["map", "inbox", "activity", "health"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

interface ViewMeta {
  readonly label: string;
  readonly icon: IconName;
  /** The question that the view answers, in the words of its heading. */
  readonly question: string;
}

export const VIEWS: Readonly<Record<ViewId, ViewMeta>> = {
  map: { label: "Map", icon: "fit", question: "Where are my cards?" },
  inbox: { label: "Inbox", icon: "inbox", question: "What needs my decision?" },
  activity: {
    label: "Activity",
    icon: "clock",
    question: "What changed? What can I undo? Which releases are live?",
  },
  health: {
    label: "Health",
    icon: "warn",
    question: "What needs attention?",
  },
};

/** Where a view opens, with an optional card on the map or in Activity. */
export interface ViewRoute {
  readonly view: ViewId;
  readonly cardId: CardId | null;
}

export const MAP_ROUTE: ViewRoute = { view: "map", cardId: null };

const isViewId = (value: string): value is ViewId => (VIEW_IDS as readonly string[]).includes(value);

/**
 * The route of an address hash: `#card/riffle` or `#activity/riffle`. The Inbox opens over the map,
 * so `#inbox` reads as the Inbox with no card. Anything else is the map.
 */
export function routeOfHash(hash: string): ViewRoute {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const slash = text.indexOf("/");
  const name = slash === -1 ? text : text.slice(0, slash);
  if (name !== "card" && !isViewId(name)) return MAP_ROUTE;
  let rest: string;
  try {
    rest = slash === -1 ? "" : decodeURIComponent(text.slice(slash + 1));
  } catch {
    return MAP_ROUTE;
  }
  if (name === "card") return REQUEST_ID.test(rest) ? { view: "map", cardId: rest as CardId } : MAP_ROUTE;
  return { view: name, cardId: name === "activity" && rest !== "" ? (rest as CardId) : null };
}

/** Only an explicit card link scopes the map. */
export function hashOfRoute(route: ViewRoute): string {
  if (route.view === "map") return route.cardId === null ? "" : `#card/${encodeURIComponent(route.cardId)}`;
  return route.cardId === null ? `#${route.view}` : `#${route.view}/${encodeURIComponent(route.cardId)}`;
}

/** What an address of this kitshn names: a request, a view or card of the map, or null for any other page. */
export function routeOfPath(
  url: URL,
): ViewRoute | { readonly askId: AskId; readonly account: boolean } | null {
  if (url.pathname === "/") return url.search === "" ? routeOfHash(url.hash) : null;
  const name = /^\/ask\/([^/]+)$/.exec(url.pathname)?.[1];
  // The consent of an app has a page of its own.
  if (name === undefined || name.startsWith("client-") || !["", "?request=1"].includes(url.search))
    return null;
  try {
    return { askId: decodeURIComponent(name) as AskId, account: url.search !== "" };
  } catch {
    return null;
  }
}
