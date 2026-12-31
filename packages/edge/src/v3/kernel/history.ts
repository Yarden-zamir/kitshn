// The unified History of the map (`GET /api/history`) and one change in detail (`GET /api/changes/<id>`). Both read
// the `changes`, `jobs` and `asks` tables as they are: no migration and no write.
import { goneApp } from "../oauth/connections.ts";
import type { ChangeId, OpError, CapabilityKey } from "@kitshn/core";
import type { LocalCall } from "./operation-references.ts";
import {
  AT_PAGE,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  ACTIVE_JOB_STATES,
  cardTarget,
  isPlaceCard,
  jobExecution,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type RequestView,
  UNSEEN_PERSON,
  unseenApprover,
  type WireRequirement,
} from "@kitshn/core";
import { controlOf, controlsAll, controlsNow, decodePlaces } from "./change-places.ts";
import { sampleSql } from "../db/cost.ts";
import * as store from "../db/store.ts";
import { CHANGES_MEMBERS, NEWEST_FIRST, UNAPPROVED_ASKS, sqlList } from "../db/schema.ts";
import {
  DEPLOY_CHANGE_OP,
  DEPLOY_JOB_KINDS,
  FAILED_JOB_STATES,
  HISTORY_CATEGORIES,
  HISTORY_QUERY_MAX,
  HISTORY_STATUSES,
  changeOp,
  hasStatus,
  inCategory,
  matchesWords,
  type ChangeDetail,
  type ChangePatchDiff,
  type HistoryAskItem,
  type HistoryCategory,
  type HistoryChangeItem,
  type HistoryItem,
  type HistoryJobItem,
  type HistoryResponse,
  type HistoryStatus,
  type LinkedAsk,
  type ShareChange,
} from "@kitshn/core/history";
import {
  ASK_TTL_MS,
  decisionDetails,
  readsAsk,
  typedFor,
  askTarget,
  decodeSpec,
  ownRequest,
} from "./asks.ts";
import { askState, endOf } from "./ask-state.ts";
import {
  decodePatch,
  movedLogin,
  rowKey,
  touchedLater,
  undoesNothing,
  type RowPatch,
  type StoredChange,
} from "./changes.ts";
import { cardTitle, nameOf, reviewGraph, toCard, toMember, toRoom, toWire } from "./graph.ts";
import { jobsFor } from "./job-builds.ts";
import { SHOWN_JOB, shownJobArgs, type JobReader } from "./job-view.ts";
import { changeText } from "@kitshn/core/change-text";
import { TIMES } from "./member-page.ts";
import { shownGraph, shownMembers, shownText } from "./shown-members.ts";
import { error } from "./router.ts";
import { seesTarget, shownCard } from "./state.ts";
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import { safely } from "../plan-limit.ts";
import { audiencesFor, isFor, requestsFor } from "../requests/history-index.ts";

/** What the History reads of the map and the viewer. */
export interface HistoryContext {
  readonly sql: SqlStorage;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  /**
   * The viewer holds `change.read` on the top Room: it reads every change and Ask. Else only its own (`isOwn`), and those
   * in places that it controls (`controlsAll`).
   */
  readonly includeChanges: boolean;
  /** Which Jobs and cards the viewer sees. */
  readonly reader: JobReader;
  /** The map with the names that the viewer may read. */
  readonly shown: Graph;
  /** What the page of a request of several people shows this viewer, or null. Null without combined approvals. */
  readonly requests?: ((id: string) => RequestView | null) | null;
}

/** `named`: the name of a Member, also of one that is gone. */
interface Reading extends HistoryContext {
  readonly named: (id: string) => string;
}

const PAGE_MAX = 200;
const PAGE_DEFAULT = 50;
/** Rows read per query while a filter in code skips some of them. */
const CHUNK = 100;
/**
 * How many rows of a source one page looks at. A quiet card would else cost every change and request there is, with each
 * live update. The page then ends early and names where the next one goes on.
 */
export const HISTORY_LOOKS = 1_000;
/** A search looks further: a person waits for it, and it runs once. */
const SEARCH_LOOKS = 5_000;

/** The highest number of running or failed entries that a page counts. */
const COUNTED = 99;
interface Counted {
  readonly count: number;
  readonly more: boolean;
}

/** The order of the three sources at the same time: jobs, then Asks, then changes. */
const RANK = { job: 0, ask: 1, change: 2 } as const;
type Source = keyof typeof RANK;

interface Cursor {
  readonly at: number;
  readonly rank: number;
  readonly id: string;
}

const cursorText = ({ at, rank, id }: Cursor): string => `${at}:${rank}:${id}`;
const idOf = (item: HistoryItem) =>
  item.kind === "change" ? item.changeId : item.kind === "job" ? item.job.jobId : item.askId;

function parseCursor(text: string): Cursor | null {
  const [at, rank, ...rest] = text.split(":");
  const id = rest.join(":");
  const atValue = Number(at);
  const rankValue = Number(rank);
  if (!Number.isSafeInteger(atValue) || ![0, 1, 2].includes(rankValue) || id === "") return null;
  if (rankValue === RANK.change && !Number.isSafeInteger(Number(id))) return null;
  return { at: atValue, rank: rankValue, id };
}

/** Newest first: by time, then jobs before Asks before changes, then the higher id. */
function comparePlaces(a: Cursor, b: Cursor): number {
  if (a.at !== b.at) return b.at - a.at;
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === RANK.change) return Number(b.id) - Number(a.id);
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
const placeOf = (item: HistoryItem): Cursor => ({ at: item.at, rank: RANK[item.kind], id: idOf(item) });
const compare = (a: HistoryItem, b: HistoryItem) => comparePlaces(placeOf(a), placeOf(b));

/**
 * The rows of one source after the cursor: `at < bound.at`, or the same time with a lower id, or (`sameAt`) every
 * row of the same time, for a source that sorts after the cursor's source.
 */
interface Bound {
  readonly at: number;
  readonly id: string | number | null;
  readonly sameAt: boolean;
}

function boundFor(source: Source, cursor: Cursor | null): Bound | null {
  if (cursor === null) return null;
  const rank = RANK[source];
  if (rank < cursor.rank) return { at: cursor.at, id: null, sameAt: false };
  if (rank > cursor.rank) return { at: cursor.at, id: null, sameAt: true };
  return { at: cursor.at, id: source === "change" ? Number(cursor.id) : cursor.id, sameAt: false };
}

/** The SQL condition of a bound on the time column `at` and the id column `id`, and its arguments. */
function boundSql(at: string, id: string, bound: Bound | null): [string, unknown[]] {
  if (bound === null) return ["1", []];
  if (bound.id === null) return [`${at} ${bound.sameAt ? "<=" : "<"} ?`, [bound.at]];
  return [`(${at}, ${id}) < (?, ?)`, [bound.at, bound.id]];
}

