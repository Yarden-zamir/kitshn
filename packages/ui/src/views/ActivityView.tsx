// The Activity view: what happened, as one sentence per row. The whole row opens the details: what to do next, who can,
// and the History detail with the diff and Undo of a change, the output and Stop of a Job, or the exact text of an Ask.
import {
  cardTarget,
  type CardHealth,
  type CardId,
  type Graph,
  type MemberId,
  type OpResult,
} from "@kitshn/core/client";
import { FAILED_JOB_STATES, type HistoryItem } from "@kitshn/core/history";
import { useEffect, useState, type ReactNode } from "react";
import type { KernelState } from "../lib/state.ts";
import { HistoryDetail } from "../panels/HistoryDetail.tsx";
import { groupByDay } from "../panels/history.ts";
import type { PanelsSource } from "../panels/source.ts";
import { LOOK_BACK, NOTHING_NEW, useHistoryFeed } from "../panels/useHistoryFeed.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import { hasOutput, jobGate, type JobsSource, summarySaysWhy } from "../rooms/jobs.ts";
import {
  ACTIVITY_LANES,
  LANE_LABEL,
  adviceOf,
  foldEqual,
  laneQuery,
  readErrorLine,
  sentenceOf,
  type ActivityLane,
  type Part,
} from "./activity.ts";
import { AskAction } from "./AskAction.tsx";
import { LiveNow } from "./LiveNow.tsx";
import { Responsible } from "./Responsible.tsx";
import { responsibilityFor } from "./responsibility.ts";
import { Row } from "./Row.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

interface ActivityViewProps {
  readonly recovery?: ReactNode;
  readonly source: PanelsSource;
  readonly jobs: JobsSource;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly admin: boolean;
  readonly gateOptions: GateOptions;
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  readonly siteReleases: KernelState["siteReleases"];
  /** The card that the view shows the entries of; null for every card. */
  readonly cardId: CardId | null;
  readonly onCard: (cardId: CardId | null) => void;
  /** Counts live events that may add entries. */
  readonly liveTick: number;
  readonly undo: (changeId: string) => Promise<OpResult<"change.undo">>;
  readonly nav: EntityNav;
}

/** The entry whose details are open. `undo`: on the confirm step of its Undo. */
interface Opened {
  readonly key: string;
  readonly undo: boolean;
}

/** Each error line is a read of a machine, so only the newest failed commands get one. */
const ERROR_LINES = 5;

