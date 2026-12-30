// The `?demo=1` fake of the panel routes. Machines and the Library come from the demo graph; jobs, push devices,
// notifications and waiting runs are local fixtures that the actions change.
import { demoJob } from "../rooms/demo-exec.ts";
import {
  EVERYONE_MEMBER_ID,
  type CardId,
  type ConnectedApp,
  type GraphInput,
  type JobKind,
  type JobView,
  type MemberId,
  cardLook,
  isMachineCard,
  type Member,
  QUIET_DEFAULT_HOURS,
  type QuietHours,
} from "@kitshn/core/client";
import {
  categoriesOf,
  changeOp,
  hasStatus,
  inCategory,
  matchesWords,
  type ChangeDetail,
  type ChangePatchDiff,
  type HistoryAskItem,
  type HistoryItem,
  type HistoryJob,
  HISTORY_KEPT,
  type HistoryKept,
} from "@kitshn/core/history";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import { cardFace } from "../rooms/face.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { demoCopies } from "./demo-copies.ts";
import type { ReturnedSource } from "./returned.ts";
import { demoStats } from "./demo-stats.ts";
import { demoUsage } from "./demo-usage.ts";
import type { PlanView } from "@kitshn/core/usage";
import type {
  Change,
  IdentityStatus,
  Job,
  NotificationFeed,
  NotificationKind,
  MuteUntil,
  PanelsSource,
  PluginsList,
  PushDevice,
  WaitingRun,
} from "./source.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A real start waits about two minutes for the machines. */
const DEMO_IDENTITY_START_MS = 8000;
const DEMO_OFF_ENDS = [
  "These shares give no access until this is on again: Dana in Garden, Kim in recipes.",
  "Every open request ends, except one that asks a single person in the way from before. Whoever asked can ask again.",
  "What people approved ends for good: looks, terminals, ports, unused codes, reading a stored value or a copy again, later pushes to a preview, and the Actions and events that run by themselves on approvals.",
  "A deploy that runs on several approvals stops. It goes on if this comes on again within a day.",
  "A new app that somebody approved stays with whoever deploys it. So do its buttons, its builds, and what its service runs by itself.",
  "Shares that ask nobody or one person go on. So does access that somebody got for a while.",
];
const DEMO_VERSION = "3.0.0-demo";
const LIBRARY_KINDS = new Set(["file", "site"]);

const connectedApps = (now: number): readonly ConnectedApp[] => {
  const app = (name: string, host: string | null, more: Partial<ConnectedApp> = {}): ConnectedApp => ({
    memberId: `app-${host}` as MemberId,
    name,
    host,
    connectedBy: "you",
    cards: 2,
    rooms: 0,
    since: now - 2 * DAY,
    endsAt: now + 5 * DAY,
    lastUsedAt: now - 9 * MINUTE,
    ended: null,
    ...more,
  });
  return [
    app("Notes assistant", "assistant.example.com"),
    app("Editor", null, {
      cards: 1,
      connectedBy: "dana",
      lastUsedAt: null,
      ended: "Its time is over. Connect it again to go on.",
    }),
  ];
};

export interface DemoPanelsOptions {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  /** kitshn came back from a copy (demo-returned.ts). */
  readonly returned?: ReturnedSource;
  readonly changes: (cardId: CardId | null) => readonly Change[];
  /** The map before and after one change, for its detail. */
  readonly changeGraphs?: (
    changeId: string,
  ) => { readonly before: GraphInput; readonly after: GraphInput } | null;
  /** The jobs of the card panels (runs, Actions), which History lists with the backups and deploys. */
  readonly cardJobs?: () => Promise<readonly JobView[]>;
}

