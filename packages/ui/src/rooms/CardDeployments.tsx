// The Deployments section of an app card panel (#384): one row per deploy, rollback and restart Job, newest first, with
// its release, commit and standing on the machine. The active row of a Compose app restarts it; a release that the
// machine keeps rolls back in one click, after a confirm (or the "Why?" step of an Ask).
import { ASK_RECOVERY_LIMIT } from "@kitshn/core/client";
import type { Card, Graph, JobId, JobView, MemberId } from "@kitshn/core/client";
import { useState } from "react";
import type { PluginOpResult } from "../lib/op.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { messageOf, when } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { ActionGate, AskWhyDialog } from "./ActionGate.tsx";
import { activityTone } from "./activity.ts";
import { appKindOf, type AppOpsSource, type GateCall, type RedeployOutput } from "./app-ops.ts";
import {
  configDriftOf,
  deployStateOf,
  deploymentRows,
  driftText,
  releaseDetail,
  shortCommit,
  type ReleaseStanding,
} from "./deployments.ts";
import { cardFace, memberName } from "./face.ts";
import { cardOpGate, type Gate, type GateOptions } from "./impact.ts";
import { usePlacementWarning } from "./placement.ts";
import { hasOutput } from "./jobs.ts";
import "./deployments.css";

interface Outcome {
  readonly text: string;
  readonly askId: string | null;
}

export interface CardDeploymentsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly jobs: readonly JobView[];
  readonly source: AppOpsSource;
  /** Shows the output of a Job, as the Jobs list does. */
  readonly onOpen: (jobId: JobId) => void;
  /** A restart or a rollback started: the Jobs load again. */
  readonly onChanged: () => void;
}

const STANDING_TAG: Partial<
  Record<ReleaseStanding, { readonly tone: "green" | "stone"; readonly text: string }>
> = {
  active: { tone: "green", text: "Active" },
  pruned: { tone: "stone", text: "Pruned" },
};

/** The Worker may want a passkey that the preview did not see (a partial map): retry once through it (K-1723). */
async function withPasskeyRetry(
  call: (opts: GateCall) => Promise<PluginOpResult>,
  opts: GateCall,
): Promise<PluginOpResult> {
  const result = await call(opts);
  if (opts.passkey !== true && !result.ok && "error" in result && result.error.code === "passkey")
    return call({ ...opts, passkey: true });
  return result;
}

