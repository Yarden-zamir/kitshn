import {
  canLeaveShares,
  commandLines,
  visibleText,
  DATA_WORDS,
  lastsAnHour,
  lookMs,
  programName,
  scriptLines,
  wantWords,
  wentAhead,
  type MemberId,
  type RequestAction,
  type RequestResponse,
  type RequestView,
} from "@kitshn/core/client";
import { AccessEnds, Title } from "./AskParts.tsx";
import { AppOrigin, EndApp } from "./AskingApp.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { plain, RequestText } from "./RequestText.tsx";
import { SignOut } from "./SignOut.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import {
  aboutAll,
  accessText,
  exactEnd,
  capital,
  commandMusts,
  careOf,
  changesOf,
  hasRows,
  isDeploy,
  leadOf,
  rowsOf,
  decisionOf,
  detailsOf,
  differsOf,
  exactly,
  inputsOf,
  undoable,
  warningsOf,
} from "./consequences.ts";
import { Decision, Pill } from "./Decision.tsx";
import { countdown, ends, runNeedsYou, runText } from "./model.ts";
import "./request.css";

export interface RequestPromptProps {
  readonly request: RequestView;
  /** The authenticated host revalidates the review and handles challenges. */
  readonly onRespond: (response: RequestResponse) => Promise<void>;
  readonly onClose: () => void;
  /** The person did not start it: close it if it is open, and sign out the login that did. */
  readonly onDisown?: (() => Promise<void>) | undefined;
  /** Whether the map, with its Jobs, is at the address of this page. */
  readonly onMap?: boolean;
  /** It follows another screen: its buttons rest first. */
  readonly arriving?: boolean;
  /** The request differs from the one that the person read. Set: it takes no answer until they look again. */
  readonly onLookAgain?: (() => void) | undefined;
  readonly next?: { readonly count: number; readonly go: () => void } | null;
  /** Another way to answer, below the buttons. */
  readonly below?: ReactNode;
  /** What the person just did. It leads the sentence that says what happens now. */
  readonly notice?: string;
}

const labels: Record<RequestAction, string> = {
  approve: "Approve once",
  deny: "Deny",
  verify: "Verify",
  attest: "Sign check",
};
const outcomes = {
  ready: "Everybody approved. It goes ahead as soon as the one who asked sends it again.",
  consumed: "Everybody approved, and it went ahead.",
  expired: "Nobody answered in time, so nothing happened.",
  stale: "Something changed or a newer request took its place, so nothing happened. It can be asked again.",
  cancelled: "It was taken back, so nothing happened.",
  denied: "Somebody denied it, so nothing happened.",
};
const codeText = (op: string, code: NonNullable<RequestView["code"]>): string => {
  const who = op === "device.invite" ? "device" : "computer";
  return {
    open: `Everybody approved. No ${who} has used the code yet.`,
    used: `Everybody approved, and a ${who} used the code.`,
    ended: `Everybody approved, but the code ended before a ${who} used it.`,
  }[code];
};
const NOT_THEIRS = "The person whose name it has did not send it";
const actions: Record<RequestView["rows"][number]["kind"], readonly RequestAction[]> = {
  approval: ["deny", "approve"],
  verification: ["verify"],
  "signed-check": ["attest"],
};

export function validThrough(request: RequestView) {
  return request.rows.reduce((end, row) => Math.min(end, row.validUntil ?? end), request.expiresAt);
}

/** What a person decides on. An answer of somebody else changes nothing about it. */
export const readOf = (request: RequestView) =>
  JSON.stringify({ ...request, rows: request.rows.filter((row) => row.actions.length > 0) });

export function useRequestClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, []);
  return now;
}

/** What the request does, before its target, which the caller can name. Details show the operation itself. */
export const requestWords = ({ op, target, text }: Pick<RequestView, "op" | "target" | "text">) =>
  op === "card.look" && text?.startsWith(DATA_WORDS)
    ? capital(DATA_WORDS)
    : op === "service.publish"
      ? "Start a new version of"
      : op === "service.apply"
        ? "Start"
        : capital(wantWords(op, { kind: target.startsWith("room:") ? "room" : "card", several: true }));