/** The rows that differ between two maps, as the Worker's patch of one change gives them. */
export function graphDiff(before: GraphInput, after: GraphInput): ChangePatchDiff[] {
  const out: ChangePatchDiff[] = [];
  const diff = <T extends { readonly id: string }>(
    table: ChangePatchDiff["table"],
    was: readonly T[],
    is: readonly T[],
  ) => {
    const old = new Map(was.map((row) => [row.id, row]));
    const now = new Map(is.map((row) => [row.id, row]));
    for (const id of new Set([...old.keys(), ...now.keys()])) {
      const [a, b] = [old.get(id) ?? null, now.get(id) ?? null];
      if (JSON.stringify(a) !== JSON.stringify(b))
        out.push({ table, id, before: a, after: b } as ChangePatchDiff);
    }
  };
  diff("rooms", before.rooms, after.rooms);
  diff("cards", before.cards, after.cards);
  diff("wires", before.wires, after.wires);
  diff("members", before.members, after.members);
  return out;
}

/** A finished Ask of the demo History. */
const pastAsk = (
  id: string,
  at: number,
  fields: Pick<
    HistoryAskItem,
    "actorId" | "actorName" | "cardId" | "roomId" | "op" | "text" | "intent" | "state"
  > &
    Partial<HistoryAskItem>,
): HistoryAskItem => ({
  kind: "ask",
  key: `ask:${id}`,
  at,
  askId: id,
  canceled: false,
  readable: true,
  approverId: "you",
  approverName: "you",
  answeredBy: null,
  answeredByName: null,
  requestedDuration: "once",
  chosenDuration: null,
  expiresAt: at + DAY,
  ...fields,
});

/** The Asks of the demo History: the two pending ones of the Inbox and six that ended, three of them of several people. */
const demoHistoryAsks = (now: number): HistoryAskItem[] => [
  pastAsk("request-ran", now - 20 * MINUTE, {
    actorId: "you",
    actorName: "you",
    cardId: "riffle",
    roomId: "home-lab",
    op: "exec.run",
    text: "run a command on Riffle",
    intent: null,
    state: "approved",
    several: true,
    from: "Chrome on a Mac",
    another: true,
    approverId: "",
    approverName: "Dana and Sam",
    answeredBy: "",
    answeredByName: "Dana and Sam",
  }),
  pastAsk("request-back", now - 50 * MINUTE, {
    actorId: "claude-laptop",
    actorName: "claude-laptop",
    cardId: "riffle",
    roomId: "home-lab",
    op: "compose.restart",
    text: "restart Riffle",
    intent: "Load the new settings.",
    state: "denied",
    canceled: true,
    several: true,
    takenBackBy: "Dana",
    approverId: "",
    approverName: "Dana and you",
  }),
  pastAsk("request-changed", now - 70 * MINUTE, {
    actorId: "claude-laptop",
    actorName: "claude-laptop",
    cardId: "riffle",
    roomId: "home-lab",
    op: "compose.update",
    text: "update Riffle",
    intent: null,
    state: "expired",
    changed: true,
    several: true,
    approverId: "",
    approverName: "Dana and you",
  }),
  pastAsk("ask-deploy", now - 5 * MINUTE, {
    actorId: "claude-laptop",
    actorName: "claude-laptop",
    cardId: "riffle",
    roomId: "home-lab",
    op: "deploy.start",
    text: "deploy.start riffle\n  image: ghcr.io/example/riffle:sha-4f2c1d9\n  env:   +FEED_LIMIT=200",
    intent: "Ship the feed limit fix that the tests passed on.",
    state: "pending",
    expiresAt: now + 30 * MINUTE,
  }),
  pastAsk("ask-prune", now - 18 * MINUTE, {
    actorId: "t3-studio",
    actorName: "t3 on studio",
    cardId: "studio",
    roomId: "machines",
    op: "exec.run",
    text: "run docker builder prune --force in /srv on studio",
    intent: "Disk is at 94%. Free the build cache.",
    state: "pending",
    approverId: "admins",
    approverName: "admins",
    requestedDuration: "1h",
    expiresAt: now + 12 * MINUTE,
  }),
  pastAsk("ask-cache", now - 3 * HOUR, {
    actorId: "claude-laptop",
    actorName: "claude-laptop",
    cardId: "riffle",
    roomId: "home-lab",
    op: "exec.run",
    text: "run rm -rf /srv/riffle/cache in /srv/riffle on studio",
    intent: "The cache holds stale feed pages.",
    state: "denied",
    answeredBy: "you",
    answeredByName: "you",
  }),
  pastAsk("ask-move", now - 6 * HOUR, {
    actorId: "claude-laptop",
    actorName: "claude-laptop",
    cardId: "photos",
    roomId: "media",
    op: "card.move",
    text: "move photos to Sites",
    intent: null,
    state: "denied",
    canceled: true,
  }),
  pastAsk("ask-token", now - 30 * HOUR, {
    actorId: "riffle-repo",
    actorName: "example/riffle",
    cardId: "config",
    roomId: "sites",
    op: "values.set",
    text: "values.set config FEED_LIMIT=200",
    intent: "CI sets the feed limit of the release.",
    state: "expired",
    requestedDuration: "24h",
    expiresAt: now - 6 * HOUR,
  }),
];

