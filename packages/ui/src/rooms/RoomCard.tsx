import { usePlacementWarning, placementWarning, Placements } from "./placement.ts";
import { useNoFile, useSiteFace } from "./site-face.ts";
import { useMachineBadge } from "../panels/Connection.tsx";
import { cardLook, isMachineCard, ownWorkloadIngress } from "@kitshn/core/client";
import type { Card, CardAlerts, CardHealth, CardId, Level, Room, RoomId } from "@kitshn/core/client";
import {
  memo,
  useContext,
  type CSSProperties,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { useUiPrefs } from "../lib/prefs.ts";
import { cx } from "../primitives/cx.ts";
import { DOT_TEXT, Dot } from "../primitives/Dot.tsx";
import { CardMark, SiteCardMark } from "./CardMark.tsx";
import { Icon } from "../primitives/Icons.tsx";
import type { MenuAnchor } from "../primitives/Menu.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { activityLabel, activityTone, type Activity } from "./activity.ts";
import { PLAIN_LOOK, frameSrc, tileLook, type TileLook } from "./display.ts";
import {
  CELL_H,
  CELL_W,
  cellOrigin,
  spanPx,
  toSpan,
  type CardDisplay,
  type GridRect,
  type Span,
} from "./grid.ts";
import { configDriftOf, driftText } from "./deployments.ts";
import { endpointLine } from "../viewers/endpoint.ts";
import { cardFace, lookName, lookOf, type CardFace } from "./face.ts";
import { HEALTH_BADGES, alertBadge, effectiveStatus, healthText } from "./health.ts";
import { PIP_GLYPH, PIP_TEXT, type TileLens } from "./lenses.ts";
import { LEVEL_MARK, type GridItem } from "./model.ts";
import { markText, markWords, type PendingMark } from "./pending-actions.ts";
import type { FlightMove, PendingMove } from "./pending-moves.ts";
import { useOpenProblem, useProblem } from "../views/Problems.tsx";
import { OgImage, SiteFrame } from "./SitePreview.tsx";
import { readyMeta, useSiteMeta, type SiteMeta, type SiteMetaStore } from "./site-meta.ts";

/** The machine card kind: its wide tile renders as a dark rack. */
const MACHINE_KIND = "place";
// Stored plugin status cannot prove current Session connectivity.
const tileStatus = (card: Card, face: CardFace, health?: CardHealth) =>
  isMachineCard(card) ? "unknown" : effectiveStatus(face.status, health);

/** A press on the corner knob of a tile in the grid of `roomId`. */
type ResizeStart = (roomId: RoomId, rect: GridRect, event: PointerEvent<HTMLElement>) => void;

/** The corner knob that resizes a card or Folder tile. */
const resizeKnob = (tips: boolean, onDown: (event: PointerEvent<HTMLElement>) => void) =>
  tip(tips, RESIZE_TIP, <span className="knob" aria-hidden="true" onPointerDown={onDown} />);

interface TileProps {
  readonly rect: GridRect;
  /** The slot to show instead of `rect` while a drag pushes this tile aside. */
  readonly pushedTo: { readonly col: number; readonly row: number } | undefined;
  readonly dim: boolean;
  /** The level of the highlighted Member here, or null when the highlight has no level. */
  readonly reach: Level | null | undefined;
  readonly target: boolean;
  readonly directWires: number;
  /** True when a direct Wire on this card or Folder makes it public while its enclosing Room is not. */
  readonly directPublic?: boolean;
  /** The LAN port that the machine of this card opens to everyone (`lanDoors`). */
  readonly lanPort?: number | undefined;
  /**
   * A move of this card or Folder waits for an approval, or for the Worker (a move of this tab under way): it shows
   * dimmed where it still is, with a sticker.
   */
  readonly pendingMove?: PendingMove | FlightMove | undefined;
  /** A click on the pending sticker: opens the dialog of the move. */
  readonly onOpenMove?: OpenMove | undefined;
  /** A change of this tab to this card or Folder waits for the Worker (a delete, a rename, an access change). */
  readonly pendingMark?: PendingMark | undefined;
}

const place = (rect: GridRect, pushedTo: TileProps["pushedTo"]) => {
  const { x, y } = cellOrigin(pushedTo ?? rect);
  return { left: x, top: y, width: spanPx(rect.w, CELL_W), height: spanPx(rect.h, CELL_H) };
};

export const PUBLIC_TIP = "Public — Everyone holds a Wire, so anyone with the link can view";
export const RESIZE_TIP = "Drag to resize tile";

/** `2 direct Wires`, for the pill and its tooltip. */
const wireCount = (count: number) => `${count} direct ${count === 1 ? "Wire" : "Wires"}`;

/** Wraps `element` in a tooltip, or leaves it bare when `on` is false (the drag ghost, or tooltips turned off). */
const tip = (on: boolean, content: string, element: ReactElement<{ "aria-describedby"?: string }>) =>
  on ? <Tooltip content={content}>{element}</Tooltip> : element;

/** The `⚡ N` pill of the direct Wires on a card or Folder. Turns green when a direct Wire makes it public. */
export const wirePill = (
  count: number,
  on: "card" | "Folder",
  {
    tips = true,
    directPublic = false,
  }: { readonly tips?: boolean | undefined; readonly directPublic?: boolean | undefined } = {},
) =>
  count > 0 &&
  tip(
    tips,
    directPublic
      ? `${wireCount(count)} on this ${on} — includes Everyone, making it public`
      : `${wireCount(count)} on this ${on}`,
    <span
      className={cx("wire-pill", directPublic && "public")}
      aria-label={directPublic ? `${wireCount(count)}, makes this ${on} public` : wireCount(count)}
    >
      <Icon name="bolt" />
      {count}
    </span>,
  );

/** `Pending move to Home lab (asks dana)`: the tooltip and the accessible name of the pending sticker. */
export const pendingText = (move: PendingMove | FlightMove): string =>
  "flight" in move
    ? `Moving to ${move.to.name}${move.flight.passkey ? " (waits for your passkey)" : ""}`
    : `Pending move to ${move.to.name} (${move.mine ? `asks ${move.ask.approver}` : `from ${move.ask.caller.name}`})`;

/**
 * The `⏳ → Home lab` sticker of a pending move, in the marks of its card or Folder tile next to the Wire pill. It is
 * no focus stop: a control inside the tile button would be a nested control. The ghost card is the keyboard path to
 * the same dialog, and the tile name says that a move waits.
 */
const pendingSticker = (
  move: PendingMove | FlightMove | undefined,
  onOpen: OpenMove | undefined,
  tips: boolean,
) =>
  move &&
  tip(
    tips,
    pendingText(move),
    <span
      className={cx(
        "pending-sticker",
        ("flight" in move || move.mine) && "mine",
        "flight" in move && "flight",
      )}
      data-pending-ask={"ask" in move ? move.ask.id : undefined}
      aria-hidden="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if ("ask" in move) onOpen?.(move.ask.id);
      }}
    >
      {"flight" in move && move.flight.passkey ? "🔑" : "⏳"}
      <span className="pending-to">
        {" "}
        → <span className="clip">{move.to.name}</span>
      </span>
    </span>,
  );

