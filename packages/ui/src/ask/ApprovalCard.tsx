import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { CardId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { AskDoes, AskSays, AskWho, type AskNav } from "./AskParts.tsx";
import {
  DURATION_ORDER,
  DURATIONS,
  approveInput,
  canApproveChoice,
  countdown,
  effectiveChoice,
  initialChoice,
  statusAt,
  wirePreview,
  selectedPlace,
  type AskAnswer,
  type AskStatus,
  type DeployAnswer,
  type AskView,
  type Duration,
  type OpScope,
  type PlaceChoice,
  type TargetScope,
  type WireState,
} from "./model.ts";
import { useDraftHold } from "../lib/reload.ts";

const STATUS: Record<AskStatus, { readonly text: string; readonly tone: TagTone }> = {
  pending: { text: "PENDING", tone: "warning" },
  approved: { text: "APPROVED", tone: "green" },
  canceled: { text: "CANCELED", tone: "stone" },
  denied: { text: "DENIED", tone: "coral" },
  expired: { text: "EXPIRED", tone: "stone" },
};

const DURATION_OPTIONS: readonly SegmentedOption<Duration>[] = DURATION_ORDER.map((value) => ({
  value,
  label: DURATIONS[value].label,
  ariaLabel: DURATIONS[value].spoken,
}));
const VERSION_OPTIONS: readonly SegmentedOption<Duration>[] = [
  { value: "once", label: "Only this version" },
  { value: "24h", label: "New versions for a day" },
];
const TARGET_OPTIONS: readonly SegmentedOption<TargetScope>[] = [
  { value: "card", label: "This card" },
  { value: "room", label: "Whole Room" },
];
const OP_OPTIONS: readonly SegmentedOption<OpScope>[] = [
  { value: "op", label: "This op" },
  { value: "level", label: "Full level" },
];

function wireText({ newVersions }: AskView, duration: Duration, wire: WireState, now: number): string {
  switch (wire.kind) {
    case "none":
      return duration === "once" ? "once" : "no Wire came back";
    case "unknown":
      return "the chosen window is not shown here";
    case "grants": {
      const { active, changed, endsAt, revoked } = wire.grants;
      if (newVersions && endsAt !== null)
        return revoked
          ? "New versions ask again"
          : endsAt <= now
            ? "The day is over. New versions ask again."
            : "New versions allowed · ends in " + countdown(endsAt - now);
      if (revoked && active.length === 0)
        return changed.length ? "Withdrew unchanged grants. Edited Wires remain." : "Approval grants revoked";
      if (!active.length || (endsAt !== null && endsAt <= now)) return "No active grants from this approval";
      return `${active.length} active · ${endsAt === null ? "see grants below" : "ends in " + countdown(endsAt - now)}`;
    }
  }
}

/** The radio group of machines that a deploy Ask can run on. Arrow keys move the pick, as in a native group. */
export function PlacePicker({
  choices,
  value,
  disabled,
  onChange,
}: {
  readonly choices: readonly PlaceChoice[];
  readonly value: CardId | undefined;
  readonly disabled: boolean;
  readonly onChange: (id: CardId) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (step === undefined || disabled) return;
    event.preventDefault();
    const at = choices.findIndex((each) => each.id === value);
    const next = choices[(at + step + choices.length) % choices.length]!;
    onChange(next.id);
    event.currentTarget.querySelector<HTMLElement>(`[data-id="${CSS.escape(next.id)}"]`)?.focus();
  };
  return (
    <div className="ask-places" role="radiogroup" aria-label="Machine" onKeyDown={onKeyDown}>
      {choices.map((option) => {
        const checked = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            className="ask-place"
            data-id={option.id}
            aria-checked={checked}
            tabIndex={checked || (value === undefined && option === choices[0]) ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.id)}
          >
            <span className="ask-place-head">
              <Dot
                state={option.online ? "online" : "offline"}
                label={option.online ? "Online" : "Offline"}
              />
              <strong className="clip">{option.label}</strong>
              <span className="muted mono ask-place-detail">{option.detail}</span>
            </span>
            <span className="ask-place-tags">
              {option.sets.map((set) => (
                <Tag key={set}>{set}</Tag>
              ))}
              {!option.canApprove && <Tag tone="warning">needs higher access</Tag>}
            </span>
          </button>
        );
      })}
    </div>
  );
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
  /**
   * The parts of a first deploy (`ask.deploy`): Room, Wires, machine, env and the bar. The page loads them on their own
   * (`DeployAsk.tsx`), so the route-own code of a plain Ask stays small (bundle-guard.ts).
   */
  readonly deployOf?: (props: DeployRender) => ReactNode;
  /** Where the Inbox can take the approver from the caller or target; the standalone page has none. */
  readonly nav?: AskNav | undefined;
}

