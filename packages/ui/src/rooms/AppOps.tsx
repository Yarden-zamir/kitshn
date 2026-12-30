// The operations section of a card panel: its Cloudflare Problems (`diagnostics.read`), its Actions, the Deployments of
// an app card, its Deploys / Jobs (`jobs.list`), and for an app card the lifecycle action that stops the app but keeps the card (Remove or Tear down).
// The delete dialog of an app card warns that `card.delete` alone leaves the app where it runs.
import {
  leftOnMachine,
  type Card,
  type CardId,
  type ExecOpOutput,
  type Graph,
  type JobId,
  type JobView,
  type MemberId,
} from "@kitshn/core/client";
import { useState, useRef } from "react";
import type { PluginOpResult } from "../lib/op.ts";
import { pluginData, resultNotice } from "../lib/plugin-op.ts";
import { Locked, messageOf, useLoad, when, AskLine } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import type { ActionSchedulesSource, RunAction } from "./actions.ts";
import { appKindOf, problemsOf, type AppKind, type AppOpsSource, type CfObject } from "./app-ops.ts";
import type { IssueMutesSource } from "../views/health.ts";
import { CardActions, CardJobs } from "./CardJobs.tsx";
import { CardDeployments } from "./CardDeployments.tsx";
import { isDeployJob } from "./deployments.ts";
import { cardFace } from "./face.ts";
import type { GateOptions } from "./impact.ts";
import type { JobsSource } from "./jobs.ts";

/** What a result says to people, with the Ask link when the op waits on one. */
interface Outcome {
  readonly text: string;
  readonly askId: string | null;
}

const outcomeOf = (result: PluginOpResult, done: string): Outcome => ({
  text: resultNotice(result) ?? done,
  askId: !result.ok && "askId" in result ? result.askId : null,
});

function AskLink({ askId }: { readonly askId: string }) {
  return (
    <a href={`/ask/${encodeURIComponent(askId)}`} target="_blank" rel="noreferrer">
      Open the request ↗
    </a>
  );
}

const WHAT: Record<AppKind, { readonly action: string; readonly done: string }> = {
  compose: {
    action: "Remove app",
    done: "Removed the app. The card stays, so a new deploy brings it back.",
  },
  worker: {
    action: "Tear down Worker",
    done: "Tore down the Worker. The card stays, so a new deploy brings it back.",
  },
};
const KEPT_DATA =
  "Removed the app. Its volumes and its data stay on the machine. The card stays, so a new deploy brings it back.";

export interface CardOpsProps {
  readonly card: Card;
  readonly source: AppOpsSource;
  readonly jobs: JobsSource;
  /** The reads that the line of the card asks for (`LookInside`). They wait, and show nothing of their own. */
  readonly shut?: ReadonlySet<string>;
  readonly runAction: RunAction;
  /** `actions.schedules`: the next and last run of each scheduled Action. */
  readonly actionSchedules: ActionSchedulesSource;
  readonly mutes: Pick<IssueMutesSource, "mute">;
  /** The map and the viewer, for the gate of each Action, Attach and Stop. */
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  /** Changes when a job of the card moves, so the jobs load again. */
  readonly refreshKey: string;
  readonly onRemoved: (cardId: CardId) => void;
  /** The Job of the run that a link names. */
  readonly linked?: JobId | null;
}

