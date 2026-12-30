// Where the operational panels read and act: the parity routes of packages/edge/src/v3/kernel/parity.ts and two plugin
// ops. `httpPanelsSource` talks to the Worker; demo.ts fakes it. Reads answer bare JSON; actions answer `{ ok, data }`.
import { isQuietHours, isRecord } from "@kitshn/core/client";
import type {
  CardId,
  ConnectedApps,
  MemberId,
  QuietHours,
  StatsOpOutput,
  StatsWindow,
} from "@kitshn/core/client";
import {
  historySearch,
  type ChangeDetail,
  type HistoryItem,
  type HistoryQuery,
  type HistoryKept,
  type HistoryResponse,
} from "@kitshn/core/history";
import type { CloudflarePlan, UsageSummary } from "@kitshn/core/usage";
import type { Diagnostics, InstallationRead, LibraryItem, PluginsList } from "@kitshn/edge/reads";
import { noteServerIdentity } from "../lib/identity-enabled.ts";
import { getJson, KernelReadError } from "../lib/kernel.ts";
import { dialogSends } from "../lib/map-requests.ts";
// oxlint-disable-next-line no-restricted-imports -- `ownerAct` tells the dialog by itself.
import { fetchWithAuthRedirect, OpTransportError } from "../lib/op.ts";
import { BACKGROUND, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";
import { httpCopies, type CopiesSource } from "./copies.ts";
import { httpReturned, type ReturnedSource } from "./returned.ts";

export interface Change {
  readonly id: string;
  readonly at: number;
  readonly memberName: string;
  /** The kernel text of the change, such as `card.move riffle to games`. */
  readonly summary: string;
  /** This change is an Undo of that change. */
  readonly undoes: string | null;
  /** A later change undid this one. */
  readonly undoneBy: string | null;
}

export interface Job {
  readonly id: string;
  readonly cardId: string | null;
  /** `deploy`, `backup`, `restore`, `exec.run` or `teardown`. */
  readonly kind: string;
  readonly state: string;
  readonly callerName: string;
  /** The reason of a failure, or the report of a run. */
  readonly summary: string | null;
  readonly createdAt: number;
  /** The run ids of a backup or restore and, once a backup ends, its report (`BackupReport` of the daemon). */
  readonly progress: Readonly<Record<string, unknown>> | null;
}

export interface Machine {
  readonly id: CardId;
  readonly name: string;
  readonly roomId: string;
  readonly online: boolean;
  readonly version: string | null;
  /** The OS and architecture that the daemon reports, such as `linux/arm64`; null while it never connected. */
  readonly os: string | null;
  /**
   * The names of the Member sets that hold the machine: the automated ones that its daemon reports (`macOS`, `Docker`)
   * and those that an owner made (`Deploy machines`). A deploy and an event handler pick machines by them.
   */
  readonly sets: readonly string[];
}

export type { InstallationRead, LibraryItem, PluginsList };
export type EdgePluginInfo = PluginsList["edgePlugins"][number];
export type MachinePluginsInfo = PluginsList["machines"][number];
export type RuntimeInfo = PluginsList["runtime"];

export const NOTIFICATION_KINDS = ["ask", "job", "machine"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/** Epoch ms of the end of a snooze, or `forever` for a mute. */
export type MuteUntil = number | "forever";

export interface Notification {
  readonly id: string;
  readonly kind: NotificationKind;
  /** null: a state that holds now, such as a machine that is offline. */
  readonly at: number | null;
  readonly title: string;
  readonly muted: boolean;
}

export interface NotificationFeed {
  readonly events: readonly Notification[];
  readonly mutes: Partial<Record<NotificationKind, MuteUntil>>;
  /** After how many hours the same thing rings again. 0: each time. */
  readonly quietHours: QuietHours;
}

export interface PushDevice {
  readonly id: string;
  readonly endpoint: string;
  readonly label: string | null;
  readonly createdAt: number;
}

export interface PushState {
  /** null: the Worker has no VAPID key, so no browser can subscribe. */
  readonly vapidPublicKey: string | null;
  readonly devices: readonly PushDevice[];
}

/** What `POST /api/push/subscribe` takes: the `toJSON()` of a browser push subscription. */
export interface NewPushDevice {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  readonly label?: string;
}

export interface SignOutResult {
  /** The kitshn Access applications whose sessions ended. */
  readonly revoked: readonly string[];
  /** The ones that a second press must retry. */
  readonly left: readonly string[];
}

/** A pull request run of a repo card that the preview gate blocked. */
export interface WaitingRun {
  readonly cardId: CardId;
  readonly runId: string;
  readonly actor: string;
  readonly title: string;
}

/** The snapshot that a succeeded backup job left: its restic run id and the paths that it holds. */
export interface RestorePoint {
  readonly runId: string;
  readonly paths: readonly string[];
}

/** The restore point of a job, or null when it is not a succeeded backup with a run id and paths. */
export function restorePointOf(job: Job): RestorePoint | null {
  if (job.kind !== "backup" || job.state !== "succeeded" || job.progress === null) return null;
  const { runId, paths } = job.progress;
  if (typeof runId !== "string" || !Array.isArray(paths) || paths.length === 0) return null;
  return paths.every((path) => typeof path === "string") ? { runId, paths } : null;
}

export interface BackupActions {
  /** `backup.run`: the daemon of the card's machine backs it up now. */
  readonly backup: (cardId: CardId) => Promise<void>;
  /** `backup.restore`: the daemon first keeps the current state as a run (K-1820), then restores `point`. */
  readonly restore: (cardId: CardId, point: RestorePoint) => Promise<void>;
}

export type { ChangeDetail, HistoryItem, HistoryQuery, HistoryResponse };

export interface HealthDiagnostics {
  readonly plugins: PluginsList;
  /** The worst first. */
  readonly problems: Extract<Diagnostics, { scope: "system" }>["cloudflare"]["problems"];
  /** How many more there are. */
  readonly moreProblems: number;
}

/** Why the Worker does not even show an owner the state: their Wire asks for more than `ordinaryConditions` takes. */
export const REFUSED_INSTALLATION =
  "Your own access asks for a stricter check than a passkey login, so kitshn gives you no copy. Ask another owner.";

export interface PanelsSource {
  /** System diagnostics require view on the top Room. */
  readonly diagnostics: () => Promise<HealthDiagnostics>;
  /** What the account used today (`GET /api/usage`), under the rule of the diagnostics. */
  readonly usage: () => Promise<UsageSummary>;
  /** Changes how long kitshn keeps History (`diagnostics.set_history`). */
  readonly setHistory: (kept: Partial<HistoryKept>) => Promise<void>;
  /** Says which plan the Cloudflare account has (`diagnostics.set_plan`). */
  readonly setPlan: (plan: CloudflarePlan) => Promise<void>;
  /** The newest changes first; `cardId` keeps the ones that touch that card. */
  readonly changes: (cardId: CardId | null) => Promise<readonly Change[]>;
  /** One page of the unified History: changes, jobs and Asks, newest first. */
  readonly history: (query: HistoryQuery) => Promise<HistoryResponse>;
  /** One change with the rows before and after it (admin only). */
  readonly changeDetail: (changeId: string) => Promise<ChangeDetail>;
  readonly jobs: () => Promise<readonly Job[]>;
  readonly machines: () => Promise<readonly Machine[]>;
  /** Lets kitshn detach the address from this Worker. The next diagnosis says how it went. */
  readonly takeOver: (host: string, worker: string) => Promise<void>;
  /** `plugins.list`: the edge plugins, the plugins of each machine and the runtime flags. Admin only. */
  readonly plugins: () => Promise<PluginsList>;
  /** `GET /api/installation`: the newest version, the last good backups and the copies. Admin only. */
  readonly installation: () => Promise<InstallationRead>;
  /** The copies of kitshn itself, for an owner in person. */
  readonly copies: CopiesSource;
  /** After kitshn came back from a copy. */
  readonly returned: ReturnedSource;
  readonly library: () => Promise<readonly LibraryItem[]>;
  /** Deletes every uploaded object of a `file` or `site` card (`files.delete`). The card stays. */
  readonly deleteFiles: (cardId: CardId) => Promise<void>;
  readonly notifications: () => Promise<NotificationFeed>;
  /** `until: null` ends a mute or snooze. */
  readonly mute: (kind: NotificationKind, until: MuteUntil | null) => Promise<void>;
  readonly quiet: (hours: QuietHours) => Promise<void>;
  readonly push: () => Promise<PushState>;
  readonly subscribePush: (device: NewPushDevice) => Promise<void>;
  readonly removePush: (id: string) => Promise<void>;
  readonly signOutAll: () => Promise<SignOutResult>;
  readonly identity: {
    /** null: the viewer must confirm a passkey first. */
    readonly status: (read: IdentityRead) => Promise<IdentityStatus | null>;
    /** `offConfirm`: what the status says to send when it is on and goes off. */
    readonly set: (enabled: boolean, offConfirm: string | null) => Promise<void>;
  };
  /** The apps that connected with OAuth. */
  readonly apps: {
    readonly list: () => Promise<ConnectedApps>;
    readonly disconnect: (memberId: MemberId) => Promise<void>;
    readonly set: (enabled: boolean) => Promise<void>;
  };
  readonly waitingRuns: () => Promise<readonly WaitingRun[]>;
  /** Lets a blocked run through the preview gate and reruns it (`github.rerun_on_allow`). */
  readonly allowRun: (cardId: CardId, runId: string) => Promise<void>;
  readonly backups: BackupActions;
  /** The CPU, memory and disk of a machine or a Compose app, from its daemon. */
  readonly stats: StatsSource;
}

/** `confirm` follows a click and may ask for the passkey. `confirmed` reuses that login and never asks again. */
export type IdentityRead = "plain" | "confirm" | "confirmed";

/** The switch of combined approvals and trusted devices (`identity.status`). */
export interface IdentityStatus {
  readonly state: "off" | "starting" | "on";
  readonly readyAt: number | null;
  readonly blockers: readonly {
    readonly code: string;
    readonly message: string;
  }[];
  readonly suspendedWires: number;
  /** It is off, and kitshn turns it on by itself. */
  readonly moves: boolean;
  /** The next try of that, or null. */
  readonly movesAt: number | null;
  /** What to know before a start. */
  readonly startNotes: readonly string[];
  /** What turning it off ends, one sentence each. */
  readonly offEnds: readonly string[];
  /** What to send along to turn it off. null unless it is on. */
  readonly offConfirm: string | null;
}

/**
 * `compose.stats` and `place.stats` (`statsOps` of the core). A refusal, an Ask or an offline machine throws with its
 * text. The Worker owns the output, so `data` passes as is.
 */
export interface StatsSource {
  readonly compose: (
    cardId: CardId,
    window: StatsWindow,
    call?: ReadCall,
  ) => Promise<StatsOpOutput<"compose.stats">>;
  readonly place: (
    cardId: CardId,
    window: StatsWindow,
    call?: ReadCall,
  ) => Promise<StatsOpOutput<"place.stats">>;
}

export const httpStats: StatsSource = {
  compose: async (cardId, window, call = BACKGROUND) =>
    pluginData(
      await callPluginOp("compose.stats", { cardId, window }, null, call),
    ) as StatsOpOutput<"compose.stats">,
  place: async (cardId, window, call = BACKGROUND) =>
    pluginData(
      await callPluginOp("place.stats", { cardId, window }, null, call),
    ) as StatsOpOutput<"place.stats">,
};

/** The kind of a job that the Backups panel shows. */
export const BACKUP_KINDS = new Set(["backup", "restore"]);

// ── Decoders ────────────────────────────────────────────────────────────────

type Check = (value: unknown) => boolean;
const str: Check = (value) => typeof value === "string";
const num: Check = (value) => typeof value === "number";
const bool: Check = (value) => typeof value === "boolean";
const isStrings: Check = (value) => Array.isArray(value) && value.every((each) => typeof each === "string");
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

const orMissing =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);

/** A list under `key` of `path`'s body whose entries hold each field of `shape`. Other fields pass as they are. */
function listOf<T>(
  body: unknown,
  key: string,
  path: string,
  shape: { readonly [K in keyof T & string]?: Check },
): T[] {
  const list = isRecord(body) ? body[key] : undefined;
  if (!Array.isArray(list)) throw new Error(`${path}: no ${key} list`);
  for (const entry of list) {
    const bad = isRecord(entry)
      ? Object.entries<Check | undefined>(shape).find(([field, check]) => !check?.(entry[field]))?.[0]
      : "entry";
    if (bad !== undefined) throw new Error(`${path}: a ${key} entry has a bad ${bad}`);
  }
  return list as T[];
}

const HISTORY_ITEM: Readonly<Record<HistoryItem["kind"], Readonly<Record<string, Check>>>> = {
  change: {
    changeId: str,
    op: str,
    summary: str,
    undoes: orNull(str),
    undoneBy: orNull(str),
    undoable: bool,
  },
  job: { job: (value) => isRecord(value) && str(value.jobId) && str(value.kind) && str(value.state) },
  ask: {
    askId: str,
    state: str,
    canceled: bool,
    readable: bool,
    op: str,
    text: str,
    intent: orNull(str),
    expiresAt: num,
    several: orMissing(bool),
    from: orMissing(str),
    takenBackBy: orMissing(str),
    disowned: orMissing(bool),
    endedByPause: orMissing(bool),
  },
};

const isKept = (value: unknown): value is HistoryKept =>
  isRecord(value) && num(value.days) && num(value.jobDays) && num(value.changes);

/** Checks the frame of `GET /api/history` and the fields of each entry that the panel reads. */
export function decodeHistory(body: unknown): HistoryResponse {
  const path = "/api/history";
  const items = listOf<HistoryItem>(body, "items", path, {
    key: str,
    kind: (value) => typeof value === "string" && value in HISTORY_ITEM,
    at: num,
    actorId: str,
    actorName: str,
    cardId: orNull(str),
    roomId: orNull(str),
  });
  for (const item of items) {
    const shape = HISTORY_ITEM[item.kind];
    const bad = Object.keys(shape).find(
      (field) => !shape[field]?.((item as unknown as Record<string, unknown>)[field]),
    );
    if (bad !== undefined) throw new Error(`${path}: a ${item.kind} entry has a bad ${bad}`);
  }
  const frame = isRecord(body) ? body : {};
  const counts = frame.counts;
  if (
    !orNull(str)(frame.next) ||
    !bool(frame.includeChanges) ||
    // Counts are null on later pages or when the caller skips them.
    !isKept(frame.kept) ||
    (counts !== null && (!isRecord(counts) || !num(counts.running) || !num(counts.failed)))
  )
    throw new Error(`${path}: bad next, includeChanges, kept or counts`);
  return body as HistoryResponse;
}

export function decodeChangeDetail(body: unknown): ChangeDetail {
  const path = "/api/changes/<id>";
  listOf(body, "entries", path, { table: str, id: str });
  const frame = isRecord(body) ? body : {};
  const shape: Readonly<Record<string, Check>> = {
    id: str,
    at: num,
    summary: str,
    undoable: bool,
    undoBlockedReason: orNull(str),
    isLatestForRows: bool,
  };
  const bad = Object.keys(shape).find((field) => !shape[field]?.(frame[field]));
  if (bad !== undefined) throw new Error(`${path}: bad ${bad}`);
  return body as ChangeDetail;
}

const isKind = (value: unknown): value is NotificationKind =>
  NOTIFICATION_KINDS.some((kind) => kind === value);
const isMuteUntil = (value: unknown): value is MuteUntil =>
  value === "forever" || (typeof value === "number" && Number.isFinite(value));

export function decodeFeed(body: unknown): NotificationFeed {
  const path = "/api/notifications";
  const events = listOf<Notification>(body, "events", path, {
    id: str,
    kind: isKind,
    at: orNull(num),
    title: str,
    muted: bool,
  });
  const rawMutes = isRecord(body) ? body.mutes : undefined;
  if (!isRecord(rawMutes) || !Object.values(rawMutes).every(isMuteUntil))
    throw new Error(`${path}: bad mutes`);
  // `notify_mutes` also holds Health issue mute keys (`<kind>` or `<kind>@<cardId>`); keep only bell kinds here.
  const mutes: Partial<Record<NotificationKind, MuteUntil>> = {};
  for (const [kind, until] of Object.entries(rawMutes)) {
    if (isKind(kind) && isMuteUntil(until)) mutes[kind] = until;
  }
  const quietHours = isRecord(body) ? body.quietHours : undefined;
  if (!isQuietHours(quietHours)) throw new Error(`${path}: bad quietHours`);
  return { events, mutes, quietHours };
}

export function decodePush(body: unknown): PushState {
  const path = "/api/push";
  const devices = listOf<PushDevice>(body, "devices", path, {
    id: str,
    endpoint: str,
    label: orNull(str),
    createdAt: num,
  });
  const key = isRecord(body) ? body.vapidPublicKey : undefined;
  if (key !== null && typeof key !== "string") throw new Error(`${path}: bad vapidPublicKey`);
  return { vapidPublicKey: key, devices };
}

/**
 * Checks the frame of `GET /api/plugins` and the fields that the panels read. Limit: the ops of each plugin are not
 * checked one by one; revisit when the UI acts on an op from this list.
 */
export function decodePlugins(body: unknown): PluginsList {
  const path = "/api/plugins";
  listOf(body, "edgePlugins", path, {
    name: str,
    enabled: bool,
    looks: Array.isArray,
    ops: Array.isArray,
  });
  listOf(body, "machines", path, {
    placeId: str,
    name: str,
    connected: bool,
    protocol: str,
    version: orNull(str),
    plugins: Array.isArray,
  });
  const runtime = isRecord(body) ? body.runtime : undefined;
  const fields: Readonly<Record<string, Check>> = {
    version: orNull(str),
    host: orNull(str),
    zone: orNull(str),
    reconcileEnabled: bool,
    daemonUpgradeEnabled: bool,
    storesConfigured: bool,
    backupConfigured: bool,
    githubAppConfigured: bool,
    cloudflareApiConfigured: bool,
    connectedMachines: num,
    totalMachines: num,
  };
  const bad = isRecord(runtime)
    ? Object.keys(fields).find((field) => !fields[field]?.(runtime[field]))
    : "runtime";
  if (bad !== undefined) throw new Error(`${path}: bad runtime ${bad}`);
  return body as PluginsList;
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/** A refusal of an action route, with the Worker's error code. */
class ActRefused extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null) {
    super(message);
    this.code = code;
  }
}