type OpenMove = (askId: PendingMove["ask"]["id"]) => void;

/** The `⏳ Deleting…` sticker of a change under way, in the marks of its tile. A source card of a flow has none. */
export const markSticker = (mark: PendingMark | undefined, tips: boolean) =>
  mark !== undefined &&
  mark.label !== "" &&
  tip(
    tips,
    markWords(mark),
    <span className={cx("pending-sticker", "mark", `mark-${mark.tone}`)} aria-hidden="true">
      <span className="clip">{markText(mark)}</span>
    </span>,
  );

/** The tile classes of a change under way. */
export const markClasses = (mark: PendingMark | undefined) =>
  mark === undefined ? false : cx("pending-mark", `mark-${mark.tone}`, mark.passkey && "mark-passkey");

const reachMark = (reach: Level | null | undefined) =>
  reach && <span className={cx("tier-mark", `tier-${reach}`)}>{LEVEL_MARK[reach]}</span>;

/** The words of a lens on a tile, for its accessible name. */
const lensWords = (lens: TileLens | undefined): string[] =>
  lens === undefined
    ? []
    : [
        ...(lens.public === null ? [] : [lens.public === "danger" ? "public above view" : "public"]),
        ...lens.pips.map((pip) => PIP_TEXT[pip]),
        ...(lens.host === null ? [] : [`runs on ${lens.host.label}`]),
        ...(lens.outline === null ? [] : [lens.outline === "problem" ? "has a problem" : "needs a look"]),
      ];

/** Whether a lens puts a mark of its own on the tile (`lensMarks`). */
const hasLensMarks = (lens: TileLens | undefined): boolean =>
  lens !== undefined && (lens.public !== null || lens.pips.length > 0 || lens.host !== null);

/**
 * The marks of a lens on a tile: the PUBLIC pill, the gate pips and the host pill. `compact` (a 1×1 tile, whose badge
 * row has no room for a name) draws the host as a swatch of its machine color, named by its tooltip and label.
 */
