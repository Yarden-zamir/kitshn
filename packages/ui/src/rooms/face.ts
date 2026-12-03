// The face of a card (plugin capability 1). Its own module, so the ask route reads card titles without the map code.
import type { Card } from "@kitshn/core/client";
import { DOT_STATES, type DotState } from "../primitives/Dot.tsx";
import type { IconName } from "../primitives/Icons.tsx";

/** A built-in kind draws an ink icon; a plugin card may name its own icon text in its body. */
export type CardIcon =
  { readonly kind: "glyph"; readonly name: IconName } | { readonly kind: "text"; readonly text: string };

export interface CardFace {
  readonly title: string;
  readonly icon: CardIcon;
  readonly status: DotState;
  readonly address: string | null;
}

/**
 * The icon and spoken label of the built-in and imported v2 card kinds. A plugin card names its own icon in its body.
 * Limit: no plugin or registry gives kind labels to the browser, so this table holds them. Revisit when `/api/state`
 * lists the card kinds of the installed plugins.
 */
const KINDS: Partial<Record<string, { readonly icon: IconName; readonly label: string }>> = {
  admin: { icon: "admin", label: "Admin" },
  "kitshn.admin": { icon: "admin", label: "Admin" },
  place: { icon: "machine", label: "Machine" },
  machine: { icon: "machine", label: "Machine" },
  "compose-app": { icon: "stack", label: "Compose app" },
  "site.compose": { icon: "stack", label: "Compose app" },
  "cf-app": { icon: "cloud", label: "Cloudflare Worker" },
  "site.worker": { icon: "cloud", label: "Cloudflare Worker" },
  file: { icon: "file", label: "File" },
  page: { icon: "file", label: "Page" },
  folder: { icon: "folder", label: "Folder" },
  site: { icon: "globe", label: "Static site" },
  "site.static": { icon: "globe", label: "Static site" },
  "site.live": { icon: "plug", label: "Live site" },
  "secret-store": { icon: "lock", label: "Secret store" },
  "value-store": { icon: "database", label: "Value store" },
  "local-port": { icon: "plug", label: "Local port" },
  port: { icon: "game", label: "Port" },
  repo: { icon: "branch", label: "Repository" },
  "repo.group": { icon: "branch", label: "Repository group" },
  t3code: { icon: "bot", label: "T3 Code" },
  "t3.app": { icon: "bot", label: "T3 Code app" },
  "t3.agents": { icon: "bot", label: "T3 Code agents" },
  "claude-proxy.endpoint": { icon: "plug", label: "Claude proxy" },
};

/** The spoken name of a card kind: `Compose app` for `compose-app`; an unknown kind reads as its own words. */
export function kindLabel(kind: string): string {
  const known = KINDS[kind]?.label;
  if (known !== undefined) return known;
  const words = [...kind]
    .map((char) => ("-._".includes(char) ? " " : char))
    .join("")
    .split(" ")
    .filter(Boolean)
    .join(" ");
  return words === "" ? kind : words.charAt(0).toUpperCase() + words.slice(1);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

const iconOf = (own: string | null, kind: string): CardIcon =>
  own !== null ? { kind: "text", text: own } : { kind: "glyph", name: KINDS[kind]?.icon ?? "card" };

const statusOf = (raw: string | null): DotState => {
  if (raw === "running") return "online";
  return DOT_STATES.find((state) => state === raw) ?? "unknown";
};

/** Plugin capability 1 (title, icon, status) read from the opaque card body, with safe fallbacks for imported v2 bodies. */
export function cardFace(card: Card): CardFace {
  const body = isRecord(card.body) ? card.body : {};
  const v2 = isRecord(body.v2) ? body.v2 : null;
  const v2Addresses = Array.isArray(v2?.addresses) ? v2.addresses : null;
  const firstV2Address = v2Addresses ? text(v2Addresses[0]) : null;
  return {
    title: text(body.title) ?? text(body.name) ?? text(v2?.name) ?? card.id,
    icon: iconOf(text(body.icon), card.kind),
    status: statusOf(text(body.status) ?? text(v2?.status)),
    address: text(body.address) ?? firstV2Address,
  };
}
