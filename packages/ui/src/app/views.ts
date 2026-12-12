// The five views of the Rooms app (docs/v3/pillars.md, "Make ordinary tasks ordinary"): each answers one question
// about the same cards, Members and jobs. The Map stays the home; the address keeps the open view (`#activity`), so a
// link or a reload lands on it.
import type { CardId } from "@kitshn/core/client";
import type { IconName } from "../primitives/Icons.tsx";

export const VIEW_IDS = ["map", "inbox", "activity", "releases", "health"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export interface ViewMeta {
  readonly label: string;
  readonly icon: IconName;
  /** The question that the view answers, in the words of its heading. */
  readonly question: string;
}

export const VIEWS: Readonly<Record<ViewId, ViewMeta>> = {
  map: { label: "Map", icon: "fit", question: "What exists, where is it, and who can reach it?" },
  inbox: { label: "Inbox", icon: "inbox", question: "What needs my decision?" },
  activity: {
    label: "Activity",
    icon: "clock",
    question: "What happened, what caused it, and what can I recover?",
  },
  releases: {
    label: "Releases",
    icon: "commit",
    question: "Which revision is active, and how did each deploy go?",
  },
  health: {
    label: "Health",
    icon: "warn",
    question: "Which machines, permissions, integrations and Actions need attention?",
  },
};

/** Where a view opens: the view, and in Activity or Releases the card that it starts on. */
export interface ViewRoute {
  readonly view: ViewId;
  readonly cardId: CardId | null;
}

export const MAP_ROUTE: ViewRoute = { view: "map", cardId: null };

const isViewId = (value: string): value is ViewId => (VIEW_IDS as readonly string[]).includes(value);

/**
 * The route of an address hash: `#releases`, `#releases/riffle` or `#activity/riffle`. The Inbox opens over the map,
 * so `#inbox` reads as the Inbox with no card. Anything else is the map.
 */
export function routeOfHash(hash: string): ViewRoute {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const slash = text.indexOf("/");
  const name = slash === -1 ? text : text.slice(0, slash);
  if (!isViewId(name)) return MAP_ROUTE;
  const rest = slash === -1 ? "" : decodeURIComponent(text.slice(slash + 1));
  const takesCard = name === "activity" || name === "releases";
  return { view: name, cardId: takesCard && rest !== "" ? (rest as CardId) : null };
}

/** The hash of a route; the map has none, so a plain address stays plain. */
export function hashOfRoute(route: ViewRoute): string {
  if (route.view === "map") return "";
  return route.cardId === null ? `#${route.view}` : `#${route.view}/${encodeURIComponent(route.cardId)}`;
}