const lensMarks = (lens: TileLens | undefined, tips: boolean, compact: boolean) =>
  lens !== undefined && (
    <>
      {lens.public !== null &&
        tip(
          tips,
          lens.public === "danger"
            ? "Everyone holds more than view here: anyone on the internet can change it."
            : "Everyone reaches this card: anyone with the link can view it.",
          <span className={cx("lens-public", lens.public === "danger" && "danger")}>PUBLIC</span>,
        )}
      {lens.pips.length > 0 &&
        tip(
          tips,
          `A Wire here ${lens.pips.map((pip) => PIP_TEXT[pip]).join(", ")}.`,
          <span className="lens-pips">{lens.pips.map((pip) => PIP_GLYPH[pip]).join("")}</span>,
        )}
      {lens.host !== null &&
        tip(
          tips,
          lens.host.slot < 0 ? "Runs on the edge: no machine." : `Runs on ${lens.host.label.slice(1)}.`,
          compact ? (
            <span
              className="lens-host compact"
              data-slot={lens.host.slot < 0 ? undefined : lens.host.slot}
              role="img"
              aria-label={`Runs on ${lens.host.label}`}
            />
          ) : (
            <span className="lens-host" data-slot={lens.host.slot < 0 ? undefined : lens.host.slot}>
              {lens.host.label}
            </span>
          ),
        )}
    </>
  );

/**
 * The "!" of a card with a problem, in place of the badges that only name it. As the pending sticker, it is no focus
 * stop: Enter opens the card, whose panel has the same "!" as a button.
 */
function TileProblem({ cardId }: { readonly cardId: CardId }) {
  const problem = useProblem(cardId);
  const open = useOpenProblem();
  return (
    problem && (
      <span
        className={cx("health-badge tile-problem", problem.tone)}
        aria-hidden="true"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          open({ cardId });
        }}
      >
        !
      </span>
    )
  );
}

/** The mini browser chrome of a wide card: three dots and its address, like a launcher widget. */
const chromeBar = (host: string) => (
  <span className="tile-bar" aria-hidden="true">
    <i />
    <i />
    <i />
    <span className="tile-host">{host}</span>
  </span>
);

/** The badge of a health problem of a Compose card: short on a tile two cells wide or less, else its full name. */
export const healthBadge = (health: CardHealth | undefined, tips: boolean, compact: boolean) => {
  const badge = health === undefined ? null : HEALTH_BADGES[health.state];
  if (health === undefined || badge === null) return null;
  return tip(
    tips,
    badge.text,
    <span className={cx("health-badge", badge.tone)} role="img" aria-label={healthText(health)}>
      {compact ? badge.short : badge.label}
    </span>,
  );
};

/** The badge of the alerts of a card (expiring or expired keys, failing checks); none when it has no alert. */
export const alertsBadge = (alerts: CardAlerts | undefined, tips: boolean, compact: boolean) => {
  if (alerts === undefined) return null;
  const badge = alertBadge(alerts);
  return tip(
    tips,
    badge.text,
    <span className={cx("health-badge", badge.tone)} role="img" aria-label={badge.text}>
      {compact ? badge.short : badge.label}
    </span>,
  );
};

/** `LAN · Everyone`: the machine of the card serves it to anyone on its network, on this port. */
const lanPill = (port: number, tips: boolean) =>
  tip(
    tips,
    `Anyone on the LAN of its machine opens it on port ${port}`,
    <span className="wire-pill public" aria-hidden="true">
      LAN
    </span>,
  );

/** "Out of date": a store value that the app reads changed after its deploy (#384). The tooltip names the stores. */
const driftTag = (card: Card, tips: boolean) => {
  const drift = configDriftOf(card);
  if (drift === null) return null;
  return tip(
    tips,
    driftText(drift),
    <span className="tile-drift">
      <Tag tone="warning">Out of date</Tag>
    </span>,
  );
};

const jobTag = (activity: Activity, withText: boolean) => (
  <span className="tile-job">
    <Tag tone={activityTone(activity)}>{activityLabel(activity)}</Tag>
    {withText && activity.text !== null && <span className="mono clip">{activity.text}</span>}
  </span>
);