/** The rooms of a scope: the Room and its Folders. */
const scopeRooms = (graph: GraphInput, roomId: string) =>
  new Set([roomId, ...graph.rooms.filter((room) => room.parentRoomId === roomId).map((room) => room.id)]);

/** The names of the sets that hold the place leaf of a machine, sorted, as `/api/machines` answers them. */
function setsOf(graph: { readonly members: readonly Member[] }, placeId: string): string[] {
  const leaf = graph.members.find(
    (member) => member.kind === "leaf" && member.verifier === "place" && member.externalId === placeId,
  );
  if (leaf === undefined) return [];
  return graph.members
    .flatMap((member) => (member.kind === "set" && member.memberIds.includes(leaf.id) ? [member.name] : []))
    .toSorted((a, b) => a.localeCompare(b));
}

const backupJob = (id: string, cardId: string, at: number, extra: Partial<Job> = {}): Job => ({
  id,
  cardId,
  kind: "backup",
  state: "succeeded",
  callerName: "kitshn schedule",
  summary: "snapshot 1.2 GB",
  createdAt: at,
  progress: { runId: `run-${id}`, paths: ["data"] },
  ...extra,
});

type Op = PluginsList["edgePlugins"][number]["ops"][number];
const ops = (plugin: string, level: Op["level"], names: readonly string[], mode: Op["mode"] = "call"): Op[] =>
  names.map((name) => ({ name: `${plugin}.${name}`, level, mode }));

/** The built-in daemon plugins of a connected v3 machine, with an external one on `studio`. */
const daemonPlugins = (external: boolean): PluginsList["machines"][number]["plugins"] => [
  {
    name: "compose",
    version: "3.0.0",
    scope: "builtin",
    ops: [
      ...ops("compose", "use", ["status", "logs"]),
      ...ops("compose", "use", ["logs_live"], "session"),
      ...ops("compose", "control", ["deploy", "stop"]),
    ],
  },
  { name: "localhost", version: "3.0.0", scope: "builtin", ops: ops("localhost", "use", ["open"]) },
  { name: "ports", version: "3.0.0", scope: "builtin", ops: ops("ports", "view", ["list"]) },
  {
    name: "exec",
    version: "3.0.0",
    scope: "builtin",
    ops: ops("exec", "control", ["run", "ssh", "forward"]),
  },
  ...(external
    ? [
        {
          name: "t3",
          version: "0.9.2",
          scope: "external" as const,
          ops: [...ops("t3", "use", ["threads"]), ...ops("t3", "control", ["send", "restart_server"])],
        },
      ]
    : []),
];

export const demoRouteProblem = (now: number) =>
  ({
    kind: "dns",
    key: "docs.example.com",
    state: "error",
    error: "Worker docs-old holds docs.example.com.",
    attempts: 3,
    retryAt: now + 40 * 60_000,
    cardId: "docs",
    effect: "stale",
    since: now - 3 * 60 * 60_000,
    quietUntil: null,
    holder: "docs-old",
    takeover: "offer",
  }) as const;

const NOT_RETURNED: ReturnedSource = {
  prepare() {},
  read: async () => null,
  webhookToken: () => Promise.reject(new Error("The demo has no webhook.")),
};

