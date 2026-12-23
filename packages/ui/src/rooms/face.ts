import { integrationLooks } from "@kitshn/core/plugin-names";
// The face of a card (plugin capability 1). Its own module, so the ask route reads card titles without the map code.
import {
  HIDDEN_PLACE,
  PLACE_EDGE_ID,
  unseenPlace,
  addressCapabilities,
  siteFile,
  workloadDriver,
  cardLook,
  externalPluginOf,
  lookConfig,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  isRecord,
} from "@kitshn/core/client";
import { DOT_STATES, type DotState } from "../primitives/Dot.tsx";
import type { IconName } from "../primitives/Icons.tsx";

/** A built-in look draws an ink icon; a plugin card may name its own icon text in its config. */
export type CardIcon =
  { readonly kind: "glyph"; readonly name: IconName } | { readonly kind: "text"; readonly text: string };

export interface CardFace {
  readonly title: string;
  readonly icon: CardIcon;
  readonly status: DotState;
  readonly address: string | null;
}

/**
 * The icon and spoken label of each card look (`cardLook`), and of the kitshn 2 types that an imported card keeps in
 * its `external:kitshn2` capability. A plugin card names its own icon in its config.
 */
const LOOKS: Partial<Record<string, { readonly icon: IconName; readonly label: string }>> = {
  place: { icon: "machine", label: "Machine" },
  "place-edge": { icon: "cloud", label: "Cloudflare edge" },
  compose: { icon: "stack", label: "Compose app" },
  "cf-worker": { icon: "cloud", label: "Cloudflare Worker" },
  file: { icon: "file", label: "File" },
  site: { icon: "globe", label: "Static site" },
  zone: { icon: "globe", label: "DNS zone" },
  vault: { icon: "lock", label: "Vault" },
  proxy: { icon: "plug", label: "API proxy" },
  "local-port": { icon: "plug", label: "Local port" },
  port: { icon: "game", label: "Port" },
  repo: { icon: "branch", label: "Repository" },
  actions: { icon: "bolt", label: "Actions" },
  plain: { icon: "card", label: "Card" },
  "kitshn.admin": { icon: "admin", label: "Admin" },
  page: { icon: "file", label: "Page" },
  "site.compose": { icon: "stack", label: "Compose app" },
  "site.worker": { icon: "cloud", label: "Cloudflare Worker" },
  "site.static": { icon: "globe", label: "Static site" },
  "site.live": { icon: "plug", label: "Live site" },
  "repo.group": { icon: "branch", label: "Repository group" },
  ...integrationLooks,
};

/** What a card is, for its icon and label: its look, place-edge, or the kitshn 2 type of an imported card. */
export function lookOf(card: Card): string {
  if (card.id === PLACE_EDGE_ID) return "place-edge";
  const look = cardLook(card);
  const type = lookConfig(card)["type"];
  return externalPluginOf(look) !== null && typeof type === "string" && LOOKS[type] !== undefined
    ? type
    : look;
}

/** The spoken name of a card look: `Compose app` for `compose`; an unknown one reads as its own words. */
export function lookName(look: string): string {
  const known = LOOKS[look]?.label;
  if (known !== undefined) return known;
  const words = [...(externalPluginOf(look) ?? look)]
    .map((char) => ("-._".includes(char) ? " " : char))
    .join("")
    .split(" ")
    .filter(Boolean)
    .join(" ");
  return words === "" ? look : words.charAt(0).toUpperCase() + words.slice(1);
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
/** The first entry of a list, or the value itself, as trimmed text. */
const firstText = (value: unknown): string | null => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
};

/**
 * The web address of a card body, in the order of `cardAddress` in packages/edge/src/v3/kernel/site-meta.ts:
 * `address` (imported v2 cards), `url`, `hostname`, `hostnames[0]`, then the v2 copy `v2.addresses[0]`.
 */
const addressOf = (body: Record<string, unknown>, v2: Record<string, unknown> | null) =>
  firstText(body.address) ??
  firstText(body.url) ??
  firstText(body.hostname) ??
  firstText(body.hostnames) ??
  firstText(v2?.addresses);

/** The same first address as the Worker, with the capability that supplied it. */
export function cardWebsite(card: Card) {
  for (const { key, config } of addressCapabilities(card)) {
    const address = addressOf(config, isRecord(config.v2) ? config.v2 : null);
    if (address)
      return {
        address,
        provider:
          key === "workload"
            ? lookName(siteFile(card) !== null ? "file" : (workloadDriver(card) ?? "workload"))
            : lookName(key),
      };
  }
  return null;
}

const iconOf = (own: string | null, look: string): CardIcon =>
  own !== null ? { kind: "text", text: own } : { kind: "glyph", name: LOOKS[look]?.icon ?? "card" };

const statusOf = (raw: string | null): DotState => {
  if (raw === "running") return "online";
  return DOT_STATES.find((state) => state === raw) ?? "unknown";
};

/** How the map names the place of a card, also one whose card this viewer does not get. Null: the card has no place. */
export function placeLabel(graph: Pick<Graph, "cards">, placeId: string | null): string | null {
  if (placeId === null) return null;
  const place = graph.cards.get(placeId as CardId);
  return place === undefined ? (unseenPlace(placeId) ?? HIDDEN_PLACE) : cardFace(place).title;
}

/** The face of a card (title, icon, status, address): its name, and the config of its look, with fallbacks for v2 cards. */
export function cardFace(card: Card): CardFace {
  const body: Record<string, unknown> = lookConfig(card);
  const v2 = isRecord(body.v2) ? body.v2 : null;
  return {
    title: text(card.name) ?? text(v2?.name) ?? card.id,
    icon: iconOf(text(body.icon), lookOf(card)),
    // place-edge is Cloudflare itself: always online, with no daemon to report a status.
    status: card.id === PLACE_EDGE_ID ? "online" : statusOf(text(body.status) ?? text(v2?.status)),
    address: cardWebsite(card)?.address ?? null,
  };
}

/** A partial map can omit the Member. Keep the name supplied with the event in that case. */
export const memberName = (graph: Graph, id: string, fallback = id) =>
  graph.members.get(id as MemberId)?.name ?? fallback;

export function cardTitle(graph: Graph | undefined, id: string): string {
  const card = graph?.cards.get(id as CardId);
  return card ? cardFace(card).title : id;
}

/** Keep the exact destination visible when a choice can write to one of several like-named cards. */
export function cardReference(graph: Graph | undefined, id: string): string {
  const title = cardTitle(graph, id);
  return title === id ? title : `${title} (${id})`;
}

/** The look of a card that may be missing, as `cardLook` names it. */
export const maybeLook = (card: Card | undefined | null) =>
  card === undefined || card === null ? undefined : cardLook(card);