/** Sends an action route. Answers its `data`; a refusal throws `ActRefused` with the Worker's message. */
const act = (method: "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> =>
  dialogSends(sendAct(method, path, body), () => null);
async function sendAct(method: "POST" | "DELETE", path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchWithAuthRedirect(
      path,
      {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      },
      path.startsWith("/op/passkey/"),
      method === "POST",
    );
  } catch (error) {
    if (error instanceof OpTransportError) throw new ActRefused(error.message, null);
    throw error;
  }
  const answer: unknown = await response.json().catch(() => null);
  if (isRecord(answer) && answer.ok === true) return answer.data;
  const error = isRecord(answer) && isRecord(answer.error) ? answer.error : null;
  const message = typeof error?.message === "string" ? error.message : `${path}: HTTP ${response.status}`;
  throw new ActRefused(message, typeof error?.code === "string" ? error.code : null);
}

/**
 * Sends an owner route that is no op, such as `sessions/sign-out-all`. When the Wire on the top
 * Room needs a passkey, it sends the same route again through the passkey Access app (K-1723).
 */
async function ownerAct(route: string, body?: unknown): Promise<unknown> {
  try {
    return await act("POST", `/api/${route}`, body);
  } catch (error) {
    if (!(error instanceof ActRefused) || error.code !== "passkey") throw error;
    return act("POST", `/op/passkey/${route}`, body);
  }
}

