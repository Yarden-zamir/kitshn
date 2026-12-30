// The Actions and the Jobs of a card panel. An Action button runs `action.<name>` detached, with its params and, when
// the preview gates it with an Ask, the "Why?" step. An Action with a schedule, a notify policy, a folder or stores gets
// a row that says so, with the next and last scheduled run from `actions.schedules`. A Job row shows its state (`lost`
// too) and exit code, its output in the Session viewer, and Attach and Stop where the viewer may use them.
import type { Card, CardId, Graph, JobId, JobView, MemberId } from "@kitshn/core/client";
import { ASK_RECOVERY_LIMIT, formatDoDraft, type DoDraft } from "@kitshn/core/client";
import { useEffect, useId, useRef, useState } from "react";
import { OpTransportError, type PluginOpResult } from "../lib/op.ts";
import { BACKGROUND, resultNotice } from "../lib/plugin-op.ts";
import { grantOf, type StreamSource } from "../lib/stream.ts";
import { messageOf, useLoad, when, Blocked } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { SessionViewer } from "../viewers/SessionViewer.tsx";
import { ActionGate, AskWhyDialog } from "./ActionGate.tsx";
import { activityTone } from "./activity.ts";
import {
  actionFields,
  actionsOf,
  manualActions,
  notifyText,
  runsByItself,
  tellsText,
  outcomeText,
  paramsOf,
  type ActionSchedule,
  type ActionSchedulesSource,
  type CardAction,
  type ParamDrafts,
  type RunAction,
} from "./actions.ts";
import { jobIssue, type IssueMutesSource } from "../views/health.ts";
import { ProblemMark } from "../views/Problems.tsx";
import { OutcomeNote, StandingRow, standingCall, type Outcome } from "./Standing.tsx";
import { cardFace, cardTitle, memberName } from "./face.ts";
import { ALLOW, type Gate, type GateOptions } from "./impact.ts";
import {
  LOST_TEXT,
  saysLost,
  attachStream,
  canStop,
  exitText,
  hasOutput,
  isActiveJob,
  jobGate,
  jobTitle,
  jobWord,
  outputOp,
  spoolStream,
  type JobsSource,
} from "./jobs.ts";

export interface CardActionsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly run: RunAction;
  /** `actions.schedules`, read only when an Action that the viewer sees has a schedule. */
  readonly schedules: ActionSchedulesSource;
  /** The reads that wait for `LookInside`. */
  readonly shut?: ReadonlySet<string>;
  /** Mutes the pushes of the failing Actions of this card for the viewer (`action_failing`, as Health does). */
  readonly mutes: Pick<IssueMutesSource, "mute">;
  /** Changes when a job of the card moves, so the schedules load again (a scheduled run moved them). */
  readonly refreshKey: string;
  /** A run started this Job: show its output. */
  readonly onStarted: (jobId: JobId) => void;
}

/** The host of a URL, or the text itself when it is none. */
const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** An Action that needs a row of its own to say how it runs, not only a button. */
const hasDetails = (action: CardAction) =>
  action.http !== null || notifyText(action) !== null || action.cwd !== null || action.secrets.length > 0;

/**
 * One button for each Action of the card that the viewer may run, and a row for each that runs on a schedule, trigger,
 * notifies, calls a URL, or sets a folder or stores; none when the body has no Actions. A `hidden` Action gets no
 * button: it runs by name, and its schedule, health and Jobs still show.
 */
