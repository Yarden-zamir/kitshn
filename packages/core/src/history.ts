// The unified History feed (`GET /api/history`) and one change in detail (`GET /api/changes/<id>`): the answer types and
// the category rules. Pure and free of `effect`, so the Worker filters with the same rules that the UI shows.
import type { BuiltinName } from "./builtin-client.ts";
import type {
  AskDuration,
  OpOutput,
  AskState,
  Card,
  CardCapability,
  JobKind,
  JobState,
  JobView,
  Level,
  Member,
  Room,
  Wire,
} from "./client.ts";
import { RECEIPT_TTL } from "./commands.ts";
import { ACTIVE_JOB_STATES } from "./jobs.ts";

export const HISTORY_CATEGORIES = ["all", "executions", "access", "map", "deploys", "failures"] as const;
export type HistoryCategory = (typeof HISTORY_CATEGORIES)[number];
export const HISTORY_STATUSES = ["all", "running", "failed", "undoable"] as const;
export type HistoryStatus = (typeof HISTORY_STATUSES)[number];
/** The longest search text that `GET /api/history` takes. */
export const HISTORY_QUERY_MAX = 120;

/** Job kinds that ship or remove an app. Every other kind is an execution. */
export const DEPLOY_JOB_KINDS: ReadonlySet<JobKind> = new Set(["deploy", "teardown", "rollback", "restart"]);
export const DEPLOY_CHANGE_OP = "release.deploy";
/**
 * Ask ops that ship or remove an app; every other Ask op is an execution unless it is a kernel op of the map. Known
 * limit: a new deploy op of a plugin lands in executions until it joins this list.
 */
const DEPLOY_ASK_OPS: ReadonlySet<string> = new Set<BuiltinName | "compose.deploy">([
  DEPLOY_CHANGE_OP,
  "deploy.start",
  "compose.deploy",
  "compose.rollback",
  "compose.restart",
  "compose.remove",
  "cf-app.deploy",
  "cf-app.teardown",
  "github.rerun_on_allow",
]);
/**
 * Change ops that change who reaches what. Every other change (cards, Rooms, Undo) is a change of the map, so
 * a new kernel op lands in `map` until it joins this list.
 */
const ACCESS_CHANGE_OPS: ReadonlySet<string> = new Set<string>([
  "wire.set",
  "wire.share",
  "wire.delete",
  "member.set",
  "member.delete",
  "member.repo",
  "member.attest",
  "oauth.connect",
  "oauth.disconnect",
  "oauth.set",
  "machine.join",
  "machine.connect_again",
  "machine.cut_off",
  "machine.reset-key",
  "pause.set",
  "ask.answer",
  "ask.revoke",
  "proxy.issue_token",
  "proxy.revoke_token",
  "site.block_visitor",
  "site.unblock_visitor",
  "sharing.update",
  "identity.trust",
  "login.sign_out",
  "login.sign_out_all",
  "login.untrust_device",
  "request.disown",
  "request.cancel",
]);

export const FAILED_JOB_STATES: ReadonlySet<JobState> = new Set(["failed", "lost"]);
export const FAILED_ASK_STATES: ReadonlySet<AskState> = new Set(["denied", "expired"]);
const RUNNING_JOB_STATES: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);

/** A denied or expired Ask. One that its caller canceled is stored as denied too, but nobody refused it. */
const askFailed = (item: HistoryAskItem) => FAILED_ASK_STATES.has(item.state) && !item.canceled;

/**
 * The words that start the text a reader sees for each change op (`parseChangeSummary` of the UI), so the Worker's
 * search finds what the panel shows. A UI test checks that each text starts with one of them.
 */
