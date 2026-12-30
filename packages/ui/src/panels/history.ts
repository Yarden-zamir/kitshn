// Pure helpers of the History panel: day groups, times and durations, the tag and icon of each entry, the search over
// loaded entries, and the access diff of one change for `MatrixDiff`.
import {
  GraphError,
  buildGraph,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
  type Wire,
  type WireId,
  isRecord,
} from "@kitshn/core/client";
import {
  categoriesOf,
  matchesWords,
  type ChangeDetail,
  type HistoryAskItem,
  type HistoryItem,
  type HistoryKept,
} from "@kitshn/core/history";
import type { IconName } from "../primitives/Icons.tsx";
import type { TagTone } from "../primitives/Tag.tsx";
import { formatChangeText } from "../rooms/EntityText.tsx";
import { cardFace, cardTitle, memberName } from "../rooms/face.ts";
import { tierDiff, wireText, type TierDiff } from "../rooms/impact.ts";
import { exitText } from "../rooms/jobs.ts";

export { fullTime } from "../lib/format.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The approval page of an Ask. In `?demo=1` the link keeps the demo, so `/ask` reads the demo queue and never calls the
 * Worker.
 */
export function askHref(
  askId: string,
  search = typeof window === "undefined" ? "" : window.location.search,
): string {
  const demo = new URLSearchParams(search).get("demo") === "1";
  return `/ask/${encodeURIComponent(askId)}${demo ? "?demo=1" : ""}`;
}
/** The page of a request in History. Several people decide on a page of their own. */
export function requestHref({ askId, several }: Pick<HistoryAskItem, "askId" | "several">, search?: string) {
  const page = askHref(askId, search);
  return several ? page + (page.includes("?") ? "&" : "?") + "request=1" : page;
}
/** What a row says of a request beyond its state: where it came from, and why it ended. */
export const requestNotes = ({
  from,
  takenBackBy,
  disowned,
  endedByPause,
}: HistoryAskItem): readonly string[] => [
  ...(from === undefined ? [] : [`from ${from}`]),
  ...(takenBackBy === undefined ? [] : [`taken back by ${takenBackBy}`]),
  ...(disowned ? ["not sent by them"] : []),
  ...(endedByPause ? ["ended with a Pause"] : []),
];

export interface DayGroup {
  readonly label: string;
  readonly items: readonly HistoryItem[];
}