/** Deployments: the release history of an app card. Nothing for a card with no deploy, rollback or restart Job. */
export function CardDeployments(props: CardDeploymentsProps) {
  const { card, graph, viewer, now, gateOptions, jobs, source, onOpen, onChanged } = props;
  const state = deployStateOf(card);
  const warning = usePlacementWarning(card);
  const rows = deploymentRows(jobs, warning ? null : state);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  /** The release that the viewer picked to roll back to, before the confirm. */
  const [picked, setPicked] = useState<{ readonly tag: string; readonly passkey: boolean } | null>(null);
  if (rows.length === 0) return null;
  const compose = appKindOf(card) === "compose";
  const restartGate = cardOpGate(graph, viewer, card, "control", "compose.restart", now, gateOptions);
  const rollbackGate = cardOpGate(graph, viewer, card, "control", "compose.rollback", now, gateOptions);
  const title = cardFace(card).title;

  const send = async (request: (opts: GateCall) => Promise<PluginOpResult>, opts: GateCall, done: string) => {
    setBusy(true);
    setOutcome(null);
    try {
      const result = await withPasskeyRetry(request, opts);
      setOutcome({
        text: result.ok ? done : (resultNotice(result) ?? "kitshn refused it."),
        askId: !result.ok && "askId" in result ? result.askId : null,
      });
      if (result.ok) onChanged();
    } catch (error) {
      setOutcome({ text: `Could not reach kitshn: ${messageOf(error)}`, askId: null });
    }
    setBusy(false);
  };
  const restart = (opts: GateCall) =>
    void send((each) => source.restart(card.id, each), opts, `Restarted ${title}. No rebuild, same release.`);
  const rollback = (tag: string, opts: GateCall) => {
    setPicked(null);
    void send(
      (each) => source.rollback(card.id, tag, each),
      opts,
      `${title} runs release ${tag} again${state?.strategy === "blue-green" ? " (it switched after its health check)" : ""}.`,
    );
  };

  return (
    <section className="card-ops" aria-label="Deployments">
      <div className="label">Deployments</div>
      {warning && <Tag tone="warning">{warning}</Tag>}
      <ul className="ops-list deploy-list">
        {rows.map(({ job, standing }) => (
          <DeploymentRow
            key={job.jobId}
            job={job}
            callerName={memberName(graph, job.caller, job.callerName)}
            standing={standing}
            busy={busy}
            restartGate={compose && standing === "active" ? restartGate : null}
            rollbackGate={compose && standing === "retained" ? rollbackGate : null}
            onOpen={onOpen}
            onRestart={(passkey, intent) => restart({ passkey, intent })}
            onRollback={(passkey, intent) => {
              const tag = job.deploy?.releaseTag;
              if (tag === undefined) return;
              // The "Why?" step of an Ask is its confirm; a plain or passkey run confirms in a dialog first.
              if (intent !== undefined) rollback(tag, { passkey, intent });
              else setPicked({ tag, passkey });
            }}
          />
        ))}
      </ul>
      {outcome !== null && (
        <p className="panel-note" role="status">
          <span>{outcome.text}</span>
          {outcome.askId !== null && (
            <a href={`/ask/${encodeURIComponent(outcome.askId)}`} target="_blank" rel="noreferrer">
              Open the Ask ↗
            </a>
          )}
        </p>
      )}
      <Dialog
        open={!warning && picked !== null}
        onClose={() => setPicked(null)}
        heading={`Roll ${title} back?`}
        footer={
          <>
            <Button onClick={() => setPicked(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => picked !== null && rollback(picked.tag, { passkey: picked.passkey })}
            >
              Roll back{picked?.passkey === true ? " 🔑" : ""}
            </Button>
          </>
        }
      >
        <p>
          kitshn starts release <code>{picked?.tag}</code> again on its machine with the current store values,
          with no rebuild. {rollbackText(state?.strategy)}
        </p>
      </Dialog>
    </section>
  );
}

const rollbackText = (strategy: string | undefined) =>
  strategy === "blue-green"
    ? "Traffic switches only after the release passes its health check; until then the running release serves."
    : "The app restarts in place, so it is down for a moment.";

interface DeploymentRowProps {
  readonly callerName: string;
  readonly job: JobView;
  readonly standing: ReleaseStanding;
  readonly busy: boolean;
  /** The gate of Restart on the active row of a Compose app; null shows no button. */
  readonly restartGate: Gate | null;
  /** The gate of Rollback on a kept release; null shows no button. */
  readonly rollbackGate: Gate | null;
  readonly onOpen: (jobId: JobId) => void;
  readonly onRestart: (passkey: boolean, intent?: string) => void;
  readonly onRollback: (passkey: boolean, intent?: string) => void;
}

function DeploymentRow({
  callerName,
  job,
  standing,
  busy,
  restartGate,
  rollbackGate,
  onOpen,
  onRestart,
  onRollback,
}: DeploymentRowProps) {
  const [why, setWhy] = useState(false);
  const meta = job.deploy ?? null;
  const tag = STANDING_TAG[standing];
  return (
    <li className="ops-item ops-item-wide deploy-row" aria-label={`${job.kind} ${job.state}`}>
      <div className="ops-item-main">
        <span className="card-panel-row">
          <Tag tone={activityTone(job)}>{`${job.kind} · ${job.state}`}</Tag>
          {tag !== undefined && <Tag tone={tag.tone}>{tag.text}</Tag>}
          {meta !== null && (
            <Tooltip content={releaseDetail(job)}>
              <span className="mono deploy-release" tabIndex={0}>
                {meta.commit === null ? meta.releaseTag : shortCommit(meta.commit)}
              </span>
            </Tooltip>
          )}
        </span>
        <span className="muted ops-meta">
          {when(job.createdAt)} · {callerName}
          {meta !== null && ` · ${meta.strategy}`}
        </span>
        {job.summary !== null && job.state === "failed" && (
          <span className="ops-meta mono card-ops-wrap">{job.summary}</span>
        )}
      </div>
      <div className="card-panel-row">
        {hasOutput(job) && (
          <Button size="sm" onClick={() => onOpen(job.jobId)}>
            Output
          </Button>
        )}
        {restartGate !== null && (
          <ActionGate size="sm" gate={restartGate} disabled={busy} onRun={onRestart}>
            Restart
          </ActionGate>
        )}
        {rollbackGate !== null && (
          <>
            <ActionGate
              size="sm"
              gate={rollbackGate}
              askStep={false}
              disabled={busy}
              onRun={(passkey) => (rollbackGate.kind === "ask" ? setWhy(true) : onRollback(passkey))}
            >
              Rollback
            </ActionGate>
            {rollbackGate.kind === "ask" && (
              <AskWhyDialog
                open={why}
                gate={rollbackGate}
                action={`Roll back to ${meta?.releaseTag ?? "this release"}`}
                onClose={() => setWhy(false)}
                onSend={(intent) => {
                  setWhy(false);
                  onRollback(false, intent);
                }}
              >
                <p className="muted">{rollbackText(meta?.strategy)}</p>
              </AskWhyDialog>
            )}
          </>
        )}
      </div>
    </li>
  );
}

export interface DriftBannerProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly source: AppOpsSource;
}