export const CHANGE_WORDS: Readonly<Record<string, string>> = {
  "card.move": "Moved",
  "routes.configure": "Configured gateway routes",
  "card.set_place": "Set place",
  "card.create": "Created",
  "card.delete": "Deleted",
  "card.set_data": "Updated",
  "card.set_capability": "Updated capability",
  "card.remove_capability": "Removed capability",
  "card.look": "Opened a look inside",
  "card.look_end": "Ended a look inside",
  "card.set_tags": "Updated tags",
  "site.configure": "Configured site",
  "site.go_back": "Asked to take the data back",
  "site.undo_go_back": "Asked to undo going back",
  "site.went_back": "Took the data back",
  "site.undid_go_back": "Undid going back",
  "site.go_back_failed": "Could not change the time",
  "site.block_visitor": "Blocked a visitor",
  "site.unblock_visitor": "Unblocked a visitor",
  "proxy.configure": "Configured proxy",
  "proxy.issue_token": "Issued proxy token",
  "proxy.revoke_token": "Revoked proxy token",
  "actions.configure": "Configured actions",
  "device.revoke": "Revoked device",
  "machine.join": "Joined machine",
  "machine.connect_again": "Connected again",
  "machine.cut_off": "Cut off",
  "member.attest": "Identified caller",
  "oauth.connect": "Connected app",
  "oauth.disconnect": "Disconnected",
  "oauth.set": "Turned",
  "place.set_ingress": "Set ingress",
  "place.set_mesh": "Set loopback mesh",
  "place.set_local_network": "Set local network",
  "place.set_build_cache": "Set build cache",
  "room.create": "Created Room",
  "organize.createRoomAndMove": "Created Room Folder",
  "room.rename": "Renamed",
  "room.delete": "Deleted Room",
  "room.move": "Moved",
  "room.turn_into_room": "Turned into a top-level Room",
  "wire.set": "Granted Updated access",
  "wire.share": "Shared with",
  "wire.delete": "Removed access grant Revoked",
  "member.set": "Updated Member",
  "member.delete": "Deleted Member",
  "deploy.ask_again": "Let ask again",
  "diagnostics.set_history": "Changed how long History stays",
  "pause.set": "Paused Resumed Put kitshn in lockdown Restarted public pages Changed pause state",
  "subscriptions.create": "Subscribed to",
  "subscriptions.update": "Changed the subscription",
  "subscriptions.delete": "Deleted the subscription",
  "subscriptions.end": "Ended a subscription",
  "sharing.update": "Updated sharing",
  "identity.trust": "Updated verification settings",
  "login.sign_out": "Signed out another login of their own",
  "login.sign_out_all": "Signed everybody out everywhere",
  "login.untrust_device": "Stopped trusting a device of their own",
  "request.disown": "Said that a request under their name was not theirs",
  "request.cancel": "Took back a request",
  "ask.answer": "Approved a request",
  "ask.revoke": "Withdrew approval grants",
  "change.undo": "Undid a change",
};

/** The op of a change: the first word of its summary, such as `card.move`. */
export const changeOp = (summary: string) => summary.split(" ", 1)[0] ?? summary;

/** True when every whitespace-separated word of `query` appears in `haystack` (case-insensitive). */
export function matchesWords(haystack: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const lower = haystack.toLowerCase();
  return words.every((word) => lower.includes(word));
}

const isDeployAsk = (op: string) => op.startsWith("deploy.") || DEPLOY_ASK_OPS.has(op);

/** The categories (other than `all`) that one entry belongs to. */
export function categoriesOf(item: HistoryItem): ReadonlySet<HistoryCategory> {
  const out = new Set<HistoryCategory>();
  switch (item.kind) {
    case "change":
      out.add(
        item.op === DEPLOY_CHANGE_OP
          ? "deploys"
          : ACCESS_CHANGE_OPS.has(item.op) || item.op === "ask.revoke"
            ? "access"
            : "map",
      );
      break;
    case "job":
      out.add(DEPLOY_JOB_KINDS.has(item.job.kind) ? "deploys" : "executions");
      if (FAILED_JOB_STATES.has(item.job.state)) out.add("failures");
      break;
    case "ask":
      out.add("access");
      out.add(isDeployAsk(item.op) ? "deploys" : "executions");
      if (askFailed(item)) out.add("failures");
      break;
  }
  return out;
}

export const inCategory = (item: HistoryItem, category: HistoryCategory) =>
  category === "all" || categoriesOf(item).has(category);