const startOfDay = (at: number) => {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/** `Today`, `Yesterday`, `Dec 5`, or `Dec 5, 2025` in another year: local calendar days. */
export function dayLabel(at: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Entries that come newest first, grouped by their local day. */
export function groupByDay(items: readonly HistoryItem[], now: number): DayGroup[] {
  const groups: { label: string; items: HistoryItem[] }[] = [];
  for (const item of items) {
    const label = dayLabel(item.at, now);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** `just now`, `4m ago`, `3h ago`, `2d ago`. */
export function ago(at: number, now: number): string {
  const ms = Math.max(0, now - at);
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ago`;
  return `${Math.floor(ms / DAY)}d ago`;
}

/** `850ms`, `14.2s`, `1m 08s`, `2h 05m`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < MINUTE) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < HOUR)
    return `${Math.floor(ms / MINUTE)}m ${String(Math.floor((ms % MINUTE) / 1000)).padStart(2, "0")}s`;
  return `${Math.floor(ms / HOUR)}h ${String(Math.floor((ms % HOUR) / MINUTE)).padStart(2, "0")}m`;
}

/** The tag of an entry: its state in words and color. None for a plain change. */
export function statusTag(item: HistoryItem): { readonly text: string; readonly tone: TagTone } | null {
  switch (item.kind) {
    case "change":
      if (item.undoneBy !== null) return { text: "UNDONE", tone: "stone" };
      return item.undoes !== null ? { text: "UNDO", tone: "violet" } : null;
    case "ask":
      if (item.canceled) return { text: "CANCELED", tone: "stone" };
      if (item.endedByPause) return { text: "ENDED", tone: "warning" };
      if (item.changed) return { text: "CHANGED", tone: "warning" };
      return {
        text: item.state.toUpperCase(),
        tone: ({ pending: "warning", approved: "green", denied: "coral", expired: "warning" } as const)[
          item.state
        ],
      };
    case "job": {
      const { job } = item;
      // The machine gave no answer, so nobody knows whether it runs.
      if (job.execution.state === "unconfirmed") return { text: "NOT CONFIRMED", tone: "warning" };
      if (job.state === "queued" || job.state === "running")
        return { text: job.state.toUpperCase(), tone: "info" };
      if (job.state === "lost") return { text: "LOST", tone: "warning" };
      if (job.state === "canceled") return { text: "CANCELED", tone: "stone" };
      const exit = exitText(job);
      const failed = job.state === "failed";
      return { text: (exit ?? job.state).toUpperCase(), tone: failed ? "coral" : "green" };
    }
  }
}

/** The fill and icon of the tile in front of an entry. */
export function tileOf(item: HistoryItem): { readonly tone: TagTone | "raised"; readonly icon: IconName } {
  const tag = statusTag(item);
  const tone = tag === null || tag.tone === "stone" ? "raised" : tag.tone;
  switch (item.kind) {
    case "change":
      return {
        tone: item.undoes !== null ? "violet" : "raised",
        icon: categoriesOf(item).has("access") ? "key" : "card",
      };
    case "ask":
      return { tone, icon: "bell" };
    case "job":
      return {
        tone,
        icon:
          item.job.kind === "backup" || item.job.kind === "restore"
            ? "database"
            : ["deploy", "teardown", "rollback", "restart"].includes(item.job.kind)
              ? "cloud"
              : "bolt",
      };
  }
}

/** How long a job ran, or ran so far; null when it never started. */
export function jobDuration(item: HistoryItem, now: number): number | null {
  if (item.kind !== "job") return null;
  const end = item.job.endedAt ?? (item.job.state === "running" ? now : null);
  return end === null ? null : end - item.job.createdAt;
}

/** The words of an entry that the search box matches, beyond what the Worker matched. */
export function searchText(item: HistoryItem, graph: Graph): string {
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  const room = item.roomId === null ? undefined : graph.rooms.get(item.roomId as RoomId);
  const own =
    item.kind === "change"
      ? `${item.summary} ${formatChangeText(item.summary, graph)} ${item.linkedAsk?.text ?? ""}`
      : item.kind === "job"
        ? `${item.job.kind} ${item.job.state} ${item.job.summary ?? ""}`
        : `${item.op} ${item.text} ${item.intent ?? ""} ${item.changed ? "changed" : item.state}`;
  return `${own} ${memberName(graph, item.actorId, item.actorName)} ${item.actorName} ${card ? cardFace(card).title : ""} ${room?.name ?? ""}`.toLowerCase();
}

export const matches = (item: HistoryItem, graph: Graph, needle: string) =>
  needle === "" || matchesWords(searchText(item, graph), needle);

// ── The access diff of one change ───────────────────────────────────────────

type Row = Room | Card | Wire | Member;

/** `graph` with the rows of a change set to one side (`before` or `after`); null when that graph does not build. */
function graphWith(graph: Graph, detail: ChangeDetail, side: "before" | "after"): Graph | null {
  const rooms = new Map(graph.rooms);
  const cards = new Map(graph.cards);
  const wires = new Map(graph.wires);
  const members = new Map(graph.members);
  const put = <K, V extends Row>(map: Map<K, V>, id: K, row: V | null) => {
    if (row === null) map.delete(id);
    else map.set(id, row);
  };
  for (const entry of detail.entries) {
    switch (entry.table) {
      case "rooms":
        put(rooms, entry.id as RoomId, entry[side]);
        break;
      case "cards": {
        // The card row comes back with the capabilities that the graph holds; each capability is an entry of its own.
        const row = entry[side];
        const current = cards.get(entry.id as CardId);
        put(
          cards,
          entry.id as CardId,
          row === null ? null : ({ ...row, capabilities: current?.capabilities ?? {} } as Card),
        );
        break;
      }
      case "card_capabilities": {
        const current = cards.get(entry.cardId as CardId);
        if (current === undefined) break;
        const { [entry.capability]: _, ...rest } = current.capabilities as Record<string, unknown>;
        const value = entry[side];
        cards.set(current.id, {
          ...current,
          capabilities: (value === null
            ? rest
            : { ...rest, [entry.capability]: value }) as Card["capabilities"],
        });
        break;
      }
      case "wires":
        put(wires, entry.id as WireId, entry[side]);
        break;
      case "members":
        put(members, entry.id as MemberId, entry[side]);
        break;
    }
  }
  try {
    return buildGraph({
      rooms: [...rooms.values()],
      cards: [...cards.values()],
      wires: [...wires.values()],
      members: [...members.values()],
    });
  } catch (error) {
    if (error instanceof GraphError) return null;
    throw error;
  }
}

/** Whether a change touches access: a Wire, the Room of a card, or the parent of a Room. */
export function touchesAccess(detail: ChangeDetail): boolean {
  return detail.entries.some(
    (entry) =>
      entry.table === "wires" ||
      // A set that gains or loses a Member moves the access of every card that a Wire of the set reaches.
      entry.table === "members" ||
      (entry.table === "cards" && entry.before?.roomId !== entry.after?.roomId) ||
      (entry.table === "rooms" && entry.before?.parentRoomId !== entry.after?.parentRoomId),
  );
}

/** The cards whose access a change may move: its cards, the targets of its Wires, the cards in its Rooms. */
function affectedCards(graph: Graph, detail: ChangeDetail): Card[] {
  const cards = new Set<string>();
  const rooms = new Set<string>();
  for (const entry of detail.entries) {
    if (entry.table === "cards") cards.add(entry.id);
    if (entry.table === "rooms") rooms.add(entry.id);
    if (entry.table === "wires")
      for (const wire of [entry.before, entry.after])
        if (wire !== null) (wire.targetKind === "card" ? cards : rooms).add(wire.targetId);
    if (entry.table === "members")
      for (const wire of graph.wires.values())
        if (wire.who === entry.id) (wire.targetKind === "card" ? cards : rooms).add(wire.targetId);
  }
  for (const room of graph.rooms.values())
    if (room.parentRoomId !== null && rooms.has(room.parentRoomId)) rooms.add(room.id);
  return [...graph.cards.values()].filter((card) => cards.has(card.id) || rooms.has(card.roomId));
}

export interface ChangeAccessDiff {
  readonly after: Graph;
  readonly diff: TierDiff;
}

/**
 * The matrix diff of a change: who held each tier of its cards before it, and after (`undo`: the other way round, what
 * an Undo would do). Known limit: the other Wires of
 * the map are today's, so an old change reads against the Rooms as they are now (the panel says so).
 */
export function changeDiff(
  graph: Graph,
  detail: ChangeDetail,
  direction: "do" | "undo" = "do",
  now: number = detail.at,
): ChangeAccessDiff | null {
  if (!touchesAccess(detail)) return null;
  const sides = direction === "do" ? (["before", "after"] as const) : (["after", "before"] as const);
  const before = graphWith(graph, detail, sides[0]);
  const after = graphWith(graph, detail, sides[1]);
  if (before === null || after === null) return null;
  const cards = affectedCards(after, detail).filter((card) => before.cards.has(card.id));
  if (cards.length === 0) return null;
  return { after, diff: tierDiff(before, after, cards, now) };
}

/** One changed field of a row: its name and the text of its value before and after. */
export interface FieldChange {
  readonly field: string;
  readonly before: string | null;
  readonly after: string | null;
}

const text = (value: unknown): string | null =>
  value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value);

const ROW_NOUN = {
  rooms: "Room",
  cards: "Card",
  members: "Member",
};

function changeLabel(entry: ChangeDetail["entries"][number], graph: Graph): string {
  if (entry.table === "card_capabilities")
    return `Capability ${entry.capability} on ${cardTitle(graph, entry.cardId)}`;
  if (entry.table === "wires") {
    const wire = entry.after ?? entry.before;
    return wire ? wireText(graph, wire) : `Wire ${entry.id}`;
  }
  return `${ROW_NOUN[entry.table]} ${entry.after?.name || entry.before?.name || entry.id}`;
}

/** The fields that differ between the two sides of each row, with `body` fields flattened one level. */
export function fieldChanges(
  detail: ChangeDetail,
  graph: Graph,
): { readonly id: string; readonly label: string; readonly fields: FieldChange[] }[] {
  return detail.entries.map((entry) => {
    const flat = (row: object | null): Record<string, unknown> => {
      if (row === null) return {};
      const { body, ...rest } = row as Record<string, unknown>;
      const nested = isRecord(body)
        ? Object.fromEntries(Object.entries(body).map(([key, value]) => [`body.${key}`, value]))
        : body === undefined
          ? {}
          : { body };
      return { ...rest, ...nested };
    };
    const before = flat(entry.before);
    const after = flat(entry.after);
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((field) => field !== "id" && text(before[field]) !== text(after[field]))
      .map((field) => ({ field, before: text(before[field]), after: text(after[field]) }));
    const verb = entry.before === null ? "created" : entry.after === null ? "deleted" : "changed";
    const label = changeLabel(entry, graph);
    return { id: entry.id, label: `${label} ${verb}`, fields };
  });
}

export const JOB_VERB: Readonly<Record<string, string>> = {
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

/** The end of History and of Activity: what kitshn does not keep any longer. */
export const keptLine = ({ days, jobDays, changes }: HistoryKept) =>
  `kitshn keeps changes and requests for ${days} days, Jobs for ${jobDays}, and at most the newest ${changes.toLocaleString("en")} changes. An owner can change that in Settings.`;