export function CardActions(props: CardActionsProps) {
  const { card, graph, viewer, now, gateOptions, run, schedules, refreshKey, onStarted } = props;
  const shut = props.shut?.has("actions.schedules") === true;
  const [open, setOpen] = useState<ActionSelection | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const all = actionsOf(card);
  const shown = manualActions(all, graph, viewer, card, now, gateOptions);
  const selected = open && selectedAction(open, card, viewer, shown);
  const hiddenAuto = all.filter((action) => action.hidden && runsByItself(action));
  const scheduled = all.some(runsByItself);
  const rows = useLoad(
    async (call) => (scheduled && !shut ? schedules(card.id, call) : null),
    `${card.id} ${card.capabilities.actions?.version} ${refreshKey} ${scheduled} ${shut}`,
  );
  if (!busy && !outcome && shown.length === 0 && hiddenAuto.length === 0)
    return open && <UnavailableAction onClose={() => setOpen(null)} />;

  const send = async (
    action: CardAction,
    params: Readonly<Record<string, string | number>>,
    passkey: boolean,
    intent: string | undefined,
  ) => {
    setBusy(action.name);
    setOutcome(null);
    try {
      const result = await run(card.id, action, params, { passkey, intent });
      setOutcome(runOutcome(action, result, onStarted));
    } catch (error) {
      setOutcome(runInterruption(error));
    }
    setBusy(null);
  };

  const button = ({ action, gate }: (typeof shown)[number]) => {
    const hasParams = Object.keys(action.params).length > 0;
    return (
      <ActionGate
        key={action.name}
        size="sm"
        gate={gate}
        // The params dialog holds the "Why?" field of an Action with params.
        askStep={!hasParams}
        disabled={busy !== null}
        onRun={(passkey, intent) =>
          hasParams
            ? setOpen(selectAction(card, viewer, action.name))
            : void send(action, {}, passkey, intent)
        }
      >
        {busy === action.name ? "Starting…" : action.title}
      </ActionGate>
    );
  };
  /** Ends that an Action runs by itself, or asks for it again with the same definition. */
  const standing: Standing = {
    busy: busy !== null,
    async end(action, request) {
      setBusy(action.name);
      setOutcome(
        await standingCall(
          "card.look_end",
          { cardId: card.id, request, action: action.name },
          {
            done: `${action.title} does not run by itself any more. A run that goes on now ends by itself.`,
            asked: "",
          },
        ),
      );
      setBusy(null);
      rows.reload();
    },
    async again(action) {
      setBusy(action.name);
      setOutcome(
        await standingCall(
          "actions.configure",
          { cardId: card.id, again: action.name },
          {
            done: `${action.title} runs by itself again.`,
            asked: `${action.title} waits for its request. Once everybody answered it, press the button here once more, and it runs by itself.`,
          },
        ),
      );
      setBusy(null);
      rows.reload();
    },
  };
  const plain = shown.filter(({ action }) => !hasDetails(action));
  const detailed = shown.filter(({ action }) => hasDetails(action));
  const views = rows.state.status === "ready" ? rows.state.data : null;
  const tells = views?.find((view) => view.tells)?.tells;
  const mute = async (until: "forever" | null) => {
    setBusy("mute");
    try {
      await props.mutes.mute("action_failing", card.id, until);
      rows.reload();
    } catch (error) {
      setOutcome({ text: error instanceof Error ? error.message : String(error), askId: null });
    }
    setBusy(null);
  };

  return (
    <section className="card-ops" aria-label="Actions">
      <div className="label">Actions</div>
      {plain.length > 0 && <div className="card-actions">{plain.map(button)}</div>}
      {(detailed.length > 0 || hiddenAuto.length > 0) && (
        <ul className="ops-list">
          {detailed.map((each) => (
            <li key={each.action.name} className="ops-item card-action-row" aria-label={each.action.title}>
              <ActionDetails
                cardId={card.id}
                action={each.action}
                graph={graph}
                view={views?.find((view) => view.actionName === each.action.name) ?? null}
                standing={standing}
              />
              {button(each)}
            </li>
          ))}
          {hiddenAuto.map((action) => (
            <li key={action.name} className="ops-item card-action-row" aria-label={action.title}>
              <ActionDetails
                cardId={card.id}
                action={action}
                graph={graph}
                view={views?.find((view) => view.actionName === action.name) ?? null}
                standing={standing}
              />
            </li>
          ))}
        </ul>
      )}
      {tells && (
        <p className="muted card-ops-hint">
          {tellsText(tells)}{" "}
          {(tells.you === "hears" || tells.you === "muted") && (
            <Button
              size="sm"
              disabled={busy !== null}
              onClick={() => void mute(tells.you === "muted" ? null : "forever")}
            >
              {tells.you === "muted" ? "Unmute" : "Mute for me"}
            </Button>
          )}
        </p>
      )}
      <Blocked load={rows} what="the next runs" />
      {scheduled && rows.state.status === "failed" && !rows.locked && !rows.asks && (
        <p className="muted card-ops-hint">Next runs are hidden: {rows.state.message}</p>
      )}
      {outcome !== null && <OutcomeNote outcome={outcome} />}
      {open &&
        (selected ? (
          <ParamsDialog
            card={card}
            viewer={viewer}
            graph={graph}
            {...selected}
            onClose={() => setOpen(null)}
            onRun={(params, intent) => {
              setOpen(null);
              void send(selected.action, params, selected.gate.kind === "passkey", intent);
            }}
          />
        ) : (
          <UnavailableAction onClose={() => setOpen(null)} />
        ))}
    </section>
  );
}

