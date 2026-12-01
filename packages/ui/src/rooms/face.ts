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

/** Fallback icons for the built-in card kinds. A plugin card names its own icon in its body. */
const KIND_ICONS: Partial<Record<string, IconName>> = {
  admin: "admin",
  place: "machine",
  "compose-app": "stack",
  "cf-app": "cloud",
  file: "file",
  site: "globe",
  "secret-store": "lock",
  "value-store": "database",
  "local-port": "plug",
  port: "game",
  repo: "branch",
  t3code: "bot",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

const iconOf = (own: string | null, kind: string): CardIcon =>
  own !== null ? { kind: "text", text: own } : { kind: "glyph", name: KIND_ICONS[kind] ?? "card" };

/** Plugin capability 1 (title, icon, status) read from the opaque card body, with safe fallbacks. */
export function cardFace(card: Card): CardFace {
  const body = isRecord(card.body) ? card.body : {};
  return {
    title: text(body.title) ?? card.id,
    icon: iconOf(text(body.icon), card.kind),
    status: DOT_STATES.find((state) => state === body.status) ?? "unknown",
    address: text(body.address),
  };
}