interface Filter {
  readonly category: HistoryCategory;
  readonly status: HistoryStatus;
}

/** What a look at one source found. `stopped`: the last row that it looked at, when more rows can follow. */
interface Found {
  readonly items: HistoryItem[];
  readonly stopped: Cursor | null;
}

/** Reads one source page by page until `need` rows pass the filter, the rows run out, or it looked at `looks` of them. */
function scan<R extends { readonly at: number; readonly id: string | number }>(
  read: (bound: Bound | null) => R[],
  toItem: (row: R) => HistoryItem | null,
  filter: Filter,
  need: number,
  source: Source,
  cursor: Cursor | null,
  looks: number,
): Found {
  const out: HistoryItem[] = [];
  let bound = boundFor(source, cursor);
  for (let looked = CHUNK; ; looked += CHUNK) {
    const rows = read(bound);
    for (const row of rows) {
      const item = toItem(row);
      if (item !== null && inCategory(item, filter.category) && hasStatus(item, filter.status))
        out.push(item);
      if (out.length >= need) return { items: out, stopped: null };
    }
    const last = rows.at(-1);
    if (rows.length < CHUNK || last === undefined) return { items: out, stopped: null };
    if (looked >= looks)
      return { items: out, stopped: { at: last.at, rank: RANK[source], id: String(last.id) } };
    bound = { at: last.at, id: last.id, sameAt: false };
  }
}

// ── Scope: the card, Room, actor and search of a query ──────────────────────

interface Scope {
  readonly cardId: string | null;
  /** The Room and its Folders. */
  readonly rooms: ReadonlySet<string> | null;
  readonly actor: string | null;
  readonly q: string | null;
  /** How many rows of each source one look may read. */
  readonly looks: number;
  readonly shownAsChange: (askId: string) => boolean;
  /** The audiences of requests of several people that the viewer belongs to. */
  readonly audiences: () => readonly string[];
  /** What `request` found. `all`: a page went through every one of them, so a count needs no other look. */
  readonly looked: { readonly items: ReadonlyMap<string, HistoryAskItem | null>; all: boolean };
  /** The row of a request of several people, when it is in this scope. That row also says what became of it. */
  readonly request: (id: string, listed?: true) => HistoryAskItem | null;
}

function scopeRooms(graph: Graph, roomId: string | null): ReadonlySet<string> | null {
  if (roomId === null) return null;
  const rooms = new Set([roomId]);
  for (const room of graph.rooms.values()) if (room.parentRoomId === roomId) rooms.add(room.id);
  return rooms;
}

/** What an entry is about, for the scope and the search. */
interface Touches {
  readonly cards: ReadonlySet<string>;
  readonly rooms: ReadonlySet<string>;
  /** The words that the search matches beyond the entry's own text: names of cards, Rooms and Members. */
  readonly words: string;
}

/**
 * The cards and Rooms of an entry, and their names. `sees` keeps the cards that the viewer reaches, so a hidden card
 * gives neither its title nor its Room to the answer, the search or the Room filter.
 */
function touchesOf(
  graph: Graph,
  cardIds: Iterable<string>,
  roomIds: Iterable<string>,
  extra: string[],
  sees: (cardId: string) => boolean = () => true,
): Touches {
  const cards = new Set([...cardIds].filter(sees));
  const rooms = new Set(roomIds);
  const words = [...extra];
  for (const id of cards) {
    const card = graph.cards.get(id);
    if (card === undefined) continue;
    rooms.add(card.roomId);
    words.push(cardTitle(card));
  }
  for (const id of rooms) words.push(graph.rooms.get(id)?.name ?? "");
  return { cards, rooms, words: words.join(" ") };
}

function inScope(
  scope: Omit<Scope, "request" | "shownAsChange" | "audiences" | "looked">,
  actorId: string,
  touches: Touches,
  text: string,
): boolean {
  if (scope.actor !== null && actorId !== scope.actor) return false;
  if (scope.cardId !== null && !touches.cards.has(scope.cardId)) return false;
  const rooms = scope.rooms;
  if (rooms !== null && ![...touches.rooms].some((room) => rooms.has(room))) return false;
  return scope.q === null || matchesWords(`${text} ${touches.words}`, scope.q);
}

// ── Changes ─────────────────────────────────────────────────────────────────

/**
 * `map` for the texts of own changes: only the cards, Rooms and Members that this viewer sees, also through a share that asks
 * several people. Without shares, because a text would say what others made of one since.
 */
function seenOn(map: Graph, { sql, viewer, now }: Pick<HistoryContext, "sql" | "viewer" | "now">): Graph {
  const { visible } = policyMap(identitySnapshot(sql), viewer, now);
  return {
    ...map,
    wires: new Map(),
    cards: new Map(visible.cards.flatMap(({ id }) => (map.cards.has(id) ? [[id, map.cards.get(id)!]] : []))),
    rooms: new Map(visible.rooms.flatMap(({ id }) => (map.rooms.has(id) ? [[id, map.rooms.get(id)!]] : []))),
    members: new Map(
      visible.members.flatMap(({ id }) => (map.members.has(id) ? [[id, map.members.get(id)!]] : [])),
    ),
  };
}
/** Whether the viewer made this change (`history/own`). Somebody else can have their Member since, with another login. */
function isOwn(
  { graph, viewer }: Pick<HistoryContext, "graph" | "viewer">,
  member: string,
  next: ReadonlyMap<string, RowPatch>,
): boolean {
  const then = next.get(rowKey({ table: "members", id: viewer }));
  return (
    member === viewer &&
    !(then?.table === "members" && movedLogin(then.before?.member, graph.members.get(viewer)))
  );
}

/** The control that the viewer holds now, for the places that a change kept. */
const controlsOf = ({ sql, graph, viewer, now }: Pick<HistoryContext, "sql" | "graph" | "viewer" | "now">) =>
  controlOf(
    graph,
    viewer,
    now,
    (cardId) =>
      sql
        .exec<{ change_id: number }>("SELECT change_id FROM gone_card_ids WHERE card_id=?", cardId)
        .toArray()[0]?.change_id ?? 0,
  );

/** Groups that every kitshn has, and the sign for whoever opens the page. They name nobody. */
const NOBODYS_NAME: ReadonlySet<string> = new Set([
  EVERYONE_MEMBER_ID,
  AT_PAGE,
  ...Object.values(KERNEL_SETS).map(({ id }) => id),
]);

/**
 * A change of somebody else names people, cards and Rooms beside the place where it happened, such as the machine of an
 * app. Whoever is not on the map of the reader (`own`) reads here as there.
 */