/** Problems, Actions, Deploys / Jobs, and the lifecycle action of an app card. */
export function CardOps(props: CardOpsProps) {
  const { card, source, jobs: jobsSource, refreshKey, onRemoved, linked = null } = props;
  const shutProblems = props.shut?.has("diagnostics.read") === true;
  const shutJobs = props.shut?.has("jobs.list") === true;
  const problems = useLoad(
    async (call) => (shutProblems ? null : await source.diagnostics(card.id, call)),
    `${card.id} ${refreshKey} ${shutProblems}`,
  );
  const { state, reload } = problems;
  /** What one approval opened, while the second read still waits for another. */
  const got = useRef<ExecOpOutput<"jobs.list"> | null>(null);
  const jobs = useLoad(async (call) => {
    if (shutJobs) return null;
    const listed =
      got.current ?? (pluginData(await jobsSource.list(card.id, call)) as ExecOpOutput<"jobs.list">);
    got.current = null;
    if (linked === null || listed.jobs.some(({ jobId }) => jobId === linked)) return listed;
    // The list holds only the newest Jobs.
    if (call.interactive) got.current = listed;
    const old = pluginData(await jobsSource.get(card.id, linked, call)) as ExecOpOutput<"jobs.get">;
    got.current = null;
    return { ...listed, jobs: [...listed.jobs, old] };
  }, `${card.id} ${refreshKey} ${shutJobs}`);
  /** The Job whose output shows. */
  const [open, setOpen] = useState<JobId | null>(linked);
  const app = appKindOf(card);
  const locked = [problems, jobs].find((each) => each.locked);
  return (
    <>
      {locked && (
        <Locked what="the problems and Jobs of this card" onUnlock={locked.unlock} why={locked.why} />
      )}
      <AskLine load={problems} what="the problems of this card" />
      {state.status === "failed" && !state.locked && !problems.asks && (
        <p className="muted card-ops-hint">Problems are hidden: {state.message}</p>
      )}
      {state.status === "ready" && state.data && <Problems rows={problemsOf(state.data.cloudflare)} />}
      <CardActions
        {...props}
        run={props.runAction}
        schedules={props.actionSchedules}
        onStarted={(jobId) => {
          setOpen(jobId);
          jobs.reload();
        }}
      />
      <AskLine load={jobs} what="the Jobs of this card" />
      {jobs.state.status === "failed" && !jobs.locked && !jobs.asks && (
        <p className="muted card-ops-hint">Jobs are hidden: {jobs.state.message}</p>
      )}
      {jobs.state.status === "ready" && jobs.state.data && app !== null && (
        <CardDeployments
          {...props}
          jobs={jobs.state.data.jobs}
          source={source}
          onOpen={setOpen}
          onChanged={jobs.reload}
        />
      )}
      {jobs.state.status === "ready" && jobs.state.data && (
        <CardJobs
          {...props}
          jobs={jobs.state.data.jobs}
          source={jobsSource}
          open={open}
          onOpen={setOpen}
          onChanged={jobs.reload}
          // An app card lists its deploys, rollbacks and restarts under Deployments.
          {...(app === null ? {} : { shown: (job: JobView) => !isDeployJob(job) })}
        />
      )}
      {app !== null && (
        <AppLifecycle
          card={card}
          app={app}
          source={source}
          onDone={() => {
            onRemoved(card.id);
            reload();
          }}
        />
      )}
    </>
  );
}