/**
 * What the card hands the first-deploy parts. The card keeps the machine pick and builds the answer, so the parts
 * share no code with this module and load as one small chunk.
 */
export interface DeployRender {
  readonly ask: AskView;
  readonly deploy: NonNullable<AskView["deploy"]>;
  readonly now: number;
  readonly open: boolean;
  readonly busy: boolean;
  readonly intro: ReactNode;
  readonly stamp: ReactNode;
  /** The machine strip, or null for an app that runs on no machine. */
  readonly machine: ReactNode;
  /** The picked machine, for the summary line. */
  readonly placeLabel: string | null;
  /** The picked machine may take the deploy. */
  readonly placeOk: boolean;
  readonly onApprove: (part: DeployAnswer) => void;
  readonly onDeny: () => void;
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
  deployOf,
  nav,
}: ApprovalCardProps) {
  const [picked, setChoice] = useState(() => initialChoice(ask));
  // Derived on each render, so live `ask.choices` never leave a stale or empty machine pick.
  const choice = ask.state.status === "approved" ? ask.state.choice : effectiveChoice(ask, picked);
  const status = statusAt(ask, now);
  useDraftHold(picked, status === "pending" ? undefined : picked);
  const open = status === "pending" && !busy;
  const once = choice.duration === "once";
  const state = ask.state;
  const clientGrant = ask.op === "client.grant";
  const approvable =
    open &&
    canApproveChoice(ask, choice) &&
    (!clientGrant || (ask.oneUse && once && ask.review && ask.effects?.length));

  const header = (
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
  );
  const grants = state.status === "approved" && state.wire.kind === "grants" ? state.wire.grants : null;
  const revoke =
    state.status === "approved" &&
    state.byYou &&
    grants &&
    (grants.active.length || (ask.newVersions && !grants.revoked)) &&
    (grants.endsAt === null || grants.endsAt > now) ? (
      <Button variant="danger" className="ask-revoke" disabled={busy} onClick={onRevoke}>
        {busy ? "Revoking…" : "Revoke now"}
      </Button>
    ) : null;
  const answered = status !== "pending" && (
    <div className="ask-answered">
      {state.status === "approved" && (
        <div className="stamp approved" role="status">
          <strong>✓ APPROVED</strong>
          {!state.byYou && <span>Answered by {state.by}</span>}
          <span>
            {clientGrant && state.wire.kind !== "grants"
              ? "App access approved"
              : wireText(ask, state.choice.duration, state.wire, now)}
          </span>
          {state.job && <span>{state.job}</span>}
          {grants?.details.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
          {grants?.changed.length ? <span>{grants.changed.length} edited separately</span> : null}
          {grants?.remaining.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {grants?.revoked && !ask.newVersions && !grants.remaining.length && (
            <span>No other access found for these recipients on the reviewed targets.</span>
          )}
          {ask.deploy && revoke}
        </div>
      )}
      {state.status === "denied" && (
        <div className="stamp denied" role="status">
          <strong>✕ DENIED</strong>
          {!state.byYou && <span>Answered by {state.by}</span>}
        </div>
      )}
      {status === "canceled" && (
        <div className="stamp expired" role="status">
          The caller canceled this request.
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
  );
  const machine = ask.choices !== null && (
    <section className="ask-strips" aria-label="Machine">
      <div className="label">Deploy to</div>
      {ask.choices.length === 0 ? (
        <p className="ask-empty" role="note">
          No machine matches yet. In Who, add a machine to <Tag>Deploy machines</Tag>
          {ask.placeRunsOn === null ? (
            ""
          ) : (
            <>
              {" "}
              and to <Tag>{ask.placeRunsOn}</Tag>
            </>
          )}
          . It shows here at once.
        </p>
      ) : (
        <PlacePicker
          choices={ask.choices}
          value={choice.selectedPlaceId}
          disabled={!open}
          onChange={(selectedPlaceId) => setChoice({ ...choice, selectedPlaceId })}
        />
      )}
    </section>
  );
  const intro = (
    <>
      <AskDoes ask={ask} />
      <AskWho ask={ask} nav={nav} />
      <AskSays ask={ask} />
    </>
  );

  if (ask.deploy !== null && deployOf)
    return (
      <main className="ask">
        {header}
        {deployOf({
          ask,
          deploy: ask.deploy,
          now,
          open,
          busy,
          intro,
          stamp: answered,
          machine,
          placeLabel: selectedPlace(ask, choice)?.label ?? null,
          placeOk: canApproveChoice(ask, choice),
          // Creating a card is one-shot: no Duration strip, and a new Room needs `once`.
          onApprove: (part) => onAnswer(approveInput(ask, { ...choice, duration: "once" }, part)),
          onDeny: () => onAnswer({ askId: ask.id, answer: "deny" }),
        })}
      </main>
    );

  const grant = clientGrant
    ? "This approval grants app access for the duration shown above."
    : ask.oneUse && ask.op === "wire.set"
      ? ask.effects?.[0]
      : undefined;
  const preview = grant ?? wirePreview(ask, choice);
  return (
    <main className="ask">
      {header}

      <div className="ask-body">
        {intro}

        {machine}

        {!grant && (
          <section className="ask-strips" aria-label="Approval">
            <div className="label">{ask.newVersions ? "What you allow" : "Duration"}</div>
            <Segmented
              label={ask.newVersions ? "What you allow" : "Duration"}
              size="lg"
              options={ask.newVersions ? VERSION_OPTIONS : DURATION_OPTIONS}
              value={choice.duration}
              disabled={!open || ask.oneUse === true || ask.caller.verifier === "everyone"}
              onChange={(duration) => setChoice({ ...choice, duration })}
            />
            {!ask.newVersions && (
              <>
                <div className="label">
                  Scope{once && <span className="ask-hint"> · for a Wire only</span>}
                </div>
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
              </>
            )}
            <p className="ask-preview" aria-live="polite">
              <Tag tone={once ? "plain" : "accent"}>{once ? "Once" : ask.newVersions ? "1 day" : "Wire"}</Tag>
              <span data-testid="wire-preview">{preview}</span>
            </p>
          </section>
        )}

        {answered}
      </div>

      <footer className="ask-bar">
        {open && (
          // The strips scroll away on a phone: the bar keeps who gets what, and says so when it is anyone on the internet.
          <p className="ask-sum">
            {(ask.publicWire || ask.caller.verifier === "everyone") && <Tag tone="coral">Public</Tag>}
            <span className={grant ? "ask-grant" : "clip"}>{preview}</span>
          </p>
        )}
        {revoke ?? (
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
              disabled={!approvable}
              onClick={() => onAnswer(approveInput(ask, choice))}
            >
              {busy
                ? "Pending…"
                : clientGrant
                  ? "Approve access"
                  : `Approve · ${DURATIONS[choice.duration].label}`}
              {ask.needsPasskey && <Tag tone="plain">🔑 Passkey</Tag>}
            </Button>
          </>
        )}
      </footer>
    </main>
  );
}