/** Its caller and target as people know them. An older installation sends only the ids. */
export const namesOf = ({ names, caller, target }: Pick<RequestView, "names" | "caller" | "target">) =>
  names ?? { caller, target };

/** What the request does, in a few words. */
export function RequestTitle({ request }: { readonly request: RequestView }) {
  return (
    <>
      {requestWords(request)} <RequestText value={namesOf(request).target} />
      {request.op === "service.apply" && " with this command"}
    </>
  );
}

/** The start of a command in the title, or the name of an `http` Action. The page shows all of it below. */
function CommandTitle(props: { readonly command: NonNullable<RequestView["command"]>; readonly on: string }) {
  const { argv, script, http, facts } = props.command;
  const on = <RequestText value={props.on} />;
  const action = http && facts.find(({ label }) => label === "Action")?.value;
  // A name takes the lines that it needs. Only a command is cut.
  if (action)
    return (
      <>
        Run <bdi>{visibleText(action)}</bdi> for {on}
      </>
    );
  if (script) {
    const lines = scriptLines(argv[script.at] ?? "").length;
    const [program = "", ...rest] = argv.slice(0, script.at);
    return (
      <>
        Run a script of {lines} {lines === 1 ? "line" : "lines"} with{" "}
        <bdi>{visibleText(programName([program, ...rest]))}</bdi> on {on}
      </>
    );
  }
  return (
    <span className="command-title">
      Run <span className="mono">{commandLines(argv)[0]}</span>
      <span> on {on}</span>
    </span>
  );
}

function since(at: number) {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { timeStyle: "short" });
  return date.toDateString() === new Date().toDateString()
    ? "today at " + time
    : "on " + date.toLocaleDateString(undefined, { dateStyle: "medium" }) + " at " + time;
}

/** The host displays its authenticated account and HTTPS origin outside this untrusted review. */
export function RequestPrompt(props: RequestPromptProps) {
  // Another version, and another look at it, starts from the top: nothing counts as read, and the buttons rest.
  const changed = props.onLookAgain !== undefined;
  return (
    <Review
      key={JSON.stringify([changed, props.request])}
      {...props}
      arriving={props.arriving === true || changed}
    />
  );
}

