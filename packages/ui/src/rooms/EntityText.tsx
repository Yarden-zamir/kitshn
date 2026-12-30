// Human-facing entity chips and text formatting: turns raw `card:<id>`, `room:<id>`, `member:<id>` keys and kernel
// change summaries into readable text with clickable chips that jump straight to the card, Room or Member on the map.
import {
  PRIVATE_ROOM_ID,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
} from "@kitshn/core/client";
import { clock } from "../viewers/Sparkline.tsx";
import { createContext, use, type ReactNode } from "react";
import { changeSegments, changeText, parseEntityText, type Segment } from "@kitshn/core/change-text";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { memberIcon } from "./MatrixDiff.tsx";
import { fullTime } from "../lib/format.ts";
import { cardFace } from "./face.ts";
import { CardMark } from "./CardMark.tsx";

export interface EntityNav {
  /** Focuses the card's Room and opens its panel. */
  readonly onOpenCard?: (cardId: CardId) => void;
  /** Glides the map to the Room (or opens a Folder in its parent). */
  readonly onFocusRoom?: (roomId: RoomId) => void;
  /** Highlights where the Member reaches on the map. */
  readonly onHighlightMember?: (memberId: MemberId) => void;
  /** Opens the Who panel on the Member. A Member chip prefers it to the highlight. */
  readonly onInspectMember?: (memberId: MemberId) => void;
}

export function CardChip({
  card,
  nav,
  className,
}: {
  readonly card: Card;
  readonly nav?: EntityNav | undefined;
  readonly className?: string | undefined;
}) {
  const face = cardFace(card);
  const content = (
    <>
      <span className="entity-chip-icon" aria-hidden="true">
        <CardMark card={card} fallback={face.icon} />
      </span>
      <span className="clip" dir="auto">
        {face.title}
      </span>
    </>
  );
  if (nav?.onOpenCard) {
    return (
      <button
        type="button"
        className={cx("entity-chip entity-card", className)}
        onClick={(event) => {
          event.stopPropagation();
          nav.onOpenCard?.(card.id);
        }}
      >
        {content}
      </button>
    );
  }
  return <span className={cx("entity-chip entity-card static", className)}>{content}</span>;
}

/** The accent of each Room (`roomColors` of model.ts), so a Room chip shows the color that the Room has on the map. */
export const RoomColors = createContext<ReadonlyMap<RoomId, string>>(new Map());

/** The swatch of a Room in its map color, or the Folder icon. */
export function RoomSwatch({ room }: { readonly room: Room }) {
  const color = use(RoomColors).get(room.id);
  return room.parentRoomId !== null ? (
    <span className="entity-chip-icon" style={{ color }} aria-hidden="true">
      <Icon name="folder" />
    </span>
  ) : (
    <span
      className={cx("entity-chip-swatch", room.id === PRIVATE_ROOM_ID && "private")}
      style={{ background: color }}
      aria-hidden="true"
    />
  );
}

export function RoomChip({
  room,
  label = room.name,
  nav,
  className,
}: {
  readonly room: Room;
  readonly label?: string;
  readonly nav?: EntityNav | undefined;
  readonly className?: string | undefined;
}) {
  const isPrivate = room.id === PRIVATE_ROOM_ID;
  const content = (
    <>
      <RoomSwatch room={room} />
      <span className="clip" dir="auto">
        {label}
      </span>
    </>
  );
  if (nav?.onFocusRoom) {
    return (
      <button
        type="button"
        className={cx("entity-chip entity-room", isPrivate && "entity-private", className)}
        onClick={(event) => {
          event.stopPropagation();
          nav.onFocusRoom?.(room.id);
        }}
      >
        {content}
      </button>
    );
  }
  return (
    <span className={cx("entity-chip entity-room static", isPrivate && "entity-private", className)}>
      {content}
    </span>
  );
}

export function MemberChip({
  member,
  nav,
  className,
}: {
  readonly member: Member;
  readonly nav?: EntityNav | undefined;
  readonly className?: string | undefined;
}) {
  const content = (
    <>
      <span className="entity-chip-icon" aria-hidden="true">
        <Portrait id={member.id} kind={memberIcon(member)} size={22} />
      </span>
      <span className="clip" dir="auto">
        {member.name}
      </span>
    </>
  );
  const open = nav?.onInspectMember ?? nav?.onHighlightMember;
  if (open) {
    return (
      <button
        type="button"
        className={cx("entity-chip entity-member", className)}
        onClick={(event) => {
          event.stopPropagation();
          open(member.id);
        }}
      >
        {content}
      </button>
    );
  }
  return <span className={cx("entity-chip entity-member static", className)}>{content}</span>;
}

function renderSegments(segments: readonly Segment[], graph: Graph, nav?: EntityNav): ReactNode {
  return segments.map((part, index) => {
    if (typeof part === "string") return part;
    if (part.kind === "card") {
      const card = graph.cards.get(part.id);
      return card ? <CardChip key={index} card={card} nav={nav} /> : part.label;
    }
    if (part.kind === "room") {
      const room = graph.rooms.get(part.id);
      return room ? <RoomChip key={index} room={room} nav={nav} /> : part.label;
    }
    const member = graph.members.get(part.id);
    return member ? <MemberChip key={index} member={member} nav={nav} /> : part.label;
  });
}

/** Renders a notice, refusal or summary with clickable chips for any card, Room or Member it names. */
export function EntityText({
  text,
  graph,
  nav,
}: {
  readonly text: string;
  readonly graph: Graph | null;
  readonly nav?: EntityNav | undefined;
}) {
  if (graph === null) return <>{text}</>;
  const segments = parseEntityText(text, graph);
  return <span className="entity-text">{renderSegments(segments, graph, nav)}</span>;
}

const TIMES = { full: fullTime, clock };
export const parseChangeSummary = (summary: string, graph: Graph): Segment[] =>
  changeSegments(summary, graph, TIMES);
/** Plain text version of a formatted change summary, for search matching and `aria-label`. */
export const formatChangeText = (summary: string, graph: Graph): string => changeText(summary, graph, TIMES);

export function ChangeSummary({
  summary,
  graph,
  nav,
}: {
  readonly summary: string;
  readonly graph: Graph;
  readonly nav?: EntityNav | undefined;
}) {
  return (
    <span className="entity-text">{renderSegments(parseChangeSummary(summary, graph), graph, nav)}</span>
  );
}
