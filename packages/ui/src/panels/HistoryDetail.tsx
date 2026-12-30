// The detail of one History entry: a change with its access diff, changed fields and Undo; a job with its facts, its
// output in the Session viewer and Stop; an Ask with its trusted call text apart from the caller's note.
import { buildsText, type CardId, type Graph, type JobId, type MemberId } from "@kitshn/core/client";
import { placeLabel } from "../rooms/face.ts";
import type {
  ChangeDetail,
  HistoryAskItem,
  HistoryChangeItem,
  HistoryItem,
  HistoryJobItem,
} from "@kitshn/core/history";
import { useEffect, useState, type ReactNode } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { ActionGate } from "../rooms/ActionGate.tsx";
import { JobOutput } from "../rooms/CardJobs.tsx";
import { CardChip, ChangeSummary, MemberChip, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import {
  LOST_TEXT,
  saysLost,
  canStop,
  exitText,
  hasOutput,
  isActiveJob,
  jobGate,
  jobMachine,
  jobWord,
  outputOp,
  type JobsSource,
} from "../rooms/jobs.ts";
import { MatrixDiff } from "../rooms/MatrixDiff.tsx";
import {
  changeDiff,
  duration,
  fieldChanges,
  fullTime,
  jobDuration,
  requestHref,
  statusTag,
} from "./history.ts";
import { messageOf } from "./load.tsx";
import { RequestText } from "../ask/RequestText.tsx";
import { restorePointOf, type PanelsSource } from "./source.ts";

export interface HistoryDetailProps {
  readonly item: HistoryItem;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly source: PanelsSource;
  readonly jobs: JobsSource;
  /** Reads one change, from the panel's cache when it read it before. */
  readonly loadChange: (changeId: string) => Promise<ChangeDetail>;
  /** Opens the output of a job at once (the row's `Live` or `Output`). */
  readonly startOutput?: boolean;
  /** Opens a change on the confirm step of its Undo (the row's `Undo`), with what the Undo gives back. */
  readonly confirmUndo?: boolean;
  readonly onUndo: (item: HistoryChangeItem) => void;
  /** Selects the entry of another change, such as the one that this change undoes. */
  readonly onSelectChange: (changeId: string) => void;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly nav?: EntityNav | undefined;
}

export function HistoryDetail(props: HistoryDetailProps) {
  const { item } = props;
  const tag = statusTag(item);
  return (
    <div className="history-detail" aria-label="Entry detail">
      <div className="history-detail-head">
        <span className="history-detail-kind">{KIND_LABEL[item.kind]}</span>
        {tag !== null && <Tag tone={tag.tone}>{tag.text}</Tag>}
        <span className="grow" />
        <span className="muted mono history-detail-time">{fullTime(item.at)}</span>
      </div>
      {item.kind === "change" && <ChangeView {...props} item={item} />}
      {item.kind === "job" && <JobView {...props} item={item} />}
      {item.kind === "ask" && <AskView {...props} item={item} />}
    </div>
  );
}

const KIND_LABEL: Record<HistoryItem["kind"], string> = { change: "Change", job: "Job", ask: "Request" };

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function MemberRef({
  graph,
  id,
  name,
  nav,
}: {
  graph: Graph;
  id: string;
  name: string;
  nav?: EntityNav | undefined;
}) {
  const member = graph.members.get(id as MemberId);
  return member ? <MemberChip member={member} nav={nav} /> : <span className="mono">{name}</span>;
}

function CardRef({ graph, id, nav }: { graph: Graph; id: string | null; nav?: EntityNav | undefined }) {
  if (id === null) return <span className="muted">none</span>;
  const card = graph.cards.get(id as CardId);
  return card ? <CardChip card={card} nav={nav} /> : <span className="mono">{id}</span>;
}

// ── Change ──────────────────────────────────────────────────────────────────

type DetailLoad =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly detail: ChangeDetail }
  | { readonly status: "failed"; readonly message: string };

