// The `?demo=1` fake of remote execution: the Actions of `riffle` and of the machine `studio` with their schedules, the
// Jobs of each app card (one of each state, `lost` too), and a Session transport that plays scripted output, so the
// Session viewer, Attach, Stop and the Action buttons all run with no Worker.
import {
  PLACE_EDGE_ID,
  jobExecution,
  type CardId,
  type JobId,
  type JobView,
  type MemberId,
  type SessionGrant,
} from "@kitshn/core/client";
import type { PluginOpResult } from "../lib/op.ts";
import type { SessionHandlers } from "../lib/session.ts";
import type { SessionTransport, StreamLine, StreamSource } from "../lib/stream.ts";
import type { ActionSchedulesSource, RunAction } from "./actions.ts";
import { demoKeySchedules } from "./demo-keys.ts";
import type { IssueMutesSource } from "../views/health.ts";
import type { JobsSource } from "./jobs.ts";

export function demoJob<T extends Omit<JobView, "execution">>(job: T): T & JobView {
  return { ...job, execution: jobExecution({ ...job, id: job.jobId }) };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP_MS = 450;

/**
 * The `actions` body key of `riffle`: no params, an int param, an enum param, and one on the host that runs nightly,
 * in its folder, with the restic password from the store `secrets`.
 */
export const RIFFLE_ACTIONS = {
  restart: {
    title: "Restart web",
    level: "use",
    run: ["docker", "compose", "restart", "web"],
    service: "web",
  },
  migrate: {
    title: "Run migration",
    level: "control",
    run: ["./manage.py", "migrate", "--to", "{step}"],
    service: "web",
    params: { step: { type: "int", min: 1, max: 40 } },
  },
  flush: {
    title: "Flush cache",
    level: "use",
    run: ["./manage.py", "flush", "{scope}"],
    service: "web",
    params: { scope: { type: "enum", values: ["feeds", "images", "all"] } },
  },
  snapshot: {
    title: "Snapshot media",
    level: "control",
    run: ["restic", "backup", "media"],
    schedule: "30 2 * * *",
    notify: "on-fail",
    cwd: "/srv/riffle",
    secrets: ["secrets"],
    grantedBy: "you",
  },
  check_api: {
    kind: "http",
    title: "Check feed API",
    level: "use",
    url: "https://api.riffle.example.com/health",
    expectJsonPath: { path: "status", equals: "ok" },
    schedule: "*/30 * * * *",
    grantedBy: "you",
  },
  test_token: {
    kind: "http",
    title: "Test API token",
    level: "control",
    hidden: true,
    url: "https://api.riffle.example.com/v1/token/verify",
    headers: { authorization: "Bearer {secret:API_TOKEN}" },
    schedule: "0 */8 * * *",
    grantedBy: "you",
  },
} as const;

/** The `actions` body key of the machine `studio`, as `cardActions` deploys it: a nightly cleanup of old images. */
export const STUDIO_ACTIONS = {
  prune: {
    title: "Prune images",
    level: "control",
    run: ["docker", "image", "prune", "--all", "--force", "--filter", "until=168h"],
    schedule: "0 3 * * *",
    notify: "on-fail",
    grantedBy: "you",
  },
} as const;

type Script = readonly (readonly ["stdout" | "stderr", string])[];

const LOGS: Script = [
  ["stdout", "web-1  | GET /feed 200 41ms"],
  ["stdout", "web-1  | GET /feed/42 200 18ms"],
  ["stderr", "web-1  | WARN slow query: feeds.list took 812ms"],
  ["stdout", "worker-1 | refreshed 12 feeds"],
  ["stdout", "web-1  | GET /healthz 200 2ms"],
  ["stderr", "worker-1 | ERROR feed https://blog.example.com/rss: 503"],
  ["stdout", "worker-1 | retry in 30s"],
  ["stdout", "web-1  | POST /api/read 204 9ms"],
];
const MIGRATION: Script = [
  ["stdout", "Operations to perform: apply migrations to step 14"],
  ["stdout", "  Applying feeds.0012_read_state... OK"],
  ["stderr", "  WARNING: feeds.0013 rewrites 48 210 rows"],
  ["stdout", "  Applying feeds.0013_backfill... 31%"],
  ["stdout", "  Applying feeds.0013_backfill... 64%"],
];
const RUN: Script = [
  ["stdout", "Container riffle-web-1  Restarting"],
  ["stderr", 'time="12:04:11" level=warning msg="healthcheck took 2.1s"'],
  ["stdout", "Container riffle-web-1  Started"],
];

/** Plays `script` on the handlers of a Session, then the exit when `exit` is a code; null keeps the Session live. */
function play(script: Script, exit: number | null, handlers: SessionHandlers): () => void {
  let step = 0;
  handlers.onReady();
  const timer = setInterval(() => {
    const line = script[step];
    step += 1;
    if (line) return handlers.onOutput(line[0], `${line[1]}\n`);
    clearInterval(timer);
    if (exit !== null) handlers.onEnd({ kind: "exit", code: exit, signal: null, error: null });
  }, STEP_MS);
  return () => clearInterval(timer);
}

/** Scripted Sessions by Job: live logs and a running migration stay live; a fresh Action run exits 0. */
export const demoSessions: SessionTransport = {
  thumbprint: async () => "demo-key",
  open: (grant, handlers) =>
    grant.jobId.startsWith("logs-")
      ? play(LOGS, null, handlers)
      : grant.jobId.endsWith("-migrate")
        ? play(MIGRATION, null, handlers)
        : play(RUN, 0, handlers),
};

const grant = (jobId: string, placeId: string): SessionGrant =>
  ({
    kind: "session",
    jobId,
    placeId,
    pass: "demo",
    expiresAt: Date.now() + MINUTE,
    direct: "",
    relay: "",
  }) as SessionGrant;

/** The live logs of a Compose card over a scripted Session. */
export const demoLogs =
  (cardId: string): StreamSource =>
  (handlers) => {
    const lines: StreamLine[] = [];
    return demoSessions.open(grant(`logs-${cardId}`, "studio"), {
      onReady: handlers.onLive,
      onOutput: (channel, text) => {
        const line = { at: Date.now(), channel, text: text.trimEnd() };
        lines.push(line);
        handlers.onLine(line);
      },
      onEnd: handlers.onEnd,
    });
  };

const YOU = "you" as MemberId;

/** The releases of riffle, newest first (#384): the machine keeps three; the oldest was pruned. */
export const RIFFLE_RELEASES = [
  "20261207094200-9f3c2a1-4b7e",
  "20261206181500-77d01be-a2c9",
  "20261205120300-3e8a9f0-11d4",
  "20261203081000-c41b7d2-9e05",
] as const;
const RIFFLE_COMMITS = [
  "9f3c2a1d84e6b0c55f1a2e3d4c5b6a7980f1e2d3",
  "77d01be5c3a9f8e7d6c5b4a3928170f6e5d4c3b2",
  "3e8a9f0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f",
  "c41b7d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c",
] as const;
/** The release record of riffle release `index`, as the daemon reports it. */
const riffleRelease = (index: number, previous: number | null): NonNullable<JobView["deploy"]> => ({
  releaseTag: RIFFLE_RELEASES[index]!,
  previousReleaseTag: previous === null ? null : RIFFLE_RELEASES[previous]!,
  commit: RIFFLE_COMMITS[index]!,
  imageDigest: `sha256:${(index + 1).toString(16).repeat(64)}`,
  strategy: "blue-green",
  slot: index % 2 === 0 ? "g" : "b",
  retainedReleases: RIFFLE_RELEASES.slice(index, index + 3),
});
/** The jellyfin release that runs with old store values (its card is out of date). */
export const JELLYFIN_RELEASE = "20261206210000-5d2e8c4-7a10";

/**
 * The Jobs of one card: on riffle a running Action, a lost run, a failed run and a deploy; on studio a run of
 * another caller, whose output waits for your passkey; on any other card a deploy.
 */
function demoJobRows(cardId: CardId, now: number, started: readonly JobView[]): JobView[] {
  const job = (id: string, rest: Partial<JobView> & Pick<JobView, "kind" | "state">): JobView =>
    demoJob({
      jobId: `${cardId}-${id}` as JobId,
      cardId,
      placeId: "studio" as CardId,
      caller: YOU,
      callerName: "you",
      summary: null,
      exitCode: null,
      signal: null,
      createdAt: now - HOUR,
      endedAt: null,
      ...rest,
    });
  const mine = started.filter((each) => each.cardId === cardId);
  if (cardId === "studio")
    return [
      ...mine,
      job("df", {
        kind: "exec.run",
        state: "succeeded",
        summary: "df -h /srv",
        exitCode: 0,
        caller: "t3-studio" as MemberId,
        callerName: "t3 on studio",
        createdAt: now - 12 * MINUTE,
        endedAt: now - 12 * MINUTE,
      }),
    ];
  if (cardId === "riffle-gh") {
    /** The run of an event, whose output every reader gets from its first line. */
    const run = (...args: Parameters<typeof job>) => {
      const made = job(...args);
      return { ...made, execution: { ...made.execution, origin: "event" as const } };
    };
    return [
      ...mine,
      run("dl-1", {
        kind: "exec.run",
        state: "running",
        summary: "build",
        builds: { sha: "9f3c2a1d84e6b0c55f1a2e3d4c5b6a7980f1e2d3", pr: 88 },
        createdAt: now - 3 * MINUTE,
      }),
      run("dl-3", {
        kind: "exec.run",
        state: "running",
        summary: "check on GitHub Actions",
        builds: { sha: "77d01be5c3a9f8e7d6c5b4a3928170f6e5d4c3b2", pr: 91 },
        placeId: PLACE_EDGE_ID,
        createdAt: now - 26 * MINUTE,
      }),
      run("dl-5", {
        kind: "exec.run",
        state: "failed",
        summary: "build",
        builds: { sha: "3e8a9f0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f", branch: "main" },
        exitCode: 2,
        createdAt: now - 55 * MINUTE,
        endedAt: now - 51 * MINUTE,
      }),
    ];
  }
  if (cardId === "jellyfin")
    return [
      ...mine,
      job("deploy", {
        kind: "deploy",
        state: "succeeded",
        createdAt: now - 14 * HOUR,
        endedAt: now - 14 * HOUR,
        deploy: {
          releaseTag: JELLYFIN_RELEASE,
          previousReleaseTag: null,
          commit: "5d2e8c4a1b0f9e8d7c6b5a49382716f5e4d3c2b1",
          imageDigest: `sha256:${"e".repeat(64)}`,
          strategy: "recreate",
          slot: null,
          retainedReleases: [JELLYFIN_RELEASE],
        },
      }),
    ];
  if (cardId !== "riffle")
    return [...mine, job("deploy", { kind: "deploy", state: "succeeded", createdAt: now - 2 * HOUR })];
  return [
    ...mine,
    job("migrate", {
      kind: "action",
      state: "running",
      summary: "Run migration · step 14",
      createdAt: now - 4 * MINUTE,
    }),
    job("backfill", {
      kind: "exec.run",
      state: "failed",
      summary: "./manage.py backfill --since 2026-11-01",
      exitCode: 3,
      createdAt: now - 40 * MINUTE,
      endedAt: now - 38 * MINUTE,
    }),
    job("lost", {
      kind: "exec.run",
      state: "lost",
      summary: "rsync -a /srv/riffle/media/ backup:/riffle",
      caller: "claude-laptop" as MemberId,
      callerName: "claude-laptop",
      createdAt: now - 3 * HOUR,
      endedAt: now - 2 * HOUR,
    }),
    job("restart", {
      kind: "restart",
      state: "succeeded",
      createdAt: now - 70 * MINUTE,
      endedAt: now - 70 * MINUTE,
    }),
    job("deploy-4", {
      kind: "deploy",
      state: "succeeded",
      createdAt: now - 2 * HOUR,
      endedAt: now - 2 * HOUR,
      deploy: riffleRelease(0, 1),
    }),
    job("deploy-3", {
      kind: "deploy",
      state: "failed",
      summary: "the health check of riffle-g did not pass within 30 s. riffle-b still serves.",
      createdAt: now - 5 * HOUR,
      endedAt: now - 5 * HOUR,
    }),
    job("deploy-2", {
      kind: "deploy",
      state: "succeeded",
      createdAt: now - 18 * HOUR,
      endedAt: now - 18 * HOUR,
      deploy: riffleRelease(1, 2),
    }),
    job("deploy-1", {
      kind: "deploy",
      state: "succeeded",
      createdAt: now - 2 * 24 * HOUR,
      endedAt: now - 2 * 24 * HOUR,
      deploy: riffleRelease(2, 3),
    }),
    job("deploy-0", {
      kind: "deploy",
      state: "succeeded",
      createdAt: now - 4 * 24 * HOUR,
      endedAt: now - 4 * 24 * HOUR,
      deploy: riffleRelease(3, null),
    }),
  ];
}

const SPOOL: Readonly<Record<string, { readonly out: string; readonly err: string }>> = {
  "riffle-gh-dl-1": {
    out: "Packages: +241\nProgress: resolved 241, reused 241, added 241, done\nDone in 2.7s using pnpm\npassed  static  41 s\npassed  browser-1  120 s\npassed  browser-2  97 s\npassed  workers-1  186 s\npassed  workers-2  194 s\n",
    err: "",
  },
  "riffle-gh-dl-3": {
    out: "Runs on GitHub Actions\nhttps://github.com/example/riffle/actions/runs/1862\n",
    err: "",
  },
  "riffle-gh-dl-5": {
    out: "bun install v1.5.0\n412 packages installed\n",
    err: "::error file=src/feed.ts,line=31::Property 'title' does not exist on type 'Entry'\n",
  },
  "studio-df": {
    out: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p2  916G  861G   55G  94% /srv\n",
    err: "",
  },
  "riffle-backfill": {
    out: "backfill: 2026-11-01 → 2026-12-06\nread 18 204 entries\nwrote 18 190 entries\n",
    err: "error: 14 entries have no feed (ids 9912…9925)\nbackfill: exit 3\n",
  },
  "riffle-lost": {
    out: "sending incremental file list\nmedia/2026/11/\nmedia/2026/11/IMG_2210.jpg\n",
    err: "",
  },
};

/** The next time at `hour:minute` UTC after `now`, as a daily cron fires. */
function nextDaily(now: number, hour: number, minute: number): number {
  const day = new Date(now);
  const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute);
  return at > now ? at : at + 24 * HOUR;
}

