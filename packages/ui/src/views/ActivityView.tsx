// The Activity view: what happened, as one sentence per row. The whole row opens the details: what to do next, who can,
// and the History detail with the diff and Undo of a change, the output and Stop of a Job, or the exact text of an Ask.
import {
  cardTarget,
  type CardHealth,
  type CardId,
  type Graph,
  type MemberId,
  type OpResult,
  type RoomId,
} from "@kitshn/core/client";
import { FAILED_JOB_STATES, type HistoryItem, type HistoryStatus } from "@kitshn/core/history";
import { useEffect, useState, type ReactNode } from "react";
import type { KernelState } from "../lib/state.ts";
import { HistoryDetail } from "../panels/HistoryDetail.tsx";
import { groupByDay, keptLine, matches } from "../panels/history.ts";
import type { PanelsSource } from "../panels/source.ts";
import { LOOK_BACK, NOTHING_NEW, useHistoryFeed } from "../panels/useHistoryFeed.ts";
import { Button } from "../primitives/Button.tsx";
import { roomMenuItems, roomPath } from "../primitives/room-path.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import type { GateOptions } from "../rooms/impact.ts";
import { hasOutput, jobGate, type JobsSource, summarySaysWhy } from "../rooms/jobs.ts";
import { MenuButton } from "../viewers/MenuButton.tsx";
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

/** One card, one Room, or everything. */
export interface ActivityScope {
  readonly cardId?: CardId;
  readonly roomId?: RoomId;
}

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
  /** The Room instead. */
  readonly roomId?: RoomId | undefined;
  readonly onScope: (scope: ActivityScope) => void;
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

/** The search waits this long after the last key before it asks the Worker. Loaded entries filter at once. */
const SEARCH_WAIT_MS = 300;

const STATUS_LABEL: Readonly<Record<HistoryStatus, string>> = {
  all: "Any state",
  running: "Running",
  failed: "Failed",
  undoable: "Can be undone",
};

export function ActivityView(props: ActivityViewProps) {
  const { source, graph, cardId, roomId, onScope, liveTick, undo, nav, now } = props;
  const [lane, setLane] = useState<ActivityLane>("all");
  const [status, setStatus] = useState<HistoryStatus>("all");
  const [actor, setActor] = useState<MemberId | null>(null);
  const [search, setSearch] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setAsked(search.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const queryFor = (q: string) =>
    laneQuery(lane, cardId, {
      ...(status !== "all" && { status }),
      ...(roomId !== undefined && { roomId }),
      ...(actor !== null && { actor }),
      ...(q !== "" && { q }),
    });
  const [opened, setOpened] = useState<Opened | null>(null);
  const {
    feed,
    stale: newer,
    notice,
    setNotice,
    reload,
    loadMore,
    loadChange,
    undoOne,
  } = useHistoryFeed(source, queryFor(asked), undo, liveTick);
  // Until the Worker answers a new search, the page of the one before stays, and filters here.
  const current = feed.status === "ready" && feed.key === JSON.stringify(queryFor(feed.query));
  const stale = feed.status === "ready" && !current;
  const page = feed.status === "ready" && current ? feed.page : null;
  const needle = search.trim().toLowerCase();
  const searched = feed.status === "ready" && needle === feed.query.toLowerCase();
  const items = (page?.items ?? []).filter((item) => searched || matches(item, graph, needle));
  const narrowed = status !== "all" || roomId !== undefined || actor !== null || needle !== "";
  const scoped = cardId === null ? undefined : graph.cards.get(cardId);
  const room = roomId === undefined ? undefined : graph.rooms.get(roomId);
  const scopeName = scoped ? cardFace(scoped).title : room ? roomPath(graph.rooms, room) : (cardId ?? roomId);
  const counts = page?.counts ?? null;
  const more = feed.status === "ready" && feed.more === "loading";
  const withErrorLine = new Set(
    items
      .filter((item) => readsError(props, item))
      .slice(0, ERROR_LINES)
      .map((item) => item.key),
  );
  const onSelectChange = (changeId: string) => {
    const key = `change:${changeId}`;
    if (items.some((item) => item.key === key)) setOpened({ key, undo: false });
    else setNotice(`Change #${changeId} is not among the entries that show.`);
  };
  const row = { ...props, opened, onOpen: setOpened, onSelectChange, withErrorLine, loadChange, undoOne };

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
      {(cardId !== null || roomId !== undefined) && (
        <span className="view-scope">
          On{" "}
          {scoped ? (
            <CardChip card={scoped} nav={nav} />
          ) : room ? (
            <RoomChip room={room} nav={nav} />
          ) : (
            <span className="mono">{scopeName}</span>
          )}
          <Button size="sm" onClick={() => onScope({})}>
            All cards
          </Button>
        </span>
      )}
      {counts !== null && counts.running > 0 && (
        <Tag tone="info">{`${counts.running}${counts.moreRunning ? "+" : ""} running`}</Tag>
      )}
    </>
  );

  const filters = (
    <div className="view-filters" role="group" aria-label="Filters">
      <input
        className="field grow"
        type="search"
        aria-label="Search Activity"
        placeholder="Search text, person, card, error…"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <MenuButton
        label="Filter by state"
        items={(["all", "running", "failed", "undoable"] as const)
          .filter((each) => page?.includeChanges !== false || each !== "undoable")
          .map((each) => ({ id: each, label: STATUS_LABEL[each], onSelect: () => setStatus(each) }))}
      >
        {STATUS_LABEL[status]}
      </MenuButton>
      <MenuButton
        label="Filter by Room or card"
        items={() => [
          { id: "all", label: "Everywhere", onSelect: () => onScope({}) },
          ...roomMenuItems([...graph.rooms.values()], roomId, (each) => ({
            id: `room ${each.id}`,
            label: `Room ${each.name}`,
            onSelect: () => onScope({ roomId: each.id }),
          })),
          ...[...graph.cards.values()].map((card) => ({
            id: `card ${card.id}`,
            label: cardFace(card).title,
            onSelect: () => onScope({ cardId: card.id }),
          })),
        ]}
      >
        {scopeName ?? "Everywhere"}
      </MenuButton>
      <MenuButton
        label="Filter by person"
        items={() => [
          { id: "all", label: "Anybody", onSelect: () => setActor(null) },
          ...[...graph.members.values()].map((member) => ({
            id: member.id,
            label: member.name,
            onSelect: () => setActor(member.id),
          })),
        ]}
      >
        {actor === null ? "Anybody" : (graph.members.get(actor)?.name ?? actor)}
      </MenuButton>
    </div>
  );

  return (
    <ViewFrame view="activity" toolbar={toolbar} notice={notice} onNotice={setNotice}>
      <div className="view-page" aria-busy={feed.status === "loading" || stale}>
        {filters}
        {!narrowed && (lane === "all" || lane === "recovery" || lane === "deploys") && props.recovery}
        {page !== null && !narrowed && (lane === "deploys" || (lane === "all" && cardId !== null)) && (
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
              : narrowed
                ? "No entry matches."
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
              <span className="muted">{keptLine(page.kept)}</span>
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
    readonly onSelectChange: (changeId: string) => void;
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
  const { item, graph, viewer, now, admin, opened, onOpen, nav, cardId, onScope } = props;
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
          <span className="muted">Ask {fixers.people[0]?.name ?? "an owner"}</span>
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
        onSelectChange={props.onSelectChange}
        onOpenCard={(id) => nav.onOpenCard?.(id)}
        nav={nav}
      />
      {card && cardId !== card.id && (
        <div className="row-buttons">
          <Button size="sm" onClick={() => onScope({ cardId: card.id })}>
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
