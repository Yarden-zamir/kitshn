import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import {
  DURATION_ORDER,
  DURATIONS,
  approveInput,
  countdown,
  initialChoice,
  statusAt,
  targetName,
  wirePreview,
  type AskAnswer,
  type AskStatus,
  type AskView,
  type Duration,
  type OpScope,
  type TargetScope,
  type WireState,
} from "./model.ts";

const STATUS: Record<AskStatus, { readonly text: string; readonly tone: TagTone }> = {
  pending: { text: "PENDING", tone: "warning" },
  approved: { text: "APPROVED", tone: "green" },
  denied: { text: "DENIED", tone: "coral" },
  expired: { text: "EXPIRED", tone: "stone" },
};

const DURATION_OPTIONS: readonly SegmentedOption<Duration>[] = DURATION_ORDER.map((value) => ({
  value,
  label: DURATIONS[value].label,
  ariaLabel: DURATIONS[value].spoken,
}));
const TARGET_OPTIONS: readonly SegmentedOption<TargetScope>[] = [
  { value: "card", label: "This card" },
  { value: "room", label: "Whole Room" },
];
const OP_OPTIONS: readonly SegmentedOption<OpScope>[] = [
  { value: "op", label: "This op" },
  { value: "level", label: "Full level" },
];

function wireText(duration: Duration, wire: WireState, now: number): string {
  switch (wire.kind) {
    case "none":
      return duration === "once" ? "once" : "no Wire came back";
    case "unknown":
      return "the chosen window is not shown here";
    case "sending":
      return "the Wire starts after Undo";
    case "revoked":
      return "Wire revoked";
    case "active":
      return wire.endsAt === null ? "Wire stays until revoked" : `ends in ${countdown(wire.endsAt - now)}`;
  }
}

export interface ApprovalCardProps {
  readonly ask: AskView;
  /** 0-based place in the queue. */
  readonly position: number;
  readonly total: number;
  readonly now: number;
  /** An answer or a revoke is on its way (the passkey path). */
  readonly busy: boolean;
  readonly onAnswer: (input: AskAnswer) => void;
  readonly onRevoke: () => void;
  readonly onGo: (index: number) => void;
}

/** One Ask on one phone screen. Give it `key={ask.id}` so the choice resets per Ask. */
export function ApprovalCard({
  ask,
  position,
  total,
  now,
  busy,
  onAnswer,
  onRevoke,
  onGo,
}: ApprovalCardProps) {
  const [choice, setChoice] = useState(() => initialChoice(ask));
  const status = statusAt(ask, now);
  const open = status === "pending" && !busy;
  const once = choice.duration === "once";
  const state = ask.state;

  return (
    <main className="ask">
      <header className="ask-head">
        <Button
          size="sm"
          icon
          aria-label="Previous ask"
          disabled={position === 0}
          onClick={() => onGo(position - 1)}
        >
          ‹
        </Button>
        <span className="label ask-count">
          ASK {position + 1} OF {total}
        </span>
        <Button
          size="sm"
          icon
          aria-label="Next ask"
          disabled={position >= total - 1}
          onClick={() => onGo(position + 1)}
        >
          ›
        </Button>
        <Tag tone={STATUS[status].tone}>{STATUS[status].text}</Tag>
        <a
          className="btn sm ask-map"
          href={
            typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demo") === "1"
              ? "/?demo=1"
              : "/"
          }
        >
          Map ↗
        </a>
      </header>

      <div className="ask-body">
        <section className="ask-who">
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

        <section className="ask-op">
          <div className="ask-op-line">
            <span className="mono ask-op-name">{ask.op}</span>
            <Tag tone="violet">{ask.level}</Tag>
          </div>
          <pre className="ask-cmd mono">{ask.command}</pre>
          {ask.reason !== null && <p className="ask-reason">“{ask.reason}”</p>}
        </section>

        <section className="ask-strips" aria-label="Approval">
          <div className="label">Duration</div>
          <Segmented
            label="Duration"
            size="lg"
            options={DURATION_OPTIONS}
            value={choice.duration}
            disabled={!open}
            onChange={(duration) => setChoice({ ...choice, duration })}
          />
          <div className="label">Scope{once && <span className="ask-hint"> · for a Wire only</span>}</div>
          <div className="ask-scope">
            <Segmented
              label="Target scope"
              options={TARGET_OPTIONS}
              value={choice.targetScope}
              disabled={!open || once || ask.card === null}
              onChange={(targetScope) => setChoice({ ...choice, targetScope })}
            />
            <Segmented
              label="Operation scope"
              options={OP_OPTIONS}
              value={choice.opScope}
              disabled={!open || once}
              onChange={(opScope) => setChoice({ ...choice, opScope })}
            />
          </div>
          <p className="ask-preview" aria-live="polite">
            <Tag tone={once ? "plain" : "accent"}>{once ? "Once" : "Wire"}</Tag>
            <span data-testid="wire-preview">{wirePreview(ask, choice)}</span>
          </p>
        </section>

        {status !== "pending" && (
          <div className="ask-answered">
            {state.status === "approved" && (
              <div className="stamp approved" role="status">
                <strong>✓ APPROVED</strong>
                {!state.byYou && <span>Answered by {state.by}</span>}
                <span>{wireText(state.choice.duration, state.wire, now)}</span>
              </div>
            )}
            {state.status === "denied" && (
              <div className="stamp denied" role="status">
                <strong>✕ DENIED</strong>
                {!state.byYou && <span>Answered by {state.by}</span>}
              </div>
            )}
            {status === "expired" && (
              <div className="stamp expired" role="status">
                <strong>EXPIRED</strong>
                <span>The call waited too long. The caller can ask again.</span>
              </div>
            )}
            {position < total - 1 && (
              <Button size="sm" className="ask-next" onClick={() => onGo(position + 1)}>
                Next →
              </Button>
            )}
          </div>
        )}
      </div>

      <footer className="ask-bar">
        {state.status === "approved" && state.byYou && state.wire.kind === "active" ? (
          <Button variant="danger" className="ask-revoke" disabled={busy} onClick={onRevoke}>
            {busy ? "Revoking…" : "Revoke now"}
          </Button>
        ) : (
          <>
            <Button
              variant="danger"
              className="ask-deny"
              disabled={!open}
              onClick={() => onAnswer({ askId: ask.id, answer: "deny" })}
            >
              Deny
            </Button>
            <Button
              variant="primary"
              className="ask-approve"
              disabled={!open}
              onClick={() => onAnswer(approveInput(ask, choice))}
            >
              {busy ? "Approving…" : `Approve · ${DURATIONS[choice.duration].label}`}
              {ask.needsPasskey && <Tag tone="plain">🔑 Passkey</Tag>}
            </Button>
          </>
        )}
      </footer>
    </main>
  );
}