interface Standing {
  readonly busy: boolean;
  readonly end: (action: CardAction, request: string) => Promise<void>;
  readonly again: (action: CardAction) => Promise<void>;
}

/**
 * How an Action runs besides its button: its UTC cron with the next and last scheduled run, its health when it fails,
 * its notify policy, the method and host of an `http` call, its folder, and the names of its stores (never their
 * values). A healthy Action shows no health: only a failure is news.
 */
function ActionDetails({
  cardId,
  action,
  graph,
  view,
  standing,
}: {
  readonly cardId: CardId;
  readonly action: CardAction;
  readonly graph: Graph;
  readonly standing: Standing;
  /** The schedule row of the Action; null before it loads, or for an Action with no schedule. */
  readonly view: ActionSchedule | null;
}) {
  const notify = notifyText(action);
  const ranAt = view?.lastOutcome === "started" || view?.lastOutcome === "failed" ? view.lastRunAt : null;
  const stores = action.secrets.map((storeId) => cardTitle(graph, storeId));
  return (
    <div className="ops-item-main">
      {(action.schedule !== null || notify !== null) && (
        <span className="card-panel-row">
          {action.schedule !== null && (
            <span className="action-cron">
              <Tag tone="info">{`${action.schedule} UTC`}</Tag>
            </span>
          )}
          {notify !== null && <Tag tone={action.notify === "never" ? "warning" : "plain"}>{notify}</Tag>}
        </span>
      )}
      {view !== null && view.nextRunAt !== null && !view.approval?.ended && !view.stopped && (
        <span className="muted ops-meta">
          Next run {when(view.nextRunAt)}
          {view.lastOutcome !== null &&
            // A skipped tick keeps `lastRunAt` of the run before it, so only a run that happened shows its time.
            ` · last run ${ranAt === null ? "" : `${when(ranAt)} `}${outcomeText(view.lastOutcome)}`}
        </span>
      )}
      {view?.approval && (
        <StandingRow
          approval={view.approval}
          graph={graph}
          busy={standing.busy}
          onEnd={() => void standing.end(action, view.approval!.request)}
          onAgain={() => void standing.again(action)}
        />
      )}
      {view?.stopped && !view.approval && (
        <span className="card-panel-row action-standing">
          <Tag tone="coral">Stopped</Tag>
          <span className="ops-meta card-ops-wrap grow">
            It does not run by itself: whoever set it up lost a right for it, or has it only with a passkey.
            Start it again, and it runs as you.
          </span>
          <Button size="sm" disabled={standing.busy} onClick={() => void standing.again(action)}>
            Start again
          </Button>
        </span>
      )}
      {view !== null && !view.stopped && view.lastStatus === "failing" && (
        <span className="card-panel-row">
          <Tag tone="coral">{`Failing · ${view.consecutiveFailures} in a row`}</Tag>
          <ProblemMark cardId={cardId} />
          {view.lastError !== null && <span className="ops-meta card-ops-wrap">{view.lastError}</span>}
        </span>
      )}
      {action.http !== null && (
        <span className="ops-meta mono card-ops-wrap">
          {action.http.method} {hostOf(action.http.url)}
        </span>
      )}
      {action.cwd !== null && <span className="ops-meta mono card-ops-wrap">in {action.cwd}</span>}
      {stores.length > 0 && <span className="ops-meta card-ops-wrap">Stores: {stores.join(", ")}</span>}
    </div>
  );
}