function unseenIn(
  own: Graph,
  { graph, viewer }: Pick<HistoryContext, "graph" | "viewer">,
  patch: readonly RowPatch[],
) {
  const beside = new Set<string>();
  for (const { table, before } of patch) {
    if (table === "wires" && before) for (const id of [before.who, before.asks]) if (id) beside.add(id);
    if (table === "cards" && before?.placeId) beside.add(before.placeId);
  }
  const sees = (id: string) =>
    id === viewer ||
    NO_MEMBERS.has(id) ||
    NOBODYS_NAME.has(id) ||
    own.members.has(id) ||
    own.cards.has(id) ||
    own.rooms.has(id);
  const isThing = (id: string) =>
    beside.has(id) || graph.members.has(id) || graph.cards.has(id) || graph.rooms.has(id);
  const id = (each: string): string => (sees(each) ? each : unseenApprover(0));
  return {
    id,
    named: (names: (id: string) => string) => (each: string) =>
      sees(each) || !graph.members.has(each) ? names(each) : UNSEEN_PERSON,
    text: (text: string) =>
      text
        .split(" ")
        .map((word) => {
          const [, key = "", each = ""] = /^((?:card|room|member):)?(.*)$/s.exec(word)!;
          return isThing(each) && !sees(each) ? key + unseenApprover(0) : word;
        })
        .join(" "),
  };
}

type ChangeRow = {
  undo_blocked: string | null;
  places: string | null;
  id: number;
  at: number;
  member: string;
  summary: string;
  undoes: number | null;
  undone_by: number | null;
  patch: string;
};

const CHANGE_COLUMNS = `c.id, c.at, c.member, c.summary, c.undoes, c.patch,c.undo_blocked, c.places,
  (SELECT u.id FROM changes u WHERE u.undoes = c.id ORDER BY u.id LIMIT 1) AS undone_by`;

/** A Wire as a change left it: before the `next` change of it, else as it is now. */
function wireAfter(graph: Graph, id: string, next?: ReadonlyMap<string, RowPatch>) {
  const then = next?.get(rowKey({ table: "wires", id }));
  return then?.table === "wires" ? then.before : reviewGraph(graph).wires.get(id);
}

/** The cards and Rooms that a patch touches: its rows, and the targets of its Wires before and after it. */
function patchTouches(
  graph: Graph,
  patch: readonly RowPatch[],
  named: (id: string) => string,
  next?: ReadonlyMap<string, RowPatch>,
) {
  const cards: string[] = [];
  const rooms: string[] = [];
  /** Who a Wire names and its level, as the panel shows a grant: `Granted sam CONTROL on minecraft`. */
  const words: string[] = [];
  for (const entry of patch) {
    switch (entry.table) {
      case "cards":
        cards.push(entry.id);
        if (entry.before !== null) rooms.push(entry.before.roomId);
        break;
      case "card_capabilities":
        cards.push(entry.cardId);
        words.push(entry.capability);
        break;
      case "rooms":
        rooms.push(entry.id);
        break;
      case "wires":
        for (const wire of [entry.before, wireAfter(graph, entry.id, next)])
          if (wire) {
            (wire.targetKind === "card" ? cards : rooms).push(wire.targetId);
            words.push(named(wire.who), wire.level);
          }
        break;
      case "members":
        break;
    }
  }
  return { cards, rooms, words };
}

/** Whether a part of an own change is about something that its viewer does not see any more. What is gone hides nothing. */
function hides(
  own: Graph,
  graph: Graph,
  patch: readonly RowPatch[],
  next: ReadonlyMap<string, RowPatch>,
): boolean {
  const { cards, rooms } = patchTouches(graph, patch, String, next);
  const among = (all: ReadonlyMap<string, unknown>, seen: ReadonlyMap<string, unknown>) => (id: string) =>
    all.has(id) && !seen.has(id);
  return cards.some(among(graph.cards, own.cards)) || rooms.some(among(graph.rooms, own.rooms));
}

/**
 * Whether a later change touched the rows of a change. Changes come newest first, so one pass over the later patches
 * serves the whole page; a change out of that order reads `touchedLater` itself.
 */
function laterTouches(sql: SqlStorage) {
  /** The next change of each row. Its `before` is what the change left. */
  const all = new Map<string, RowPatch>();
  /** `all` holds the rows of every change whose id is above `low`. */
  let low: number | null = null;
  const read = (into: Map<string, RowPatch>, above: number, to: number | null) => {
    const later =
      to === null
        ? sql.exec<{ patch: string }>("SELECT patch FROM changes WHERE id > ? ORDER BY id DESC", above)
        : sql.exec<{ patch: string }>(
            "SELECT patch FROM changes WHERE id > ? AND id <= ? ORDER BY id DESC",
            above,
            to,
          );
    for (const row of later)
      for (const entry of safely(() => decodePatch(row.patch), [], "a later change"))
        into.set(rowKey(entry), entry);
    return into;
  };
  return (change: StoredChange) => {
    const isOlder = low === null || change.id <= low;
    const next = isOlder ? read(all, change.id, low) : read(new Map(), change.id, null);
    if (isOlder) low = change.id;
    return {
      touched: isOlder ? change.patch.some((entry) => next.has(rowKey(entry))) : touchedLater(sql, change),
      next,
    };
  };
}

/** Who is no Member and changes something: kitshn by itself, and the installer (`KITSHN_APPROVALS_OFF`). */
export const NO_MEMBERS: ReadonlyMap<string, string> = new Map([
  ["kitshn", "kitshn"],
  ["installer", "The installer"],
]);
/** The name of whoever nobody can name any more. */
const GONE = "A deleted Member";
/**
 * The names of Members that are gone, from the changes that took them. Only for a reader of all changes, who can read the
 * deletion itself. The index `changes_members` holds only the changes of Members.
 */
export function goneNames(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  now: number,
  includeChanges: boolean,
): (id: string) => string {
  const names = new Map<string, string>();
  /** Newest first, and only as far as somebody looked for a name. One at a time, so that no statement stays open. */
  let below = Number.MAX_SAFE_INTEGER;
  return (id) => {
    const own = NO_MEMBERS.get(id);
    if (own !== undefined) return own;
    if (!includeChanges) return GONE;
    const app = goneApp(sql, graph, id);
    if (app !== null) return app;
    while (!names.has(id)) {
      const [row] = sql
        .exec<{ id: number; patch: string }>(
          `SELECT id, patch FROM changes WHERE ${CHANGES_MEMBERS} AND id < ? ORDER BY id DESC LIMIT 1`,
          below,
        )
        .toArray();
      if (row === undefined) break;
      below = row.id;
      for (const entry of safely(() => decodePatch(row.patch), [], "a change of Members"))
        if (entry.table === "members" && entry.before !== null && !names.has(entry.id)) {
          const member = toMember(entry.before.member as store.Member, entry.before.memberIds);
          names.set(entry.id, shownMembers(graph, [member], viewer, now)[0]!.name);
        }
    }
    return names.get(id) ?? GONE;
  };
}

