// The three parts in the Details of every Ask (the /ask page, the Inbox, a pending move), so an approver always reads
// them apart (docs/v3/architecture.md section 2.3):
// - Does: the text that kitshn renders from the call itself. The approval binds to it, so it is trusted.
// - They say: the Why of the caller (`intent`), in its own words. kitshn checks none of it.
// - Who and where: the caller, the target, its Room and who answers.
import { KITSHN_ROOM_ID, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import type { ReactNode } from "react";
import { Tag } from "../primitives/Tag.tsx";
import { countdown, statusAt, type AskView } from "./model.ts";

/** What the call does, as kitshn says it, and `children` (the access diff of a move) under it. */
export function AskDoes({ ask, children }: { readonly ask: AskView; readonly children?: ReactNode }) {
  return (
    <section className="ask-part" aria-label="Does">
      <div className="ask-op-line">
        <span className="label">Action</span>
        <span className="mono ask-op-name">{ask.op}</span>
        <Tag tone="violet">{ask.level}</Tag>
      </div>
      <pre className="ask-cmd mono">{ask.command}</pre>
      {ask.decision.lines.length ? (
        <ul className="ask-effects" aria-label="What changes">
          {ask.decision.lines.map(({ text }) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : (
        children
      )}
    </section>
  );
}

/** The words of History for a change can be long. Two lines are enough in the title, and the details hold all of them. */
export const Title = ({ op, children }: { readonly op: string; readonly children: ReactNode }) =>
  op === "change.undo" ? <span className="decision-title-cut">{children}</span> : children;

/** The exact end of the access. Above it stands in short. */
export const AccessEnds = ({ at }: { readonly at: string | null }) =>
  at && (
    <section className="ask-part" aria-label="Access ends">
      <div className="ask-op-line">
        <span className="label">Access ends</span> {at}
      </div>
    </section>
  );

/** The Why of the caller, quoted and marked as theirs. */
export function AskSays({ ask }: { readonly ask: AskView }) {
  if (!ask.intent) return null;
  return (
    <section className="ask-part" aria-label="They say">
      <div className="ask-op-line">
        <span className="label">Requester’s note</span>
        <Tag>Unverified</Tag>
      </div>
      <blockquote className="ask-intent" tabIndex={0}>
        “{ask.intent}”
      </blockquote>
    </section>
  );
}

function CallerDetails({ ask }: { readonly ask: AskView }) {
  if (ask.caller.verifier !== "place") return null;
  return (
    <details className="ask-caller-details">
      <summary>Caller ID</summary>
      <code>{ask.caller.id}</code>
    </details>
  );
}

/**
 * Where the Inbox can take the approver from an Ask. The standalone `/ask/<askId>` page has no map and passes none, so
 * this type stays here instead of importing `EntityNav` of the map. A name links only when its `has` check says the
 * viewer's map holds it: the Worker names the caller and target from the whole graph, which a viewer may not see.
 */
export interface AskNav {
  /** Opens the Who panel on the Member. */
  readonly onOpenMember?: (memberId: MemberId) => void;
  readonly hasMember?: (memberId: MemberId) => boolean;
  /** Focuses the card's Room and opens its panel. */
  readonly onOpenCard?: (cardId: CardId) => void;
  readonly hasCard?: (cardId: CardId) => boolean;
  /** Glides the map to the Room. */
  readonly onOpenRoom?: (roomId: RoomId) => void;
  readonly hasRoom?: (roomId: RoomId) => boolean;
}

/** The click that opens `id`, or null when nav cannot open it or the viewer's map does not hold it. */
const opener = <Id,>(
  id: Id,
  open: ((id: Id) => void) | undefined,
  has: ((id: Id) => boolean) | undefined,
): (() => void) | null => (open && has?.(id) ? () => open(id) : null);

/** What the caller and the target of an Ask open. */
export function askLinks(ask: AskView, nav: AskNav | undefined) {
  const { card, room } = ask;
  return {
    openCaller: opener(ask.caller.id, nav?.onOpenMember, nav?.hasMember),
    // The top Room `kitshn` is never drawn on the map, so there is nothing to focus.
    openTarget:
      card !== null
        ? opener(card.id, nav?.onOpenCard, nav?.hasCard)
        : room !== null && room.id !== KITSHN_ROOM_ID
          ? opener(room.id, nav?.onOpenRoom, nav?.hasRoom)
          : null,
  };
}

/** Who asks and how kitshn knows them, where, who answers and until when. */
export function AskWho({ ask, now }: { readonly ask: AskView; readonly now: number }) {
  return (
    <section className="ask-part" aria-label="Who and where">
      <div className="ask-op-line">
        <span className="label">Asked by</span>
        <strong>{ask.caller.name}</strong>
        {ask.caller.verifier !== null && (
          <Tag>{ask.caller.verifier === "oauth" ? "app" : ask.caller.verifier}</Tag>
        )}
      </div>
      {ask.card !== null && ask.room !== null && (
        <div className="ask-op-line">
          <span className="label">Room</span> {ask.room.name}
        </div>
      )}
      <div className="ask-op-line">
        <span className="label">Goes to</span> {ask.approver}
      </div>
      {statusAt(ask, now) === "pending" && (
        <div className="ask-op-line">
          <span className="label">Time to decide</span>{" "}
          <span className="mono">{countdown(ask.expiresAt - now)}</span>
        </div>
      )}
      <CallerDetails ask={ask} />
    </section>
  );
}