export interface TileFaceProps {
  readonly card: Card;
  /** Precomputed `cardFace(card)`, when the caller already derived it. */
  readonly face?: CardFace;
  readonly w: number;
  readonly h: number;
  readonly activity: Activity | undefined;
  /** Tier and direct-Wire marks. The drag ghost shows none. */
  readonly marks?: ReactNode;
  /** Tooltips on the icon and the status LED. The drag ghost shows none. */
  readonly tips: boolean;
  /** How the tile shows its site. The drag ghost shows it with no live frame. */
  readonly site?: TileSite;
  /** The health problem of a Compose card; undefined when it is healthy. */
  readonly health?: CardHealth | undefined;
  /** The alerts of the keys and checks of the card; undefined when it has none. */
  readonly alerts?: CardAlerts | undefined;
  /** The drag ghost: it shows no "!". */
  readonly plain?: boolean;
  /** A lens mark is in `marks`: a 1×1 tile then leaves the health to its status LED, so its badge row stays short. */
  readonly lensMarked?: boolean;
}

export interface TileSite {
  readonly look: TileLook;
  readonly meta: SiteMeta | null;
  /** The address that a live frame loads; null for a card with no site. */
  readonly src: string | null;
}

const PLAIN_SITE: TileSite = { look: PLAIN_LOOK, meta: null, src: null };

/**
 * A name in words (`example/`, `dotfiles`), so a zoomed-out tile (rooms.css) can cut a long word and still show the next one. Every 1×1 tile has
 * room for 5 letters, and each word that may need a cut costs a clip on every frame of a pan.
 */
const words = (name: string): ReactNode[] =>
  (name.trim().match(/\s+|[^\s/:.-]+[/:.-]*|[/:.-]+/g) ?? []).map((part, index, { length }) =>
    part.trim() === "" ? (
      " "
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- the words of a name have no other identity
      <span key={index} className={cx("word", part.length > 5 && index < length - 1 && "cut")}>
        {part}
      </span>
    ),
  );

