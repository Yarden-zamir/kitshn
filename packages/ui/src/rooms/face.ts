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

/** Fallback icons for the built-in and imported v2 card kinds. A plugin card names its own icon in its body. */
const KIND_ICONS: Partial<Record<string, IconName>> = {
  admin: "admin",
  "kitshn.admin": "admin",
  place: "machine",
  machine: "machine",
  "compose-app": "stack",
  "site.compose": "stack",
  "cf-app": "cloud",
  "site.worker": "cloud",
  file: "file",
  page: "file",
  folder: "folder",
  site: "globe",
  "site.static": "globe",
  "site.live": "plug",
  "secret-store": "lock",
  "value-store": "database",
  "local-port": "plug",
  port: "game",
  repo: "branch",
  "repo.group": "branch",
  t3code: "bot",
  "t3.app": "bot",
  "t3.agents": "bot",
  "claude-proxy.endpoint": "plug",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

const iconOf = (own: string | null, kind: string): CardIcon =>
  own !== null ? { kind: "text", text: own } : { kind: "glyph", name: KIND_ICONS[kind] ?? "card" };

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
