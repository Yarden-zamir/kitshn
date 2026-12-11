// History: one timeline of the map's changes, the jobs that ran and the Asks, newest first, grouped by day. Filters by
// category, status, target, actor and text; opens the detail of an entry inline, or beside the list when enlarged.
import {
  JOB_STATES,
  type CardId,
  type Graph,
  type JobState,
  type MemberId,
  type OpResult,
  type RoomId,
} from "@kitshn/core/client";
import {
  HISTORY_CATEGORIES,
  categoriesOf,
  type ChangeDetail,
  type HistoryCategory,
  type HistoryChangeItem,
  type HistoryItem,
  type HistoryQuery,
  type HistoryStatus,
} from "@kitshn/core/history";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import type { Activity } from "../rooms/activity.ts";
import {
  CardChip,
  ChangeSummary,
  EntityText,
  RoomSwatch,
  formatChangeText,
  type EntityNav,
} from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import type { GateOptions } from "../rooms/impact.ts";
import { hasOutput, jobGate, outputOp, type JobsSource } from "../rooms/jobs.ts";
import { HistoryDetail } from "./HistoryDetail.tsx";
import {
  ago,
  askHref,
  duration,
  fullTime,
  groupByDay,
  jobDuration,
  matches,
  statusTag,
  tileOf,
} from "./history.ts";
import { messageOf } from "./load.tsx";
import type { HistoryResponse, PanelsSource } from "./source.ts";
import "./history.css";

/** Where a deep link opens the History: on one card, Room or Member. */
export interface HistoryFilterInit {
  readonly cardId?: CardId | null;
  readonly roomId?: RoomId | null;
  readonly actor?: MemberId | null;
}

export interface HistoryPanelProps {
  readonly source: PanelsSource;
  readonly jobs: JobsSource;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly undo: (changeId: string) => Promise<OpResult<"change.undo">>;
  /** Points the map at a card. */
  readonly onShowCard: (cardId: CardId) => void;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly nav?: EntityNav;
  /** Counts live events (`graph.changed`, `ask.created`, `ask.answered`): each one may bring new entries. */
  readonly liveTick?: number;
  /** The live state of jobs by id (`job.updated`), shown over the loaded state. */
  readonly activities?: ReadonlyMap<string, Activity>;
  readonly initialFilter?: HistoryFilterInit | undefined;
  /** The viewer reads the whole map (`snapshot.admin`): shows the change filters until the first page answers. */
  readonly admin?: boolean;
  readonly onClose: () => void;
}

const PAGE = 50;
/** The search waits this long after the last key before it asks the Worker. Loaded entries filter at once. */
const SEARCH_WAIT_MS = 300;
const SPLIT_QUERY = "(min-width: 900px)";

const CATEGORY_LABEL: Record<HistoryCategory, string> = {
  all: "All",
  executions: "Executions",
  access: "Access & Wires",
  map: "Map & Cards",
  deploys: "Deploys",
  failures: "Failures",
};

const JOB_VERB: Record<string, string> = {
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

interface Filter {
  readonly category: HistoryCategory;
  readonly status: HistoryStatus;
  readonly cardId: CardId | null;
  readonly roomId: RoomId | null;
  readonly actor: MemberId | null;
}

type Feed =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "ready";
      readonly page: HistoryResponse;
      /** The search query that `page` answered, so typing never flashes the previous page unfiltered. */
      readonly query: string;
      readonly more: "idle" | "loading";
    };

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.closest("input, textarea, [role=menu]") !== null || target.isContentEditable);

const isJobState = (value: string): value is JobState => (JOB_STATES as readonly string[]).includes(value);

/** A job entry with the state that a live `job.updated` reported since the page loaded. */
function withLive(item: HistoryItem, activities: ReadonlyMap<string, Activity> | undefined): HistoryItem {
  if (item.kind !== "job") return item;
  const live = activities?.get(item.job.jobId);
  return live && isJobState(live.state) && live.state !== item.job.state
    ? { ...item, job: { ...item.job, state: live.state } }
    : item;
}

