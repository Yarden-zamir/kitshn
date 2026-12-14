// The three parts of an Ask that every approval shows (the /ask page, the Inbox, a pending move), so an approver
// always reads them apart (docs/v3/architecture.md section 2.3):
// - Does: the text that kitshn renders from the call itself. The approval binds to it, so it is trusted.
// - They say: the Why of the caller (`intent`), in its own words. kitshn checks none of it.
// - Who and where: the caller, the target, its Room and who answers.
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

/** Who asks, on what, in which Room, and who answers. */
export function AskWho({ ask }: { readonly ask: AskView }) {
  return (
    <section className="ask-part ask-who" aria-label="Who and where">
      <div className="ask-route">
        <strong>{ask.caller.name}</strong>
        {ask.caller.verifier !== null && <Tag>{ask.caller.verifier}</Tag>}
        <span aria-hidden="true">→</span>
        <span className="sr-only">wants to act on</span>
        <strong>{targetName(ask)}</strong>
      </div>
      <div className="muted ask-room">
        {ask.card !== null && ask.room !== null && `${ask.room.name} · `}Approver · {ask.approver}
      </div>
      <CallerDetails ask={ask} />
    </section>
  );
}