function runOutcome(action: CardAction, result: PluginOpResult, onStarted?: (jobId: JobId) => void): Outcome {
  if (!result.ok)
    return {
      text:
        "askId" in result
          ? `${action.title} waits for an approval. ${
              "identityRequest" in result && result.identityRequest === true
                ? "It starts by itself after that, while this tab stays open."
                : "Once somebody approved it, start it again here."
            }` + (result.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "")
          : (resultNotice(result) ?? "kitshn refused the Action."),
      askId: "askId" in result ? result.askId : null,
    };
  if (!result.data) return UNCONFIRMED;
  const data = result.data as {
    readonly kind?: unknown;
    readonly jobId?: unknown;
    readonly exitCode?: unknown;
    readonly stdout?: unknown;
    readonly stderr?: unknown;
  };
  // An `http` Action ran in kitshn and ended in the call: its answer is the end, with a one-line reason.
  if (data.kind === "done" && typeof data.jobId === "string") {
    const passed = data.exitCode === 0;
    const line = passed ? data.stdout : data.stderr;
    const reason = typeof line === "string" && line.trim() !== "" ? ` ${line.trim()}` : "";
    return { text: `${action.title} ${passed ? "passed" : "failed"}.${reason}`, askId: null };
  }
  if (data.kind === "started" && typeof data.jobId === "string") {
    if (!onStarted) return { text: `Job ${data.jobId} started.`, askId: null };
    onStarted(data.jobId as JobId);
    return { text: `${action.title} started. Its output shows under Jobs.`, askId: null };
  }
  if (grantOf(data) !== null) return { text: `${action.title} started.`, askId: null };
  return UNCONFIRMED;
}

const UNCONFIRMED = {
  text: "Run unconfirmed. Check Activity and your requests before starting another run.",
  askId: null,
};

function runInterruption(error: unknown): Outcome {
  if (error instanceof OpTransportError && error.status === 401) return { text: error.message, askId: null };
  return UNCONFIRMED;
}

/** `view`: the view that asked for it (`access/view`). */
export function selectAction(
  card: Card,
  viewer: MemberId,
  name: string,
  imported?: DoDraft,
  view?: MemberId,
) {
  return { cardId: card.id, version: card.capabilities.actions?.version, viewer, name, imported, view };
}
export type ActionSelection = ReturnType<typeof selectAction>;

function selectedAction(
  selection: ActionSelection,
  card: Card,
  viewer: MemberId,
  shown: ReturnType<typeof manualActions>,
) {
  if (
    selection.viewer !== viewer ||
    selection.cardId !== card.id ||
    selection.version !== card.capabilities.actions?.version
  )
    return null;
  return shown.find(({ action }) => action.name === selection.name);
}

function UnavailableAction({ onClose }: { readonly onClose: () => void }) {
  return (
    <Dialog
      open
      heading="Action unavailable"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      The Action changed or is no longer available. Search again to see current choices.
    </Dialog>
  );
}

/** Open only the local form. Mounting a card panel here would also read Jobs, schedules and diagnostics. */
export function PaletteAction({
  selection,
  graph,
  viewer,
  now,
  gateOptions,
  run,
  onClose,
  onActivity,
}: Pick<CardActionsProps, "now" | "gateOptions" | "run"> & {
  readonly graph: Graph | null;
  readonly viewer: MemberId | undefined;
  readonly selection: ActionSelection;
  readonly onClose: () => void;
  readonly onActivity: () => void;
}) {
  const [submission, setSubmission] = useState<{ title: string; result: Outcome | "sending" } | null>(null);
  const card = graph?.cards.get(selection.cardId);
  if (!graph && submission)
    return (
      <Dialog open heading="Request sent" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        Map data is unavailable. Check the outcome when the map reconnects before submitting again.
      </Dialog>
    );
  if (!graph || viewer !== selection.viewer) return <UnavailableAction onClose={onClose} />;
  if (submission) {
    const { title, result } = submission;
    return (
      <Dialog
        open
        heading={title}
        onClose={onClose}
        footer={
          <>
            <Button onClick={onClose}>Close</Button>
            {card && (
              <Button variant="primary" onClick={onActivity}>
                Open Activity
              </Button>
            )}
          </>
        }
      >
        {result === "sending" ? <p role="status">Sending request…</p> : <OutcomeNote outcome={result} />}
      </Dialog>
    );
  }
  if (!card) return <UnavailableAction onClose={onClose} />;
  const selected = selectedAction(
    selection,
    card,
    viewer,
    manualActions(actionsOf(card), graph, viewer, card, now, gateOptions),
  );
  if (!selected) return <UnavailableAction onClose={onClose} />;
  const { action, gate } = selected;
  return (
    <ParamsDialog
      card={card}
      viewer={viewer}
      graph={graph}
      imported={selection.imported}
      action={action}
      gate={gate}
      onClose={onClose}
      onRun={async (params, intent) => {
        const setResult = (result: Outcome | "sending") => setSubmission({ title: action.title, result });
        setResult("sending");
        try {
          const reply = await run(card.id, action, params, {
            passkey: gate.kind === "passkey",
            intent,
          });
          setResult(runOutcome(action, reply));
        } catch (error) {
          setResult(runInterruption(error));
        }
      }}
    />
  );
}

