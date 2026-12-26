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
  type WireId,
} from "@kitshn/core/client";
import { clock } from "../viewers/Sparkline.tsx";
import { createContext, use, type ReactNode } from "react";
import { CHANGE_WORDS } from "@kitshn/core/history";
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
      <span className="clip">{face.title}</span>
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
      <span className="clip">{label}</span>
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
      <span className="clip">{member.name}</span>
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

/** Characters that can appear inside an entity id (`card:<id>`, `room:circle:agents`, UUIDs). */
const isIdChar = (char: string) =>
  (char >= "a" && char <= "z") ||
  (char >= "A" && char <= "Z") ||
  (char >= "0" && char <= "9") ||
  char === "-" ||
  char === "_" ||
  char === ":" ||
  char === ".";

/** Trims trailing sentence punctuation (`.`, `,`, `:`) that is not part of an id. */
function trimId(raw: string): string {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === "." || raw[end - 1] === ":")) end -= 1;
  return raw.slice(0, end);
}

type RefToken =
  | { readonly kind: "card"; readonly id: CardId; readonly label: string }
  | { readonly kind: "room"; readonly id: RoomId; readonly label: string }
  | { readonly kind: "member"; readonly id: MemberId; readonly label: string };

type Segment = string | RefToken;

function resolveKey(kind: "card" | "room" | "member", rawId: string, graph: Graph): RefToken | null {
  if (kind === "card") {
    const card = graph.cards.get(rawId as CardId);
    return card ? { kind: "card", id: card.id, label: cardFace(card).title } : null;
  }
  if (kind === "room") {
    const room = graph.rooms.get(rawId as RoomId);
    return room ? { kind: "room", id: room.id, label: room.name } : null;
  }
  const member = graph.members.get(rawId as MemberId);
  return member ? { kind: "member", id: member.id, label: member.name } : null;
}

/**
 * Scans `text` for entity references:
 * - Worker-labeled refs: `Room "<name>" (room:<id>)` and `"<title>" (card:<id>)`
 * - Explicit target keys: `card:<id>`, `room:<id>`, `member:<id>`
 * - Known bare ids preceded by `Card ` / `Room ` / `Member ` or standing as a whitespace-delimited token
 */
export function parseEntityText(text: string, graph: Graph): Segment[] {
  const out: Segment[] = [];
  let cursor = 0;
  let plainStart = 0;

  const flushPlain = (upTo: number) => {
    if (upTo > plainStart) out.push(text.slice(plainStart, upTo));
  };

  while (cursor < text.length) {
    // 1. Kernel labeled format: `Room "..." (room:<id>)` or `"..." (card:<id>)`
    const isRoomLabeled = text.startsWith('Room "', cursor);
    const isQuoted = isRoomLabeled || text[cursor] === '"';
    if (isQuoted) {
      const quoteOpen = isRoomLabeled ? cursor + 5 : cursor;
      const quoteClose = text.indexOf('"', quoteOpen + 1);
      if (quoteClose !== -1 && text.startsWith(" (", quoteClose + 1)) {
        const parenStart = quoteClose + 3;
        const parenClose = text.indexOf(")", parenStart);
        if (parenClose !== -1) {
          const inner = text.slice(parenStart, parenClose);
          const ref = parseExplicitKey(inner, graph);
          if (ref !== null) {
            flushPlain(cursor);
            out.push(ref);
            cursor = parenClose + 1;
            plainStart = cursor;
            continue;
          }
        }
      }
    }

    // 2. Explicit `card:<id>`, `room:<id>`, `member:<id>` at a token boundary
    const atBoundary = cursor === 0 || !isIdChar(text[cursor - 1]!);
    if (atBoundary) {
      let end = cursor;
      while (end < text.length && isIdChar(text[end]!)) end += 1;
      const raw = trimId(text.slice(cursor, end));
      if (raw.length > 0) {
        const explicit = parseExplicitKey(raw, graph);
        if (explicit !== null) {
          flushPlain(cursor);
          out.push(explicit);
          cursor += raw.length;
          plainStart = cursor;
          continue;
        }
        // Bare known id (only when preceded by a word-bounded `Card ` / `Room ` / `Member `)
        const sincePlain = text.slice(plainStart, cursor);
        const contextPrefix = (prefix: string) =>
          sincePlain.endsWith(prefix) &&
          (sincePlain.length === prefix.length ||
            !isIdChar(sincePlain[sincePlain.length - prefix.length - 1]!));
        const byContext = contextPrefix("Card ")
          ? { ref: resolveKey("card", raw, graph), strip: 5 }
          : contextPrefix("Room ")
            ? { ref: resolveKey("room", raw, graph), strip: 5 }
            : contextPrefix("Member ")
              ? { ref: resolveKey("member", raw, graph), strip: 7 }
              : null;
        if (byContext?.ref) {
          flushPlain(cursor - byContext.strip);
          out.push(byContext.ref);
          cursor += raw.length;
          plainStart = cursor;
          continue;
        }
      }
      cursor = Math.max(cursor + 1, end);
      continue;
    }
    cursor += 1;
  }
  flushPlain(text.length);
  return out;
}