/** The last run of an Action that the demo started, by `<cardId>:<action>`, for the health of its schedule. */
export type DemoRuns = ReadonlyMap<string, { readonly jobId: string; readonly at: number }>;

/**
 * `actions.schedules` of the demo: the last nightly run of each scheduled Action started. A run from the map (`runs`)
 * moves the health of its row, as the Worker does when the Job of a scheduled Action ends.
 */
export function demoActionSchedules(
  wait: () => Promise<unknown>,
  runs: DemoRuns = new Map(),
  mutes: Pick<IssueMutesSource, "read"> = { read: async () => ({}) },
): ActionSchedulesSource {
  return async (cardId) => {
    const muted = await mutes.read();
    const you = muted["action_failing"]
      ? ("muted-everywhere" as const)
      : muted[`action_failing@${cardId}`]
        ? ("muted" as const)
        : ("hears" as const);
    const rows = await nightlyRows(wait, cardId);
    return rows.map((each) => {
      const row = { ...each, tells: { anybody: true, you } };
      const ran = runs.get(`${cardId}:${row.actionName}`);
      return ran === undefined
        ? row
        : {
            ...row,
            lastRunAt: ran.at,
            lastJobId: ran.jobId,
            lastOutcome: "started",
            lastStatus: "ok" as const,
            lastCheckedAt: ran.at,
            consecutiveFailures: 0,
            lastError: null,
          };
    });
  };
}