function linkedAskOf({ sql, graph, viewer, now, shown }: HistoryContext, summary: string): LinkedAsk | null {
  const [, askId, duration] = summary.split(" ");
  if (askId === undefined || duration === undefined) return null;
  const ask = store.getAsk(sql, askId);
  if (ask === null) return null;
  const spec = safely(() => decodeSpec(ask.spec), null, `Ask ${askId}`);
  if (spec === null) return null;
  const told = typedFor(graph, ask, spec, viewer, now);
  return told({
    ...decisionDetails(graph, ask, spec, viewer, now),
    askId,
    op: spec.op,
    text: ownRequest(ask, spec, viewer)?.text ?? spec.text,
    intent: spec.intent,
    callerId: ask.caller,
    callerName: nameOf(shown, ask.caller),
    duration,
  });
}

function displaySummary(graph: Graph, summary: string, patch: readonly RowPatch[]): string {
  if (!summary.startsWith("member.attest t3:thread-")) return summary;
  const leaf = patch.find((row) => row.table === "members");
  const name = leaf && graph.members.get(leaf.id)?.name;
  return `member.attest ${name ?? "T3 thread"}`;
}

/** The share that a change made, changed or removed, as it was then. */
function shareOf(
  { graph, named }: Reading,
  op: string,
  patch: readonly RowPatch[],
  next: ReadonlyMap<string, RowPatch>,
): ShareChange | undefined {
  const entry = patch.find((each) => each.table === "wires");
  if ((op !== "wire.set" && op !== "wire.delete") || entry === undefined) return undefined;
  const after = wireAfter(graph, entry.id, next);
  const wire = after ?? entry.before;
  return wire
    ? {
        whoName: named(wire.who),
        targetKind: wire.targetKind,
        targetId: wire.targetId,
        before: entry.before?.level ?? null,
        after: after?.level ?? null,
      }
    : undefined;
}

function changeItems(reading: Reading, scope: Scope, filter: Filter, need: number, cursor: Cursor | null) {
  const { sql, graph } = reading;
  const later = laterTouches(sql);
  const own = reading.includeChanges ? null : seenOn(reading.shown, reading);
  const names = own ?? reading.shown;
  const controls = own ? controlsOf(reading) : null;
  /** The name that somebody had right after a change. They can have another one since. */
  const namedThen = (next: ReadonlyMap<string, RowPatch>) => (id: string) => {
    const then = next.get(rowKey({ table: "members", id }));
    if (then?.table !== "members" || then.before === null) return reading.named(id);
    const member = toMember(then.before.member as store.Member, then.before.memberIds);
    return shownMembers(graph, [member], reading.viewer, reading.now)[0]!.name;
  };
  // Match changeOp even when an old summary has no text after the op.
  const deploys = filter.category === "deploys";
  return scan<ChangeRow>(
    (bound) => {
      const [where, args] = boundSql("c.at", "c.id", bound);
      return sql
        .exec<ChangeRow>(
          `SELECT ${CHANGE_COLUMNS} FROM changes c WHERE ${where}
           ${deploys ? "AND (c.summary = ? OR c.summary GLOB ?)" : ""}
           ORDER BY c.at DESC, c.id DESC LIMIT ?`,
          ...args,
          ...(deploys ? [DEPLOY_CHANGE_OP, `${DEPLOY_CHANGE_OP} *`] : []),
          CHUNK,
        )
        .toArray();
    },
    (row): HistoryChangeItem | null => {
      // An answer and what somebody took back stand in their list as requests.
      if (own && /^(ask|request)\./.test(row.summary)) return null;
      const controlled = controls !== null && controlsAll(decodePlaces(row.places), controls, row.id);
      if (own && row.member !== reading.viewer && !controlled) return null;
      const patch = safely(() => decodePatch(row.patch), [], `change ${row.id}`);
      const change = { id: row.id, patch };
      const known = own ? later(change) : undefined;
      const mine = known === undefined || isOwn(reading, row.member, known.next);
      if (!mine && !controlled) return null;
      /** What somebody else did. Nobody but them and an owner reads who and what stands beside it. */
      const others = own !== null && !mine ? unseenIn(own, reading, patch) : null;
      const then = known ? namedThen(known.next) : reading.named;
      const context = { ...reading, named: others ? others.named(then) : then };
      const { cards, rooms, words } = patchTouches(graph, patch, context.named, known?.next);
      const actorName = others ? others.named(reading.named)(row.member) : reading.named(row.member);
      const actorId = others ? others.id(row.member) : row.member;
      const op = changeOp(row.summary);
      if (op === "request.cancel" || op === "request.disown") {
        const id = row.summary.split(" ").at(-1)!;
        // One line for one request. This one stays for whoever may not open its page, and once kitshn forgot it.
        if (scope.request(id)) return null;
      }
      // These change no row, so only their text names the card.
      if (/^(card\.look|site\.(\w*go_back|went_back|(un)?block_visitor)|github\.delete_run_logs)/.test(op))
        cards.push(row.summary.split(" ")[1]!);
      if (op === "request.cancel") {
        const [kind, id] = (row.summary.split(" ")[2] ?? "").split(/:(.*)/s);
        if (id) (kind === "room" ? rooms : cards).push(id);
      }
      const linkedAsk = op === "ask.answer" ? linkedAskOf(context, row.summary) : null;
      const there = (map: ReadonlyMap<string, unknown>) => (id: string) => !own || map.has(id);
      const touches = touchesOf(names, cards.filter(there(names.cards)), rooms.filter(there(names.rooms)), [
        ...words,
        row.undone_by === null ? "" : "undone",
        linkedAsk?.text ?? "",
        linkedAsk?.callerName ?? "",
      ]);
      const text = displaySummary(names, row.summary, patch);
      const summary = shownText(graph, others ? others.text(text) : text, context.viewer, context.now);
      if (!inScope(scope, actorId, touches, `${summary} ${changeText(summary, names, TIMES)} ${actorName}`))
        return null;
      const { touched, next } = known ?? later(change);
      const share = shareOf(context, op, patch, next);
      return {
        kind: "change",
        key: `change:${row.id}`,
        at: row.at,
        actorId,
        actorName,
        cardId: [...touches.cards][0] ?? null,
        roomId: [...touches.rooms][0] ?? null,
        changeId: String(row.id),
        op,
        summary,
        undoes: row.undoes === null ? null : String(row.undoes),
        undoneBy: row.undone_by === null ? null : String(row.undone_by),
        undoable:
          row.undo_blocked === null &&
          row.undone_by === null &&
          patch.length > 0 &&
          !touched &&
          !(own && hides(own, graph, patch, next)) &&
          !(others && !controlsNow(graph, { cards, rooms }, controls!)) &&
          !undoesNothing(sql, patch),
        linkedAsk,
        ...(share && { share }),
      };
    },
    filter,
    need,
    "change",
    cursor,
    scope.looks,
  );
}

