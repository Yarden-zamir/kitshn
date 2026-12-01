// The face of a card (plugin capability 1). Its own module, so the ask route reads card titles without the map code.
import type { Card } from "@kitshn/core/client";
import { DOT_STATES, type DotState } from "../primitives/Dot.tsx";

export interface CardFace {
  readonly title: string;
  readonly icon: string;
  readonly status: DotState;
  readonly address: string | null;
}

/** Fallback icons for the built-in card kinds. A plugin card names its own icon in its body. */
const KIND_ICONS: Partial<Record<string, string>> = {
  admin: "👑",
  place: "🖥",
  "compose-app": "🐳",
  "cf-app": "☁",
  file: "📄",
  site: "🌐",
  "secret-store": "🔐",
  "value-store": "🗃",
  "local-port": "🔌",
  port: "🎮",
  repo: "📦",
  t3code: "🤖",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

/** Plugin capability 1 (title, icon, status) read from the opaque card body, with safe fallbacks. */
export function cardFace(card: Card): CardFace {
  const body = isRecord(card.body) ? card.body : {};
  return {
    title: text(body.title) ?? card.id,
    icon: text(body.icon) ?? KIND_ICONS[card.kind] ?? "◻",
    status: DOT_STATES.find((state) => state === body.status) ?? "unknown",
    address: text(body.address),
  };
}