/** The spoken name of an entry, in words. */
function labelOf(item: HistoryItem, graph: Graph): string {
  const cardName = item.cardId === null ? null : (graph.cards.get(item.cardId as CardId) ?? null);
  const target = cardName === null ? (item.cardId ?? "") : cardFace(cardName).title;
  switch (item.kind) {
    case "change":
      return formatChangeText(item.summary, graph);
    case "job":
      return `${JOB_VERB[item.job.kind] ?? item.job.kind} ${target}`.trim();
    case "ask":
      return `Asked to run ${item.op}${target === "" ? "" : ` on ${target}`}`;
  }
}

function useSplitQuery(): boolean {
  const media = () => (typeof window.matchMedia === "function" ? window.matchMedia(SPLIT_QUERY) : null);
  const [wide, setWide] = useState(() => media()?.matches ?? false);
  useEffect(() => {
    const list = media();
    if (list === null) return;
    const onChange = () => setWide(list.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, []);
  return wide;
}

export function HistoryPanel(props: HistoryPanelProps) {
  const {
    source,
    graph,
    undo,
    onShowCard,
    nav,
    liveTick = 0,
    activities,
    initialFilter,
    admin = true,
    onClose,
  } = props;
  const [filter, setFilter] = useState<Filter>({
    category: "all",
    status: "all",
    cardId: initialFilter?.cardId ?? null,
    roomId: initialFilter?.roomId ?? null,
    actor: initialFilter?.actor ?? null,
  });
  const [query, setQuery] = useState("");
  const [serverQuery, setServerQuery] = useState("");
  const [feed, setFeed] = useState<Feed>({ status: "loading" });
  const [version, setVersion] = useState(0);
  const [stale, setStale] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  /** The detail opens on the output of a job, or on the undo of a change. */
  const [openWith, setOpenWith] = useState<"output" | "undo" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    readonly which: "target" | "actor";
    readonly anchor: MenuAnchor;
  } | null>(null);
  const [enlarged, setEnlarged] = useState(false);
  const wide = useSplitQuery();
  const split = enlarged && wide;
  const search = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const targetButton = useRef<HTMLButtonElement>(null);
  const actorButton = useRef<HTMLButtonElement>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const details = useRef(new Map<string, Promise<ChangeDetail>>());
  const detailId = useId();

  useEffect(() => {
    const timer = setTimeout(() => setServerQuery(query.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const baseQuery: HistoryQuery = {
    limit: PAGE,
    category: filter.category,
    status: filter.status,
    cardId: filter.cardId,
    roomId: filter.roomId,
    actor: filter.actor,
    q: serverQuery,
  };
  const queryKey = JSON.stringify(baseQuery);

  /** The number of the newest first-page read: an answer of an older read (another filter) is dropped. */
  const reads = useRef(0);
  useEffect(() => {
    const read = ++reads.current;
    const loadedQuery = baseQuery.q ?? "";
    setFeed((before) => (before.status === "ready" ? before : { status: "loading" }));
    source.history(baseQuery).then(
      (page) => {
        if (read !== reads.current) return;
        setFeed({ status: "ready", page, query: loadedQuery, more: "idle" });
        setStale(false);
      },
      (error: unknown) => read === reads.current && setFeed({ status: "failed", message: messageOf(error) }),
    );
    return () => {
      // A filter change or an unmount makes this read stale.
      if (read === reads.current) reads.current += 1;
    };
    // `baseQuery` is a new object each render; its JSON is the key.
  }, [queryKey, version, source]);

  const reload = () => {
    details.current.clear();
    setVersion((each) => each + 1);
  };

  // New activity: refresh at once when the viewer reads the top, else offer a refresh without moving rows.
  const firstTick = useRef(liveTick);
  useEffect(() => {
    if (liveTick === firstTick.current) return;
    // On a phone the whole feed scrolls; on a desktop only the list does.
    const feedTop = scroller.current?.parentElement?.scrollTop ?? 0;
    const atTop = (scroller.current?.scrollTop ?? 0) + feedTop === 0;
    if (atTop && openKey === null) reload();
    else setStale(true);
  }, [liveTick]);

  const loadMore = async (page: HistoryResponse, loadedQuery: string) => {
    if (page.next === null) return;
    const read = reads.current;
    setFeed({ status: "ready", page, query: loadedQuery, more: "loading" });
    try {
      const next = await source.history({ ...baseQuery, before: page.next });
      // The filter changed while the page loaded: the new first page wins.
      if (read !== reads.current) return;
      setFeed({
        status: "ready",
        // A later page carries no counts: the first page's stay.
        page: { ...next, counts: page.counts, items: [...page.items, ...next.items] },
        query: loadedQuery,
        more: "idle",
      });
    } catch (error) {
      if (read !== reads.current) return;
      setFeed({ status: "ready", page, query: loadedQuery, more: "idle" });
      setNotice(`Could not load more: ${messageOf(error)}`);
    }
  };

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

  const undoOne = async (item: HistoryChangeItem) => {
    try {
      const result = await undo(item.changeId);
      setNotice(resultNotice(result) ?? (result.ok ? "Undid the change." : "kitshn refused the Undo."));
      if (result.ok) {
        setOpenWith(null);
        reload();
      }
    } catch (error) {
      setNotice(messageOf(error));
    }
  };

  const page = feed.status === "ready" ? feed.page : null;
  const includeChanges = page?.includeChanges ?? admin;
  const needle = query.trim().toLowerCase();
  // The Worker already searched `feed.page` for `feed.query`, with words the map may not hold (a machine, an
  // approver). Keep filtering locally until the Worker answers for the current query.
  const searched = feed.status === "ready" && needle === feed.query.toLowerCase();
  const shown = (page?.items ?? [])
    .map((item) => withLive(item, activities))
    .filter((item) => searched || matches(item, graph, needle));
  const openItem = shown.find((item) => item.key === openKey) ?? null;
  const filtered =
    needle !== "" ||
    filter.category !== "all" ||
    filter.status !== "all" ||
    filter.cardId !== null ||
    filter.roomId !== null ||
    filter.actor !== null;

  // The split view always inspects one entry: the first one when none is picked.
  const firstKey = shown[0]?.key ?? null;
  useEffect(() => {
    if (split && openItem === null && firstKey !== null) setOpenKey(firstKey);
  }, [split, firstKey, openItem === null]);

  const toggle = (key: string, mode: "output" | "undo" | null = null) => {
    if (split) {
      setOpenKey(key);
      setOpenWith(mode);
      return;
    }
    const closing = openKey === key && mode === null;
    setOpenKey(closing ? null : key);
    setOpenWith(closing ? null : mode);
  };

  const move = (step: number) => {
    if (shown.length === 0) return;
    const focused = shown.findIndex((item) => rowButtons.current.get(item.key) === document.activeElement);
    const at =
      focused === -1
        ? step > 0
          ? 0
          : shown.length - 1
        : Math.min(shown.length - 1, Math.max(0, focused + step));
    const key = shown[at]?.key;
    if (key === undefined) return;
    const button = rowButtons.current.get(key);
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest" });
    if (split) setOpenKey(key);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // A shortcut with a modifier (⌘K) belongs to the app.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const typing = isTyping(event.target);
    const inSearch = event.target === search.current;
    // The status and category controls and the detail keep their own arrow keys.
    const ownArrows =
      event.target instanceof Element &&
      event.target.closest(".seg, .history-cats, .history-detail") !== null;
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && ownArrows) return;
    if (event.key === "/" && !typing) {
      event.preventDefault();
      search.current?.focus();
    } else if (event.key === "ArrowDown" && (!typing || inSearch)) {
      event.preventDefault();
      move(1);
    } else if (event.key === "j" && !typing) move(1);
    else if ((event.key === "ArrowUp" || event.key === "k") && !typing) {
      event.preventDefault();
      move(-1);
    } else if (event.key === "Escape") {
      if (inSearch && query !== "") {
        setQuery("");
        event.stopPropagation();
      } else if (!split && openKey !== null) {
        const key = openKey;
        setOpenKey(null);
        setOpenWith(null);
        rowButtons.current.get(key)?.focus();
        event.stopPropagation();
      }
    }
  };

  // The keys work wherever the focus is in the panel, the panel itself too, so they listen on the panel element. A
  // native listener there runs before the panel's own Escape (React listens at the root), so Escape can stop there.
  const layout = useRef<HTMLDivElement>(null);
  const keys = useRef(onKeyDown);
  keys.current = onKeyDown;
  useEffect(() => {
    const panel = layout.current?.closest<HTMLElement>(".overlay");
    if (!panel) return;
    const listener = (event: KeyboardEvent) => keys.current(event);
    panel.addEventListener("keydown", listener);
    return () => panel.removeEventListener("keydown", listener);
  }, []);

  const setScope = (patch: Partial<Filter>) => {
    setFilter({ ...filter, ...patch });
    setOpenKey(null);
  };
  const resetAll = () => {
    setQuery("");
    setServerQuery("");
    setFilter({ category: "all", status: "all", cardId: null, roomId: null, actor: null });
  };

  const openMenu = (which: "target" | "actor", button: RefObject<HTMLButtonElement | null>) => {
    const rect = button.current?.getBoundingClientRect();
    setMenu(menu?.which === which || !rect ? null : { which, anchor: { x: rect.left, y: rect.bottom + 4 } });
  };

  const scopeCard = filter.cardId === null ? undefined : graph.cards.get(filter.cardId);
  const scopeRoom = filter.roomId === null ? undefined : graph.rooms.get(filter.roomId);
  const scopeActor = filter.actor === null ? undefined : graph.members.get(filter.actor);
  // A card or Room that is gone shows its id.
  const targetLabel = scopeCard
    ? cardFace(scopeCard).title
    : scopeRoom
      ? scopeRoom.name
      : (filter.cardId ?? filter.roomId ?? "All");
  const categories = HISTORY_CATEGORIES.filter((category) => category !== "map" || includeChanges);
  const counts = page?.counts ?? { running: 0, failed: 0 };

  const detailFor = (item: HistoryItem) => (
    <HistoryDetail
      key={`${item.key} ${openWith ?? ""}`}
      item={item}
      graph={graph}
      viewer={props.viewer}
      now={props.now}
      gateOptions={props.gateOptions}
      source={source}
      jobs={props.jobs}
      loadChange={loadChange}
      startOutput={openWith === "output"}
      confirmUndo={openWith === "undo"}
      onUndo={(change) => void undoOne(change)}
      onSelectChange={(changeId) => {
        const key = `change:${changeId}`;
        if (shown.some((each) => each.key === key)) setOpenKey(key);
        else setNotice(`Change #${changeId} is not in the loaded History.`);
      }}
      onOpenCard={props.onOpenCard}
      nav={nav}
    />
  );

  const list = (
    <div className="history-feed">
      <div className="history-filters">
        <div className="history-search-row">
          <span className="history-search">
            <span className="history-search-icon" aria-hidden="true">
              <Icon name="search" />
            </span>
            <input
              ref={search}
              className="field grow"
              type="search"
              aria-label="Search History"
              aria-keyshortcuts="/"
              placeholder="Search summary, actor, card, op, error…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query === "" ? (
              <kbd className="history-kbd" aria-hidden="true">
                /
              </kbd>
            ) : (
              <button
                type="button"
                className="history-search-clear"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                ✕
              </button>
            )}
          </span>
          <Button
            ref={targetButton}
            size="sm"
            aria-haspopup="menu"
            aria-expanded={menu?.which === "target"}
            onClick={() => openMenu("target", targetButton)}
          >
            Target: {targetLabel} ▾
          </Button>
          <Button
            ref={actorButton}
            size="sm"
            aria-haspopup="menu"
            aria-expanded={menu?.which === "actor"}
            onClick={() => openMenu("actor", actorButton)}
          >
            Actor: {scopeActor?.name ?? filter.actor ?? "All"} ▾
          </Button>
        </div>
        {(filter.cardId !== null || filter.roomId !== null || filter.actor !== null) && (
          <div className="history-scope" role="group" aria-label="Scope">
            {filter.cardId !== null && (
              <Button
                size="sm"
                aria-label={`Remove card filter ${targetLabel}`}
                onClick={() => setScope({ cardId: null })}
              >
                Card: {targetLabel} ✕
              </Button>
            )}
            {filter.roomId !== null && (
              <Button
                size="sm"
                aria-label={`Remove Room filter ${targetLabel}`}
                onClick={() => setScope({ roomId: null })}
              >
                Room: {targetLabel} ✕
              </Button>
            )}
            {filter.actor !== null && (
              <Button
                size="sm"
                aria-label={`Remove actor filter ${scopeActor?.name ?? filter.actor}`}
                onClick={() => setScope({ actor: null })}
              >
                Actor: {scopeActor?.name ?? filter.actor} ✕
              </Button>
            )}
            {(scopeCard || scopeRoom) && (
              <Button
                size="sm"
                onClick={() =>
                  scopeCard ? onShowCard(scopeCard.id) : scopeRoom && nav?.onFocusRoom?.(scopeRoom.id)
                }
              >
                Show on map
              </Button>
            )}
            <Button size="sm" onClick={() => setScope({ cardId: null, roomId: null, actor: null })}>
              Clear
            </Button>
          </div>
        )}
        <div className="history-cats" role="group" aria-label="Category">
          {categories.map((category) => (
            <Button
              key={category}
              size="sm"
              className="history-cat"
              pressed={filter.category === category}
              onClick={() => setScope({ category })}
            >
              {CATEGORY_LABEL[category]}
              {category === "failures" && counts.failed > 0 && (
                <span className="history-badge">{counts.failed}</span>
              )}
            </Button>
          ))}
        </div>
        <div className="history-status-row">
          <Segmented<HistoryStatus>
            label="Filter by status"
            className="history-status"
            value={filter.status}
            onChange={(status) => setScope({ status })}
            options={[
              { value: "all", label: "All" },
              {
                value: "running",
                label: (
                  <>Running{counts.running > 0 && <span className="history-badge">{counts.running}</span>}</>
                ),
                ariaLabel: counts.running > 0 ? `Running, ${counts.running}` : "Running",
              },
              { value: "failed", label: "Failed" },
              ...(includeChanges ? [{ value: "undoable" as const, label: "Undoable" }] : []),
            ]}
          />
          <span className="history-count mono">{shown.length} shown</span>
          {filtered && (
            <Button size="sm" onClick={resetAll}>
              Reset
            </Button>
          )}
        </div>
      </div>
      {stale && (
        <div className="history-live" role="status">
          <span>New activity</span>
          <Button size="sm" onClick={reload}>
            Refresh
          </Button>
        </div>
      )}
      {notice !== null && (
        <p className="panel-note history-notice" role="alert">
          <EntityText text={notice} graph={graph} nav={nav} />
        </p>
      )}
      <div ref={scroller} className="history-scroll">
        {feed.status === "loading" && <p className="label">Loading the History…</p>}
        {feed.status === "failed" && (
          <div className="panel-note" role="alert">
            <p>Could not load the History: {feed.message}</p>
            <Button size="sm" onClick={reload}>
              Retry
            </Button>
          </div>
        )}
        {feed.status === "ready" && shown.length === 0 && (
          <p className="muted history-empty">No entry matches.</p>
        )}
        {shown.length > 0 && (
          <ul className="history-list" aria-label="History">
            {groupByDay(shown, props.now).map((group) => [
              <li key={`day ${group.label}`} role="presentation" className="history-date">
                <span>{group.label}</span>
                <span className="mono">{group.items.length}</span>
              </li>,
              ...group.items.map((item) => (
                <HistoryRow
                  key={item.key}
                  {...props}
                  item={item}
                  label={labelOf(item, graph)}
                  open={item.key === openKey}
                  split={split}
                  detailId={detailId}
                  buttonRef={(button) => {
                    if (button) rowButtons.current.set(item.key, button);
                    else rowButtons.current.delete(item.key);
                  }}
                  onToggle={(mode) => toggle(item.key, mode)}
                >
                  {!split && item.key === openKey && detailFor(item)}
                </HistoryRow>
              )),
            ])}
          </ul>
        )}
        {page !== null && (
          <div className="history-foot">
            {page.next !== null ? (
              <Button
                size="sm"
                disabled={feed.status === "ready" && feed.more === "loading"}
                onClick={() => feed.status === "ready" && void loadMore(page, feed.query)}
              >
                {feed.status === "ready" && feed.more === "loading" ? "Loading…" : "Load more"}
              </Button>
            ) : (
              <span className="muted">End of history (30d jobs · 90d changes)</span>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const menuItems: MenuItem[] =
    menu?.which === "target"
      ? [
          { id: "all", label: "All targets", onSelect: () => setScope({ cardId: null, roomId: null }) },
          ...[...graph.rooms.values()].map((room) => ({
            id: `room ${room.id}`,
            label: (
              <span className="history-menu-room">
                <RoomSwatch room={room} />
                {room.name}
              </span>
            ),
            onSelect: () => setScope({ roomId: room.id, cardId: null }),
          })),
          ...[...graph.cards.values()].map((card) => ({
            id: `card ${card.id}`,
            label: cardFace(card).title,
            onSelect: () => setScope({ cardId: card.id, roomId: null }),
          })),
        ]
      : [
          { id: "all", label: "All actors", onSelect: () => setScope({ actor: null }) },
          ...[...graph.members.values()].map((member) => ({
            id: member.id,
            label: member.name,
            onSelect: () => setScope({ actor: member.id }),
          })),
        ];

  return (
    <OverlayPanel heading="History" className="overlay-history" onClose={onClose} onEnlarge={setEnlarged}>
      <div ref={layout} className={cx("history-layout", split && "split")}>
        {list}
        {split && (
          <section id={detailId} className="history-inspector" aria-label="Inspector">
            {openItem !== null ? (
              detailFor(openItem)
            ) : (
              <p className="muted history-empty">Select an entry to inspect.</p>
            )}
          </section>
        )}
      </div>
      {menu && (
        <MenuPopover
          label={menu.which === "target" ? "Filter by target" : "Filter by actor"}
          anchor={menu.anchor}
          opener={menu.which === "target" ? targetButton : actorButton}
          onClose={(refocus) => {
            const opener = menu.which === "target" ? targetButton : actorButton;
            setMenu(null);
            if (refocus) opener.current?.focus();
          }}
          items={menuItems}
        />
      )}
    </OverlayPanel>
  );
}

interface HistoryRowProps extends HistoryPanelProps {
  readonly item: HistoryItem;
  readonly label: string;
  readonly open: boolean;
  readonly split: boolean;
  readonly detailId: string;
  readonly buttonRef: (button: HTMLButtonElement | null) => void;
  readonly onToggle: (mode: "output" | "undo" | null) => void;
  readonly children: ReactNode;
}

function HistoryRow(props: HistoryRowProps) {
  const { item, label, open, split, graph, nav, now, onToggle, children } = props;
  const tag = statusTag(item);
  const tile = tileOf(item);
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  const ran = jobDuration(item, now);
  const inlineId = useId();
  // Every entry of the Failures facet (a lost job, an expired Ask too) has the failed edge.
  const failed = categoriesOf(item).has("failures");
  const running = tag?.tone === "info";
  return (
    <li
      className={cx("history-item", open && "active", failed && "failed", running && "running")}
      aria-label={label}
    >
      {/* A click anywhere on the row toggles it; the chevron button is its keyboard control. */}
      <div className="history-row" onClick={() => onToggle(null)}>
        <span className={cx("history-tile", `tone-${tile.tone}`)} aria-hidden="true">
          <Icon name={tile.icon} />
        </span>
        <div className="history-main">
          <div className="history-headline">
            {item.kind === "change" ? (
              <ChangeSummary summary={item.summary} graph={graph} nav={nav} />
            ) : item.kind === "job" ? (
              <>
                {JOB_VERB[item.job.kind] ?? item.job.kind}{" "}
                {card ? (
                  <CardChip card={card} nav={nav} />
                ) : (
                  <span className="mono">{item.cardId ?? "the edge"}</span>
                )}
              </>
            ) : (
              <>
                Asked to run <span className="mono">{item.op}</span>
                {card && (
                  <>
                    {" on "}
                    <CardChip card={card} nav={nav} />
                  </>
                )}
              </>
            )}
          </div>
          {item.kind === "job" && item.job.summary !== null && (
            <span className={cx("history-snippet mono clip", failed && "err")}>{item.job.summary}</span>
          )}
          {item.kind === "ask" && item.intent !== null && (
            <span className="history-snippet clip">“{item.intent}”</span>
          )}
          <span className="history-meta">
            <span className="history-actor">{item.actorName}</span>
            {item.kind === "job" && item.job.placeId !== null && item.job.placeId !== item.cardId && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  on{" "}
                  {graph.cards.get(item.job.placeId)
                    ? cardFace(graph.cards.get(item.job.placeId)!).title
                    : item.job.placeId}
                </span>
              </>
            )}
            {ran !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span>{duration(ran)}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <Tooltip content={fullTime(item.at)}>
              <span className="history-time" tabIndex={0}>
                {ago(item.at, now)}
              </span>
            </Tooltip>
          </span>
        </div>
        <div className="history-right">
          {tag !== null && <Tag tone={tag.tone}>{tag.text}</Tag>}
          <span className="history-quick" onClick={(event) => event.stopPropagation()}>
            <QuickAction {...props} />
            <button
              ref={props.buttonRef}
              type="button"
              className="history-toggle"
              aria-label={`Details of ${label}`}
              {...(split
                ? { "aria-current": open ? ("true" as const) : undefined, "aria-controls": props.detailId }
                : { "aria-expanded": open, "aria-controls": inlineId })}
              onClick={() => onToggle(null)}
            >
              {open && !split ? "▴" : "▾"}
            </button>
          </span>
        </div>
      </div>
      {open && !split && (
        <div id={inlineId} className="history-inline">
          {children}
        </div>
      )}
    </li>
  );
}

function QuickAction({ item, label, graph, viewer, now, gateOptions, onToggle }: HistoryRowProps) {
  if (item.kind === "change")
    return item.undoable ? (
      <Button size="sm" aria-label={`Undo ${label}`} onClick={() => onToggle("undo")}>
        Undo
      </Button>
    ) : null;
  if (item.kind === "ask")
    return item.state === "pending" && item.readable ? (
      <a className="btn sm" href={askHref(item.askId)} target="_blank" rel="noreferrer">
        Review ↗
      </a>
    ) : null;
  const { job } = item;
  const card = job.cardId === null ? undefined : graph.cards.get(job.cardId);
  const live = job.state === "queued" || job.state === "running";
  if (
    card &&
    hasOutput(job) &&
    jobGate(graph, viewer, card, job, outputOp(job), now, gateOptions).kind !== "deny"
  )
    return (
      <Button
        size="sm"
        variant={live ? "primary" : "default"}
        aria-label={`${live ? "Live output" : "Output"} of ${label}`}
        onClick={() => onToggle("output")}
      >
        {live ? "Live" : "Output"}
      </Button>
    );
  if (job.state === "failed" && job.summary !== null)
    return <CopyButton text={job.summary} label="Copy error" />;
  return null;
}
