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
 * this type stays here instead of importing `EntityNav` of the map.
 */
export interface AskNav {
  /** Opens the Who panel on the Member. */
  readonly onOpenMember?: (memberId: MemberId) => void;
  /** Focuses the card's Room and opens its panel. */
  readonly onOpenCard?: (cardId: CardId) => void;
  /** Glides the map to the Room. */
  readonly onOpenRoom?: (roomId: RoomId) => void;
}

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
  const { onOpenMember, onOpenCard, onOpenRoom } = nav ?? {};
  const { card, room } = ask;
  // `verifier` is null when this viewer does not see the caller Member, so Who has nothing to show.
  const openCaller =
    onOpenMember && ask.caller.id && ask.caller.verifier !== null ? () => onOpenMember(ask.caller.id) : null;
  // The top Room `kitshn` is never drawn on the map, so there is nothing to focus.
  const openTarget =
    card !== null
      ? onOpenCard
        ? () => onOpenCard(card.id)
        : null
      : room !== null && room.id !== KITSHN_ROOM_ID && onOpenRoom
        ? () => onOpenRoom(room.id)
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
