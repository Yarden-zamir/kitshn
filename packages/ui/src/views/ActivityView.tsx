// The Activity view: the History feed as a page, with the cause and the recovery class of each entry, the people who
// can recover it, and links to its card, its release and its approval. The inspector reuses the History detail, so a
// change shows its diff and Undo, a Job its output and Stop, an Ask its trusted text.
import { cardTarget, type CardId, type Graph, type MemberId, type OpResult } from "@kitshn/core/client";
import type { ChangeDetail, HistoryChangeItem, HistoryItem, HistoryResponse } from "@kitshn/core/history";
import { useCallback, useEffect, useRef, useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { HistoryDetail } from "../panels/HistoryDetail.tsx";
import { askHref, ago, fullTime, groupByDay, statusTag, tileOf } from "../panels/history.ts";
import { messageOf } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, ChangeSummary, type EntityNav } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import type { JobsSource } from "../rooms/jobs.ts";
import {
  ACTIVITY_LANES,
  ACTIVITY_PAGE,
  LANE_LABEL,
  causeOf,
  laneQuery,
  recoveryOf,
  type ActivityLane,
} from "./activity.ts";
import { Responsible } from "./Responsible.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

export interface ActivityViewProps {
  readonly source: PanelsSource;
  readonly jobs: JobsSource;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly admin: boolean;
  readonly gateOptions: GateOptions;
  /** The card that the view shows the entries of; null for every card. */
  readonly cardId: CardId | null;
  readonly onCard: (cardId: CardId | null) => void;
  /** Counts live events that may add entries. */
  readonly liveTick: number;
  readonly undo: (changeId: string) => Promise<OpResult<"change.undo">>;
  readonly onOpenReleases: (cardId: CardId) => void;
  readonly nav: EntityNav;
}

type Feed =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "ready";
      readonly page: HistoryResponse;
      readonly more: boolean;
      /** The lane and card that `page` answered, so a new lane never shows the entries of the one before. */
      readonly scope: string;
    };

const JOB_TEXT: Readonly<Record<string, string>> = {
  "exec.run": "Ran a command on",
  action: "Ran an Action on",
  deploy: "Deployed",
  rollback: "Rolled back",
  restart: "Restarted",
  teardown: "Tore down",
  backup: "Backed up",
  restore: "Restored",
  "exec.ssh": "Opened SSH on",
  "exec.forward": "Forwarded a port on",
  "ports.connect": "Connected to",
  session: "Opened a Session on",
};

export function ActivityView(props: ActivityViewProps) {
  const { source, graph, cardId, onCard, liveTick, undo, nav, now } = props;
  const [lane, setLane] = useState<ActivityLane>("all");
  const [feed, setFeed] = useState<Feed>({ status: "loading" });
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const details = useRef(new Map<string, Promise<ChangeDetail>>());
  const reload = () => setVersion((each) => each + 1);

  const scope = `${lane} ${cardId ?? ""}`;
  useEffect(() => {
    let current = true;
    source.history(laneQuery(lane, cardId)).then(
      (page) => current && setFeed({ status: "ready", page, more: false, scope: `${lane} ${cardId ?? ""}` }),
      (error: unknown) => current && setFeed({ status: "failed", message: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [source, lane, cardId, version, liveTick]);

  const loadChange = useCallback(
    (changeId: string) => {
      const cached = details.current.get(changeId);
      if (cached) return cached;
      const read = source.changeDetail(changeId);
      details.current.set(changeId, read);
      read.catch(() => details.current.delete(changeId));
      return read;
    },
    [source],
  );

  // Promise chains, not try/catch: the React Compiler skips a component with a conditional inside a try block.
  const loadMore = (page: HistoryResponse) => {
    if (page.next === null) return;
    setFeed({ status: "ready", page, more: true, scope });
    source.history({ ...laneQuery(lane, cardId), before: page.next }).then(
      (next) =>
        setFeed({
          status: "ready",
          page: { ...page, items: [...page.items, ...next.items], next: next.next },
          more: false,
          scope,
        }),
      (error: unknown) => {
        setFeed({ status: "ready", page, more: false, scope });
        setNotice(`Could not load more: ${messageOf(error)}`);
      },
    );
  };

  const undoOne = (item: HistoryChangeItem) => {
    undo(item.changeId).then(
      (result) => {
        setNotice(resultNotice(result) ?? (result.ok ? "Undid the change." : "kitshn refused the Undo."));
        if (result.ok) reload();
      },
      (error: unknown) => setNotice(messageOf(error)),
    );
  };

  const stale = feed.status === "ready" && feed.scope !== scope;
  const page = feed.status === "ready" && !stale ? feed.page : null;
  const items = page?.items ?? [];
  const open = items.find((item) => item.key === openKey) ?? null;
  const scoped = cardId === null ? undefined : graph.cards.get(cardId);
  const counts = page?.counts ?? null;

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
                  {LANE_LABEL[each]} <span className="view-count">{counts.failed}</span>
                </>
              ) : (
                LANE_LABEL[each]
              ),
          }),
        )}
        value={lane}
        onChange={(next) => {
          setLane(next);
          setOpenKey(null);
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
      <span className="grow" />
      {counts !== null && (
        <span className="view-stats" aria-label="In this scope">
          <Tag tone={counts.running > 0 ? "info" : "stone"}>{`${counts.running} running`}</Tag>
          <Tag tone={counts.failed > 0 ? "coral" : "stone"}>{`${counts.failed} failed`}</Tag>
        </span>
      )}
    </>
  );

  return (
    <ViewFrame view="activity" toolbar={toolbar} notice={notice} onNotice={setNotice}>
      <div className={cx("view-split", open !== null && "has-open")}>
        <div className="view-list" aria-busy={feed.status === "loading" || stale}>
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
              {lane === "recovery"
                ? "Nothing failed here. Every Job ended well and no Ask was refused."
                : "Nothing happened here yet."}
            </p>
          )}
          {items.length > 0 && (
            <ul className="view-rows" aria-label="Activity">
              {groupByDay(items, now).map((group) => [
                <li key={`day ${group.label}`} role="presentation" className="view-day">
                  <span>{group.label}</span>
                  <span className="mono">{group.items.length}</span>
                </li>,
                ...group.items.map((item) => (
                  <ActivityRow
                    key={item.key}
                    {...props}
                    item={item}
                    open={item.key === openKey}
                    onToggle={() => setOpenKey(item.key === openKey ? null : item.key)}
                  />
                )),
              ])}
            </ul>
          )}
          {page !== null && items.length > 0 && (
            <div className="view-foot">
              {page.next !== null ? (
                <Button
                  size="sm"
                  disabled={feed.status === "ready" && feed.more}
                  onClick={() => loadMore(page)}
                >
                  {feed.status === "ready" && feed.more ? "Loading…" : `Load ${ACTIVITY_PAGE} more`}
                </Button>
              ) : (
                <span className="muted">End of activity (30 days of jobs, 90 days of changes).</span>
              )}
            </div>
          )}
        </div>
        <section className="view-inspector" aria-label="Inspector">
          {open === null ? (
            <p className="muted view-empty">Select an entry to see what it changed and how to recover it.</p>
          ) : (
            <>
              <div className="view-inspector-head">
                <Button size="sm" className="view-back" onClick={() => setOpenKey(null)}>
                  ‹ Back
                </Button>
              </div>
              <RecoveryBox {...props} item={open} />
              <HistoryDetail
                key={open.key}
                item={open}
                graph={graph}
                viewer={props.viewer}
                now={now}
                gateOptions={props.gateOptions}
                source={source}
                jobs={props.jobs}
                loadChange={loadChange}
                onUndo={undoOne}
                onSelectChange={(changeId) => setOpenKey(`change:${changeId}`)}
                onOpenCard={(id) => nav.onOpenCard?.(id)}
                nav={nav}
              />
            </>
          )}
        </section>
      </div>
    </ViewFrame>
  );
}