// ── Jobs ────────────────────────────────────────────────────────────────────

function jobItems(context: Reading, scope: Scope, filter: Filter, need: number, cursor: Cursor | null) {
  const { sql, graph, reader } = context;
  // SQLite can match the partial index for either a single failure state or the whole disjunction.
  const states =
    filter.status === "failed"
      ? "AND (" + [...FAILED_JOB_STATES].map((state) => "state = " + sqlList([state])).join(" OR ") + ")"
      : filter.status === "running"
        ? "AND state IN (" + sqlList(ACTIVE_JOB_STATES) + ")"
        : "";
  const kind =
    filter.category === "deploys" || filter.category === "executions"
      ? `AND kind ${filter.category === "deploys" ? "IN" : "NOT IN"} (${sqlList([...DEPLOY_JOB_KINDS])})`
      : "";
  const sees = (cardId: string) => reader.cards === null || reader.cards.has(cardId);
  // A machine also has the Jobs that ran on it, and those are many of all Jobs. Any other card has only its own.
  const shownJob = jobsFor(context.graph, context.viewer, context.now);
  const { cardId } = scope;
  const card = cardId === null ? undefined : graph.cards.get(cardId);
  const own = card !== undefined && !isPlaceCard(card);
  return scan(
    (bound) => {
      const [where, args] = boundSql("created_at", "id", bound);
      return sql
        .exec<store.JobRow & { at: number }>(
          `SELECT *, created_at AS at FROM jobs
           WHERE ${SHOWN_JOB}
             ${states}
             ${kind}
             ${own ? "AND card_id = ?" : ""}
             AND ${where}
           ORDER BY created_at DESC, id DESC LIMIT ?`,
          ...shownJobArgs(reader),
          ...(own ? [cardId] : []),
          ...args,
          CHUNK,
        )
        .toArray();
    },
    (row): HistoryJobItem | null => {
      const job = shownJob(store.job(row));
      const callerName = context.named(job.caller);
      const exit =
        job.exitCode != null ? `exit ${job.exitCode}` : job.signal != null ? `signal ${job.signal}` : "";
      const touches = touchesOf(
        graph,
        [job.cardId, job.placeId].filter((id) => id !== null),
        [],
        [job.state, exit],
        sees,
      );
      if (!inScope(scope, job.caller, touches, `${job.kind} ${job.summary ?? ""} ${callerName}`)) return null;
      const card = job.cardId === null || !sees(job.cardId) ? undefined : graph.cards.get(job.cardId);
      return {
        kind: "job",
        key: `job:${job.id}`,
        at: job.createdAt,
        actorId: job.caller,
        actorName: callerName,
        cardId: job.cardId,
        roomId: card?.roomId ?? null,
        job: {
          execution: jobExecution(job),
          jobId: job.id as never,
          kind: job.kind,
          state: job.state,
          cardId: job.cardId as CardId | null,
          placeId: job.placeId as CardId | null,
          caller: job.caller as MemberId,
          callerName,
          summary: job.summary,
          exitCode: job.exitCode ?? null,
          signal: job.signal ?? null,
          createdAt: job.createdAt,
          endedAt: job.endedAt ?? null,
          progress: job.progress,
          ...(job.builds && { builds: job.builds }),
        },
      };
    },
    filter,
    need,
    "job",
    cursor,
    scope.looks,
  );
}

// ── Asks ────────────────────────────────────────────────────────────────────

/**
 * Whether the approval of this Ask wrote an `ask.answer` change: that change shows it, once. Its ID ends the summary or
 * stands before a space, and "!" is the next character after the space. An OR would keep SQLite from the index.
 */
export const answeredByChange = (sql: SqlStorage, id: string): boolean =>
  sql
    .exec(
      "SELECT 1 FROM changes WHERE summary GLOB 'ask.answer *' AND summary >= ?1 AND summary < ?1 || '!' LIMIT 1",
      `ask.answer ${id}`,
    )
    .toArray().length > 0;

function askItems(context: Reading, scope: Scope, filter: Filter, need: number, cursor: Cursor | null) {
  const { sql, graph, viewer, now, includeChanges } = context;
  // askState can turn a pending Ask into an expired one before the sweep. Without its name SQLite takes the index of the
  // states, reads all of them for each step and sorts.
  const states =
    filter.status === "failed" ? UNAPPROVED_ASKS : filter.status === "running" ? "state = 'pending'" : null;
  return scan(
    (bound) => {
      const [where, args] = boundSql("created_at", "id", bound);
      return sql
        .exec<store.AskRow & { at: number }>(
          `SELECT *, created_at AS at FROM asks ${filter.status === "failed" ? "INDEXED BY asks_unapproved" : ""} WHERE ${where}
           AND ${states ?? NEWEST_FIRST}
           ORDER BY created_at DESC, id DESC LIMIT ?`,
          ...args,
          CHUNK,
        )
        .toArray();
    },
    (row): HistoryAskItem | null => {
      const ask = store.ask(row);
      // The rule of `GET /api/asks/<askId>`: the caller and those who answer it; an admin reads every Ask.
      const own = ask.caller === viewer && viewer !== EVERYONE_MEMBER_ID;
      const readable = own || readsAsk(graph, ask, viewer, now);
      if (!includeChanges && !readable) return null;
      const spec = safely(() => decodeSpec(ask.spec), null, `Ask ${ask.id}`);
      if (spec === null) return null;
      const mine = ownRequest(ask, spec, viewer);
      const target = mine === null ? askTarget(spec) : undefined;
      const cardId = target?.targetKind === "card" ? target.targetId : null;
      const roomId = target?.targetKind === "room" ? target.targetId : null;
      const callerName = context.named(ask.caller);
      const approverName = mine?.approver ?? context.named(ask.approver);
      const state = ask.state === "pending" ? askState(sql, graph, ask, now) : ask.state;
      const canceled = state === "denied" && spec.answer === null;
      // A newer request took its place, or the app that it asked for exists now.
      const instead = spec.exists === true || spec.replaced === true;
      const ended = state === "expired" ? endOf(sql, graph, ask, spec, now) : null;
      const changed = state === "expired" && (instead || ended === "changed" || ended === "paused");
      const told = typedFor(graph, ask, spec, viewer, now, state === "expired");
      const text = told(mine?.text ?? spec.text);
      const intent = told(spec.intent);
      const touches = touchesOf(graph, cardId === null ? [] : [cardId], roomId === null ? [] : [roomId], [
        approverName,
        canceled ? "canceled" : changed ? "changed" : state,
      ]);
      if (!inScope(scope, ask.caller, touches, `${spec.op} ${text} ${intent ?? ""} ${callerName}`))
        return null;
      if (ask.state === "approved" && scope.shownAsChange(row.id)) return null;
      return told({
        ...decisionDetails(graph, ask, spec, viewer, now),
        kind: "ask",
        key: `ask:${ask.id}`,
        at: ask.createdAt,
        actorId: ask.caller,
        actorName: callerName,
        cardId,
        roomId: roomId ?? (cardId === null ? null : (graph.cards.get(cardId)?.roomId ?? null)),
        askId: ask.id,
        state,
        canceled,
        ...(changed ? { changed } : {}),
        ...(ended === "paused" ? { endedByPause: true } : {}),
        readable,
        op: spec.op,
        text,
        intent,
        approverId: mine?.approver ?? ask.approver,
        approverName,
        answeredBy: spec.answer === null ? null : (mine?.approver ?? spec.answer.by),
        answeredByName: spec.answer === null ? null : (mine?.approver ?? context.named(spec.answer.by)),
        requestedDuration: spec.requestedDuration,
        chosenDuration: spec.answer?.duration ?? null,
        expiresAt: ask.expiresAt,
      });
    },
    filter,
    need,
    "ask",
    cursor,
    scope.looks,
  );
}

