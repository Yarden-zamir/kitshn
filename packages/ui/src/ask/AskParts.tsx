// The three parts of an Ask that every approval shows (the /ask page, the Inbox, a pending move), so an approver
// always reads them apart (docs/v3/architecture.md section 2.3):
// - Does: the text that kitshn renders from the call itself. The approval binds to it, so it is trusted.
// - They say: the Why of the caller (`intent`), in its own words. kitshn checks none of it.
// - Who and where: the caller, the target, its Room and who answers.
import { KITSHN_ROOM_ID, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import type { ReactNode } from "react";
import { Tag } from "../primitives/Tag.tsx";
import { targetName, type AskView } from "./model.ts";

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
      {ask.effects?.length ? (
        <ul className="ask-effects" aria-label="What changes">
          {ask.effects.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        children
      )}
    </section>
  );
}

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

export function CallerDetails({ ask }: { readonly ask: AskView }) {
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

/** A name that opens its entity, or plain bold text when there is nowhere to go. */
function EntityName({ name, open }: { readonly name: string; readonly open: (() => void) | null }) {
  if (open === null) return <strong>{name}</strong>;
  return (
    <button type="button" className="ask-entity-link" onClick={open}>
      {name}
    </button>
  );
}

/** Who asks, on what, in which Room, and who answers. */
export function AskWho({ ask, nav }: { readonly ask: AskView; readonly nav?: AskNav | undefined }) {
  const { card, room } = ask;
  const openCaller = opener(ask.caller.id, nav?.onOpenMember, nav?.hasMember);
  // The top Room `kitshn` is never drawn on the map, so there is nothing to focus.
  const openTarget =
    card !== null
      ? opener(card.id, nav?.onOpenCard, nav?.hasCard)
      : room !== null && room.id !== KITSHN_ROOM_ID
        ? opener(room.id, nav?.onOpenRoom, nav?.hasRoom)
        : null;
  return (
    <section className="ask-part ask-who" aria-label="Who and where">
      <div className="ask-route">
        <EntityName name={ask.caller.name} open={openCaller} />
        {ask.caller.verifier !== null && <Tag>{ask.caller.verifier}</Tag>}
        <span aria-hidden="true">→</span>
        <span className="sr-only">wants to act on</span>
        <EntityName name={targetName(ask)} open={openTarget} />
      </div>
      <div className="muted ask-room">
        {card !== null && room !== null && `${room.name} · `}Approver · {ask.approver}
      </div>
      <CallerDetails ask={ask} />
    </section>
  );
}
