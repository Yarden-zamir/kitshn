// The site part of the card panel: the live preview or the social preview of the card's address, and the Display
// settings of its tile (`ui_layout`).
import type { Card, Graph } from "@kitshn/core/client";
import { useContext, useState, type ReactNode } from "react";
import { PreviewViewer } from "../panels/Connection.tsx";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import {
  canTryLive,
  cardSpan,
  displayOf,
  frameSrc,
  resizeCard,
  setDisplay,
  SIZE_PRESETS,
  sizeKey,
} from "./display.ts";
import { cardFace } from "./face.ts";
import { SHOW_MODES, type CardDisplay, type Layout } from "./grid.ts";
import { SiteFrame, SiteSummary } from "./SitePreview.tsx";
import { readyMeta, useSiteMeta, type SiteMetaStore } from "./site-meta.ts";

export const REFRESH_TIP = "Read the site again: title, image, favicon and frame check.";

export interface CardSitePreviewProps {
  readonly card: Card;
  readonly address: string;
  readonly siteMeta: SiteMetaStore;
  readonly display: CardDisplay | undefined;
  readonly onNotice: (message: string) => void;
}

/** The card's site in the panel: a live frame when the site can load in one, else its social preview. */
export function CardSitePreview({ card, address, siteMeta, display, onNotice }: CardSitePreviewProps) {
  const { state, refresh } = useSiteMeta(siteMeta, card.id, address);
  const meta = readyMeta(state);
  /** The viewer asked for the summary over a frame that stays blank. */
  const [summary, setSummary] = useState(false);
  const title = cardFace(card).title;
  const openHref = addressUrl(address);
  const busy = state === null || state.status === "loading" || state.refreshing;
  const livePreview = display?.livePreview ?? "auto";
  const liveAllowed = canTryLive(address, meta, livePreview);
  const src = frameSrc(address, meta);
  const viewer = useContext(PreviewViewer);
  const [preview, setPreview] = useState<{
    viewer: string | undefined;
    card: string;
    src: string;
    at: number;
  }>();
  const attempt =
    preview && preview.viewer === viewer && preview.card === card.id && preview.src === src
      ? preview.at
      : undefined;

  const refreshButton = (
    <Tooltip content={REFRESH_TIP}>
      <Button
        size="sm"
        icon
        aria-label="Refresh site preview"
        disabled={busy}
        onClick={() =>
          refresh().catch((error: unknown) =>
            onNotice(`Could not refresh ${title}: ${error instanceof Error ? error.message : String(error)}`),
          )
        }
      >
        ↻
      </Button>
    </Tooltip>
  );

  let body: ReactNode;
  if (liveAllowed && src !== null && !summary)
    body = (
      <SiteFrame
        src={src}
        title={title}
        variant="detail"
        onAttempt={() => {
          if (!/[?#]/.test(src)) setPreview({ viewer, card: card.id, src, at: Date.now() });
        }}
        actions={
          <>
            {refreshButton}
            {openHref !== null && (
              <a className="btn sm" href={openHref} target="_blank" rel="noreferrer">
                Open ↗
              </a>
            )}
            <Button size="sm" onClick={() => setSummary(true)}>
              {meta !== null && !meta.frameable ? "Blocked? Show summary" : "Show summary"}
            </Button>
          </>
        }
      />
    );
  else if (state === null || state.status === "loading") body = <p className="muted">Reading the site…</p>;
  else if (state.status === "failed")
    body = (
      <div className="card-panel-row">
        <span className="muted">Could not read the site: {state.message}</span>
        {refreshButton}
      </div>
    );
  else
    body = (
      <SiteSummary
        meta={meta}
        title={title}
        openHref={openHref}
        actions={
          <>
            {refreshButton}
            {liveAllowed && (
              <Button size="sm" onClick={() => setSummary(false)}>
                Try live
              </Button>
            )}
          </>
        }
      />
    );
  return (
    <section className="card-site" aria-label={`Site of ${title}`}>
      <div className="label">Site</div>
      {body}
      {attempt && liveAllowed && !summary && (
        <p className="ops-meta muted">
          App route unknown · Preview attempted at {new Date(attempt).toLocaleTimeString()}. The browser hides
          the response.
        </p>
      )}
    </section>
  );
}

const word = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const choices = <T extends string>(values: readonly T[]) =>
  values.map((value) => ({ value, label: word(value) }));

export interface CardDisplaySettingsProps {
  readonly graph: Graph;
  readonly card: Card;
  readonly layout: Layout;
  readonly onLayout: (update: (current: Layout) => Layout) => void;
  /** The viewer places the tiles of this Screen for everybody. Otherwise the settings stay in this tab. */
  readonly saves: boolean;
}

/** The per-card Display settings and the tile size presets. */
export function CardDisplaySettings({ graph, card, layout, onLayout, saves }: CardDisplaySettingsProps) {
  const display = displayOf(layout, card) ?? {};
  const hasSite = cardFace(card).address !== null;
  const change = (patch: CardDisplay) => onLayout((current) => setDisplay(current, card, patch));
  const row = (label: string, control: ReactNode) => (
    <div className="display-row">
      <span className="display-label">{label}</span>
      {control}
    </div>
  );
  return (
    <section className="card-display" aria-label="Display">
      <div className="label">Display</div>
      {hasSite && (
        <>
          {row(
            "Live preview",
            <Segmented
              label="Live preview"
              options={choices(SHOW_MODES)}
              value={display.livePreview ?? "auto"}
              onChange={(livePreview) => change({ livePreview })}
            />,
          )}
          {row(
            "Address bar",
            <Segmented
              label="Address bar"
              options={choices(["show", "hide"] as const)}
              value={display.showAddress === false ? "hide" : "show"}
              onChange={(value) => change({ showAddress: value === "show" })}
            />,
          )}
          {row(
            "Description",
            <Segmented
              label="Description"
              options={choices(SHOW_MODES)}
              value={display.showDescription ?? "auto"}
              onChange={(showDescription) => change({ showDescription })}
            />,
          )}
        </>
      )}
      {row(
        "Tile size",
        <Segmented
          label="Tile size"
          options={SIZE_PRESETS.map((span) => ({
            value: sizeKey(span),
            label: `${span.w}×${span.h}`,
            ariaLabel: `${span.w} by ${span.h}`,
          }))}
          value={sizeKey(cardSpan(graph, layout, card))}
          onChange={(key) => {
            const span = SIZE_PRESETS.find((each) => sizeKey(each) === key);
            if (!span) throw new Error(`display: no size preset ${key}`);
            onLayout((current) => resizeCard(graph, current, card, span));
          }}
        />,
      )}
      {!saves && (
        <p className="muted">
          These settings stay in this tab. Whoever has control of the Screen saves them for everybody.
        </p>
      )}
    </section>
  );
}