/** The states of a request of several people in the words of an ordinary one. */
const ASK_STATE = {
  pending: "pending",
  ready: "approved",
  consumed: "approved",
  denied: "denied",
  cancelled: "denied",
  stale: "expired",
  expired: "expired",
} as const satisfies Record<RequestView["state"], HistoryAskItem["state"]>;
const joined = (names: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);

/** A request of several people as a row: never more than its page shows this viewer. */
function requestItem(
  { viewer }: HistoryContext,
  scope: Omit<Scope, "request" | "shownAsChange" | "audiences" | "looked">,
  view: RequestView,
  /** null: the viewer does not see the card. */
  roomOf: (card: CardId) => string | null,
): HistoryAskItem | null {
  const [kind, target = ""] = view.target.split(", ")[0]!.split(/:(.*)/s);
  const cardId = kind === "card" ? target : null;
  const roomId = kind === "room" ? target : cardId === null ? null : roomOf(cardId as CardId);
  const names = view.names ?? { caller: view.caller, target: "" };
  const people = view.rows.filter((row) => row.kind === "approval");
  const approvers = joined(people.map(({ label }) => label));
  const state = ASK_STATE[view.state];
  const canceled = view.state === "cancelled";
  const changed = view.state === "stale";
  // The page does not say who denied it, so a row does not call that person an approver.
  const approved = state === "denied" && !canceled ? [] : people.filter(({ answered }) => answered);
  const touches: Touches = {
    cards: new Set(cardId === null ? [] : [cardId]),
    rooms: new Set(roomId === null ? [] : [roomId]),
    words: [
      names.target,
      approvers,
      canceled ? "canceled" : changed ? "changed" : state,
      view.takenBackBy ?? "",
    ].join(" "),
  };
  const text = `${view.op} ${view.text} ${view.intent ?? ""} ${names.caller}`;
  if (!inScope(scope, view.caller, touches, text)) return null;
  return {
    kind: "ask",
    key: `ask:${view.id}`,
    at: view.expiresAt - ASK_TTL_MS,
    actorId: view.caller,
    actorName: names.caller,
    cardId,
    roomId,
    askId: view.id,
    several: true,
    state,
    canceled,
    ...(changed ? { changed } : {}),
    ...(view.endedByPause ? { endedByPause: true } : {}),
    ...(changed && view.why ? { why: view.why } : {}),
    readable: true,
    op: view.op,
    text: view.text,
    intent: view.intent ?? null,
    effects: view.effects,
    approverId: "",
    approverName: approvers,
    answeredBy: approved.length ? "" : null,
    answeredByName: approved.length ? joined(approved.map(({ label }) => label)) : null,
    requestedDuration: "once",
    chosenDuration: null,
    expiresAt: view.expiresAt,
    ...(view.caller === viewer && view.originDevice !== null && view.login?.current !== true
      ? { from: view.originDevice, ...(view.login ? { another: true as const } : {}) }
      : {}),
    ...(view.takenBackBy === undefined ? {} : { takenBackBy: view.takenBackBy }),
    ...(view.disowned ? { disowned: true } : {}),
  };
}

function requestItems(
  context: HistoryContext,
  scope: Scope,
  filter: Filter,
  need: number,
  cursor: Cursor | null,
): Found {
  if (!context.requests) return { items: [], stopped: null };
  if (scope.looked.all && cursor === null)
    return {
      items: [...scope.looked.items.values()]
        .filter((item) => item !== null)
        .filter((item) => inCategory(item, filter.category) && hasStatus(item, filter.status)),
      stopped: null,
    };
  const which = filter.status === "running" ? "open" : filter.status === "failed" ? "failed" : "all";
  // Its page and `ask.read` count the time from the end as well.
  const bound = boundFor("ask", cursor);
  const [where, args] = boundSql("expires_at", "id", bound && { ...bound, at: bound.at + ASK_TTL_MS });
  const out: HistoryItem[] = [];
  let looks = 0;
  let last: Cursor | null = null;
  for (const { id, expires } of requestsFor(context.sql, scope.audiences(), which, [where, args])) {
    // One more follows, so the page ends at the one before.
    if (looks++ >= scope.looks) return { items: out, stopped: last };
    last = { at: expires - ASK_TTL_MS, rank: RANK.ask, id };
    const item = scope.request(id, true);
    if (item !== null && inCategory(item, filter.category) && hasStatus(item, filter.status)) out.push(item);
    if (out.length >= need) return { items: out, stopped: null };
  }
  if (which === "all" && cursor === null) scope.looked.all = true;
  return { items: out, stopped: null };
}

// ── GET /api/history ────────────────────────────────────────────────────────

const oneOf = <T extends string>(list: readonly T[], value: string | null, fallback: T): T | null =>
  value === null ? fallback : (list as readonly string[]).includes(value) ? (value as T) : null;