export function demoPanelsSource({
  wait,
  graph,
  changes,
  changeGraphs = () => null,
  cardJobs = async () => [],
  returned = NOT_RETURNED,
}: DemoPanelsOptions): PanelsSource {
  const now = Date.now();
  let jobs: Job[] = [
    backupJob("b-riffle-2", "riffle", now - 9 * HOUR, { summary: "snapshot 214 MB" }),
    backupJob("b-riffle-1", "riffle", now - 33 * HOUR, { summary: "snapshot 209 MB" }),
    backupJob("b-mc-1", "minecraft", now - 9 * HOUR, { summary: "snapshot 3.4 GB" }),
    backupJob("b-photos-1", "photos", now - 9 * HOUR, {
      state: "failed",
      summary: "pi is offline",
    }),
    { ...backupJob("d-riffle", "riffle", now - 2 * HOUR), kind: "deploy", callerName: "you", summary: null },
  ];
  let devices: PushDevice[] = [
    {
      id: "dev-phone",
      endpoint: "https://fcm.googleapis.com/fcm/send/demo",
      label: "Android",
      createdAt: now - 20 * DAY,
    },
  ];
  let mutes: NotificationFeed["mutes"] = {};
  let quietHours: QuietHours = QUIET_DEFAULT_HOURS;
  let runs: WaitingRun[] = [
    {
      cardId: "riffle-gh" as CardId,
      runId: "9120044711",
      actor: "octo-contrib",
      title: "PR #88 Fix feed paging",
    },
  ];
  let tookOver = false;
  const copies = demoCopies(wait);
  const cards = () => graph().cards;

  const placeOf = (cardId: string | null) =>
    cardId === null ? null : ((cards().find((card) => card.id === cardId)?.placeId ?? null) as CardId | null);
  const roomOf = (cardId: string | null) =>
    cardId === null ? null : (cards().find((card) => card.id === cardId)?.roomId ?? null);
  const historyJob = (job: Job): HistoryJob =>
    demoJob({
      jobId: job.id as HistoryJob["jobId"],
      kind: job.kind as JobKind,
      state: job.state as HistoryJob["state"],
      cardId: job.cardId as CardId | null,
      placeId: placeOf(job.cardId),
      caller: (job.callerName === "you" ? "you" : "kitshn-schedule") as MemberId,
      callerName: job.callerName,
      summary: job.summary,
      exitCode: job.state === "succeeded" ? 0 : null,
      signal: null,
      createdAt: job.createdAt,
      endedAt: job.state === "running" ? null : job.createdAt + 42_000,
      progress: job.progress,
    });
  const historyItems = async (): Promise<HistoryItem[]> => {
    const runs = await cardJobs();
    const jobItems = [
      ...jobs.map(historyJob),
      ...runs.map((view): HistoryJob => ({
        ...view,
        progress: view.kind === "action" ? { action: "migrate" } : null,
      })),
    ].map((job): HistoryItem => ({
      kind: "job",
      key: `job:${job.jobId}`,
      at: job.createdAt,
      actorId: job.caller,
      actorName: job.callerName,
      cardId: job.cardId,
      roomId: roomOf(job.cardId),
      job,
    }));
    const changeItems = changes(null).map((change): HistoryItem => {
      const rows = graphDiff(
        changeGraphs(change.id)?.before ?? graph(),
        changeGraphs(change.id)?.after ?? graph(),
      );
      const wired = /^wire\.(set|delete)$/.test(changeOp(change.summary))
        ? rows.find((entry) => entry.table === "wires")
        : undefined;
      const wire = wired?.after ?? wired?.before;
      const target =
        rows.flatMap((entry) =>
          entry.table === "cards"
            ? [entry.id]
            : entry.table === "wires" && (entry.after ?? entry.before)?.targetKind === "card"
              ? [(entry.after ?? entry.before)!.targetId]
              : [],
        )[0] ?? null;
      return {
        kind: "change",
        key: `change:${change.id}`,
        at: change.at,
        actorId: change.memberName,
        actorName: change.memberName,
        cardId: target,
        roomId: roomOf(target),
        changeId: change.id,
        op: changeOp(change.summary),
        summary: change.summary,
        undoes: change.undoes,
        undoneBy: change.undoneBy,
        undoable: change.undoneBy === null,
        linkedAsk: null,
        ...(wire && {
          share: {
            whoName: graph().members.find(({ id }) => id === wire.who)?.name ?? wire.who,
            targetKind: wire.targetKind,
            targetId: wire.targetId,
            before: wired?.before?.level ?? null,
            after: wired?.after?.level ?? null,
          },
        }),
      };
    });
    return [...jobItems, ...changeItems, ...demoHistoryAsks(now)].sort((a, b) => b.at - a.at);
  };

  let keeps: HistoryKept = HISTORY_KEPT;
  let plan: PlanView = { plan: "free", assumed: true };
  let appsOn = true;
  let apps = connectedApps(Date.now());
  let identity: IdentityStatus = {
    state: "off",
    readyAt: null,
    blockers: [],
    suspendedWires: 0,
    moves: false,
    movesAt: null,
    startNotes: [],
    offEnds: DEMO_OFF_ENDS,
    offConfirm: "demo",
  };
  const source: PanelsSource = {
    async usage() {
      await wait();
      return demoUsage(now, plan);
    },
    async setHistory(next) {
      await wait();
      keeps = { ...keeps, ...next };
    },
    async setPlan(next) {
      await wait();
      plan = { plan: next };
    },
    async diagnostics() {
      return {
        plugins: await readPlugins(),
        moreProblems: 0,
        problems: !tookOver && cards().some((card) => card.id === "docs") ? [demoRouteProblem(now)] : [],
      };
    },
    async changes(cardId) {
      await wait();
      return changes(cardId);
    },
    async history(query) {
      await wait();
      const rooms = query.roomId ? scopeRooms(graph(), query.roomId) : null;
      const needle = (query.q ?? "").toLowerCase();
      const scoped = (await historyItems()).filter(
        (item) =>
          (!query.cardId ||
            item.cardId === query.cardId ||
            (item.kind === "job" && item.job.placeId === query.cardId)) &&
          (rooms === null || (item.roomId !== null && rooms.has(item.roomId))) &&
          (!query.actor || item.actorId === query.actor) &&
          (needle === "" || matchesWords(JSON.stringify(item), needle)),
      );
      const kept = scoped.filter(
        (item) => inCategory(item, query.category ?? "all") && hasStatus(item, query.status ?? "all"),
      );
      // The demo cursor is the offset of the next page.
      const from = query.before ? Number(query.before) : 0;
      const limit = query.limit ?? 50;
      return {
        items: kept.slice(from, from + limit),
        next: from + limit < kept.length ? String(from + limit) : null,
        kept: keeps,
        includeChanges: true,
        counts:
          query.counts === false || query.before
            ? null
            : {
                running: scoped.filter((item) => hasStatus(item, "running")).length,
                failed: scoped.filter((item) => categoriesOf(item).has("failures")).length,
              },
      };
    },
    async changeDetail(changeId): Promise<ChangeDetail> {
      await wait();
      const change = changes(null).find((each) => each.id === changeId);
      const graphs = changeGraphs(changeId);
      if (change === undefined || graphs === null) throw new Error(`No change ${changeId}.`);
      return {
        id: change.id,
        at: change.at,
        member: change.memberName,
        memberName: change.memberName,
        summary: change.summary,
        undoes: change.undoes,
        undoneBy: change.undoneBy,
        undoable: change.undoneBy === null,
        undoBlockedReason: change.undoneBy === null ? null : `Already undone by change #${change.undoneBy}.`,
        isLatestForRows: true,
        entries: graphDiff(graphs.before, graphs.after),
      };
    },
    async jobs() {
      await wait();
      return jobs;
    },
    async machines() {
      await wait();
      return cards()
        .filter(isMachineCard)
        .map((card) => {
          const online = cardFace(card).status === "online";
          return {
            id: card.id,
            name: cardFace(card).title,
            roomId: card.roomId,
            online,
            version: online ? "3.0.0" : null,
            os: online ? "linux/arm64" : null,
            sets: setsOf(graph(), card.id),
          };
        });
    },
    async takeOver() {
      await wait();
      tookOver = true;
    },
    async plugins() {
      await wait();
      const machines = cards()
        .filter(isMachineCard)
        .map((card): PluginsList["machines"][number] => {
          const connected = cardFace(card).status === "online";
          return {
            placeId: card.id,
            name: cardFace(card).title,
            connected,
            protocol: connected ? "v3" : "offline",
            version: connected ? "3.0.0" : "2.9.4",
            os: connected ? "linux x64" : null,
            plugins: connected ? daemonPlugins(card.id === "studio") : [],
          };
        });
      return {
        edgePlugins: [
          {
            name: "kernel",
            scope: "edge",
            enabled: true,
            looks: ["place"],
            ops: [
              ...ops("card", "control", ["create", "move", "delete", "set_data"]),
              ...ops("wire", "control", ["set", "end"]),
              ...ops("ask", null, ["answer"]),
            ],
          },
          {
            name: "cf-access",
            scope: "edge",
            enabled: true,
            looks: ["site", "port"],
            ops: ops("cf-access", "control", ["sync"]),
          },
          {
            name: "stores",
            scope: "edge",
            enabled: true,
            looks: ["secrets", "values"],
            ops: [...ops("stores", "use", ["get", "list"]), ...ops("stores", "control", ["set", "delete"])],
          },
          {
            name: "files",
            scope: "edge",
            enabled: true,
            looks: ["file", "site"],
            ops: [...ops("files", "view", ["list"]), ...ops("files", "control", ["publish", "delete"])],
          },
          {
            name: "plugins",
            scope: "edge",
            enabled: true,
            looks: [],
            ops: ops("plugins", "view", ["list"]),
          },
          // The ops of packages/edge/src/v3/plugins/proxy.ts and site.ts. A null level: the rule of the call decides.
          {
            name: "proxy",
            scope: "edge",
            enabled: true,
            looks: ["proxy"],
            ops: [...ops("proxy", "control", ["configure"]), ...ops("proxy", "use", ["call"])],
          },
          {
            name: "site",
            scope: "edge",
            enabled: true,
            looks: ["site"],
            ops: [
              ...ops("site", "control", ["configure"]),
              ...ops("site", null, [
                "deliveries",
                "replay",
                "rows_list",
                "rows_mutate",
                "sql",
                "uploads_stats",
                "export",
                "import",
                "kv_get",
                "kv_set",
                "kv_patch",
                "kv_delete",
              ]),
            ],
          },
          {
            name: "github",
            scope: "edge",
            enabled: false,
            reason: "DEPLOY_OWNER_IDS is not set.",
            looks: [],
            ops: [],
          },
          {
            name: "cf-app",
            scope: "edge",
            enabled: false,
            reason: "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set.",
            looks: [],
            ops: [],
          },
        ],
        machines,
        runtime: {
          version: DEMO_VERSION,
          host: "kitshn.example.com",
          zone: "example.com",
          reconcileEnabled: true,
          daemonUpgradeEnabled: false,
          storesConfigured: true,
          backupConfigured: true,
          githubAppConfigured: false,
          cloudflareApiConfigured: false,
          connectedMachines: machines.filter((machine) => machine.connected).length,
          totalMachines: machines.length,
        },
      };
    },
    async installation() {
      await wait();
      const backups = jobs.filter((job) => job.kind === "backup");
      const good = backups.filter((job) => job.state === "succeeded");
      return {
        version: DEMO_VERSION,
        newest: DEMO_VERSION,
        ahead: false,
        backups: [...new Set(backups.flatMap((job) => job.cardId ?? []))].map((cardId) => ({
          cardId,
          at: good.find((job) => job.cardId === cardId)?.createdAt ?? null,
        })),
        copies: copies.status(),
        history: { kept: keeps, changes: 1240, bytes: 12_400_000 },
        github: [],
        oldPrograms: [],
        approvalsWait: null,
        passkeyLogin: null,
        oldAddress: null,
      };
    },
    copies: copies.source,
    returned,
    async library() {
      await wait();
      return cards()
        .filter((card) => LIBRARY_KINDS.has(cardLook(card)))
        .map((card) => {
          const face = cardFace(card);
          return {
            id: card.id,
            look: cardLook(card),
            name: face.title,
            roomId: card.roomId,
            // A full-level `view` Wire of `everyone` on the card makes a library item public.
            public: graph().wires.some(
              (wire) =>
                wire.who === EVERYONE_MEMBER_ID &&
                wire.targetKind === "card" &&
                wire.targetId === card.id &&
                wire.ops === null &&
                wire.asks === null,
            ),
            url: face.address === null ? null : addressUrl(face.address),
            size: null,
          };
        });
    },
    async deleteFiles() {
      await wait();
    },
    async notifications() {
      await wait();
      const muted = (kind: NotificationKind) => mutes[kind] !== undefined;
      return {
        events: [
          { id: "machine:pi", kind: "machine", at: null, title: "pi is offline", muted: muted("machine") },
          {
            id: "ask:ask-deploy",
            kind: "ask",
            at: now - 5 * MINUTE,
            title: "claude-laptop wants to deploy riffle",
            muted: muted("ask"),
          },
          {
            id: "job:b-photos-1",
            kind: "job",
            at: now - 9 * HOUR,
            title: "backup failed: pi is offline",
            muted: muted("job"),
          },
        ],
        mutes,
        quietHours,
      };
    },
    async quiet(hours) {
      await wait();
      quietHours = hours;
    },
    async mute(kind, until: MuteUntil | null) {
      await wait();
      const { [kind]: _old, ...rest } = mutes;
      mutes = until === null ? rest : { ...rest, [kind]: until };
    },
    async push() {
      await wait();
      return { vapidPublicKey: "BDemoKeyOnlyForTheDemo", devices };
    },
    async subscribePush(device) {
      await wait();
      devices = [
        ...devices,
        {
          id: `dev-${devices.length + 1}`,
          endpoint: device.endpoint,
          label: device.label ?? null,
          createdAt: Date.now(),
        },
      ];
    },
    async removePush(id) {
      await wait();
      devices = devices.filter((device) => device.id !== id);
    },
    async signOutAll() {
      await wait();
      return { revoked: ["riffle", "trek-site", "docs"], left: [] };
    },
    identity: {
      async status() {
        await wait();
        if (identity.readyAt !== null && Date.now() >= identity.readyAt)
          identity = { ...identity, state: "on", readyAt: null };
        return identity;
      },
      async set(enabled) {
        await wait();
        identity = {
          ...identity,
          state: enabled ? "starting" : "off",
          readyAt: enabled ? Date.now() + DEMO_IDENTITY_START_MS : null,
        };
      },
    },
    apps: {
      async list() {
        await wait();
        return {
          enabled: appsOn,
          canSwitch: true,
          address: appsOn ? "https://home.example.com/oauth/mcp" : null,
          waits: null,
          apps,
        };
      },
      async disconnect(memberId) {
        await wait();
        apps = apps.filter((app) => app.memberId !== memberId);
      },
      async set(enabled) {
        await wait();
        appsOn = enabled;
        if (!enabled)
          apps = apps.map((app) => ({ ...app, ended: "An owner turned connected apps off meanwhile." }));
      },
    },
    async waitingRuns() {
      await wait();
      return runs;
    },
    async allowRun(cardId, runId) {
      await wait();
      if (!cards().some((card) => card.id === cardId)) throw new PluginOpRefused(`No repo card ${cardId}.`);
      runs = runs.filter((run) => run.runId !== runId);
    },
    stats: demoStats(
      wait,
      (cardId) => (cards().find((card) => card.id === cardId)?.placeId ?? null) as CardId | null,
      (placeId) => {
        const place = cards().find((card) => card.id === placeId);
        return place !== undefined && cardFace(place).status === "online";
      },
    ),
    backups: {
      async backup(cardId) {
        await wait();
        jobs = [
          backupJob(`b-${cardId}-${jobs.length}`, cardId, Date.now(), {
            callerName: "you",
            state: "running",
            summary: null,
          }),
          ...jobs,
        ];
      },
      async restore(cardId) {
        await wait();
        jobs = [
          {
            ...backupJob(`r-${cardId}-${jobs.length}`, cardId, Date.now()),
            kind: "restore",
            callerName: "you",
            state: "running",
            summary: null,
          },
          ...jobs,
        ];
      },
    },
  };
  // `/api/plugins` and `/api/diagnostics` are two reads of the Worker.
  const readPlugins = source.plugins;
  return source;
}