export function hasStatus(item: HistoryItem, status: HistoryStatus): boolean {
  switch (status) {
    case "all":
      return true;
    case "running":
      return item.kind === "job"
        ? RUNNING_JOB_STATES.has(item.job.state)
        : item.kind === "ask" && item.state === "pending";
    case "failed":
      return item.kind === "job"
        ? FAILED_JOB_STATES.has(item.job.state)
        : item.kind === "ask" && askFailed(item);
    case "undoable":
      return item.kind === "change" && item.undoable;
  }
}

export interface HistoryQuery {
  readonly limit?: number;
  readonly before?: string | null;
  /** Set to false to skip the first page's running and failed counts. */
  readonly counts?: boolean;
  readonly category?: HistoryCategory;
  readonly status?: HistoryStatus;
  readonly cardId?: string | null;
  readonly roomId?: string | null;
  readonly actor?: string | null;
  readonly q?: string | null;
}

/** The query string of `GET /api/history`, without the default values. */
export function historySearch(query: HistoryQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== null && value !== undefined && value !== "" && value !== "all" && value !== true)
      params.set(key, String(value));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** How long kitshn keeps what is over. An owner changes it in Settings or with `diagnostics.set_history`. */
export interface HistoryKept {
  /** For changes, and for requests that nothing needs any more. */
  readonly days: number;
  readonly jobDays: number;
  /** The newest changes that stay, and always those of the last `HISTORY_KEPT_MIN_DAYS`. Search, Undo and the diagnosis of a card read each of them. */
  readonly changes: number;
}
export const HISTORY_KEPT: HistoryKept = { days: 90, jobDays: 30, changes: 5000 };
/** The same call can come back for so long, and kitshn then looks for what it did (`RECEIPT_TTL`). */
export const HISTORY_KEPT_MIN_DAYS = RECEIPT_TTL / 86_400_000;
const KEPT_WORDS = { days: ["", " days"], jobDays: ["Jobs ", " days"], changes: ["changes ", ""] } as const;
/** What a change of it did, in one line: `90 to 30 days, Jobs 30 to 7 days`. */
export const historySteps = (before: HistoryKept, next: HistoryKept): string =>
  (["days", "jobDays", "changes"] as const)
    .filter((key) => next[key] !== before[key])
    .map((key) => `${KEPT_WORDS[key][0]}${before[key]} to ${next[key]}${KEPT_WORDS[key][1]}`)
    .join(", ");

export interface HistoryResponse {
  readonly kept: HistoryKept;
  readonly items: readonly HistoryItem[];
  /**
   * The `before` cursor of the next page; null at the end. A page with few entries or none can have one too: kitshn
   * stops after so many rows, and older entries can follow.
   */
  readonly next: string | null;
  /** False for a viewer who does not read changes: the UI hides `Map & Cards` and `Undoable`. */
  readonly includeChanges: boolean;
  /**
   * Running and failed entries in the scope (card, Room, actor, search), whatever the category and status.
   * Null on later pages (`before`) or when the caller sets `counts=false`.
   */
  readonly counts: {
    readonly running: number;
    readonly failed: number;
    /** There are more than the number says. */
    readonly moreRunning?: true;
    readonly moreFailed?: true;
  } | null;
}

export type HistoryItem = HistoryChangeItem | HistoryJobItem | HistoryAskItem;

interface HistoryBase {
  /** `change:<id>`, `job:<id>` or `ask:<id>`. */
  readonly key: string;
  readonly at: number;
  readonly actorId: string;
  readonly actorName: string;
  /** The main card of the entry, when it has one. */
  readonly cardId: string | null;
  readonly roomId: string | null;
}

type DecisionDetails = Partial<Pick<OpOutput<"ask.read">, "effects" | "grants" | "job">>;
export interface LinkedAsk extends DecisionDetails {
  readonly askId: string;
  readonly op: string;
  readonly text: string;
  readonly intent: string | null;
  readonly callerId: string;
  readonly callerName: string;
  readonly duration: string;
}