function Problems({ rows }: { readonly rows: readonly CfObject[] }) {
  if (rows.length === 0) return null;
  return (
    <section className="card-ops" aria-label="Problems">
      <div className="label">Problems</div>
      <ul className="ops-list">
        {rows.map((row) => (
          <li key={`${row.kind} ${row.key}`} className="ops-item">
            <div className="ops-item-main">
              <span className="card-panel-row">
                <Tag tone={row.state === "error" ? "coral" : "warning"}>
                  {row.state === "error" ? "ERROR" : "RETRY"}
                </Tag>
                <span className="mono clip">
                  {row.kind} {row.key}
                </span>
              </span>
              {row.error !== null && <span className="ops-meta mono card-ops-wrap">{row.error}</span>}
              {row.attempts > 1 && <span className="muted ops-meta">{row.attempts} attempts</span>}
              {row.retryAt !== null && <span className="muted ops-meta">Retries at {when(row.retryAt)}</span>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface AppLifecycleProps {
  readonly card: Card;
  readonly app: AppKind;
  readonly source: AppOpsSource;
  readonly onDone: () => void;
}

function AppLifecycle({ card, app, source, onDone }: AppLifecycleProps) {
  const [confirm, setConfirm] = useState(false);
  const [volumes, setVolumes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const title = cardFace(card).title;
  const what = WHAT[app];

  const run = async () => {
    setConfirm(false);
    setBusy(true);
    const request =
      app === "compose" ? () => source.remove(card.id, volumes) : () => source.teardown(card.id);
    try {
      const result = await request();
      setOutcome(outcomeOf(result, app === "compose" && !volumes ? KEPT_DATA : what.done));
      if (result.ok) onDone();
    } catch (error) {
      setOutcome({ text: `Could not reach kitshn: ${messageOf(error)}`, askId: null });
    }
    setBusy(false);
    setVolumes(false);
  };

  return (
    <section className="card-ops" aria-label="App">
      <div className="label">App</div>
      <div className="card-panel-row">
        <Button size="sm" variant="danger" disabled={busy} onClick={() => setConfirm(true)}>
          {busy ? "Working…" : `${what.action}…`}
        </Button>
        <span className="muted card-ops-hint">Stops the app. The card stays on the map.</span>
      </div>
      {outcome !== null && (
        <p className="panel-note" role="status">
          <span>{outcome.text}</span>
          {outcome.askId !== null && <AskLink askId={outcome.askId} />}
        </p>
      )}
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        heading={app === "compose" ? `Remove ${title}?` : `Tear down ${title}?`}
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => void run()}>
              {app === "compose" ? (volumes ? "Remove app and data" : "Remove app") : "Tear down"}
            </Button>
          </>
        }
      >
        {app === "compose" ? (
          <div className="card-ops-confirm">
            <p>
              kitshn removes the containers of {title}, the images that it built and its kept versions from
              the machine. The card stays, so a new deploy brings the app back.
            </p>
            <p>
              Its volumes and its data in <code>apps/{card.id}</code>, in the data folder of kitshn, stay,
              unless you delete them here.
            </p>
            <Checkbox
              label="Also delete its volumes and data folder. This cannot be undone."
              checked={volumes}
              onChange={(event) => setVolumes(event.target.checked)}
            />
          </div>
        ) : (
          <p>
            kitshn deletes the Worker script of {title} and its KV namespaces on Cloudflare. The card stays,
            so a new deploy brings the Worker back.
          </p>
        )}
      </Dialog>
    </section>
  );
}

export interface AppDeleteDialogProps {
  readonly card: Card;
  /** Null: a later version of kitshn put something here that this one does not know. */
  readonly app: AppKind | null;
  /** The name of the machine that the app is on. */
  readonly machine: string;
  readonly onOpenCard: () => void;
  readonly onDelete: () => void;
  readonly onClose: () => void;
}

/**
 * The confirm of `card.delete` on an app card whose app may still run. Known limit: the Worker records no job for
 * `compose.remove` and keeps the `cf-app` body after a teardown, so only a removal from this tab skips this dialog.
 * Revisit when the card body says whether its app runs.
 */
export function AppDeleteDialog({ card, app, machine, onOpenCard, onDelete, onClose }: AppDeleteDialogProps) {
  const left = leftOnMachine(card);
  return (
    <Dialog
      open
      onClose={onClose}
      heading={`Delete ${cardFace(card).title}?`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {(left === null || left.driver === "compose") && <Button onClick={onOpenCard}>Open card</Button>}
          <Button variant="danger" onClick={onDelete}>
            Delete card anyway
          </Button>
        </>
      }
    >
      <div className="panel-note" role="alert">
        {left !== null ? (
          <>
            <p>
              Deleting the card removes nothing on <b>{machine}</b>. {left.stays} Its folder there is{" "}
              <code>{left.folder}</code>, in the data folder of kitshn.
            </p>
            <p>
              {left.driver === "compose" ? (
                <>
                  To remove the app too, use <b>Remove app</b> in the card first. It asks whether the data
                  goes as well.
                </>
              ) : (
                <>
                  To remove the app too, run this first:{" "}
                  <code>{`kitshn op ${left.remove} '{"cardId":"${card.id}"}'`}</code>.{" "}
                  {left.driver === "site"
                    ? "It deletes the data as well, and nothing brings that back."
                    : "Its data and its logs stay even then, until somebody deletes that folder."}
                </>
              )}
            </p>
            <p>After the deletion, Undo in History can bring the card back. Then you can still do that.</p>
          </>
        ) : (
          <p>
            {app === "worker"
              ? "Deleting the card does not stop the app: its Worker script keeps running on Cloudflare. Use Tear down Worker in the card first, unless you already did."
              : "kitshn does not know what runs here, so it cannot stop it."}
          </p>
        )}
      </div>
    </Dialog>
  );
}
