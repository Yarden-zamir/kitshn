import { useSiteFace } from "./site-face.ts";
import { parseCardIcon, suppliedIcon, type Card } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { onComeBack } from "../lib/visible.ts";
import { useTilePrefs } from "../lib/prefs.ts";
import { Icon } from "../primitives/Icons.tsx";
import { cardFace, type CardIcon } from "./face.ts";
import { readyMeta, useSiteMeta, type SiteMeta, type SiteMetaStore } from "./site-meta.ts";

export const glyph = (icon: CardIcon) =>
  icon.kind === "glyph" ? <Icon name={icon.name} /> : <span className="glyph-text">{icon.text}</span>;

export const faviconUrl = (meta?: SiteMeta | null) =>
  meta?.faviconUrl?.startsWith("/api/") ? meta.faviconUrl + "?v=" + meta.checkedAt : meta?.faviconUrl;

/** The icon of the website that a card shows: the one that somebody chose, or the automatic one unless this browser hides those. */
export const siteIcon = (card: Card, meta: SiteMeta | null | undefined, favicons: boolean): string | null => {
  const choice = parseCardIcon(card.icon);
  const shows =
    choice?.kind === "auto" ? favicons : choice?.kind === "favicon" && meta?.faviconSource === "site";
  return shows ? (faviconUrl(meta) ?? null) : null;
};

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
  localOnly,
}: {
  readonly card: Card;
  readonly meta?: SiteMeta | null;
  readonly fallback?: CardIcon;
  readonly localOnly?: boolean;
}) {
  const prefs = useTilePrefs();
  const choice = parseCardIcon(card.icon);
  const basic = fallback ?? cardFace(card).icon;
  if (choice?.kind === "symbol")
    return (
      <span className="card-symbol" data-color={choice.color}>
        <Icon name={choice.symbol} />
      </span>
    );
  if (choice?.kind === "emoji") return <span className="glyph-text">{choice.text}</span>;
  if (choice?.kind === "cap") {
    const text = suppliedIcon(card, choice.key);
    return text ? <span className="glyph-text">{text}</span> : glyph(basic);
  }
  if (localOnly) return glyph(basic);
  const src = choice?.kind === "image" ? iconUrl(card) : siteIcon(card, meta, prefs.favicons);
  return src ? <ImageMark key={src} src={src} fallback={basic} /> : glyph(basic);
}

// Key by URL so a late decode can only update the image that started it.
export function ImageMark({ src, fallback }: { readonly src: string; readonly fallback: CardIcon }) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  // An image that a short outage broke loads again once somebody is back.
  useEffect(() => (status === "failed" ? onComeBack(() => setStatus("loading")) : undefined), [status]);
  return (
    <>
      {status !== "ready" && glyph(fallback)}
      {status !== "failed" && (
        <img
          className="favicon"
          src={src}
          alt=""
          draggable={false}
          hidden={status !== "ready"}
          onLoad={({ currentTarget }) => {
            currentTarget.decode().then(
              () => setStatus("ready"),
              () => setStatus("failed"),
            );
          }}
          onError={() => setStatus("failed")}
        />
      )}
    </>
  );
}

/** Use the existing metadata cache when the panel opens away from the tile. */
export function SiteCardMark({ card, siteMeta }: { readonly card: Card; readonly siteMeta: SiteMetaStore }) {
  const face = useSiteFace(card);
  const read = card.icon === null || card.icon === "favicon";
  const { state } = useSiteMeta(siteMeta, card.id, read ? face.address : null);
  return <CardMark card={card} meta={readyMeta(state)} fallback={face.icon} />;
}