interface RowProps extends ActivityViewProps {
  readonly item: HistoryItem;
  readonly open: boolean;
  readonly onToggle: () => void;
}

function ActivityRow({ item, open, onToggle, graph, nav, now, cardId }: RowProps) {
  const tile = tileOf(item);
  const tag = statusTag(item);
  const recovery = recoveryOf(item);
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  return (
    <li className={cx("view-row", open && "open", tag?.tone === "coral" && "failed")}>
      <span className={cx("view-tile", `tone-${tile.tone}`)} aria-hidden="true">
        <Icon name={tile.icon} />
      </span>
      <div className="view-row-main">
        <p className="view-row-title">
          <What item={item} graph={graph} />
          {/* A change names its cards in its own words. */}
          {card && cardId === null && item.kind !== "change" && <CardChip card={card} nav={nav} />}
        </p>
        <p className="view-row-cause muted">
          {causeOf(item)} · <time dateTime={new Date(item.at).toISOString()}>{ago(item.at, now)}</time>
        </p>
      </div>
      <div className="view-row-side">
        {tag !== null && <Tag tone={tag.tone}>{tag.text}</Tag>}
        {/* An Ask has its state as its status already. */}
        {item.kind !== "ask" && <Tag tone={recovery.tone}>{recovery.label}</Tag>}
        <Button
          size="sm"
          aria-expanded={open}
          aria-label={`Inspect: ${fullTime(item.at)}`}
          onClick={onToggle}
        >
          {open ? "Close" : "Inspect"}
        </Button>
      </div>
    </li>
  );
}

function What({ item, graph }: { readonly item: HistoryItem; readonly graph: Graph }) {
  if (item.kind === "change") return <ChangeSummary summary={item.summary} graph={graph} />;
  if (item.kind === "ask")
    return (
      <span>
        Asked to run <code>{item.op}</code>
      </span>
    );
  return <span>{JOB_TEXT[item.job.kind] ?? item.job.kind}</span>;
}

/** What happened to the entry's target and who can recover it, above the History detail. */
function RecoveryBox({
  item,
  graph,
  viewer,
  now,
  admin,
  nav,
  onOpenReleases,
  onCard,
  cardId,
}: RowProps | (ActivityViewProps & { readonly item: HistoryItem })) {
  const recovery = recoveryOf(item);
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  return (
    <section className="view-recovery" aria-label="Recovery">
      <div className="view-recovery-head">
        <span className="label">Recovery</span>
        <Tag tone={recovery.tone}>{recovery.label}</Tag>
      </div>
      <p>{recovery.text}</p>
      {card && (
        <Responsible
          graph={graph}
          target={cardTarget(card.id)}
          viewer={viewer}
          now={now}
          complete={admin}
          nav={nav}
        />
      )}
      <div className="view-actions">
        {card && (
          <Button size="sm" onClick={() => nav.onOpenCard?.(card.id)}>
            Open card on map
          </Button>
        )}
        {card && recovery.kind === "compensatable" && (
          <Button size="sm" variant="primary" onClick={() => onOpenReleases(card.id)}>
            Open in Releases
          </Button>
        )}
        {card && cardId !== card.id && (
          <Button size="sm" onClick={() => onCard(card.id)}>
            Only this card
          </Button>
        )}
        {item.kind === "ask" && item.readable && (
          <a className="btn sm" href={askHref(item.askId)} target="_blank" rel="noreferrer">
            Approval page ↗
          </a>
        )}
      </div>
    </section>
  );
}
