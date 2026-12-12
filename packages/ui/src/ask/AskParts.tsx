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
      <div className="label ask-part-head">
        Does <span className="ask-part-note">· kitshn reads this from the call</span>
      </div>
      <div className="ask-op-line">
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
  return (
    <section className="ask-part" aria-label="They say">
      <div className="label ask-part-head">
        They say <span className="ask-part-note">· {ask.caller.name}'s words, not checked</span>
      </div>
      {ask.intent === null ? (
        <p className="muted ask-intent-none">No Why given.</p>
      ) : (
        // A long Why scrolls (ask.css), so a keyboard can reach it to scroll.
        <blockquote className="ask-intent" tabIndex={0}>
          “{ask.intent}”
        </blockquote>
      )}
    </section>
  );
}

/** Who asks, on what, in which Room, and who answers. */
export function AskWho({ ask }: { readonly ask: AskView }) {
  return (
    <section className="ask-part ask-who" aria-label="Who and where">
      <div className="label ask-part-head">Who and where</div>
      <div className="ask-route">
        <strong className="clip">{ask.caller.name}</strong>
        {ask.caller.verifier !== null && <Tag>{ask.caller.verifier}</Tag>}
        <span aria-hidden="true">→</span>
        <span className="sr-only">wants to act on</span>
        <strong className="clip">{targetName(ask)}</strong>
      </div>
      <div className="muted ask-room">
        {ask.card !== null && ask.room !== null && `in Room ${ask.room.name} · `}asks {ask.approver}
      </div>
    </section>
  );
}