export function history(request: Request, source: HistoryContext): Response {
  const url = new URL(request.url);
  const param = (name: string) => {
    const value = url.searchParams.get(name);
    return value === null || value === "" ? null : value;
  };
  const rawLimit = param("limit");
  const limit = rawLimit === null ? PAGE_DEFAULT : Number(rawLimit);
  const category = oneOf<HistoryCategory>(HISTORY_CATEGORIES, param("category"), "all");
  const status = oneOf<HistoryStatus>(HISTORY_STATUSES, param("status"), "all");
  const counts = oneOf(["true", "false"], param("counts"), "true");
  const before = param("before");
  const cursor = before === null ? null : parseCursor(before);
  const q = param("q");
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > PAGE_MAX ||
    category === null ||
    status === null ||
    counts === null ||
    (before !== null && cursor === null) ||
    (q !== null && q.length > HISTORY_QUERY_MAX)
  )
    return error(
      400,
      "invalid",
      `limit is 1 to ${PAGE_MAX}; category is one of ${HISTORY_CATEGORIES.join(", ")}; status is one of ` +
        `${HISTORY_STATUSES.join(", ")}; counts is true or false; before is the next cursor of a page; q is at most ${HISTORY_QUERY_MAX} characters.`,
    );
  const operation =
    status === "failed" ? "history.failed" : category === "deploys" ? "history.deploys" : "history";
  return sampleSql(source.sql, operation, (sql, json) => {
    const { graph, viewer, now, shown, includeChanges } = source;
    const gone = goneNames(sql, graph, viewer, now, includeChanges);
    const named = (id: string) => shown.members.get(id)?.name ?? gone(id);
    const context: Reading = { ...source, sql, named };
    const about = {
      cardId: param("cardId"),
      rooms: scopeRooms(context.graph, param("roomId")),
      actor: param("actor"),
      q: q === null ? null : q.toLowerCase(),
      looks: q === null ? HISTORY_LOOKS : SEARCH_LOOKS,
    };
    // The page and both counts look at each request once.
    const requests = new Map<string, HistoryAskItem | null>();
    let mine: readonly string[] | undefined;
    const audiences = () => (mine ??= audiencesFor(sql, context.graph, context.viewer));
    // The ordinary map leaves out the shares that need several people, so it does not show every card that somebody sees.
    let map: ReadonlySet<string> | undefined;
    const seen = () => {
      const { visible } = policyMap(identitySnapshot(sql), context.viewer, context.now);
      return new Set<string>(visible.cards.map(({ id }) => id));
    };
    const roomOf = (id: CardId) => {
      const { graph, viewer, now } = context;
      const card = graph.cards.get(id);
      if (!card) return null;
      return seesTarget(graph, viewer, cardTarget(id), now) || (map ??= seen()).has(id) ? card.roomId : null;
    };
    const scope: Scope = {
      ...about,
      audiences,
      looked: { items: requests, all: false },
      request: (id, listed) => {
        const known = requests.get(id);
        if (known !== undefined) return known;
        const item = safely(
          () => {
            // Whoever it is not for costs one row, also where a change names it.
            const view =
              context.requests && (listed || isFor(sql, id, audiences())) ? context.requests(id) : null;
            return view && requestItem(context, about, view, roomOf);
          },
          null,
          `request ${id}`,
        );
        requests.set(id, item);
        return item;
      },
      // Even a filtered-out change replaces its Ask.
      shownAsChange: (id) => context.includeChanges && answeredByChange(sql, id),
    };
    const filter: Filter = {
      category,
      status: category === "failures" && status === "all" ? "failed" : status,
    };
    const changes =
      (status === "all" || status === "undoable") && category !== "executions" && category !== "failures";
    const jobsOrAsks =
      status !== "undoable" && category !== "map" && !(category === "failures" && status === "running");
    const need = limit + 1;
    const found = [
      ...(changes ? [changeItems(context, scope, filter, need, cursor)] : []),
      ...(jobsOrAsks && category !== "access" ? [jobItems(context, scope, filter, need, cursor)] : []),
      ...(jobsOrAsks ? [askItems(context, scope, filter, need, cursor)] : []),
      ...(jobsOrAsks ? [requestItems(context, scope, filter, need, cursor)] : []),
    ];
    // Nobody looked at the rows of a source that stopped, so nothing older than its stop can stand on this page.
    const [stop = null] = found
      .flatMap(({ stopped }) => (stopped === null ? [] : [stopped]))
      .sort(comparePlaces);
    const merged = found
      .flatMap(({ items }) => items)
      .filter((item) => stop === null || comparePlaces(placeOf(item), stop) <= 0)
      .sort(compare);
    const items = merged.slice(0, limit);
    const last = items.at(-1);
    const next = merged.length > limit && last !== undefined ? placeOf(last) : stop;
    // It looks for one more than the panel shows, and then the panel says "more".
    const count = (status: "running" | "failed"): Counted => {
      const filter = { category: "all", status } as const;
      const enough = COUNTED + 1;
      const each = [
        jobItems(context, scope, filter, enough, null),
        askItems(context, scope, filter, enough, null),
        requestItems(context, scope, filter, enough, null),
      ];
      const all = each.reduce((sum, { items }) => sum + items.length, 0);
      return {
        count: Math.min(all, COUNTED),
        more: all > COUNTED || each.some(({ stopped }) => stopped !== null),
      };
    };
    const countBoth = () => {
      const [running, failed] = [count("running"), count("failed")];
      return {
        running: running.count,
        failed: failed.count,
        ...(running.more ? { moreRunning: true as const } : {}),
        ...(failed.more ? { moreFailed: true as const } : {}),
      };
    };
    const answer: HistoryResponse = {
      kept: store.historyKept(sql),
      items,
      next: next === null ? null : cursorText(next),
      includeChanges: context.includeChanges,
      // The counts cover the whole scope, so a later page (`before`) leaves them to the first page.
      counts: cursor !== null || counts === "false" ? null : countBoth(),
    };
    return json(answer);
  });
}

// ── GET /api/changes/<id> ───────────────────────────────────────────────────

/** A Member as the reader of the change may see it. */
type ShownMember = (member: Member) => Member;

/** With combined requirements, which `toWire` leaves out. */
const wireRow = ({ requirements, ...wire }: store.Wire & { readonly requirements?: readonly unknown[] }) => ({
  ...toWire(wire),
  ...(requirements === undefined ? {} : { requirements }),
});

/** The live row of a patch entry, in the shape of the graph. */
function liveRow(sql: SqlStorage, entry: RowPatch, shown: ShownMember): ChangePatchDiff["after"] {
  switch (entry.table) {
    case "rooms": {
      const row = store.getRoom(sql, entry.id);
      return row === null ? null : toRoom(row);
    }
    case "cards": {
      const row = store.getCard(sql, entry.id);
      if (row === null) return null;
      const { capabilities: _, ...card } = toCard(row);
      return card;
    }
    case "card_capabilities":
      return store.getCapability(sql, entry.cardId, entry.capability as CapabilityKey);
    case "wires": {
      const row = store.recordedWire(sql, entry.id);
      return row === null ? null : wireRow(row);
    }
    case "members": {
      const row = store.getMember(sql, entry.id);
      return row === null ? null : shown(toMember(row, store.membersOf(sql, entry.id)));
    }
  }
}