/** The inside of a card tile by footprint: `1×1`, one row high (`2×1`, `3×1`), or larger. The drag ghost shows the same face. */
export function TileFace(props: TileFaceProps) {
  const { card, face: givenFace, w, h, activity, marks, tips } = props;
  const site = props.site ?? PLAIN_SITE;
  const face = givenFace ?? cardFace(card);
  const kind = lookName(lookOf(card));
  const name = (
    <span className={cx("tile-name", w > 1 && "clip")} data-rename-card={card.id}>
      {words(face.title)}
    </span>
  );
  const { look, meta } = site;
  const icon = tip(
    tips,
    kind,
    <span className="tile-icon" aria-hidden="true">
      <CardMark card={card} meta={meta} fallback={face.icon} />
    </span>,
  );
  const detail = useMachineBadge(isMachineCard(card) ? card.id : null);
  const noFile = useNoFile(card);
  const warning = usePlacementWarning(card) ?? noFile;
  const dot = warning ? "unknown" : (detail?.dot ?? tileStatus(card, face, props.health));
  const status = tip(
    tips,
    warning ?? detail?.label ?? DOT_TEXT[dot],
    <Dot state={dot} label={warning ?? detail?.label ?? `${face.title} is ${dot}`} />,
  );
  const kindTag = <span className="kind-tag">{detail?.label ?? lookOf(card)}</span>;
  // A card with no web address shows a line of its own there: an endpoint shows its upstream host.
  const line = face.address ?? endpointLine(card);
  const showBar = cardLook(card) !== MACHINE_KIND && look.showAddress;
  // The "!" says it all, so it takes the place of each badge that names one problem. The drag ghost has no "!".
  const problem = useProblem(card.id) !== undefined && props.plain !== true;
  const mark = problem && <TileProblem cardId={card.id} />;
  const coralAlert = props.alerts !== undefined && alertBadge(props.alerts).tone === "coral";
  // A 2×1 tile also shows a job tag in its row, so the badges stay short there.
  const alertsTag = !problem && alertsBadge(props.alerts, tips, w <= 2);
  const drifts = !problem && configDriftOf(card) !== null;
  const noFileTag =
    noFile !== null &&
    tip(
      tips,
      noFile,
      <span className="health-badge warning" role="img" aria-label={noFile}>
        NO FILE
      </span>,
    );
  // The most important first: a tag that does not fit drops out from the end (rooms.css).
  const tags = (
    <>
      {status}
      {props.lensMarked && marks}
      {(w > 1 || !props.lensMarked) && (
        <>
          {mark}
          {coralAlert && alertsTag}
          {noFileTag}
          {!problem && healthBadge(props.health, tips, w <= 2)}
          {!coralAlert && alertsTag}
        </>
      )}
      {!props.lensMarked && marks}
    </>
  );
  if (w === 1)
    return (
      <>
        <span className="tile-badges">
          {/* Not top left: the `⋯` menu button of a hovered or selected tile sits there. */}
          {tags}
        </span>
        {icon}
        {name}
        {activity ? (
          jobTag(activity, false)
        ) : detail ? (
          <span className="tile-sub">{detail.label}</span>
        ) : (
          drifts && driftTag(card, tips)
        )}
      </>
    );
  if (h === 1)
    return (
      <>
        {showBar && chromeBar(line ?? cardLook(card))}
        <span className="tile-body">
          {icon}
          <span className="tile-text">
            {name}
            {activity ? (
              jobTag(activity, true)
            ) : drifts ? (
              driftTag(card, tips)
            ) : (
              <span className="tile-sub">
                {look.subDescription && meta?.description != null
                  ? meta.description
                  : !showBar && look.showAddress
                    ? (line ?? kindTag)
                    : kindTag}
              </span>
            )}
          </span>
          <span className="tile-marks">{tags}</span>
        </span>
      </>
    );
  const artIcon = tip(
    tips,
    kind,
    <span className="art-icon" aria-hidden="true">
      <CardMark card={card} meta={meta} fallback={face.icon} />
    </span>,
  );
  const description = meta?.description ?? null;
  return (
    <>
      {look.showAddress && chromeBar(line ?? cardLook(card))}
      {look.body === "live" && site.src !== null ? (
        <div className="tile-live">
          <SiteFrame src={site.src} title={face.title} variant="tile" />
        </div>
      ) : look.body === "image" && meta?.ogImage != null ? (
        <span className="tile-art tile-og">
          <OgImage className="og-thumb" src={meta.ogImage} />
          {description !== null && <span className="art-desc">{description}</span>}
        </span>
      ) : (
        <span className="tile-art">
          {artIcon}
          {look.body === "description" && description !== null ? (
            <span className="art-desc">{description}</span>
          ) : (
            <span className="art-lines" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
        </span>
      )}
      {activity ? (
        <span className="art-job">{jobTag(activity, true)}</span>
      ) : (
        drifts && <span className="art-job">{driftTag(card, tips)}</span>
      )}
      <span className="tile-titlebar">
        {(look.body === "live" || look.body === "image") && card.icon !== null && icon}
        {name}
        {kindTag}
        {noFileTag}
        {mark}
        {!problem && healthBadge(props.health, tips, false)}
        {!problem && alertsBadge(props.alerts, tips, false)}
        {marks}
        {status}
      </span>
    </>
  );
}

/** The most severe tag of a tile, which its LED shows once the map is too small for tags (rooms.css). */
function severityOf({
  card,
  health,
  alerts,
  activity,
  envBlocked,
}: RoomCardProps): "coral" | "warning" | null {
  const tones = [
    health && HEALTH_BADGES[health.state]?.tone,
    alerts && alertBadge(alerts).tone,
    activity && activityTone(activity),
    envBlocked && "coral",
    configDriftOf(card) !== null && "warning",
  ];
  return tones.includes("coral") ? "coral" : tones.includes("warning") ? "warning" : null;
}

export interface RoomCardProps extends TileProps {
  readonly card: Card;
  readonly roomId: RoomId;
  /** Bloom: false renders the artwork grayscale (no Wire of anyone). */
  readonly lit: boolean;
  /** The card turned lit just now: a one-shot bloom. */
  readonly bloomed: boolean;
  readonly selected: boolean;
  readonly lifted: boolean;
  readonly landed: boolean;
  /** The job or upload that runs on this card now. */
  readonly activity: Activity | undefined;
  readonly onPointerDown: (card: Card, rect: GridRect, event: PointerEvent<HTMLElement>) => void;
  readonly onResizeStart: ResizeStart;
  /** Enter on the focused tile. A click opens it through `onPointerDown` (RoomsMap tells a click from a drag). */
  readonly onOpen: (cardId: CardId) => void;
  /** Opens the card menu at a viewport point: right-click, the context menu key, or `⋯`. */
  readonly onMenu: (cardId: CardId, anchor: MenuAnchor) => void;
  /** The per-card display settings from `ui_layout`. */
  readonly display: CardDisplay | undefined;
  readonly siteMeta: SiteMetaStore;
  /** False when the map zoom is below the live-preview threshold, unmounting tile iframes cleanly. */
  readonly liveZoom?: boolean;
  /** What the active lens shows on this tile (lenses.ts), beyond `dim` and `reach`. */
  readonly lens?: TileLens | undefined;
  /** K-808: a Private store that an app reads shows its color. */
  readonly bloom?: boolean;
  /** The health problem of a Compose card (`cardHealth` of the snapshot); undefined when it is healthy. */
  readonly health?: CardHealth | undefined;
  /** The alerts of the keys and checks of the card (`cardAlerts` of the snapshot); undefined when it has none. */
  readonly alerts?: CardAlerts | undefined;
  /** The env of this app stops its next deploy (the env tag of LensOverlay.tsx). */
  readonly envBlocked?: boolean;
}

/** How a card tile of `span` shows its site: the look, the cached metadata and the live frame address. */
function useTileSite(
  cardId: CardId,
  address: string | null,
  span: Span,
  display: CardDisplay | undefined,
  siteMeta: SiteMetaStore,
  liveZoom: boolean,
): TileSite {
  const prefs = useUiPrefs();
  const meta = readyMeta(useSiteMeta(siteMeta, cardId, address).state);
  return {
    look: tileLook(address, span, display, prefs, meta, liveZoom),
    meta,
    src: address === null ? null : frameSrc(address, meta),
  };
}

export interface GhostTileProps {
  readonly card: Card;
  /** The footprint of the stack: every card in it takes the footprint of the card under the pointer. */
  readonly span: Span;
  readonly display: CardDisplay | undefined;
  readonly siteMeta: SiteMetaStore;
  readonly className?: string;
  /** Drawn over the face: the count of the cards that the drag moves. */
  readonly children?: ReactNode;
}

/**
 * One card of the drag ghost: the face of its tile with the same favicon and metadata, from the cache that the tile
 * already filled. No live frame: a frame would load again and flash blank in the hand.
 */
export function GhostTile({ card, span, display, siteMeta, className, children }: GhostTileProps) {
  const face = useSiteFace(card);
  const site = useTileSite(card.id, face.address, span, display, siteMeta, false);
  return (
    <div
      className={cx("tile ghost-card", `s${span.w}x${span.h}`, className)}
      style={{ width: spanPx(span.w, CELL_W), height: spanPx(span.h, CELL_H) }}
    >
      <TileFace
        card={card}
        face={face}
        w={span.w}
        h={span.h}
        activity={undefined}
        tips={false}
        plain
        site={{ ...site, src: null }}
      />
      {children}
    </div>
  );
}

const below = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.left, y: box.bottom + 4 };
};