export function ActivityView(props: ActivityViewProps) {
  const { source, graph, cardId, onCard, liveTick, undo, nav, now } = props;
  const [lane, setLane] = useState<ActivityLane>("all");
  const [opened, setOpened] = useState<Opened | null>(null);
  const {
    feed,
    current,
    stale: newer,
    notice,
    setNotice,
    reload,
    loadMore,
    loadChange,
    undoOne,
  } = useHistoryFeed(source, laneQuery(lane, cardId), undo, liveTick);
  const stale = feed.status === "ready" && !current;
  const page = feed.status === "ready" && current ? feed.page : null;
  const items = page?.items ?? [];
  const scoped = cardId === null ? undefined : graph.cards.get(cardId);
  const counts = page?.counts ?? null;
  const more = feed.status === "ready" && feed.more === "loading";
  const withErrorLine = new Set(
    items
      .filter((item) => readsError(props, item))
      .slice(0, ERROR_LINES)
      .map((item) => item.key),
  );
  const row = { ...props, opened, onOpen: setOpened, withErrorLine, loadChange, undoOne };

  const toolbar = (
    <>
      <Segmented
        label="Show"
        options={ACTIVITY_LANES.filter((each) => page?.includeChanges !== false || each !== "map").map(
          (each) => ({
            value: each,
            label:
              each === "recovery" && counts !== null && counts.failed > 0 ? (
                <>
                  {LANE_LABEL[each]}{" "}
                  <span className="view-count">{counts.failed + (counts.moreFailed ? "+" : "")}</span>
                </>
              ) : (
                LANE_LABEL[each]
              ),
          }),
        )}
        value={lane}
        onChange={(next) => {
          setLane(next);
          setOpened(null);
        }}
      />
      {cardId !== null && (
        <span className="view-scope">
          On {scoped ? <CardChip card={scoped} nav={nav} /> : <span className="mono">{cardId}</span>}
          <Button size="sm" onClick={() => onCard(null)}>
            All cards
          </Button>
        </span>
      )}
      {counts !== null && counts.running > 0 && (
        <Tag tone="info">{`${counts.running}${counts.moreRunning ? "+" : ""} running`}</Tag>
      )}
    </>
  );

  return (
    <ViewFrame view="activity" toolbar={toolbar} notice={notice} onNotice={setNotice}>
      <div className="view-page" aria-busy={feed.status === "loading" || stale}>
        {(lane === "all" || lane === "recovery" || lane === "deploys") && props.recovery}
        {page !== null && (lane === "deploys" || (lane === "all" && cardId !== null)) && (
          <LiveNow {...props} items={items} />
        )}
        {newer && page !== null && (
          <div className="panel-note" role="status">
            <p>New activity</p>
            <Button size="sm" onClick={reload}>
              Refresh
            </Button>
          </div>
        )}
        {(feed.status === "loading" || stale) && <p className="label view-empty">Loading activity…</p>}
        {feed.status === "failed" && (
          <div className="panel-note" role="alert">
            <p>Could not load activity: {feed.message}</p>
            <Button size="sm" onClick={reload}>
              Retry
            </Button>
          </div>
        )}
        {page !== null && items.length === 0 && (
          <p className="muted view-empty">
            {page.next !== null
              ? NOTHING_NEW
              : lane === "recovery"
                ? "Nothing failed, and nobody was refused."
                : props.recovery
                  ? "No history entries yet."
                  : "Nothing happened here yet."}
          </p>
        )}
        {items.length > 0 && (
          <section aria-label="Activity" className="view-days">
            {groupByDay(items, now).map((group) => (
              <section key={group.label} aria-label={group.label}>
                <h2 className="row-list-head">{group.label}</h2>
                <ul className="rows">
                  {foldEqual(group.items, graph).map((same) =>
                    same.length === 1 ? (
                      <EntryRow key={same[0].key} {...row} item={same[0]} />
                    ) : (
                      <FoldedRow key={same.at(-1)!.key} {...row} same={same} />
                    ),
                  )}
                </ul>
              </section>
            ))}
          </section>
        )}
        {page !== null && (items.length > 0 || page.next !== null) && (
          <div className="view-foot">
            {page.next !== null ? (
              <Button size="sm" disabled={more} onClick={() => void loadMore()}>
                {more ? "Loading…" : items.length === 0 ? LOOK_BACK : "Load more"}
              </Button>
            ) : (
              <span className="muted">Jobs are kept for 30 days, changes and requests for 90.</span>
            )}
          </div>
        )}
      </div>
    </ViewFrame>
  );
}

type RowProps = ActivityViewProps &
  Pick<ReturnType<typeof useHistoryFeed>, "loadChange" | "undoOne"> & {
    readonly opened: Opened | null;
    readonly onOpen: (opened: Opened | null) => void;
    /** The failed commands whose first error line shows. */
    readonly withErrorLine: ReadonlySet<string>;
  };

/** A failed command whose output the viewer may read with no passkey and no Ask. */
function readsError({ graph, viewer, now, gateOptions }: ActivityViewProps, item: HistoryItem): boolean {
  if (item.kind !== "job" || item.job.state !== "failed" || !hasOutput(item.job)) return false;
  if (summarySaysWhy(item.job)) return false;
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  return (
    card !== undefined &&
    jobGate(graph, viewer, card, item.job, "jobs.output", now, gateOptions).kind === "allow"
  );
}