/** A stored `before` row in the shape of the graph. */
function graphRow(entry: RowPatch, shown: ShownMember): ChangePatchDiff["before"] {
  if (entry.before === null) return null;
  switch (entry.table) {
    case "rooms":
      return toRoom(entry.before);
    case "cards": {
      const { capabilities: _, ...card } = toCard({ ...entry.before, capabilities: {} });
      return card;
    }
    case "card_capabilities":
      return entry.before;
    case "wires":
      return wireRow(entry.before);
    case "members":
      return shown(toMember(entry.before.member as store.Member, entry.before.memberIds));
  }
}

/**
 * The states of one row of an own change as its viewer reads them on the map (`own`), or null: they do not see what it
 * is about any more. What is gone shows, except its settings.
 */
function asSeen(
  own: Graph,
  { graph, viewer, now }: Pick<HistoryContext, "graph" | "viewer" | "now">,
  entry: RowPatch,
  next: ReadonlyMap<string, RowPatch>,
  states: readonly ChangePatchDiff["before"][],
): readonly ChangePatchDiff["before"][] | null {
  if (hides(own, graph, [entry], next)) return null;
  if (entry.table !== "card_capabilities") return states;
  const card = own.cards.get(entry.cardId);
  if (!card) return null;
  const key = entry.capability as CapabilityKey;
  const seen = new Set(own.cards.keys());
  const shown = (capabilities: Card["capabilities"]) =>
    shownCard(graph, viewer, { ...card, capabilities }, now, seen).capabilities[key] ?? null;
  return states.map((state) => state && shown({ [key]: state } as Card["capabilities"]));
}

/** One state of a row that somebody else changed, where each ID that the reader does not see on their map is hidden. */
function withoutUnseen(
  { table }: RowPatch,
  state: ChangePatchDiff["before"] | undefined,
  shown: (id: string) => string,
): ChangePatchDiff["before"] {
  if (!state) return null;
  if (table === "cards") {
    const card = state as Omit<Card, "capabilities">;
    return {
      ...card,
      placeId: card.placeId && (shown(card.placeId) as CardId),
      links: card.links.filter(({ toCardId }) => shown(toCardId) === toCardId),
    } as ChangePatchDiff["before"];
  }
  if (table !== "wires") return state;
  const wire = state as ReturnType<typeof wireRow>;
  const requirements = (wire.requirements as readonly WireRequirement[] | undefined)?.map((row) =>
    row.kind === "approval" ? { ...row, memberId: shown(row.memberId) } : row,
  );
  return {
    ...wire,
    who: shown(wire.who),
    asks: wire.asks && shown(wire.asks),
    ...(requirements && { requirements }),
  } as ChangePatchDiff["before"];
}

/**
 * One change with the state of each row before and after it. `after` is the `before` of the next change that touched
 * the row, else the live row. Only rows of `rooms`, `cards`, `card_capabilities`, `wires` and `members` are ever in a
 * patch, never a value of a card, so never a secret.
 */
export async function changeDetail(
  context: Pick<HistoryContext, "sql" | "graph" | "viewer" | "now" | "includeChanges"> & {
    /** Why kitshn would refuse a call now, or null (`refusalOf`). */
    readonly refusal: (call: LocalCall) => Promise<OpError | null>;
  },
  rawId: string,
): Promise<Response> {
  const { sql, graph } = context;
  const names = shownGraph(graph, context.viewer, context.now);
  const shown: ShownMember = (member) => shownMembers(graph, [member], context.viewer, context.now)[0]!;
  const id = Number(rawId);
  const [row] = Number.isSafeInteger(id)
    ? sql.exec<ChangeRow>(`SELECT ${CHANGE_COLUMNS} FROM changes c WHERE c.id = ?`, id).toArray()
    : [];
  const patch = row && decodePatch(row.patch);
  const later = patch && laterTouches(sql)({ id, patch });
  const mine = row && later && (context.includeChanges || isOwn(context, row.member, later.next));
  const controls = row && !mine ? controlsOf(context) : null;
  if (!row || !later || !(mine || controlsAll(decodePlaces(row.places), controls!, row.id)))
    return error(404, "not-found", `No change ${rawId}.`);
  const own = context.includeChanges ? null : seenOn(graph, context);
  const others = own && !mine ? unseenIn(own, context, patch) : null;
  const entries = patch.flatMap((entry): ChangePatchDiff[] => {
    const then = later.next.get(rowKey(entry));
    const both = [
      graphRow(entry, shown),
      then === undefined ? liveRow(sql, entry, shown) : graphRow(then, shown),
    ];
    const states = own ? asSeen(own, context, entry, later.next, both) : both;
    if (states === null) return [];
    if (others && entry.table === "members") return [];
    const [before, after] = others ? states.map((state) => withoutUnseen(entry, state, others.id)) : states;
    return [
      {
        table: entry.table,
        id: entry.id,
        ...(entry.table === "card_capabilities"
          ? { cardId: entry.cardId, capability: entry.capability }
          : {}),
        before,
        after,
      } as ChangePatchDiff,
    ];
  });
  const undoneBy = row.undone_by === null ? null : String(row.undone_by);
  // The Undo itself says it, and that can tell how the thing is now. A passkey is no reason: the page asks for it.
  // It asks what would refuse it only for somebody who may do it, because the answer says how the thing is.
  const unseen =
    own !== null &&
    (hides(own, graph, patch, later.next) ||
      (others !== null && !controlsNow(graph, patchTouches(graph, patch, String, later.next), controls!)));
  const refused =
    undoneBy === null && !unseen
      ? await context.refusal({ op: "change.undo", input: { changeId: String(id) as ChangeId } })
      : null;
  const blocked =
    undoneBy !== null
      ? `Already undone by change #${undoneBy}.`
      : unseen
        ? others !== null && !hides(own!, graph, patch, later.next)
          ? "You do not control this any more. Ask an owner to undo it."
          : "This is about something that you do not see any more. Ask an owner to undo it."
        : refused === null || refused.code === "passkey"
          ? null
          : refused.message;
  const gone = goneNames(sql, graph, context.viewer, context.now, context.includeChanges);
  const named = (member: string) => names.members.get(member)?.name ?? gone(member);
  const text = displaySummary(own ?? names, row.summary, patch);
  const detail: ChangeDetail = {
    id: String(row.id),
    at: row.at,
    member: others ? others.id(row.member) : row.member,
    memberName: others ? others.named(named)(row.member) : named(row.member),
    summary: shownText(graph, others ? others.text(text) : text, context.viewer, context.now),
    undoes: row.undoes === null ? null : String(row.undoes),
    undoneBy,
    undoable: blocked === null,
    undoBlockedReason: blocked,
    isLatestForRows: !later.touched,
    entries,
  };
  return Response.json(detail);
}