async function nightlyRows(wait: () => Promise<unknown>, cardId: CardId) {
  {
    await wait();
    const now = Date.now();
    const row = (actionName: string, schedule: string, hour: number, minute: number) => {
      const nextRunAt = nextDaily(now, hour, minute);
      return {
        actionName,
        schedule,
        nextRunAt,
        lastRunAt: nextRunAt - 24 * HOUR,
        lastJobId: `${cardId}-${actionName}-nightly`,
        lastOutcome: "started",
        lastStatus: "ok" as const,
        lastCheckedAt: nextRunAt - 24 * HOUR,
        consecutiveFailures: 0,
        lastError: null,
      };
    };
    if (cardId === "studio") return [row("prune", STUDIO_ACTIONS.prune.schedule, 3, 0)];
    if (cardId === "secrets") return demoKeySchedules(now);
    if (cardId === "riffle")
      return [
        {
          ...row("check_api", RIFFLE_ACTIONS["check_api"].schedule, 0, 0),
          nextRunAt: now + 12 * MINUTE,
          lastRunAt: now - 18 * MINUTE,
          lastStatus: "failing" as const,
          lastCheckedAt: now - 18 * MINUTE,
          consecutiveFailures: 2,
          lastError: "HTTP 502, expected 200 to 299.",
        },
        row("snapshot", RIFFLE_ACTIONS.snapshot.schedule, 2, 30),
        row("test_token", RIFFLE_ACTIONS["test_token"].schedule, 0, 0),
      ];
    return [];
  }
}