export interface HistoryChangeItem extends HistoryBase {
  readonly kind: "change";
  readonly changeId: string;
  readonly op: string;
  readonly summary: string;
  readonly undoes: string | null;
  readonly undoneBy: string | null;
  /** No later change touched its rows and nobody undid it. `change.undo` still checks dependents and K-105. */
  readonly undoable: boolean;
  /** The Ask that an `ask.answer` change approved, while the Ask row exists. */
  readonly linkedAsk: LinkedAsk | null;
  /** What `wire.set` or `wire.delete` did to its share then, whatever became of the share since. */
  readonly share?: ShareChange;
}

export interface ShareChange {
  readonly whoName: string;
  readonly targetKind: "card" | "room";
  readonly targetId: string;
  /** The levels. null: there was no share, or none is left. */
  readonly before: Level | null;
  readonly after: Level | null;
}

/** The `jobs.list` view of a Job, with the progress that a backup reports. */
export type HistoryJob = JobView & { readonly progress: Readonly<Record<string, unknown>> | null };

export interface HistoryJobItem extends HistoryBase {
  readonly kind: "job";
  readonly job: HistoryJob;
}

export interface HistoryAskItem extends HistoryBase, DecisionDetails {
  readonly kind: "ask";
  readonly askId: string;
  /** As a reader sees it: a pending Ask past its time reads `expired`. */
  readonly state: AskState;
  /** The caller withdrew it: `denied` with no answer. */
  readonly canceled: boolean;
  /** `expired`, and not because its time ran out: something that it decides on changed. */
  readonly changed?: true;
  /** `changed`, because a Pause ended it. */
  readonly endedByPause?: true;
  /** The viewer made the Ask or answers it, so its Approval page (`/ask/<askId>`) opens for them. */
  readonly readable: boolean;
  readonly op: string;
  readonly text: string;
  readonly intent: string | null;
  readonly approverId: string;
  readonly approverName: string;
  readonly answeredBy: string | null;
  readonly answeredByName: string | null;
  readonly requestedDuration: AskDuration;
  readonly chosenDuration: AskDuration | null;
  readonly expiresAt: number;
  /** Several people decide it, on `/ask/<askId>?request=1`. `approverName` and `answeredByName` are what that page shows. */
  readonly several?: true;
  /** The login of the viewer that sent it, such as "Chrome on a Mac", unless it is the one that reads. */
  readonly from?: string;
  /** kitshn knows the login that reads, and it is another one. */
  readonly another?: true;
  /** Who took it back before it ran. */
  readonly takenBackBy?: string;
  /** The person whose name it has said that they did not send it. */
  readonly disowned?: true;
}

export type ChangePatchDiff =
  | {
      readonly table: "rooms";
      readonly id: string;
      readonly before: Room | null;
      readonly after: Room | null;
    }
  | {
      readonly table: "cards";
      readonly id: string;
      /** The card row, links and tags; each capability is a `card_capabilities` entry of its own. */
      readonly before: Omit<Card, "capabilities"> | null;
      readonly after: Omit<Card, "capabilities"> | null;
    }
  | {
      readonly table: "card_capabilities";
      readonly id: string;
      readonly cardId: string;
      readonly capability: string;
      readonly before: CardCapability | null;
      readonly after: CardCapability | null;
    }
  | {
      readonly table: "wires";
      readonly id: string;
      readonly before: Wire | null;
      readonly after: Wire | null;
    }
  | {
      readonly table: "members";
      readonly id: string;
      readonly before: Member | null;
      readonly after: Member | null;
    };

export interface ChangeDetail {
  readonly id: string;
  readonly at: number;
  readonly member: string;
  readonly memberName: string;
  readonly summary: string;
  readonly undoes: string | null;
  readonly undoneBy: string | null;
  readonly undoable: boolean;
  readonly undoBlockedReason: string | null;
  /** No later change touched the rows of this change, so `after` is the live state. */
  readonly isLatestForRows: boolean;
  readonly entries: readonly ChangePatchDiff[];
}