export const RoomCard = memo(function RoomCard(props: RoomCardProps) {
  const { card, roomId, rect, activity, onPointerDown, onResizeStart, onOpen, onMenu } = props;
  const liveZoom = props.liveZoom ?? true;
  const lanOnly = props.lanPort === undefined && ownWorkloadIngress(card) === "lan";
  const face = useSiteFace(card);
  const site = useTileSite(
    card.id,
    face.address,
    toSpan(rect.w, rect.h),
    props.display,
    props.siteMeta,
    liveZoom,
  );
  /** Settings → "Show card part tooltips". */
  const tips = useUiPrefs().tooltips;
  const style = place(rect, props.pushedTo);
  const detail = useMachineBadge(isMachineCard(card) ? card.id : null);
  const noFile = useNoFile(card);
  const warning = usePlacementWarning(card) ?? noFile;
  const dot = warning ? "unknown" : (detail?.dot ?? tileStatus(card, face, props.health));
  const problem = useProblem(card.id);
  const severity = severityOf(props) ?? (noFile === null ? null : "warning");
  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={[
          face.title,
          cardLook(card),
          warning ?? detail?.label ?? dot,
          ...(props.health && HEALTH_BADGES[props.health.state] ? [healthText(props.health)] : []),
          ...(props.alerts ? [alertBadge(props.alerts).text] : []),
          ...(problem && !props.health && !props.alerts ? [problem.text] : []),
          ...(props.lit ? [] : ["private"]),
          ...(props.directPublic ? ["public"] : []),
          ...(lanOnly ? ["LAN only"] : []),
          ...(props.lanPort === undefined ? [] : [`LAN · Everyone on port ${props.lanPort}`]),
          ...(activity ? [activityLabel(activity)] : []),
          ...(props.pendingMove ? [pendingText(props.pendingMove)] : []),
          ...(props.pendingMark && props.pendingMark.label !== "" ? [markWords(props.pendingMark)] : []),
          ...lensWords(props.lens),
        ].join(", ")}
        aria-pressed={props.selected}
        data-card={card.id}
        className={cx(
          "tile",
          `s${rect.w}x${rect.h}`,
          cardLook(card) === MACHINE_KIND && "machine",
          props.lit ? "lit" : "muted",
          (dot === "offline" || dot === "stopped") && "down",
          severity !== null && `sev-${severity}`,
          props.selected && "selected",
          props.dim && "dim",
          props.lens?.tone === "dim-soft" && "lens-soft",
          props.lens?.outline != null && `lens-${props.lens.outline}`,
          props.bloom && "lens-bloom",
          props.pushedTo && "pushed",
          props.target && "folder-target",
          props.lifted && "lifted",
          props.bloomed ? "bloomed" : props.landed && "landed",
          props.pendingMove && "pending-out",
          markClasses(props.pendingMark),
        )}
        style={style}
        onPointerDown={(event) => onPointerDown(card, rect, event)}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(card.id, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") onOpen(card.id);
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            onMenu(card.id, below(event.currentTarget));
          }
        }}
      >
        <TileFace
          card={card}
          face={face}
          w={rect.w}
          h={rect.h}
          activity={activity}
          tips={tips}
          site={site}
          health={props.health}
          alerts={props.alerts}
          lensMarked={hasLensMarks(props.lens)}
          marks={
            <>
              {reachMark(props.reach)}
              {lensMarks(props.lens, tips, rect.w === 1)}
              {wirePill(props.directWires, "card", { tips, directPublic: props.directPublic })}
              {props.lanPort !== undefined && lanPill(props.lanPort, tips)}
              {lanOnly &&
                tip(
                  tips,
                  "LAN only. This workload has no Cloudflare route.",
                  <span className="wire-pill" aria-hidden="true">
                    LAN
                  </span>,
                )}
              {pendingSticker(props.pendingMove, props.onOpenMove, tips)}
              {markSticker(props.pendingMark, tips)}
            </>
          }
        />
        {resizeKnob(tips, (event) => onResizeStart(roomId, rect, event))}
      </div>
      {/* A sibling, not a child: a button inside the tile button would be a nested control. */}
      <button
        type="button"
        // A lifted tile rides in the drag ghost, so its `⋯` hides until the drop.
        className={cx("tile-more", !props.lifted && props.selected && "shown")}
        style={{ left: style.left + 4, top: style.top + 4 }}
        aria-label={`Actions for ${face.title}`}
        aria-haspopup="menu"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => onMenu(card.id, below(event.currentTarget))}
      >
        ⋯
      </button>
    </>
  );
});