function parseExplicitKey(token: string, graph: Graph): RefToken | null {
  if (token.startsWith("card:")) return resolveKey("card", token.slice(5), graph);
  if (token.startsWith("room:")) return resolveKey("room", token.slice(5), graph);
  if (token.startsWith("member:")) return resolveKey("member", token.slice(7), graph);
  return null;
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

function segmentsToText(segments: readonly Segment[]): string {
  return segments.map((part) => (typeof part === "string" ? part : part.label)).join("");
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

/** Turns a kernel change summary (e.g. `card.move <uuid> to <roomId>`) into human-readable segments with chips. */
export function parseChangeSummary(summary: string, graph: Graph): Segment[] {
  const parts = summary.split(" ");
  const op = parts[0] ?? "";
  const cardPart = (id: string): Segment => resolveKey("card", id, graph) ?? id;
  const roomPart = (id: string): Segment => resolveKey("room", id, graph) ?? id;
  const memberPart = (id: string): Segment => resolveKey("member", id, graph) ?? id;

  switch (op) {
    case "card.move":
      if (parts.length === 4 && parts[2] === "to")
        return ["Moved ", cardPart(parts[1]!), " to ", roomPart(parts[3]!)];
      if (parts.length === 3) return ["Moved ", cardPart(parts[1]!), " to ", roomPart(parts[2]!)];
      break;
    case "card.create":
      if (parts.length === 5 && parts[3] === "in")
        return ["Created ", cardPart(parts[2]!), " in ", roomPart(parts[4]!)];
      break;
    case "card.delete":
    case "device.revoke":
    case "machine.join":
    case "machine.connect_again":
    case "machine.cut_off":
      // These summaries end with the ID, after a name that can span several words.
      if (parts.length >= 3) {
        const name = parts.slice(1, -1).join(" ");
        if (op === "machine.connect_again") return [`Connected ${name} again`];
        if (op === "machine.cut_off") return [`Cut off the computer of ${name}`];
        const verb = op === "card.delete" ? "Deleted" : op === "device.revoke" ? "Revoked" : "Joined";
        return [`${verb} ${name}`];
      }
      break;
    case "card.set_capability":
    case "card.remove_capability":
      if (parts.length === 3)
        return [
          op === "card.set_capability" ? `Updated ${parts[2]} on ` : `Removed ${parts[2]} from `,
          cardPart(parts[1]!),
        ];
      break;
    case "card.look":
      if (parts.length === 3)
        return ["Opened a look inside ", cardPart(parts[1]!), ` until ${clock(Number(parts[2]))}`];
      break;
    case "card.look_end":
      if (parts.length === 2) return ["Ended the look inside ", cardPart(parts[1]!)];
      if (parts.length === 3) return [`Ended that ${parts[2]} runs by itself on `, cardPart(parts[1]!)];
      break;
    case "card.set_tags":
      if (parts.length >= 3)
        return ["Updated tags on ", cardPart(parts[1]!), ` (${parts.slice(2).join(" ")})`];
      break;
    case "site.configure":
    case "proxy.configure":
    case "actions.configure":
      if (parts.length === 2) return [`Configured ${op.split(".")[0]} on `, cardPart(parts[1]!)];
      break;
    case "site.block_visitor":
    case "site.unblock_visitor":
      if (parts.length === 3) return [`${CHANGE_WORDS[op]} of `, cardPart(parts[1]!), ` (${parts[2]})`];
      break;
    case "sharing.update":
    case "identity.trust":
    case "login.sign_out":
    case "login.sign_out_all":
    case "login.untrust_device":
    case "request.disown":
      return [CHANGE_WORDS[op]!];
    case "request.cancel":
      // Its ID comes last, for History.
      if (parts.length === 3 || parts.length === 4) {
        const [kind, id = ""] = parts[2]!.split(/:(.*)/s);
        return [
          `${CHANGE_WORDS[op]} of `,
          memberPart(parts[1]!),
          " for ",
          kind === "room" ? roomPart(id) : cardPart(id),
        ];
      }
      break;
    case "site.go_back":
    case "site.went_back":
      if (parts.length === 3)
        return [`${CHANGE_WORDS[op]} in `, cardPart(parts[1]!), ` to ${fullTime(Date.parse(parts[2]!))}`];
      break;
    case "site.undo_go_back":
    case "site.undid_go_back":
      if (parts.length >= 2) return [`${CHANGE_WORDS[op]} in `, cardPart(parts[1]!)];
      break;
    case "site.go_back_failed":
      if (parts.length === 2) return ["Could not change the time of ", cardPart(parts[1]!)];
      break;
    case "proxy.issue_token":
    case "proxy.revoke_token":
      if (parts.length >= 3)
        return [
          op === "proxy.issue_token"
            ? `Issued proxy token ${parts.slice(2).join(" ")} on `
            : `Revoked proxy token ${parts.slice(2).join(" ")} on `,
          cardPart(parts[1]!),
        ];
      break;
    case "card.set_data":
      if (parts.length >= 2) {
        const keys = parts.slice(2).join(" ");
        return keys ? ["Updated ", cardPart(parts[1]!), ` (${keys})`] : ["Updated ", cardPart(parts[1]!)];
      }
      break;
    case "routes.configure":
      if (parts.length === 3)
        return ["Configured routes for ", cardPart(parts[1]!), " on ", cardPart(parts[2]!)];
      break;
    case "card.set_place":
      if (parts.length === 3) return ["Set place of ", cardPart(parts[1]!), " to ", cardPart(parts[2]!)];
      break;
    case "place.set_ingress":
      if (parts.length === 3) return ["Set ingress of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "place.set_mesh":
      if (parts.length === 3) return ["Set loopback mesh of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "place.set_local_network":
      if (parts.length === 3)
        return ["Set the direct route on the local network of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "organize.createRoomAndMove":
      if (parts.length === 4)
        return [
          "Created ",
          roomPart(parts[1]!),
          ` with ${parts[2]} ${parts[2] === "1" ? "card" : "cards"} and ${parts[3]} ${parts[3] === "1" ? "Wire" : "Wires"}`,
        ];
      break;
    case "room.create":
      if (parts.length >= 2) {
        const name = parts.slice(1).join(" ");
        const room = [...graph.rooms.values()].find((each) => each.name === name);
        return ["Created Room ", room ? { kind: "room", id: room.id, label: room.name } : name];
      }
      break;
    case "room.rename":
      if (parts.length >= 2) return ["Renamed ", roomPart(parts[1]!)];
      break;
    case "room.delete":
      if (parts.length >= 3) return [`Deleted Room ${parts.slice(1, -1).join(" ")}`];
      break;
    case "room.move":
      if (parts.length === 4 && parts[2] === "into")
        return ["Moved ", roomPart(parts[1]!), " into ", roomPart(parts[3]!)];
      break;
    case "room.turn_into_room":
      if (parts.length === 2) return ["Turned ", roomPart(parts[1]!), " into a top-level Room"];
      break;
    case "wire.set": {
      if (parts.length === 4 && parts[2] === "on") {
        const wire = graph.wires.get(parts[1]! as WireId);
        const target = parseExplicitKey(parts[3]!, graph) ?? parts[3]!;
        if (wire) return ["Granted ", memberPart(wire.who), ` ${wire.level.toUpperCase()} on `, target];
        return ["Updated access on ", target];
      }
      break;
    }
    case "wire.share":
      // `wire.share <card|room>:<id> <people>`.
      if (parts.length === 3)
        return [
          "Shared ",
          parseExplicitKey(parts[1]!, graph) ?? parts[1]!,
          ` with ${parts[2]} ${parts[2] === "1" ? "person" : "people"}`,
        ];
      break;
    case "wire.delete":
      return ["Removed access grant"];
    case "member.attest":
      if (parts.length >= 2) return [`Identified caller ${parts.slice(1).join(" ")}`];
      break;
    case "member.set":
      if (parts.length >= 2) return ["Updated Member ", memberPart(parts[1]!)];
      break;
    case "member.delete":
      // `member.delete <id> <name>`: the Member is gone, so its name comes from the summary.
      if (parts.length >= 2)
        return [
          "Deleted Member ",
          resolveKey("member", parts[1]!, graph) ?? (parts.slice(2).join(" ") || parts[1]!),
        ];
      break;
    case "pause.set":
      return [parts[1] === "restart-pages" ? "Restarted public pages" : "Changed pause state"];
    case "subscriptions.create":
    case "subscriptions.update":
    case "subscriptions.delete":
    case "subscriptions.end":
      // `subscriptions.<op> <id> <event> <card|room>:<id>`.
      if (parts.length === 4) {
        const [kind, ...id] = parts[3]!.split(":");
        const subject = kind === "room" ? roomPart(id.join(":")) : cardPart(id.join(":"));
        const verb = {
          create: "Subscribed to",
          update: "Changed the subscription to",
          delete: "Deleted the subscription to",
          end: "Ended the subscription to",
        }[op.slice("subscriptions.".length) as "create" | "update" | "delete" | "end"];
        return [`${verb} ${parts[2]} of `, subject];
      }
      break;
    case "ask.answer":
      return [parts[2] ? `Approved a request (${parts[2]})` : "Approved a request"];
    case "ask.revoke":
      return ["Withdrew approval grants"];
    case "change.undo":
      return ["Undid a change"];
  }
  return parseEntityText(summary, graph);
}

/** Plain text version of a formatted change summary, for search matching and `aria-label`. */
export const formatChangeText = (summary: string, graph: Graph): string =>
  segmentsToText(parseChangeSummary(summary, graph));

/** Renders a History change summary as human-readable text with clickable entity chips. */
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