interface ParamsDialogProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly imported?: DoDraft | undefined;
  readonly action: CardAction;
  readonly gate: Gate;
  readonly onClose: () => void;
  readonly onRun: (params: Readonly<Record<string, string | number>>, intent: string | undefined) => void;
}

/** The params of an Action, checked as the Worker checks them; the "Why?" step when the run makes an Ask. */
function ParamsDialog({ card, graph, viewer, imported, action, gate, onClose, onRun }: ParamsDialogProps) {
  const formId = useId();
  const sent = useRef(false);
  const inputs = actionFields(action);
  const [drafts, setDrafts] = useState<ParamDrafts>(() =>
    Object.fromEntries(inputs.map(({ name }) => [name, String(imported?.params[name] ?? "")])),
  );
  const [touched, setTouched] = useState<ReadonlySet<string> | "all">(new Set());
  const checked = paramsOf(inputs, drafts);
  const errors = !checked.ok ? checked.errors : null;
  const server = window.location.origin;
  const member = memberName(graph, viewer);
  const transfer = (hasIntent: boolean) => {
    if (hasIntent)
      return <p className="muted ask-why-hint">Your reason stays on this map. Send the request here.</p>;
    const result = formatDoDraft(
      {
        server,
        cardId: card.id,
        action: action.name,
        detach: true,
        params: checked.ok ? checked.params : {},
      },
      { cards: [card], rooms: [] },
    );
    if (!result.ok) return null;
    return (
      <div className="action-transfer">
        <CopyButton text={result.command} label="Copy CLI" idle="Copy CLI" />
        <span className="muted">The CLI uses its own signed-in Member.</span>
      </div>
    );
  };
  const fields = (
    <>
      <div className="action-target">
        <strong>{cardFace(card).title}</strong>
        <span className="mono muted">
          {card.id} · {action.name}
        </span>
        <span className="mono muted">{server}</span>
        <span>
          Member · <bdi>{member}</bdi>
          {member !== viewer && (
            <>
              {" "}
              <bdi className="mono">({viewer})</bdi>
            </>
          )}{" "}
          · Detached
        </span>
        {imported && <strong>Imported draft · You will submit a new request.</strong>}
      </div>
      {inputs.map(({ name, choices }) => {
        const change = (value: string) => setDrafts({ ...drafts, [name]: value });
        const value = drafts[name] ?? "";
        const error = touched === "all" || touched.has(name) ? errors?.[name] : undefined;
        if (choices.kind === "enum")
          return (
            <div key={name} className="field-wrap">
              <span className="label">{name} · choose one</span>
              <Segmented
                label={name}
                className="action-enum"
                options={choices.values.map((value) => ({ value, label: value }))}
                value={value}
                onChange={change}
              />
              {error && (
                <span className="field-error" role="alert">
                  {error}
                </span>
              )}
            </div>
          );
        if (choices.kind !== "int" && choices.kind !== "string")
          return (
            <p key={name} role="alert">
              {name} is unavailable.
            </p>
          );
        return (
          <Field
            key={name}
            label={
              choices.kind === "int"
                ? `${name} · ${choices.min} to ${choices.max}`
                : `${name} · up to ${choices.maxLength} characters`
            }
            inputMode={choices.kind === "int" ? "numeric" : undefined}
            className="mono"
            value={value}
            error={error ?? null}
            onChange={(event) => change(event.target.value)}
            onBlur={() => setTouched((seen) => (seen === "all" ? seen : new Set(seen).add(name)))}
          />
        );
      })}
    </>
  );
  const submit = (intent?: string) => {
    setTouched("all");
    if (!checked.ok || sent.current || gate.kind === "deny") return;
    sent.current = true;
    onRun(checked.params, intent);
  };
  if (gate.kind === "ask")
    return (
      <AskWhyDialog
        open
        gate={gate}
        action={action.title}
        ready={checked.ok}
        explicitSend={!!imported}
        transfer={transfer}
        onClose={onClose}
        onSend={(intent) => submit(intent)}
      >
        {fields}
      </AskWhyDialog>
    );
  return (
    <Dialog
      open
      onClose={onClose}
      heading={action.title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type={imported ? "button" : "submit"}
            form={formId}
            onClick={imported ? () => submit() : undefined}
          >
            Run{gate.kind === "passkey" ? " 🔑" : ""}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="ask-why"
        onSubmit={(event) => {
          event.preventDefault();
          if (!imported) submit();
        }}
      >
        {fields}
        {transfer(false)}
      </form>
    </Dialog>
  );
}

export interface CardJobsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly jobs: readonly JobView[];
  readonly source: JobsSource;
  /** The Job whose output shows, such as the one that an Action just started. */
  readonly open: JobId | null;
  readonly onOpen: (jobId: JobId | null) => void;
  /** The Job that a link opened, so its output scrolls into view. */
  readonly linked?: JobId | null;
  /** A stop changed the list. */
  readonly onChanged: () => void;
  /** The Jobs that the list shows; the rest show elsewhere (the Deployments of an app card). Default: every Job. */
  readonly shown?: (job: JobView) => boolean;
}