/** Card slots per cell on each axis of a Folder tile, as in the Florb launcher: n cells hold `floor(n × 1.5)` slots. */
const FOLDER_DENSITY = 1.5;
/** The card slots on an axis that spans `cells` cells: 1 → 1, 2 → 3, 3 → 4. */
export const folderSlots = (cells: number) => Math.max(cells, Math.floor(cells * FOLDER_DENSITY));

/** The 2×2 preview of the first cards of a Folder. */
const folderMini = (cards: readonly Card[], siteMeta: SiteMetaStore) => {
  const first = cards.slice(0, 4);
  return (
    <span className="folder-mini" aria-hidden="true">
      {[0, 1, 2, 3].map((index) => {
        const card = first[index];
        return (
          <span key={card ? `c:${card.id}` : `e:${index}`}>
            {card && <SiteCardMark card={card} siteMeta={siteMeta} />}
          </span>
        );
      })}
    </span>
  );
};

export interface FolderFaceProps {
  readonly room: Room;
  readonly cards: readonly Card[];
  readonly w: number;
  readonly h: number;
  readonly siteMeta: SiteMetaStore;
  /** Tier and Wire marks. The drag ghost shows none. */
  readonly marks?: ReactNode;
  /** The card that drags out of this Folder now: its slot leaves a gap. */
  readonly liftedCard?: CardId | null;
  /** A press on the slot of a card. The drag ghost takes none. */
  readonly onCardDown?: (card: Card, event: PointerEvent<HTMLElement>) => void;
}

function FolderMachineDot({ id }: { id: CardId }) {
  const badge = useMachineBadge(id);
  return <Dot state={badge?.dot ?? "unknown"} />;
}

/**
 * The inside of a Folder tile, like a Florb launcher folder. At `1×1`: a 2×2 preview of its cards and a count. Larger:
 * its cards in `folderSlots` slots on each axis over a title bar, and when they do not all fit, the last slot previews
 * the rest and opens the Folder like the tile does. The drag ghost shows the same face.
 */