/**
 * The jobs ops of the demo. A stop ends the Job; an Action run adds a running Job. An `http` Action runs in the Worker:
 * its Job is on `place-edge`, ends at once and has no Stop, as `startHttpAction` of the Worker.
 */
export function demoJobs(
  wait: () => Promise<unknown>,
): Omit<JobsSource, "update"> & { readonly run: RunAction; readonly runs: DemoRuns } {
  const started: JobView[] = [];
  const runsByAction = new Map<string, { readonly jobId: string; readonly at: number }>();
  const stopped = new Set<string>();
  let runs = 0;
  const ok = <T>(data: T) => ({ ok: true, data }) as const;
  return {
    runs: runsByAction,
    sessions: demoSessions,
    async list(cardId) {
      await wait();
      const jobs = demoJobRows(cardId, Date.now(), started).map((job) =>
        stopped.has(job.jobId)
          ? demoJob({ ...job, state: "canceled", signal: "TERM", endedAt: Date.now() })
          : job,
      );
      return ok({ jobs });
    },
    async get(cardId, jobId) {
      await wait();
      return ok(demoJobRows(cardId, Date.now(), started).find((job) => job.jobId === jobId)!);
    },
    async ofRun(run) {
      await wait();
      return { cardId: "riffle-gh" as CardId, jobId: `riffle-gh-${run}` as JobId };
    },
    async output(_cardId, jobId) {
      await wait();
      const spool = SPOOL[jobId] ?? { out: "", err: "" };
      return ok({ ...spool, next: { out: spool.out.length, err: spool.err.length }, done: true });
    },
    async attach(_cardId, jobId) {
      await wait();
      return ok(grant(jobId, "studio"));
    },
    async stop(_cardId, jobId) {
      await wait();
      stopped.add(jobId);
      return ok({});
    },
    async run(cardId, action): Promise<PluginOpResult> {
      await wait();
      runs += 1;
      const jobId = `${cardId}-run-${runs}` as JobId;
      const now = Date.now();
      const http = action.kind === "http";
      started.unshift(
        demoJob({
          jobId,
          kind: "action",
          state: http ? "succeeded" : "running",
          cardId,
          placeId: (http ? PLACE_EDGE_ID : "studio") as CardId,
          caller: YOU,
          callerName: "you",
          summary: action.title,
          exitCode: http ? 0 : null,
          signal: null,
          createdAt: now,
          endedAt: http ? now : null,
        }),
      );
      runsByAction.set(`${cardId}:${action.name}`, { jobId, at: now });
      return ok(http ? { kind: "done", jobId, exitCode: 0 } : { kind: "started", jobId });
    },
  };
}
