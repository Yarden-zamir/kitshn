import type { Card } from "@kitshn/core/client";
import { useState } from "react";
import { useUiPrefs } from "../lib/prefs.ts";
import { Icon } from "../primitives/Icons.tsx";
import { cardFace, type CardIcon } from "./face.ts";
import { CARD_ICON_SYMBOLS as ICON_SYMBOLS } from "@kitshn/core/client";
import { readyMeta, useSiteMeta, type SiteMeta, type SiteMetaStore } from "./site-meta.ts";

export const glyph = (icon: CardIcon) =>
  icon.kind === "glyph" ? <Icon name={icon.name} /> : <span className="glyph-text">{icon.text}</span>;

export const faviconUrl = (meta?: SiteMeta | null) =>
  meta?.faviconUrl?.startsWith("/api/") ? meta.faviconUrl + "?v=" + meta.checkedAt : meta?.faviconUrl;

export const iconUrl = (card: Card) => {
  // The demo has no server and keeps its local previews only until the tab closes.
  if (card.icon?.startsWith("image:blob:")) return card.icon.slice("image:".length);
  return `/api/cards/${encodeURIComponent(card.id)}/icon?v=${encodeURIComponent(card.icon ?? "")}`;
};

/** The same icon at every map size. A broken image always leaves the card's own glyph. */
export function CardMark({
  card,
  meta,
  fallback,
}: {
  readonly card: Card;
  readonly meta?: SiteMeta | null;
  readonly fallback?: CardIcon;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const prefs = useUiPrefs();
  const choice = card.icon;
  const basic = fallback ?? cardFace(card).icon;
  if (choice?.startsWith("symbol:")) {
    const [, name, color] = choice.split(":");
    const symbol = ICON_SYMBOLS.find((item) => item === name);
    if (symbol)
      return (
        <span className="card-symbol" data-color={color}>
          <Icon name={symbol} />
        </span>
      );
  }
  if (choice?.startsWith("emoji:")) return <span className="glyph-text">{choice.slice(6)}</span>;
  const auto = choice === null && prefs.favicons;
  const website = choice === "favicon" && meta?.faviconSource === "site";
  const src = choice?.startsWith("image:") ? iconUrl(card) : website || auto ? faviconUrl(meta) : null;
  return !src || broken === src ? (
    glyph(basic)
  ) : (
    <img
      className="favicon"
      src={src}
      alt=""
      draggable={false}
      decoding="async"
      onError={() => setBroken(src)}
    />
  );
}

/** Use the existing metadata cache when the panel or palette opens away from the tile. */
export function SiteCardMark({ card, siteMeta }: { readonly card: Card; readonly siteMeta: SiteMetaStore }) {
  const face = cardFace(card);
  const read = card.icon === null || card.icon === "favicon";
  const { state } = useSiteMeta(siteMeta, card.id, read ? face.address : null);
  return <CardMark card={card} meta={readyMeta(state)} fallback={face.icon} />;
}