export const httpPanelsSource: PanelsSource = {
  async changes(cardId) {
    const path = `/api/changes${cardId === null ? "" : `?cardId=${encodeURIComponent(cardId)}`}`;
    return listOf<Change>(await getJson(path), "changes", "/api/changes", {
      id: str,
      at: num,
      memberName: str,
      summary: str,
      undoes: orNull(str),
      undoneBy: orNull(str),
    });
  },
  history: async (query) => decodeHistory(await getJson(`/api/history${historySearch(query)}`)),
  changeDetail: async (changeId) =>
    decodeChangeDetail(await getJson(`/api/changes/${encodeURIComponent(changeId)}`)),
  jobs: async () =>
    listOf<Job>(await getJson("/api/jobs"), "jobs", "/api/jobs", {
      id: str,
      cardId: orNull(str),
      kind: str,
      state: str,
      callerName: str,
      summary: orNull(str),
      createdAt: num,
      progress: orNull(isRecord),
    }),
  machines: async () =>
    listOf<Machine>(await getJson("/api/machines"), "machines", "/api/machines", {
      id: str,
      name: str,
      roomId: str,
      online: bool,
      version: orNull(str),
      os: orNull(str),
      sets: isStrings,
    }),
  async takeOver(host, worker) {
    await ownerAct(`addresses/${host}/take-over`, { worker });
  },
  async diagnostics() {
    const body = await getJson("/api/diagnostics");
    if (!isRecord(body) || body.scope !== "system")
      throw new Error("/api/diagnostics: expected system diagnostics.");
    const more = isRecord(body.cloudflare) ? body.cloudflare.moreProblems : 0;
    return {
      plugins: decodePlugins(body.plugins),
      moreProblems: typeof more === "number" ? more : 0,
      problems: listOf<HealthDiagnostics["problems"][number]>(
        body.cloudflare,
        "problems",
        "/api/diagnostics",
        {
          kind: str,
          key: str,
          state: str,
          error: orNull(str),
          attempts: num,
          retryAt: orNull(num),
        },
      ),
    };
  },
  async usage() {
    const body = await getJson("/api/usage");
    if (
      !isRecord(body) ||
      typeof body.day !== "string" ||
      !isRecord(body.analytics) ||
      ![body.quotas, body.anomalies, body.cards, body.ops].every(Array.isArray)
    )
      throw new Error("/api/usage: expected the usage summary.");
    return body as unknown as UsageSummary;
  },
  async setHistory(kept) {
    pluginData(await callPluginOp("diagnostics.set_history", kept));
  },
  async setPlan(plan) {
    pluginData(await callPluginOp("diagnostics.set_plan", { plan }));
  },
  plugins: async () => decodePlugins(await getJson("/api/plugins")),
  async installation() {
    const body = await getJson("/api/installation").catch((error: unknown) => {
      throw error instanceof KernelReadError && error.status === 403
        ? new Error(REFUSED_INSTALLATION)
        : error;
    });
    if (!isRecord(body) || !Array.isArray(body.backups))
      throw new Error("/api/installation: expected the state of the installation.");
    return body as unknown as InstallationRead;
  },
  copies: httpCopies,
  returned: httpReturned,
  library: async () =>
    listOf<LibraryItem>(await getJson("/api/library"), "items", "/api/library", {
      id: str,
      look: str,
      name: str,
      public: bool,
      url: orNull(str),
      size: orNull(num),
    }),
  async deleteFiles(cardId) {
    pluginData(await callPluginOp("files.delete", { cardId, path: null }));
  },
  notifications: async () => decodeFeed(await getJson("/api/notifications")),
  async mute(kind, until) {
    await act("POST", "/api/notifications/mute", { kind, until });
  },
  quiet: async (hours) => {
    await act("POST", "/api/notifications/quiet", { hours });
  },
  push: async () => decodePush(await getJson("/api/push")),
  async subscribePush(device) {
    await act("POST", "/api/push/subscribe", device);
  },
  async removePush(id) {
    await act("DELETE", `/api/push/${encodeURIComponent(id)}`);
  },
  async signOutAll() {
    const data = await ownerAct("sessions/sign-out-all");
    const names = (value: unknown) => Array.isArray(value) && value.every((each) => typeof each === "string");
    if (!isRecord(data) || !names(data.revoked) || !names(data.left))
      throw new Error("/api/sessions/sign-out-all: bad answer");
    return data as unknown as SignOutResult;
  },
  identity: {
    async status(read) {
      // Only `confirm` may open the passkey prompt.
      const result = await callPluginOp("identity.status", {}, null, {
        passkey: read !== "plain",
        interactive: read === "confirm",
      });
      if (read !== "confirm" && !result.ok && "error" in result && result.error.code === "passkey")
        return null;
      const data = pluginData(result);
      if (
        !isRecord(data) ||
        !["off", "starting", "on"].includes(String(data.state)) ||
        !(data.state === "starting" ? num : orNull(num))(data.readyAt) ||
        !num(data.suspendedWires) ||
        typeof data.moves !== "boolean" ||
        !orNull(num)(data.movesAt) ||
        !(Array.isArray(data.offEnds) && data.offEnds.every(str)) ||
        !(Array.isArray(data.startNotes) && data.startNotes.every(str)) ||
        !orNull(str)(data.offConfirm)
      )
        throw new Error("identity.status: bad answer");
      listOf(data, "blockers", "identity.status", {
        code: str,
        message: str,
      });
      noteServerIdentity(data.state === "on" ? "on" : "off");
      return data as unknown as IdentityStatus;
    },
    async set(enabled, offConfirm) {
      pluginData(
        await callPluginOp(
          "identity.set",
          !enabled && offConfirm !== null ? { enabled, confirm: offConfirm } : { enabled },
        ),
      );
    },
  },
  apps: {
    async list() {
      const data = pluginData(await callPluginOp("oauth.list", {}, null, BACKGROUND));
      if (!isRecord(data) || typeof data.enabled !== "boolean") throw new Error("oauth.list: bad answer");
      listOf(data, "apps", "oauth.list", { memberId: str, name: str, endsAt: num, ended: orNull(str) });
      return data as unknown as ConnectedApps;
    },
    async disconnect(memberId) {
      pluginData(await callPluginOp("oauth.disconnect", { memberId }));
    },
    async set(enabled) {
      pluginData(await callPluginOp("oauth.set", { enabled }));
    },
  },
  // Known limit: the Worker records no blocked run, so the list is empty and a run id comes from its GitHub page.
  // Revisit when the github plugin stores blocked runs.
  waitingRuns: async () => [],
  async allowRun(cardId, runId) {
    pluginData(await callPluginOp("github.rerun_on_allow", { cardId, runId }));
  },
  stats: httpStats,
  backups: {
    async backup(cardId) {
      pluginData(await callPluginOp("backup.run", { cardId }));
    },
    async restore(cardId, { runId, paths }) {
      pluginData(await callPluginOp("backup.restore", { cardId, runId, paths }));
    },
  },
};

/** The command that joins a Linux or macOS machine with a join token (the K-602 join script). */
export const joinCommand = (origin: string, token: string) =>
  `curl -fsSL ${origin}/join | sh -s -- ${token} ${origin}`;

/** The PowerShell command that joins a Windows machine with a join token (the K-625 join script). */
export const windowsJoinCommand = (origin: string, token: string) =>
  `& ([scriptblock]::Create((irm ${origin}/join/windows.ps1))) ${token} ${origin}`;