function ChangeView(props: HistoryDetailProps & { item: HistoryChangeItem }) {
  const { item, graph, loadChange, onUndo, onSelectChange, nav } = props;
  const [load, setLoad] = useState<DetailLoad>({ status: "loading" });
  const [confirming, setConfirming] = useState(props.confirmUndo === true);
  const [attempt, setAttempt] = useState(0);
  // Undo and a later change both change `undoneBy`, so the detail reads again when it does.
  useEffect(() => {
    let current = true;
    setLoad({ status: "loading" });
    loadChange(item.changeId).then(
      (detail) => current && setLoad({ status: "ready", detail }),
      (error: unknown) => current && setLoad({ status: "failed", message: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [item.changeId, item.undoneBy, attempt, loadChange]);

  return (
    <div className="history-detail-body">
      <p className="history-detail-title">
        <ChangeSummary summary={item.summary} graph={graph} nav={nav} />
      </p>
      <dl className="runtime-facts">
        <Fact label="By">
          <MemberRef graph={graph} id={item.actorId} name={item.actorName} nav={nav} />
        </Fact>
        <Fact label="Change">
          <span className="mono">#{item.changeId}</span>
        </Fact>
      </dl>
      {item.linkedAsk !== null && (
        <section className="history-section" aria-label="Approved request">
          <span className="label">Approved request · {item.linkedAsk.duration}</span>
          <pre className="history-code mono">{item.linkedAsk.text}</pre>
          <Review item={item.linkedAsk} />
          <span className="muted">
            Asked by{" "}
            <MemberRef
              graph={graph}
              id={item.linkedAsk.callerId}
              name={item.linkedAsk.callerName}
              nav={nav}
            />
          </span>
          {item.linkedAsk.intent !== null && (
            <div className="history-intent">
              <span className="label">Caller wrote:</span>
              <p>
                <RequestText value={item.linkedAsk.intent} />
              </p>
            </div>
          )}
        </section>
      )}
      {load.status === "loading" && <p className="label">Loading the change…</p>}
      {load.status === "failed" && (
        <div className="panel-note" role="alert">
          <p>Could not load the change: {load.message}</p>
          <Button size="sm" onClick={() => setAttempt(attempt + 1)}>
            Retry
          </Button>
        </div>
      )}
      {load.status === "ready" && (
        <ChangeBody
          detail={load.detail}
          graph={graph}
          nav={nav}
          now={props.now}
          direction={confirming ? "undo" : "do"}
        />
      )}
      <div className="history-links">
        {item.undoes !== null && (
          <Button size="sm" onClick={() => onSelectChange(item.undoes ?? "")}>
            Undoes #{item.undoes}
          </Button>
        )}
        {item.undoneBy !== null && (
          <Button size="sm" onClick={() => onSelectChange(item.undoneBy ?? "")}>
            Undone by #{item.undoneBy}
          </Button>
        )}
      </div>
      {load.status === "ready" && load.detail.undoable ? (
        confirming ? (
          <div className="history-confirm" role="group" aria-label="Confirm Undo">
            <p>Undo puts every row above back as it was before this change.</p>
            <div className="history-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setConfirming(false);
                  onUndo(item);
                }}
              >
                Confirm Undo
              </Button>
              <Button size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="history-actions">
            <Button variant="primary" size="sm" onClick={() => setConfirming(true)}>
              Undo this change
            </Button>
          </div>
        )
      ) : (
        load.status === "ready" && (
          <p className="panel-note" role="note">
            Undo is off: {load.detail.undoBlockedReason}
          </p>
        )
      )}
    </div>
  );
}

function ChangeBody({
  detail,
  graph,
  nav,
  direction,
  now,
}: {
  detail: ChangeDetail;
  now: number;
  graph: Graph;
  nav?: EntityNav | undefined;
  direction: "do" | "undo";
}) {
  // An Undo happens now, so its diff reads the Wires as they are now: a timed Wire that ended counts as gone.
  const at = direction === "undo" ? now : detail.at;
  const access = changeDiff(graph, detail, direction, at);
  const rows = fieldChanges(detail, graph).filter((row) => row.fields.length > 0);
  return (
    <>
      {access !== null && (
        <section className="history-section" aria-label="Access diff">
          <span className="label">
            {direction === "undo"
              ? "Who gains and loses access if you undo it"
              : "Who gained and lost access"}
          </span>
          <MatrixDiff graph={access.after} diff={access.diff} now={at} />
          {!detail.isLatestForRows && (
            <p className="muted history-note">
              Access diff evaluated against surrounding Room Wires as of now.
            </p>
          )}
        </section>
      )}
      {rows.length > 0 && (
        <section className="history-section" aria-label="Changed fields">
          <span className="label">Changed fields</span>
          {rows.map((row) => (
            <div key={`${row.id} ${row.label}`} className="field-diff">
              <div className="field-diff-title">
                {row.label} <CopyButton text={row.id} label={`Copy row ID ${row.id}`} />
              </div>
              {row.fields.map((field) => (
                <div key={field.field} className="field-diff-row">
                  <span className="field-diff-key mono">{field.field}</span>
                  <span className="field-diff-vals mono">
                    {field.before !== null && <del className="diff-del">{field.before}</del>}
                    {field.after !== null && <ins className="diff-add">{field.after}</ins>}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </section>
      )}
      {access === null && rows.length === 0 && (
        <p className="muted">
          This change left no row different. <RoomOrCard graph={graph} detail={detail} nav={nav} />
        </p>
      )}
    </>
  );
}

function RoomOrCard({
  graph,
  detail,
  nav,
}: {
  graph: Graph;
  detail: ChangeDetail;
  nav?: EntityNav | undefined;
}) {
  const entry = detail.entries[0];
  if (entry?.table === "cards") return <CardRef graph={graph} id={entry.id} nav={nav} />;
  const room = entry?.table === "rooms" ? graph.rooms.get(entry.id as never) : undefined;
  return room ? <RoomChip room={room} nav={nav} /> : null;
}

// ── Job ─────────────────────────────────────────────────────────────────────

function JobView(props: HistoryDetailProps & { item: HistoryJobItem }) {
  const { item, graph, viewer, now, gateOptions, jobs, source, onOpenCard, nav } = props;
  const { job } = item;
  const card = job.cardId === null ? undefined : graph.cards.get(job.cardId);
  const [note, setNote] = useState<string | null>(null);
  const exit = exitText(job);
  const machine = jobMachine(job);
  const ran = jobDuration(item, now);
  const point = restorePointOf({ ...job, id: job.jobId });
  // A process that ran keeps its program here; its error is in the output.
  const summaryLabel =
    hasOutput(job) && (job.state !== "failed" || exit !== null)
      ? "Command"
      : job.state === "failed"
        ? "Error"
        : "Summary";
  const outputGate =
    card === undefined ? null : jobGate(graph, viewer, card, job, outputOp(job), now, gateOptions);
  const stopGate =
    card === undefined ? null : jobGate(graph, viewer, card, job, "jobs.stop", now, gateOptions);
  const [open, setOpen] = useState<JobId | null>(props.startOutput === true ? job.jobId : null);

  const stop = async (passkey: boolean, intent: string | undefined) => {
    if (card === undefined) return;
    try {
      const result = await jobs.stop(card.id, job.jobId, { passkey, intent });
      setNote(result.ok ? "Stopping the Job." : (resultNotice(result) ?? "kitshn refused the stop."));
    } catch (error) {
      setNote(`Could not reach kitshn: ${messageOf(error)}`);
    }
  };
  const retryBackup = async () => {
    if (job.cardId === null) return;
    try {
      await source.backups.backup(job.cardId);
      setNote("A new backup started.");
    } catch (error) {
      setNote(messageOf(error));
    }
  };

  return (
    <div className="history-detail-body">
      <dl className="runtime-facts">
        <Fact label="Kind">
          <span className="mono">{jobWord(job)}</span>
        </Fact>
        {job.builds && <Fact label="Builds">{buildsText(job.builds)}</Fact>}
        <Fact label="State">{job.state}</Fact>
        {exit !== null && <Fact label="Exit">{exit}</Fact>}
        {ran !== null && <Fact label="Duration">{duration(ran)}</Fact>}
        <Fact label="Target">
          <CardRef graph={graph} id={job.cardId} nav={nav} />
        </Fact>
        {machine !== null && machine !== job.cardId && (
          <Fact label="Machine">
            {graph.cards.has(machine) ? (
              <CardRef graph={graph} id={machine} nav={nav} />
            ) : (
              placeLabel(graph, machine)
            )}
          </Fact>
        )}
        <Fact label="Caller">
          <MemberRef graph={graph} id={job.caller} name={job.callerName} nav={nav} />
        </Fact>
        <Fact label="Started">{fullTime(job.createdAt)}</Fact>
        {job.endedAt !== null && <Fact label="Ended">{fullTime(job.endedAt)}</Fact>}
      </dl>
      {job.summary !== null && (
        <section className="history-section" aria-label={summaryLabel}>
          <div className="history-section-head">
            <span className="label">{summaryLabel}</span>
            <CopyButton text={job.summary} label="Copy the summary" />
          </div>
          <pre className={`history-code mono${summaryLabel === "Error" ? " err" : ""}`}>{job.summary}</pre>
        </section>
      )}
      {saysLost(job) && <p className="panel-note">{LOST_TEXT}</p>}
      {point !== null && (
        <section className="history-section" aria-label="Backup report">
          <span className="label">Restore point</span>
          <pre className="history-code mono">{`run ${point.runId}\n${point.paths.join("\n")}`}</pre>
        </section>
      )}
      {card !== undefined && hasOutput(job) && outputGate !== null && outputGate.kind !== "deny" && (
        <>
          {open === null ? (
            <div className="history-actions">
              <Button
                size="sm"
                variant={isActiveJob(job) ? "primary" : "default"}
                onClick={() => setOpen(job.jobId)}
              >
                {isActiveJob(job) ? "Live output" : "Output"}
              </Button>
            </div>
          ) : (
            <JobOutput
              key={`${job.jobId} ${outputOp(job)}`}
              source={jobs}
              cardId={card.id}
              jobId={job.jobId}
              job={job}
              gate={outputGate}
              onClose={() => setOpen(null)}
            />
          )}
        </>
      )}
      <div className="history-actions">
        {card !== undefined && stopGate !== null && canStop(job) && stopGate.kind !== "deny" && (
          <ActionGate
            size="sm"
            variant="danger"
            gate={stopGate}
            onRun={(passkey, intent) => void stop(passkey, intent)}
          >
            Stop
          </ActionGate>
        )}
        {job.kind === "backup" && job.state === "failed" && card !== undefined && (
          <Button size="sm" onClick={() => void retryBackup()}>
            Retry backup
          </Button>
        )}
        {card !== undefined && (
          <Button size="sm" onClick={() => onOpenCard(card.id)}>
            Open card
          </Button>
        )}
      </div>
      {note !== null && (
        <p className="panel-note" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

// ── Ask ─────────────────────────────────────────────────────────────────────

function Review({ item }: { item: Pick<HistoryAskItem, "effects" | "grants" | "job"> }) {
  const grants = item.grants;
  const lines = [
    ...(item.effects ?? []),
    ...(item.job ? [item.job] : []),
    ...(grants?.revoked ? ["Approval grants withdrawn"] : []),
    ...(grants?.details ?? []),
    ...(grants?.changed.length ? ["Edited separately · " + grants.changed.length] : []),
    ...(grants?.remaining ?? []),
  ];
  return lines.length ? (
    <ul aria-label="Approval effects">
      {lines.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ul>
  ) : null;
}
function AskView({ item, graph, nav }: HistoryDetailProps & { item: HistoryAskItem }) {
  const room = item.roomId === null ? undefined : graph.rooms.get(item.roomId as never);
  return (
    <div className="history-detail-body">
      <section className="history-section" aria-label="Call">
        <span className="label">
          Call · <span className="mono">{item.op}</span>
        </span>
        <pre className="history-code mono">
          <RequestText value={item.text} />
        </pre>
        <Review item={item} />
      </section>
      {item.intent !== null && (
        <div className="history-intent">
          <span className="label">Caller's note</span>
          <p>
            <RequestText value={item.intent} />
          </p>
        </div>
      )}
      <dl className="runtime-facts">
        <Fact label="Target">
          {item.cardId !== null ? (
            <CardRef graph={graph} id={item.cardId} nav={nav} />
          ) : room ? (
            <RoomChip room={room} nav={nav} />
          ) : (
            <span className="muted">none</span>
          )}
        </Fact>
        <Fact label="Caller">
          <MemberRef graph={graph} id={item.actorId} name={item.actorName} nav={nav} />
        </Fact>
        {item.from !== undefined && (
          <Fact label="From">
            <RequestText value={item.from} />, {item.another ? "another" : "a"} login of yours
          </Fact>
        )}
        {item.several ? (
          <>
            <Fact label="Approvers">{item.approverName || "none"}</Fact>
            {item.answeredByName !== null && <Fact label="Approved by">{item.answeredByName}</Fact>}
            {item.takenBackBy !== undefined && <Fact label="Taken back by">{item.takenBackBy}</Fact>}
            {item.disowned && <Fact label="Sent by">Not by the person whose name it has</Fact>}
          </>
        ) : (
          <>
            <Fact label="Approver">
              <MemberRef graph={graph} id={item.approverId} name={item.approverName} nav={nav} />
            </Fact>
            <Fact label="Asked for">{item.requestedDuration}</Fact>
          </>
        )}
        {item.chosenDuration !== null && <Fact label="Granted">{item.chosenDuration}</Fact>}
        {item.answeredBy !== null && !item.several && (
          <Fact label="Answered by">
            <MemberRef
              graph={graph}
              id={item.answeredBy}
              name={item.answeredByName ?? item.answeredBy}
              nav={nav}
            />
          </Fact>
        )}
        {item.changed && (
          <Fact label="Ended">
            {item.endedByPause
              ? "With a Pause"
              : "Something that it decides on changed, so nobody could approve it any more"}
          </Fact>
        )}
        <Fact label="Created">{fullTime(item.at)}</Fact>
        <Fact label={item.state === "pending" ? "Expires" : "Expiry"}>{fullTime(item.expiresAt)}</Fact>
      </dl>
      {item.readable && (item.several || item.state === "pending" || item.grants?.active.length) ? (
        <div className="history-actions">
          <a className="btn sm primary" href={requestHref(item)} target="_blank" rel="noreferrer">
            {item.several ? "Open request ↗" : "Open Approval ↗"}
          </a>
        </div>
      ) : null}
    </div>
  );
}
