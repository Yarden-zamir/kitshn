import {
  canSayOnce,
  commandLines,
  visibleText,
  DATA_WORDS,
  endsIn,
  givesAccess,
  lastsAnHour,
  saidOnce,
  localTimeZone,
  lookMs,
  programName,
  requestEnd,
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
import { endsByCaller, TakeBack } from "./TakeBack.tsx";
import { ViewOffer } from "./ViewOffer.tsx";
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
  usualFacts,
  warningsOf,
  type Must,
} from "./consequences.ts";
import { Decision, Pill, TitleMust } from "./Decision.tsx";
import { countdown, runNeedsYou } from "./model.ts";
import "./request.css";

export interface RequestPromptProps {
  readonly request: RequestView;
  /** The authenticated host revalidates the review and handles challenges. */
  readonly onRespond: (response: RequestResponse) => Promise<void>;
  /** Missing: it stands in a list, so there is nowhere to go back to. */
  readonly onClose?: (() => void) | undefined;
  /** It stands in a panel that has a way out of its own. */
  readonly inPanel?: boolean | undefined;
  /** The person did not start it: close it if it is open, and sign out the login that did. */
  readonly onDisown?: (() => Promise<void>) | undefined;
  /** Only for whoever asked. */
  readonly onTakeBack?: (() => Promise<void>) | undefined;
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
  /** One more sentence after what happened. */
  readonly note?: string;
}

export const YOU_APPROVED = "You approved.";
const labels: Record<RequestAction, string> = {
  approve: "Approve once",
  deny: "Deny",
  verify: "Verify",
  attest: "Sign check",
};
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

/**
 * What this person asked for and did not get yet: it waits for others, or for them to send it again. Never one that
 * they answer themselves, nor one that kitshn starts.
 */
export const askedBy = (viewer: string, requests: readonly RequestView[], now: number) =>
  requests.filter(
    (item) =>
      item.caller === viewer &&
      item.expiresAt > now &&
      item.run === undefined &&
      (item.ran === undefined || item.ran === "waits") &&
      (item.state === "ready" ||
        (item.state === "pending" && !item.rows.some((row) => row.actions.length > 0 && !row.answered))),
  );

const listed = (names: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);

/** Whom a request of the reader waits for. After the approvals, what is left to do. */
export function waitsFor({ rows, state, login, originDevice }: RequestView) {
  const open = rows.flatMap((row) => (row.kind === "approval" && !row.answered ? [row.label] : []));
  if (state === "pending") return `Waiting for ${listed(open)}.`;
  return originDevice !== null && login?.current !== true
    ? `Everybody approved. Do the same again. You asked from ${originDevice}.`
    : "Everybody approved. Do the same again on the map.";
}

/** The same as text. A new app has no name on the map yet, so its sentence names it. */
export const titleOf = (request: RequestView) =>
  ((request.op === NEW_APP || canSayOnce(request)) && request.decision?.headline) ||
  `${requestWords(request)} ${namesOf(request).target}`;
const NEW_APP = "deploy.ensure_card";

/** What the request does, in a few words. */
export function RequestTitle({ request }: { readonly request: RequestView }) {
  if (request.op === NEW_APP || canSayOnce(request)) return <RequestText value={titleOf(request)} />;
  return (
    <>
      {requestWords(request)} <RequestText value={namesOf(request).target} />
      {request.op === "service.apply" && " with this command"}
    </>
  );
}

/** The command in the title, or its start, or the name of an `http` Action. The page shows all of a longer one below. */
function CommandTitle(props: {
  readonly command: NonNullable<RequestView["command"]>;
  /** The command, where the title shows all of it. */
  readonly whole: Must | undefined;
  readonly on: string;
}) {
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
  if (props.whole)
    return (
      <>
        Run{" "}
        <span className="mono command-whole">
          <TitleMust must={props.whole} />
        </span>{" "}
        on {on}
      </>
    );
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
  // Another version, and another look at it, starts from the top: nothing counts as read, and the buttons rest. The answer
  // of somebody else is no other version, so the focus and open Details stay.
  const changed = props.onLookAgain !== undefined;
  return (
    <Review
      key={JSON.stringify([changed, readOf(props.request)])}
      {...props}
      arriving={props.arriving === true || changed}
    />
  );
}