/** Deploys / Jobs: one row per Job, newest first, and the output of the open Job. */
export function CardJobs(props: CardJobsProps) {
  const { card, graph, viewer, now, gateOptions, jobs, open, onOpen, shown } = props;
  const openJob = open === null ? null : (jobs.find((job) => job.jobId === open) ?? null);
  const listed = shown === undefined ? jobs : jobs.filter(shown);
  // A Job that an Action just started is not in the list yet: its caller is the viewer, who needs no gate.
  const gate =
    openJob === null ? ALLOW : jobGate(graph, viewer, card, openJob, outputOp(openJob), now, gateOptions);
  const view = openJob === null || outputOp(openJob) === "jobs.attach" ? "live" : "spool";
  /** What the viewer opened. When a live Job ends, its spool follows by itself, so that read never prompts. */
  const [opened, setOpened] = useState({ open, view });
  if (opened.open !== open) setOpened({ open, view });
  return (
    <section className="card-ops" aria-label="Deploys / Jobs">
      <div className="label">Deploys / Jobs</div>
      {listed.length === 0 && open === null ? (
        <p className="muted">No job ran on this card yet.</p>
      ) : (
        <ul className="ops-list card-ops-jobs">
          {listed.map((job) => (
            <JobRow key={job.jobId} {...props} job={job} />
          ))}
        </ul>
      )}
      {open !== null && (
        <JobOutput
          key={`${open} ${view}`}
          {...props}
          jobId={open}
          job={openJob}
          gate={gate}
          interactive={opened.view === view}
          linked={props.linked === open}
          onClose={() => onOpen(null)}
          cardId={card.id}
        />
      )}
    </section>
  );
}