export function FolderFace({ room, cards, w, h, siteMeta, marks, liftedCard, onCardDown }: FolderFaceProps) {
  const placements = useContext(Placements);
  const count = <span className="folder-count">{cards.length}</span>;
  if (w === 1 && h === 1)
    return (
      <>
        <span className="tile-badges start">{marks}</span>
        <span className="tile-badges">{count}</span>
        {folderMini(cards, siteMeta)}
        <span className="tile-name" data-rename-room={room.id}>
          {words(room.name)}
        </span>
      </>
    );
  // Up to four cards share a 2×2 grid, which leaves room for their names.
  const few = cards.length <= 4 && w > 1 && h > 1;
  const columns = few ? 2 : folderSlots(w);
  const rows = few ? 2 : folderSlots(h);
  const capacity = columns * rows;
  const shown = cards.length > capacity ? cards.slice(0, capacity - 1) : cards;
  const rest = cards.slice(shown.length);
  return (
    <>
      {/* Pointer only, like the pending sticker: a control inside the tile button would be a nested control. Enter
          opens the Folder window, where every card is a focus stop. */}
      <span
        className={cx("folder-slots", !few && "dense")}
        style={{ "--fc": columns, "--fr": rows } as CSSProperties}
        aria-hidden="true"
      >
        {shown.map((card) => {
          const face = cardFace(card);
          return (
            <span
              key={card.id}
              className={cx("folder-slot", card.id === liftedCard && "lifted")}
              data-folder-card={card.id}
              onPointerDown={onCardDown && ((event) => onCardDown(card, event))}
            >
              <span className="tile-icon">
                <SiteCardMark card={card} siteMeta={siteMeta} />
              </span>
              {isMachineCard(card) ? (
                <FolderMachineDot id={card.id} />
              ) : (
                <Dot state={placementWarning(card, placements) ? "unknown" : tileStatus(card, face)} />
              )}
              <span className="folder-slot-name clip" data-rename-card={card.id}>
                {words(face.title)}
              </span>
            </span>
          );
        })}
        {rest.length > 0 && (
          <span className="folder-slot more">
            {folderMini(rest, siteMeta)}
            <span className="folder-slot-name">+{rest.length}</span>
          </span>
        )}
        {cards.length === 0 && <span className="folder-empty">Empty folder</span>}
      </span>
      <span className="tile-titlebar">
        <Icon name="folder" />
        <span className="tile-name clip" data-rename-room={room.id}>
          {words(room.name)}
        </span>
        {marks}
        {count}
      </span>
    </>
  );
}

type FolderItem = Extract<GridItem, { kind: "folder" }>;

export interface FolderTileProps extends TileProps {
  readonly item: FolderItem;
  /** The parent Room, whose grid shows the tile. */
  readonly roomId: RoomId;
  readonly room: Room;
  readonly cards: readonly Card[];
  readonly siteMeta: SiteMetaStore;
  readonly open: boolean;
  readonly lifted: boolean;
  readonly landed: boolean;
  /** The card that drags out of this Folder now. */
  readonly liftedCard: CardId | null;
  readonly onPointerDown: (item: FolderItem, event: PointerEvent<HTMLElement>) => void;
  /** A press on a card slot of a larger tile: a click opens the card, a drag carries it out of the Folder. */
  readonly onCardPointerDown: (card: Card, event: PointerEvent<HTMLElement>) => void;
  readonly onResizeStart: ResizeStart;
  readonly onOpen: (roomId: RoomId) => void;
}

/** A Folder (a child Room) in its parent's grid: a preview of its cards, a count and its direct-Wire pill. */
export const FolderTile = memo(function FolderTile(props: FolderTileProps) {
  const { item, room, cards, roomId, rect, onPointerDown, onResizeStart, onOpen } = props;
  const tips = useUiPrefs().tooltips;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={[
        `Folder ${room.name}, ${cards.length} cards`,
        ...(props.directPublic ? ["public"] : []),
        ...(props.pendingMove ? [pendingText(props.pendingMove)] : []),
        ...(props.pendingMark && props.pendingMark.label !== "" ? [markWords(props.pendingMark)] : []),
      ].join(", ")}
      aria-expanded={props.open}
      data-folder={room.id}
      className={cx(
        "tile folder",
        `s${rect.w}x${rect.h}`,
        props.open && "selected",
        props.dim && "dim",
        props.pushedTo && "pushed",
        props.target && "folder-target",
        props.lifted && "lifted",
        props.landed && "landed",
        props.pendingMove && "pending-out",
        markClasses(props.pendingMark),
      )}
      style={place(rect, props.pushedTo)}
      onPointerDown={(event) => onPointerDown(item, event)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onOpen(room.id);
      }}
    >
      <FolderFace
        room={room}
        cards={cards}
        w={rect.w}
        h={rect.h}
        siteMeta={props.siteMeta}
        liftedCard={props.liftedCard}
        onCardDown={props.onCardPointerDown}
        marks={
          <>
            {reachMark(props.reach)}
            {wirePill(props.directWires, "Folder", { tips, directPublic: props.directPublic })}
            {pendingSticker(props.pendingMove, props.onOpenMove, tips)}
            {markSticker(props.pendingMark, tips)}
          </>
        }
      />
      {resizeKnob(tips, (event) => onResizeStart(roomId, rect, event))}
    </div>
  );
});