function Review(props: RequestPromptProps) {
  const { request, onRespond, onClose, onDisown, arriving, onLookAgain, next } = props;
  const now = useRequestClock();
  const [submission, setSubmission] = useState<"idle" | "busy" | "sent">("idle");
  const [disowning, disown] = useState(false);
  const locked = useRef(false);
  /** Everybody approved, and the reader is the one who has to send it again. */
  const left = props.onTakeBack !== undefined && request.state === "ready" && request.ran === undefined;
  const ended =
    (left && !request.run && !request.code ? waitsFor(request) : requestEnd(request, now)) ??
    (now < validThrough(request) ? null : "Verification expired. Refresh the request.");

  async function respond(response: RequestResponse) {
    if (locked.current || !(Date.now() < validThrough(request))) return;
    locked.current = true;
    setSubmission("busy");
    try {
      await onRespond(response);
      setSubmission("sent");
    } catch {
      // The host says why. The buttons are for another try.
      locked.current = false;
      setSubmission("idle");
    }
  }

  const bare = request.rows.find((row) => row.without === "shares");
  const all = decisionOf(request);
  // Nobody can choose any more once one approver said once.
  const written = bare ? { ...all, lines: all.lines.filter(({ kind }) => kind !== "choice") } : all;
  const local = (text: string) => endsIn(text, localTimeZone());
  const sent = {
    ...written,
    headline: written.headline === null ? null : local(written.headline),
    lines: written.lines.map((line) => ({ ...line, text: local(line.text) })),
  };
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
  const leftOut = saidOnce(request, ended !== null);
  /** A yes can last, or be for once. Once one approver said once, it is that for everybody. */
  const lasts = canSayOnce(request) && !bare;
  // kitshn leaves it out for a caller who may not see all of the request. It warns only those who decide.
  const access =
    props.onTakeBack && decision.access === null
      ? null
      : request.op === "deploy.preview_ensure" && lasts
        ? "Until the preview goes"
        : accessText(bare ? "none" : decision.access, request.op);
  const at = { target: namesOf(request).target, op: request.op };
  const command = request.command
    ? commandMusts(request.command, plain(namesOf(request).caller), now, {
        ...at,
        target: plain(at.target),
      })
    : [];
  const more = [...detailsOf(decision), ...(request.command ? usualFacts(request.command, at) : [])];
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
  const first = stands || request.command?.service || decision.view;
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
      ? `Waiting for ${listed(others)}.`
      : null;
  const outcome = ended ?? waits;
  const said =
    outcome !== null
      ? props.notice === "You denied it." && request.state === "denied"
        ? "You denied it, so nothing happened."
        : [waits !== null && props.notice, outcome].filter(Boolean).join(" ")
      : submission === "sent"
        ? (props.notice ?? "Checking what happens now…")
        : null;
  const text = said && [said, props.note].filter(Boolean).join(" ");
  const back = props.onTakeBack && !disowning && endsByCaller(request, now) && (
    <TakeBack approved={approvals.some((row) => row.answered)} act={props.onTakeBack} />
  );
  const leave = next ? (
    <Button variant="primary" onClick={next.go}>
      Next ({next.count})
    </Button>
  ) : onClose ? (
    <Button onClick={onClose}>Close</Button>
  ) : null;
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
      onClose={text || props.inPanel ? undefined : onClose}
      title={
        request.command && !request.command.query && !request.command.service ? (
          <CommandTitle
            command={request.command}
            whole={command.find((must) => must.inTitle)}
            on={namesOf(request).target}
          />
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
          {!whole && request.op !== NEW_APP && (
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
        ...(leftOut === null
          ? []
          : [
              {
                title: "Only once",
                icon: "lock" as const,
                tone: "plain" as const,
                lines: [plain(leftOut)],
              },
            ]),
        ...(hasRows(decision)
          ? [
              inputsOf(decision),
              ...command,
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
              // And what a view of kitshn does comes before who else can change that.
              ...(first ? [inputsOf(decision)] : []),
              differsOf(decision),
              ...warningsOf(decision),
              ...(request.command
                ? command
                : sent.headline === null
                  ? [exactly(request.op, plain(request.text), decision)]
                  : []),
              // The command above says these already.
              ...(request.command || first ? [] : [inputsOf(decision)]),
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
      outcome={
        text
          ? {
              key: text,
              content: (
                <>
                  <strong>{text}</strong>
                  {props.notice === YOU_APPROVED && <ViewOffer view={request.decision?.view} />}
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
                  {back}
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
      below={
        rows.some((row) => row.again && row.choices.includes("approve")) ? (
          <>
            <p>
              Everybody was signed out, so the yes from before does not count any more. Say it again to
              approve.
            </p>
            {props.below}
          </>
        ) : (
          props.below
        )
      }
      actions={rows.flatMap((row) => [
        ...row.choices.map((action) => ({
          label:
            action === "approve" &&
            (stands || lasts || (minutes === null && !bare && givesAccess(all.access)))
              ? "Approve"
              : action === "approve" && minutes !== null
                ? `Approve for ${time}`
                : labels[action],
          variant: action === "deny" ? ("danger" as const) : ("primary" as const),
          needsReading: action !== "deny",
          disabled: disowning,
          run: () => void respond({ requestId: request.id, rowId: row.id, nonce: row.nonce!, action }),
        })),
        ...(row.choices.includes("approve") && lasts
          ? [
              {
                label: labels.approve,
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
      {!text && back && <div className="request-line">{back}</div>}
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