function JobRow({
  card,
  graph,
  viewer,
  now,
  gateOptions,
  source,
  job,
  open,
  onOpen,
  onChanged,
}: CardJobsProps & { readonly job: JobView }) {
  // `stopping`: kitshn took the stop. It shows only while the Job is still active in the list.
  const [outcome, setOutcome] = useState<Outcome | "stopping" | null>(null);
  const exit = exitText(job);
  const name = jobTitle(job);
  const shows = open === job.jobId;
  const stop = async (passkey: boolean, intent: string | undefined) => {
    try {
      const result = await source.stop(card.id, job.jobId, { passkey, intent });
      setOutcome(
        result.ok
          ? "stopping"
          : {
              text: resultNotice(result) ?? "kitshn refused the stop.",
              askId: "askId" in result ? result.askId : null,
            },
      );
      if (result.ok) onChanged();
    } catch (error) {
      setOutcome({ text: `Could not reach kitshn: ${messageOf(error)}`, askId: null });
    }
  };
  const live = isActiveJob(job);
  const shownOutcome: Outcome | null =
    outcome !== "stopping" ? outcome : live ? { text: "Stopping the Job.", askId: null } : null;
  const canOpen =
    hasOutput(job) &&
    (shows || jobGate(graph, viewer, card, job, outputOp(job), now, gateOptions).kind !== "deny");
  const stopGate = jobGate(graph, viewer, card, job, "jobs.stop", now, gateOptions);
  const canStopIt = canStop(job) && stopGate.kind !== "deny";
  return (
    <li
      className="ops-item ops-item-wide"
      aria-label={[jobTitle(job), jobWord(job), job.state].filter(Boolean).join(" ")}
    >
      <div className="ops-item-main">
        <span className="card-panel-row">
          <Tag tone={activityTone(job)}>{`${jobWord(job)} · ${job.state}`}</Tag>
          {exit !== null && <Tag tone={job.state === "succeeded" ? "green" : "coral"}>{exit}</Tag>}
          <ProblemMark issue={jobIssue(graph, { ...job, cardId: card.id }, job.endedAt ?? job.createdAt)} />
        </span>
        {name !== null && <span className="mono card-ops-wrap">{name}</span>}
        <span className="muted ops-meta">
          {when(job.createdAt)} · {memberName(graph, job.caller, job.callerName)}
        </span>
        {saysLost(job) && <span className="ops-meta card-ops-wrap">{LOST_TEXT}</span>}
      </div>
      {(canOpen || canStopIt) && (
        <div className="card-panel-row">
          {canOpen && (
            <Button size="sm" onClick={() => onOpen(shows ? null : job.jobId)}>
              {shows ? "Hide output" : outputOp(job) === "jobs.attach" ? "Attach" : "Output"}
            </Button>
          )}
          {canStopIt && (
            <ActionGate
              size="sm"
              variant="danger"
              gate={stopGate}
              onRun={(passkey, intent) => void stop(passkey, intent)}
            >
              Stop
            </ActionGate>
          )}
        </div>
      )}
      {shownOutcome !== null && <OutcomeNote outcome={shownOutcome} />}
    </li>
  );
}

export function JobOutput({
  source,
  cardId,
  jobId,
  job,
  gate,
  interactive = true,
  linked = false,
  onClose,
}: Pick<CardJobsProps, "source"> & {
  readonly cardId: CardId;
  readonly jobId: JobId;
  /** null: the list does not hold it yet (an Action just started it), so it attaches. */
  readonly job: JobView | null;
  /** The gate of `jobs.attach` or `jobs.output` for the viewer: a passkey or an Ask waits for the viewer to start it. */
  readonly gate: Gate;
  /** False: no click opened this output. */
  readonly interactive?: boolean;
  /** A link opened it, and the panel starts above it. */
  readonly linked?: boolean;
  readonly onClose: () => void;
}) {
  const name = (job && jobTitle(job)) ?? jobId;
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Only the panel: `scrollIntoView` would move the whole map under it.
    const panel = place.current?.closest(".panel-body");
    if (!panel) return;
    const [box, view] = [place.current!, panel].map((each) => each.getBoundingClientRect()) as [
      DOMRect,
      DOMRect,
    ];
    // Whoever opens it wants to read it. On a phone, only its head would show below the Jobs.
    if (linked || box.top < view.top || box.bottom > view.bottom) panel.scrollTop += box.top - view.top;
  }, [linked]);
  const [streams] = useState(() => {
    const streamOf = (opts: Parameters<JobsSource["attach"]>[3]): StreamSource =>
      job === null || outputOp(job) === "jobs.attach"
        ? attachStream(source, cardId, jobId, opts)
        : spoolStream(source, cardId, job, opts);
    return {
      plain: streamOf(interactive ? {} : BACKGROUND),
      passkey: streamOf({ passkey: true }),
      ask: (intent: string) => streamOf({ intent }),
    };
  });
  return (
    <div className="job-output" ref={place}>
      <div className="card-panel-row">
        <span className="label">Output</span>
        <span className="mono clip grow">{name}</span>
        <Button size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      <SessionViewer
        source={streams.plain}
        passkeySource={streams.passkey}
        askSource={streams.ask}
        gate={gate}
        label={`Output of ${name}`}
        startLabel="Open the output"
        againLabel={null}
      />
    </div>
  );
}