function useErrorLine(jobs: JobsSource, item: HistoryItem, wanted: boolean): string | null {
  const [line, setLine] = useState<string | null>(null);
  const job = wanted && item.kind === "job" ? item.job : null;
  const cardId = job?.cardId ?? null;
  const jobId = job?.jobId ?? null;
  useEffect(() => {
    if (cardId === null || jobId === null) return;
    let current = true;
    // Without it the row still says that the command failed.
    readErrorLine(jobs, cardId, jobId).then(
      (read) => current && setLine(read),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [jobs, cardId, jobId]);
  return line;
}

const Words = ({ parts }: { readonly parts: readonly Part[] }) =>
  parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : "name" in part ? (
      <b key={index}>{part.name}</b>
    ) : (
      <code key={index}>{part.code}</code>
    ),
  );

function EntryRow(props: RowProps & { readonly item: HistoryItem }) {
  const { item, graph, viewer, now, admin, opened, onOpen, nav, cardId, onCard } = props;
  const errorLine = useErrorLine(props.jobs, item, props.withErrorLine.has(item.key));
  const { icon, tone, who, parts, pill } = sentenceOf(item, graph, errorLine);
  const open = opened?.key === item.key;
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  const failed = item.kind === "job" && FAILED_JOB_STATES.has(item.job.state);
  const fixers = failed && card ? responsibilityFor(graph, cardTarget(card.id), viewer, now, admin) : null;
  const advice = adviceOf(item);
  return (
    <Row
      icon={icon}
      tone={tone}
      name={who}
      text={<Words parts={parts} />}
      pill={pill && <Tag tone={pill.tone}>{pill.text}</Tag>}
      at={item.at}
      now={now}
      open={open}
      onToggle={() => onOpen(open ? null : { key: item.key, undo: false })}
      action={
        item.kind === "ask" && item.state === "pending" ? (
          <AskAction item={item} graph={graph} viewer={viewer} />
        ) : item.kind === "change" && item.undoable ? (
          <Button size="sm" onClick={() => onOpen({ key: item.key, undo: true })}>
            Undo
          </Button>
        ) : fixers !== null && !fixers.viewerCan ? (
          <span className="row-ask">Ask {fixers.people[0]?.name ?? "an owner"}</span>
        ) : undefined
      }
    >
      {advice !== null && <p>{advice}</p>}
      {card && fixers !== null && !fixers.viewerCan && (
        <Responsible
          graph={graph}
          target={cardTarget(card.id)}
          viewer={viewer}
          now={now}
          complete={admin}
          nav={nav}
        />
      )}
      <HistoryDetail
        key={String(opened?.undo)}
        item={item}
        graph={graph}
        viewer={viewer}
        now={now}
        gateOptions={props.gateOptions}
        source={props.source}
        jobs={props.jobs}
        loadChange={props.loadChange}
        confirmUndo={opened?.undo === true}
        onUndo={(change) => void props.undoOne(change)}
        onSelectChange={(changeId) => onOpen({ key: `change:${changeId}`, undo: false })}
        onOpenCard={(id) => nav.onOpenCard?.(id)}
        nav={nav}
      />
      {card && cardId !== card.id && (
        <div className="row-buttons">
          <Button size="sm" onClick={() => onCard(card.id)}>
            Only this card
          </Button>
        </div>
      )}
    </Row>
  );
}

/** Equal neighbors: one row with their number, which opens into the rows. */
function FoldedRow(props: RowProps & { readonly same: readonly [HistoryItem, ...HistoryItem[]] }) {
  const { same, graph, now, opened } = props;
  const [unfolded, setUnfolded] = useState(false);
  const { icon, tone, who, parts, pill } = sentenceOf(same[0], graph);
  const open = unfolded || same.some((item) => item.key === opened?.key);
  return (
    <Row
      icon={icon}
      tone={tone}
      name={who}
      text={
        <>
          <Words parts={parts} /> {same.length} times
        </>
      }
      pill={pill && <Tag tone={pill.tone}>{pill.text}</Tag>}
      at={same[0].at}
      now={now}
      open={open}
      onToggle={() => {
        setUnfolded(!open);
        if (open) props.onOpen(null);
      }}
    >
      <ul className="rows">
        {same.map((item) => (
          <EntryRow key={item.key} {...props} item={item} />
        ))}
      </ul>
    </Row>
  );
}
