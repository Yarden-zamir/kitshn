import { useState, type KeyboardEvent, type ReactNode } from "react";
import { refusalText, runText, type CardId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { AccessEnds, Title, AskDoes, AskSays, AskWho, askLinks, type AskNav } from "./AskParts.tsx";
import {
  aboutAll,
  accessText,
  exactEnd,
  changesOf,
  leadOf,
  mustsOf,
  revisionOf,
  sentenceOf,
  undoable,
  type Must,
} from "./consequences.ts";
import { AppOrigin, EndApp } from "./AskingApp.tsx";
import { Decision, Pill } from "./Decision.tsx";
import { ViewOffer } from "./ViewOffer.tsx";
import { shareParts } from "./share-parts.tsx";
import {
  DURATION_ORDER,
  DURATIONS,
  approveInput,
  canApproveChoice,
  countdown,
  effectiveChoice,
  initialChoice,
  runNeedsYou,
  statusAt,
  targetName,
  wirePreview,
  selectedPlace,
  type AskAnswer,
  type DeployAnswer,
  type AskView,
  type Duration,
  type OpScope,
  type PlaceChoice,
  type TargetScope,
  type WireState,
} from "./model.ts";
import { useDraftHold } from "../lib/reload.ts";

const DURATION_OPTIONS: readonly SegmentedOption<Duration>[] = DURATION_ORDER.map((value) => ({
  value,
  label: DURATIONS[value].label,
  ariaLabel: DURATIONS[value].spoken,
}));
const LASTING_OPTIONS = DURATION_OPTIONS.filter(({ value }) => value !== "once");
const VERSION_OPTIONS: readonly SegmentedOption<Duration>[] = [
  { value: "once", label: "This version" },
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
            : `New versions allowed · ${countdown(endsAt - now)} left`;
      if (revoked && active.length === 0)
        return changed.length ? "Withdrew unchanged grants. Edited Wires remain." : "Approval grants revoked";
      if (!active.length || (endsAt !== null && endsAt <= now)) return "No active grants from this approval";
      return `${active.length} active · ${endsAt === null ? "see grants below" : countdown(endsAt - now) + " left"}`;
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
  /** Where our answer to this Ask stands: in its Undo window, or on its way to the Worker. */
  readonly sent?: { readonly text: string; readonly undo?: (() => void) | undefined } | null;
  /** It follows another Ask on this screen: its buttons rest first. */
  readonly arriving?: boolean;
  /** The Asks that still wait, and the way to the next one. */
  readonly next?: { readonly count: number; readonly go: () => void } | null;
  /** What the map knows about the change, when the Worker sent no effects. */
  readonly extra?: ReactNode;
  /** Messages about this or another Ask, above the buttons. */
  readonly notice?: ReactNode;
  readonly onAnswer: (input: AskAnswer) => void;
  readonly onRevoke: () => void;
  readonly onGo: (index: number) => void;
  /**
   * The parts of a first deploy or a move to a Site (`ask.deploy`). The page loads them on their own (`DeployAsk.tsx`),
   * so the route-own code of a plain Ask stays small (bundle-guard.ts).
   */
  readonly deployOf?: (props: DeployRender) => ReactNode;
  /** Where the Inbox can take the approver from the caller or target; the standalone page has none. */
  readonly nav?: AskNav | undefined;
}

/** What a kind of Ask puts on the shared screen. */
export interface DecisionParts {
  readonly title?: ReactNode;
  readonly pills?: ReactNode;
  readonly musts?: readonly Must[];
  /** In place of the effects that the Worker lists. */
  readonly changes?: readonly string[];
  readonly children?: ReactNode;
  readonly details?: ReactNode;
  readonly detailsLabel?: string;
  readonly blocked?: string | null;
  readonly approve: string;
  /** null while the parts load. */
  readonly onApprove: (() => void) | null;
}

/** What the card hands the deploy parts. They share no code with this module and load as one small chunk. */
export interface DeployRender {
  readonly ask: AskView;
  readonly deploy: NonNullable<AskView["deploy"]>;
  readonly open: boolean;
  /** The machine strip, or null for an app that runs on no machine. */
  readonly machine: ReactNode;
  /** The picked machine, for the text about host access. */
  readonly place: PlaceChoice | null;
  /** The shared screen around the parts. */
  readonly screen: (parts: DecisionParts) => ReactNode;
  readonly onApprove: (part: DeployAnswer) => void;
}

const LEVEL_TONE = { view: "info", use: "violet", control: "warning" } as const;

/** One Ask on one phone screen. Give it `key={ask.id}` so the choice resets per Ask. */
export function ApprovalCard(props: ApprovalCardProps) {
  const { ask, position, total, now, busy, sent, next, onAnswer, onGo, deployOf, nav } = props;
  const [picked, setChoice] = useState(() => initialChoice(ask));
  // Derived on each render, so live `ask.choices` never leave a stale or empty machine pick.
  const choice = ask.state.status === "approved" ? ask.state.choice : effectiveChoice(ask, picked);
  const place = selectedPlace(ask, choice);
  const status = statusAt(ask, now);
  useDraftHold(picked, status === "pending" ? undefined : picked);
  const state = ask.state;
  const clientGrant = ask.op === "client.grant";
  const once = choice.duration === "once";

  // What the approver looks at. Another revision is another request, also when only its machines changed.
  const revision = revisionOf(ask);
  const [seen, setSeen] = useState({ revision, looks: 0 });
  const changed = status === "pending" && !sent && seen.revision !== revision;
  const open = status === "pending" && !busy && !sent && !changed;
  const fixed =
    clientGrant ||
    ask.deploy !== null ||
    (ask.oneUse === true && (ask.op === "wire.set" || ask.op === "wire.share"));
  const grantable = !clientGrant || (ask.oneUse && once && ask.review && ask.decision.lines.length);

  const grants = state.status === "approved" && state.wire.kind === "grants" ? state.wire.grants : null;
  const revocable =
    state.status === "approved" &&
    state.byYou &&
    grants &&
    (grants.active.length > 0 || (ask.newVersions && !grants.revoked)) &&
    (grants.endsAt === null || grants.endsAt > now);
  const ended = grants !== null && (grants.revoked || (grants.endsAt !== null && grants.endsAt <= now));
  const stamp = (tone: string, title: string, lines: readonly (string | false | undefined)[] = []) => (
    <div className={`stamp ${tone}`}>
      <strong>{title}</strong>
      {lines.map((line) => line && <span key={line}>{line}</span>)}
    </div>
  );
  const by = "byYou" in state && !state.byYou && `Answered by ${state.by}`;
  const nextButton = next && (
    <Button variant="primary" onClick={next.go}>
      Next ({next.count})
    </Button>
  );
  const newer = state.status === "replaced" || state.status === "outdated" ? state.newer : null;
  // The new request came with a run of its own.
  const run = "run" in state && newer === null ? state.run : undefined;
  const openRun = run && runNeedsYou(run);
  const outcome = sent
    ? {
        key: "sent",
        content: stamp("sent", sent.text),
        actions: (sent.undo || nextButton) && (
          <>
            {sent.undo && <Button onClick={sent.undo}>Undo</Button>}
            {nextButton}
          </>
        ),
      }
    : changed
      ? {
          key: "changed",
          content: stamp("expired", "This request changed", ["Look at it again before you decide."]),
          actions: (
            <Button variant="primary" onClick={() => setSeen({ revision, looks: seen.looks + 1 })}>
              Look again
            </Button>
          ),
        }
      : status === "pending"
        ? null
        : {
            key: status,
            content: (
              <>
                {state.status === "approved"
                  ? stamp("approved", "✓ APPROVED", [
                      by,
                      clientGrant && state.wire.kind !== "grants"
                        ? "App access approved"
                        : wireText(ask, state.choice.duration, state.wire, now),
                      state.choice.duration !== "once" && !ended && wirePreview(ask, state.choice),
                      state.job,
                      grants?.changed.length ? `${grants.changed.length} edited separately` : undefined,
                    ])
                  : status === "denied"
                    ? stamp("denied", "✕ DENIED", [by])
                    : status === "canceled"
                      ? stamp("expired", "CANCELED", ["The caller canceled this request."])
                      : status === "gone"
                        ? stamp("expired", "CLOSED", [
                            "Someone else decided it, the caller canceled it, or something that it decides on changed.",
                          ])
                        : status === "replaced"
                          ? stamp("expired", "REPLACED", ["A newer request for this app took its place."])
                          : state.status === "outdated"
                            ? stamp("expired", "ENDED", [
                                state.by === null
                                  ? state.byPause
                                    ? "This request ended with a Pause."
                                    : refusalText({ reason: "request-closed", state: "stale" }, () => null)
                                        .message
                                  : `${state.by} approved it. ${state.byPause ? "It ended with a Pause" : "Something that it decides on changed"} before the call ran.`,
                                newer
                                  ? "Nothing ran. A new request took its place."
                                  : `Nothing ran.${run ? "" : " The caller can send the call again."}`,
                              ])
                            : status === "exists"
                              ? stamp("expired", "NOT NEEDED", ["This app exists already."])
                              : stamp("expired", "EXPIRED", [
                                  "The call waited too long. The caller can ask again.",
                                ])}
                {state.status === "approved" && state.byYou && <ViewOffer view={ask.decision.view} />}
                {state.status === "approved" && state.ran && <p className="decision-note">{state.ran}</p>}
                {state.status === "outdated" && state.why && <p className="decision-note">{state.why}</p>}
                {run && (
                  <p className="decision-note">
                    {status === "exists"
                      ? "This request came with another build. Start its run on GitHub again to deploy that one."
                      : status === "outdated" && run.state === "byHand"
                        ? "Start its run on GitHub again. It then makes a new request."
                        : runText(run)}
                  </p>
                )}
                {status === "denied" && ask.app?.ends && (
                  <EndApp memberId={ask.caller.id} name={ask.caller.name} />
                )}
              </>
            ),
            actions: (revocable || newer || openRun || nextButton) && (
              <>
                {openRun && (
                  <a className="btn" href={run.url} target="_blank" rel="noreferrer">
                    Open the run on GitHub
                  </a>
                )}
                {newer && (
                  <a className="btn primary" href={`/ask/${encodeURIComponent(newer)}`}>
                    Open the {state.status === "outdated" ? "new" : "newer"} request
                  </a>
                )}
                {revocable && (
                  <Button variant="danger" disabled={busy} onClick={props.onRevoke}>
                    {busy ? "Revoking…" : "Revoke now"}
                  </Button>
                )}
                {nextButton}
              </>
            ),
          };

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
          .{ask.lan && " A LAN app needs one that finished its join."}
          {ask.site && " A Site needs a Mac or Linux machine."} It shows here at once.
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
  const placeProblem = canApproveChoice(ask, choice)
    ? null
    : place === null
      ? "No machine can take this yet. See Details."
      : `You may not approve this on ${place.label}. Pick another machine in Details.`;
  const { openCaller, openTarget } = askLinks(ask, nav);
  const { decision } = ask;
  const share = shareParts(ask);
  const level = ask.share?.level ?? ask.level;
  const { ms } = DURATIONS[choice.duration];
  const lasts = ask.lasting ? (ms === null ? "forever" : { ms }) : decision.access;
  const access = accessText(lasts, ask.op);
  const whole = aboutAll(ask.op, ask.card === null ? ask.room?.id : null);
  const ends = exactEnd(lasts);
  /** The button says all of it. */
  const nothingToChoose = fixed || ask.oneUse === true;

  const screen = (parts: DecisionParts) => (
    <Decision
      key={seen.looks}
      arriving={props.arriving === true || seen.looks > 0}
      who={{ ...ask.caller, open: openCaller, ...(ask.app && { about: <AppOrigin app={ask.app} /> }) }}
      title={parts.title ?? <Title op={ask.op}>{sentenceOf(ask).text}</Title>}
      why={ask.intent}
      whyFrom={ask.app ? ask.caller.name : null}
      pills={
        <>
          {/* The lines name each machine and key. One of them, or its level alone, would say too little and too much. */}
          {!ask.lasting && !whole && (
            <Pill icon={ask.card ? "card" : "folder"} open={openTarget}>
              {targetName(ask)}
            </Pill>
          )}
          {parts.pills}
          {place && (
            <Pill icon="machine" tone={place.online ? "plain" : "warning"}>
              {place.label}
              {!place.online && " · offline"}
            </Pill>
          )}
          {!ask.lasting && !whole && (
            <Pill icon={level === "view" ? "eye" : "bolt"} tone={LEVEL_TONE[level]}>
              {ask.share ? `Can ${level}` : level}
            </Pill>
          )}
          {access && (
            <Pill icon="clock" tone="info">
              {access}
            </Pill>
          )}
          {undoable(decision) && (
            <Pill icon="undo" tone="green">
              Can be undone
            </Pill>
          )}
          {decision.undo === "call" && !whole && <Pill icon="undo">Undo by hand</Pill>}
        </>
      }
      lead={leadOf(decision)}
      musts={[...mustsOf(ask), ...(parts.musts ?? [])]}
      changes={parts.changes ?? changesOf(decision)}
      detailsLabel={parts.detailsLabel ?? "Details"}
      details={
        <>
          {parts.details}
          {!parts.details && machine}
          <AskSays ask={ask} />
          <AskDoes ask={ask} />
          <AccessEnds at={ends} />
          <AskWho ask={ask} now={now} />
          {grants && (grants.details.length > 0 || grants.remaining.length > 0) && (
            <ul className="ask-effects" aria-label="Access now">
              {[...grants.details, ...grants.remaining].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </>
      }
      cannotApprove={ask.cannotApprove}
      blocked={open && !ask.cannotApprove ? (placeProblem ?? parts.blocked ?? null) : null}
      notice={props.notice}
      counts={
        ask.cannotApprove || nothingToChoose ? null : (
          <Segmented
            label="Approval counts"
            options={ask.newVersions ? VERSION_OPTIONS : ask.lasting ? LASTING_OPTIONS : DURATION_OPTIONS}
            value={choice.duration}
            disabled={!open}
            onChange={(duration) => setChoice({ ...choice, duration })}
          />
        )
      }
      proof={
        ask.needsPasskey &&
        !ask.cannotApprove && (
          <Tag tone="violet">
            <Icon name="key" />
            Passkey
          </Tag>
        )
      }
      outcome={outcome}
      actions={[
        {
          label: "Deny",
          variant: "danger",
          disabled: !open,
          run: () => onAnswer({ askId: ask.id, answer: "deny" }),
        },
        {
          label: (
            <>
              {ask.needsPasskey && <Icon name="key" />}
              {parts.approve}
            </>
          ),
          variant: "primary",
          needsReading: true,
          disabled:
            !open || !grantable || placeProblem !== null || Boolean(parts.blocked) || !parts.onApprove,
          run: () => parts.onApprove?.(),
        },
      ]}
    >
      {grants?.revoked && !ask.newVersions && (
        <p className="decision-note">
          {grants.remaining.length
            ? "Some access remains from other Wires. See Details."
            : "No other access found for these recipients on the reviewed targets."}
        </p>
      )}
      {props.extra}
      {parts.children}
    </Decision>
  );

  const left = ask.expiresAt - now;
  return (
    <main className="ask">
      <header className="ask-head">
        {total > 1 && (
          <>
            <Button
              size="sm"
              icon
              aria-label="Previous request"
              disabled={position === 0}
              onClick={() => onGo(position - 1)}
            >
              ‹
            </Button>
            <span className="ask-count">
              {position + 1} of {total}
            </span>
            <Button
              size="sm"
              icon
              aria-label="Next request"
              disabled={position >= total - 1}
              onClick={() => onGo(position + 1)}
            >
              ›
            </Button>
          </>
        )}
        {status === "pending" && left < 10 * 60_000 && (
          <Tag tone="warning">{countdown(left)} left to decide</Tag>
        )}
        <a
          className="btn sm ask-map"
          href={
            typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demo") === "1"
              ? "/?demo=1"
              : "/"
          }
        >
          Open the map
        </a>
      </header>
      {ask.deploy !== null && deployOf
        ? deployOf({
            ask,
            deploy: ask.deploy,
            open,
            machine,
            place,
            screen,
            // Creating a card is one-shot: no strip, and a new Room needs `once`.
            onApprove: (part) => onAnswer(approveInput(ask, { ...choice, duration: "once" }, part)),
          })
        : screen({
            ...share,
            approve: clientGrant ? "Approve access" : `Approve · ${DURATIONS[choice.duration].label}`,
            onApprove: () => onAnswer(approveInput(ask, choice)),
            children: !fixed && !once && !ask.cannotApprove && status === "pending" && (
              <section className="ask-strips" aria-label="What the approval covers">
                {!ask.newVersions && !ask.lasting && (
                  <div className="ask-scope">
                    <Segmented
                      label="Target scope"
                      options={TARGET_OPTIONS}
                      value={choice.targetScope}
                      disabled={!open || ask.card === null}
                      onChange={(targetScope) => setChoice({ ...choice, targetScope })}
                    />
                    <Segmented
                      label="Operation scope"
                      options={OP_OPTIONS}
                      value={choice.opScope}
                      disabled={!open}
                      onChange={(opScope) => setChoice({ ...choice, opScope })}
                    />
                  </div>
                )}
                <p className="ask-preview" aria-live="polite" data-testid="wire-preview">
                  {wirePreview(ask, choice)}
                </p>
              </section>
            ),
          })}
    </main>
  );
}