type Redeployed =
  | { readonly kind: "done"; readonly text: string; readonly url: string | null }
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "refused"; readonly text: string; readonly askId: string | null };

/**
 * "Out of date": a store value that the app reads changed after its deploy. Redeploy runs `deploy.redeploy`, which
 * restarts the release on the machine, runs the GitHub workflow, or answers the command to run.
 */
export function DriftBanner({ card, graph, viewer, now, gateOptions, source }: DriftBannerProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Redeployed | null>(null);
  const drift = configDriftOf(card);
  if (drift === null) return null;
  const title = cardFace(card).title;
  const gate = cardOpGate(graph, viewer, card, "control", "deploy.redeploy", now, gateOptions);
  const redeploy = async (opts: GateCall) => {
    setBusy(true);
    try {
      const answer = await withPasskeyRetry((each) => source.redeploy(card.id, each), opts);
      setResult(redeployed(title, answer));
    } catch (error) {
      setResult({ kind: "refused", text: `Could not reach kitshn: ${messageOf(error)}`, askId: null });
    }
    setBusy(false);
  };
  return (
    <div className="app-drift" role="status">
      <Tag tone="warning">Out of date</Tag>
      <span className="app-drift-text">{driftText(drift)}</span>
      <ActionGate
        size="sm"
        variant="primary"
        gate={gate}
        disabled={busy}
        onRun={(passkey, intent) => void redeploy({ passkey, intent })}
      >
        {busy ? "Redeploying…" : "Redeploy"}
      </ActionGate>
      {result?.kind === "done" && (
        <span className="app-drift-command">
          <span>{result.text}</span>
          {result.url !== null && (
            <a href={result.url} target="_blank" rel="noreferrer">
              Open the run ↗
            </a>
          )}
        </span>
      )}
      {result?.kind === "command" && (
        <span className="app-drift-command">
          <span>kitshn cannot redeploy {title} by itself. Run in its repo:</span>
          <code className="mono">{result.command}</code>
          <CopyButton text={result.command} label={`Copy ${result.command}`} />
        </span>
      )}
      {result?.kind === "refused" && (
        <span className="app-drift-command">
          <span>{result.text}</span>
          {result.askId !== null && (
            <a href={`/ask/${encodeURIComponent(result.askId)}`} target="_blank" rel="noreferrer">
              Open the Ask ↗
            </a>
          )}
        </span>
      )}
    </div>
  );
}

function redeployed(title: string, answer: PluginOpResult): Redeployed {
  if (!answer.ok)
    return {
      kind: "refused",
      text:
        "askId" in answer
          ? "The redeploy waits for an approval." +
            (answer.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "")
          : (resultNotice(answer) ?? "kitshn refused it."),
      askId: "askId" in answer ? answer.askId : null,
    };
  const data = answer.data as RedeployOutput | null;
  switch (data?.mode) {
    case "machine":
      return {
        kind: "done",
        text: `${title} runs release ${data.releaseTag} again with the current store values.`,
        url: null,
      };
    case "github-dispatch":
      return { kind: "done", text: `Started kitshn.yml of ${data.repo} on ${data.branch}.`, url: data.url };
    case "cli-required":
      return { kind: "command", command: data.command };
    default:
      return { kind: "refused", text: "kitshn sent an answer that the map cannot read.", askId: null };
  }
}
