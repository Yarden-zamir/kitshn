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
/** Requests that ship or remove an app. Every other one is an execution. No version sends `compose.deploy` any more. */
const SHIPS_APP: ReadonlySet<string> = new Set<BuiltinName | "compose.deploy">([
  DEPLOY_CHANGE_OP,
  "deploy.start",
  "deploy.ensure_card",
  "deploy.redeploy",
  "deploy.preview_ensure",
  "deploy.preview_remove",
  "compose.deploy",
  "compose.rollback",
  "compose.restart",
  "compose.remove",
  "cf-app.deploy",
  "cf-app.assets_upload",
  "cf-app.teardown",
  "service.apply",
  "service.publish",
  "service.remove",
  "site.remove",
  "site.rollback",
  "github.rerun_on_allow",
]);

export const FAILED_JOB_STATES: ReadonlySet<JobState> = new Set(["failed", "lost"]);
export const FAILED_ASK_STATES: ReadonlySet<AskState> = new Set(["denied", "expired"]);
const RUNNING_JOB_STATES: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);

/** A denied or expired Ask. One that its caller canceled is stored as denied too, but nobody refused it. */
const askFailed = (item: HistoryAskItem) => FAILED_ASK_STATES.has(item.state) && !item.canceled;

/**
 * Each change that kitshn writes into History, with its group there. `ChangeSummary` takes no other name, so a new change
 * does not compile until it stands here and has a text (`changeSegments`).
 */
const CHANGES = {
  "card.move": "map",
  "routes.configure": "map",
  "card.set_place": "map",
  "card.create": "map",
  "card.delete": "map",
  "card.set_data": "map",
  "card.set_capability": "map",
  "card.remove_capability": "map",
  "card.look": "map",
  "card.look_end": "map",
  "card.set_tags": "map",
  "site.configure": "map",
  "site.go_back": "map",
  "site.undo_go_back": "map",
  "site.went_back": "map",
  "site.undid_go_back": "map",
  "site.go_back_failed": "map",
  "site.block_visitor": "access",
  "site.unblock_visitor": "access",
  "proxy.configure": "map",
  "proxy.issue_token": "access",
  "proxy.revoke_token": "access",
  "actions.configure": "map",
  "device.revoke": "access",
  "device.join": "access",
  "machine.join": "access",
  "machine.connect_again": "access",
  "machine.cut_off": "access",
  "member.attest": "access",
  "oauth.connect": "access",
  "oauth.disconnect": "access",
  "oauth.set": "access",
  "place.set_ingress": "map",
  "place.set_mesh": "map",
  "place.set_local_network": "map",
  "place.set_build_cache": "map",
  "room.create": "map",
  "organize.createRoomAndMove": "map",
  "room.rename": "map",
  "room.delete": "map",
  "room.move": "map",
  "room.turn_into_room": "map",
  "wire.set": "access",
  "wire.share": "access",
  "wire.delete": "access",
  "member.set": "access",
  "member.delete": "access",
  "deploy.ask_again": "map",
  "diagnostics.set_history": "map",
  "pause.set": "access",
  "subscriptions.create": "map",
  "subscriptions.update": "map",
  "subscriptions.delete": "map",
  "subscriptions.end": "map",
  "sharing.update": "access",
  "identity.trust": "access",
  "login.sign_out": "access",
  "login.sign_out_all": "access",
  "login.untrust_device": "access",
  "request.disown": "access",
  "request.cancel": "access",
  "ask.answer": "access",
  "ask.revoke": "access",
  "change.undo": "map",
  "release.deploy": "deploys",
  "client.grant": "access",
  "client.revoke": "access",
  "domains.add": "access",
  "domains.remove": "access",
  "address.take_over": "map",
  "member.repo": "access",
  "member.repo_id": "access",
  "github.link_repo": "map",
  "github.delete_run_logs": "map",
  "deploy.ensure_card": "map",
  "deploy.preview_ensure": "map",
  "deploy.start": "map",
  "subscriptions.replace": "map",
  "diagnostics.set_plan": "map",
  // No version writes it any more.
  "machine.reset-key": "access",
} as const satisfies Record<string, "access" | "deploys" | "map">;
export type ChangeName = keyof typeof CHANGES;
export const isChange = (name: string): name is ChangeName => Object.hasOwn(CHANGES, name);
export const changeNames = Object.keys(CHANGES).filter(isChange);
/** What History keeps of a change: its name, and then what it was about. */
export type ChangeSummary =
  | ChangeName
  | `${ChangeName} ${string}`
  /** A sentence of kitshn about itself, which people read as it is. */
  | { readonly says: string };

/** The op of a change: the first word of its summary, such as `card.move`. */
export const changeOp = (summary: string) => summary.split(" ", 1)[0] ?? summary;

/** True when every whitespace-separated word of `query` appears in `haystack` (case-insensitive). */
export function matchesWords(haystack: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const lower = haystack.toLowerCase();
  return words.every((word) => lower.includes(word));
}

/** The categories (other than `all`) that one entry belongs to. */
export function categoriesOf(item: HistoryItem): ReadonlySet<HistoryCategory> {
  const out = new Set<HistoryCategory>();
  switch (item.kind) {
    case "change":
      out.add(isChange(item.op) ? CHANGES[item.op] : "map");
      break;
    case "job":
      out.add(DEPLOY_JOB_KINDS.has(item.job.kind) ? "deploys" : "executions");
      if (FAILED_JOB_STATES.has(item.job.state)) out.add("failures");
      break;
    case "ask":
      out.add("access");
      out.add(SHIPS_APP.has(item.op) ? "deploys" : "executions");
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