function Review(props: RequestPromptProps) {
  const { request, onRespond, onClose, onDisown, arriving, onLookAgain, next } = props;
  const now = useRequestClock();
  const [submission, setSubmission] = useState<"idle" | "busy" | "sent" | "failed">("idle");
  const [disowning, disown] = useState(false);
  const locked = useRef(false);
  const ended =
    request.state !== "pending"
      ? request.run
        ? runText(request.run)
        : request.ran
          ? [
              request.why && request.ran === "starts" ? "It could not start yet." : ends[request.ran],
              request.why ?? (request.ran === "refused" ? "The next call asks again." : undefined),
            ]
              .filter(Boolean)
              .join(" ")
          : request.takenBackBy
            ? `${request.takenBackBy} took it back, so nothing happened.`
            : request.disowned && request.state === "cancelled"
              ? `${NOT_THEIRS}, so nothing happened.`
              : request.endedByPause
                ? "It ended with a Pause, so nothing happened. It can be asked again."
                : request.code
                  ? codeText(request.op, request.code)
                  : outcomes[request.state]
      : now >= request.expiresAt
        ? outcomes.expired
        : !(now < validThrough(request))
          ? "Verification expired. Refresh the request."
          : null;

  async function respond(response: RequestResponse) {
    if (locked.current || !(Date.now() < validThrough(request))) return;
    locked.current = true;
    setSubmission("busy");
    try {
      await onRespond(response);
      setSubmission("sent");
    } catch {
      locked.current = false;
      setSubmission("failed");
    }
  }

  const sent = decisionOf(request);
  const decision = {
    ...sent,
    lines: sent.lines.map((line) => ({
      ...line,
      text: plain(line.text),
      ...(line.row === undefined ? {} : { row: plain(line.row) }),
    })),
    ...(sent.things
      ? {
          things: sent.things.map((thing) => ({
            ...thing,
            name: plain(thing.name),
            short: plain(thing.short),
            ...(thing.news === undefined ? {} : { news: plain(thing.news) }),
          })),
        }
      : {}),
  };
  const bare = request.rows.find((row) => row.without === "shares");
  const access = accessText(bare ? "none" : decision.access, request.op);
  const more = detailsOf(decision);
  const whole = aboutAll(request.op, request.target.replace(/^room:/, ""));
  const rows = request.rows.map((row) => ({
    ...row,
    expired: row.validUntil !== null && row.validUntil <= now,
    choices:
      !ended && !row.answered && row.nonce
        ? actions[row.kind].filter((action) => row.actions.includes(action))
        : [],
  }));
  const minutes = lastsAnHour(request.op) ? lookMs(request.op) / 60_000 : null;
  /** It runs by itself from now on, so one approval is for all of its runs. */
  const stands = hasRows(decision)
    ? decision.things!.some(({ group }) => group === "runs")
    : differsOf(decision).lines.length > 0;
  const time = minutes === 60 ? "an hour" : `${minutes} minutes`;
  const approvals = rows.filter((row) => row.kind === "approval");
  const verifies = rows.some((row) => row.choices.includes("verify"));
  const open = request.state === "pending" || request.state === "ready";
  const ahead = request.state === "consumed" && wentAhead(request.ran);
  /** Another login of this person started it. */
  const foreign = onDisown !== undefined && request.login?.current === false;
  /** The person can close it or sign that login out, as long as one of them is left to do. */
  const disownable = foreign && (open || request.login.ended !== true);
  /** Nothing is left for this person, and others still have to answer. */
  const others = rows.flatMap((row) => (row.kind === "approval" && !row.answered ? [row.label] : []));
  const waits =
    !ended && others.length > 0 && rows.every((row) => row.choices.length === 0)
      ? `Waiting for ${new Intl.ListFormat("en", { type: "conjunction" }).format(others)}.`
      : null;
  const outcome =
    ended && request.disowned && !ended.includes(NOT_THEIRS) ? `${ended} ${NOT_THEIRS}.` : (ended ?? waits);
  const text =
    outcome !== null
      ? props.notice === "You denied it." && request.state === "denied"
        ? "You denied it, so nothing happened."
        : [waits !== null && props.notice, outcome].filter(Boolean).join(" ")
      : submission === "sent"
        ? (props.notice ?? "Checking what happens now…")
        : null;
  const leave = next ? (
    <Button variant="primary" onClick={next.go}>
      Next ({next.count})
    </Button>
  ) : (
    <Button onClick={onClose}>Close</Button>
  );
  return (
    <Decision
      arriving={arriving === true}
      who={{
        id: request.caller,
        name: <RequestText value={namesOf(request).caller} />,
        ...(request.originDevice && {
          from: (
            <>
              asks from <RequestText value={request.originDevice} />
              {request.login && <>, signed in {since(request.login.since)}</>}
            </>
          ),
        }),
        ...(request.app && { about: <AppOrigin app={request.app} /> }),
      }}
      onClose={text ? undefined : onClose}
      title={
        request.command && !request.command.query && !request.command.service ? (
          <CommandTitle command={request.command} on={namesOf(request).target} />
        ) : sent.headline === null ? (
          <RequestTitle request={request} />
        ) : (
          <Title op={request.op}>
            <RequestText value={sent.headline} />
          </Title>
        )
      }
      lead={leadOf(decision)}
      why={request.intent === undefined ? null : plain(request.intent)}
      whyFrom={request.app ? plain(namesOf(request).caller) : null}
      pills={
        <>
          {!whole && (
            <Pill icon="card">
              <RequestText value={namesOf(request).target} />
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
          {!ended && request.expiresAt - now < 10 * 60_000 && (
            <Pill icon="clock" tone="warning">
              {countdown(request.expiresAt - now)} left to decide
            </Pill>
          )}
        </>
      }
      musts={[
        // The rest of the page still says what the recipe asked for.
        ...(bare
          ? [
              {
                title: "Without the shares",
                icon: "lock" as const,
                tone: "plain" as const,
                lines: [
                  ended
                    ? `${plain(bare.label)} left out the shares. ${request.state === "consumed" ? "The app came without them, so what this page says about them did not happen." : ""}`.trim()
                    : `${plain(bare.label)} leaves out the shares, so the app comes without them, whatever this page says about them.`,
                ],
              },
            ]
          : []),
        ...(hasRows(decision)
          ? [
              inputsOf(decision),
              ...(request.command ? commandMusts(request.command, plain(namesOf(request).caller)) : []),
              ...rowsOf(
                decision,
                request.op,
                // The command above is the one of its only row. A service has another one than its rows.
                request.op === "subscriptions.create" && Boolean(request.command),
              ),
              ...careOf(decision),
            ]
          : [
              // What a service can reach decides more than its command. What runs comes before how its runs can differ.
              ...(request.command?.service || stands ? [inputsOf(decision)] : []),
              differsOf(decision),
              ...warningsOf(decision),
              ...(request.command
                ? commandMusts(request.command, plain(namesOf(request).caller))
                : sent.headline === null
                  ? [exactly(request.op, plain(request.text), decision)]
                  : []),
              // The command above says these already.
              ...(request.command || stands ? [] : [inputsOf(decision)]),
            ]),
      ]}
      changes={changesOf({ ...decision, headline: sent.headline === null ? null : plain(sent.headline) })}
      counts={
        (stands || minutes !== null) && approvals.some((row) => row.choices.length > 0) ? (
          <Tag>
            {stands
              ? isDeploy(request.op)
                ? "for this deploy and what runs by itself"
                : "until it ends"
              : minutes === 60
                ? "1 hour"
                : `${minutes} min`}
          </Tag>
        ) : null
      }
      progress={{
        done: approvals.filter((row) => row.answered && !row.expired).length,
        total: approvals.length,
      }}
      notice={
        submission === "failed" && (
          <div role="alert">Response unconfirmed. Check the details before trying again.</div>
        )
      }
      outcome={
        text
          ? {
              key: text,
              content: (
                <>
                  <strong>{text}</strong>
                  {request.state === "denied" && request.app?.ends && (
                    <EndApp memberId={request.caller as MemberId} name={plain(namesOf(request).caller)} />
                  )}
                </>
              ),
              actions: (
                <>
                  {request.run && runNeedsYou(request.run) && (
                    <a className="btn" href={request.run.url} target="_blank" rel="noreferrer">
                      Open the run
                    </a>
                  )}
                  {props.onMap &&
                    request.ran &&
                    request.ran !== "starts" &&
                    request.ran !== "waits" &&
                    !request.why &&
                    !request.target.startsWith("room:") && (
                      <a
                        className="btn"
                        href={"/#activity/" + encodeURIComponent(request.target.replace(/^card:/, ""))}
                      >
                        Open Jobs
                      </a>
                    )}
                  {leave}
                </>
              ),
            }
          : onLookAgain
            ? {
                key: "changed",
                content: <strong>This request changed. Look at it again before you decide.</strong>,
                actions: (
                  <Button variant="primary" onClick={onLookAgain}>
                    Look again
                  </Button>
                ),
              }
            : submission === "busy"
              ? { key: "busy", content: "Checking your response…" }
              : null
      }
      below={props.below}
      actions={rows.flatMap((row) => [
        ...row.choices.map((action) => ({
          label:
            action === "approve" && stands
              ? "Approve"
              : action === "approve" && minutes !== null
                ? `Approve for ${time}`
                : labels[action],
          variant: action === "deny" ? ("danger" as const) : ("primary" as const),
          needsReading: action !== "deny",
          disabled: disowning,
          run: () => void respond({ requestId: request.id, rowId: row.id, nonce: row.nonce!, action }),
        })),
        ...(row.choices.includes("approve") && canLeaveShares(request) && !bare
          ? [
              {
                label: "Make it, without the shares",
                needsReading: true,
                disabled: disowning,
                run: () =>
                  void respond({
                    requestId: request.id,
                    rowId: row.id,
                    nonce: row.nonce!,
                    action: "approve",
                    without: "shares",
                  }),
              },
            ]
          : []),
      ])}
      details={
        <>
          {/* The page cuts a long one. */}
          {request.intent && (
            <section className="ask-part" aria-label="Reason">
              <span className="label">Reason</span>
              <p className="request-reason">
                <RequestText value={request.intent} />
              </p>
            </section>
          )}
          {more.length > 0 && (
            <ul className="decision-changes" aria-label="More about it">
              {more.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <AccessEnds at={exactEnd(decision.access)} />
          <section className="ask-part" aria-label="Requirements">
            <div className="request-line">
              <span className="label">Requirements</span>
              {!ended && <span className="mono">Expires in {countdown(request.expiresAt - now)}</span>}
            </div>
            {rows.map((row) => (
              <div key={row.id} className="request-line">
                <RequestText value={row.label} />
                <Tag tone={row.expired ? "stone" : row.answered ? "green" : "plain"}>
                  {row.expired
                    ? "Expired"
                    : row.answered
                      ? "Met"
                      : ended
                        ? "Unmet"
                        : row.choices.length
                          ? "Your turn"
                          : "Waiting"}
                </Tag>
                {row.answered && !row.expired && row.validUntil !== null && !ended && (
                  <small>Valid for {countdown(row.validUntil - now)}</small>
                )}
              </div>
            ))}
          </section>
          <section className="ask-part" aria-label="Command">
            <div className="request-line">
              <span className="label">Caller’s command</span>
              <span className="mono">
                <RequestText value={request.op} />
              </span>
            </div>
            <div className="ask-cmd mono">
              <RequestText value={request.text} />
            </div>
          </section>
          <div className="request-line">
            <span className="label">Installation</span>
            <strong className="mono">
              <RequestText value={request.installation} />
            </strong>
          </div>
        </>
      }
    >
      {(verifies || foreign) && !disowning && (
        <p className="decision-note request-line">
          {!verifies ? (
            "Another login of yours started this request" +
            (ahead ? ", and it went ahead." : ".") +
            (request.login?.ended && !open
              ? " That login is signed out."
              : ahead
                ? " Signing that login out does not take it back."
                : "")
          ) : request.login?.minutes ? (
            <span>
              For {request.login.minutes} minutes after this,{" "}
              <strong>
                <RequestText value={request.originDevice ?? "that login"} />
              </strong>
              , signed in {since(request.login.since)}, needs no other verification. Only verify a request
              that you started.
            </span>
          ) : (
            "Only verify a request that you started."
          )}
          {disownable && (
            <Button size="sm" onClick={() => disown(true)}>
              This wasn’t me
            </Button>
          )}
        </p>
      )}
      {disowning && disownable && (
        <SignOut
          label="This wasn’t me"
          question={
            <>
              {open ? "Close this request and sign out" : "Sign out"}{" "}
              <RequestText value={request.originDevice ?? "that login"} />?
            </>
          }
          ahead={ahead}
          running={request.ran === "runs" || request.ran === "starts"}
          ports={request.login?.ports ?? []}
          apps={request.login?.apps}
          sites={request.login?.sites === true}
          onMap={props.onMap === true}
          shared={request.login?.shared === true}
          act={onDisown}
          onKeep={() => disown(false)}
        />
      )}
    </Decision>
  );
}
