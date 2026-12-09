// The `service` machine plugin: a `service` workload is one process that the daemon keeps running, with no Docker
// (a dev server, a sync tool, a bot from a dotfiles recipe). It shares the app host of every app (apphost.ts): the app
// folder with its data and logs, the socket folder, and the kitshn variables (K-822). `service.apply` writes its record
// and (re)starts it; the restart policy decides what an exit does (`always`, `on-failure`, `never`), with a backoff
// that doubles from 1 s to 1 min and starts over after a run of a minute. Its output goes to a spool file in the log
// folder (`service.log`, cut to its last 1 MiB on each start), which `service.logs` reads.
// Known limit: the daemon supervises the process itself, so a daemon restart restarts each service that should run and
// has no env; one with an env waits in `needs-env` for the next `service.apply`.
// Revisit with a KeepAlive job-shim if a service must outlive its daemon.
import type { CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { appEnv, appFolderOf, appSocketFolder, prepareAppFolders } from "../apphost.ts";
import type { BackupHook } from "../backup.ts";
import type { AccessTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { Exposure } from "../protocol.ts";
import { errorText } from "../run.ts";
import { Command, Hostname, Port, cardOf, decode, readJson, writeJson } from "./common.ts";

export const RESTART_POLICIES = ["always", "on-failure", "never"] as const;
export type RestartPolicy = (typeof RESTART_POLICIES)[number];

/** The first wait before a restart; each restart in a row doubles it, up to `MAX_BACKOFF_MS`. */
export const FIRST_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60_000;
/** A run this long counts as healthy: the next restart waits `FIRST_BACKOFF_MS` again. */
export const HEALTHY_RUN_MS = 60_000;
/** The spool keeps this much output across starts. */
const SPOOL_KEEP_BYTES = 1024 * 1024;
const LOG_FILE = "service.log";

const ApplyInput = Schema.Struct({
  command: Command,
  /** A folder of the app folder (`data` by default), or an absolute path on the machine. */
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  restart: Schema.optionalKey(Schema.Literals(RESTART_POLICIES)),
  /** The loopback port that the service listens on, which its hostnames and the mesh reach. */
  port: Schema.optionalKey(Port),
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMaxLength(5))),
  recipeKey: Schema.optionalKey(Schema.String),
  environment: Schema.optionalKey(Schema.String),
});
type ApplyInput = typeof ApplyInput.Type;

const LogsInput = Schema.Struct({
  lines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))),
});

/** What a service keeps on disk (`apps/<cardId>/service.json`). Its env holds no secret: the record lives on disk. */
export interface ServiceRecord {
  readonly cardId: CardId;
  readonly command: readonly [string, ...string[]];
  readonly cwd: string | null;
  readonly restart: RestartPolicy;
  readonly port: number | null;
  readonly hostnames: readonly string[];
  readonly recipeKey: string | null;
  readonly environment: string | null;
  /** False after `service.stop`: a daemon restart leaves it stopped. */
  readonly running: boolean;
  /**
   * `service.apply` sent an env (secrets and values). The daemon keeps it in memory only, so after a daemon restart the
   * service waits in `needs-env` for the next `service.apply` instead of starting without it.
   */
  readonly hasEnv: boolean;
}

export interface ServiceStatus {
  /** `needs-env`: it should run, but its env went with the old daemon process; the next `service.apply` starts it. */
  readonly state: "running" | "waiting" | "stopped" | "failed" | "needs-env";
  readonly pid: number | null;
  readonly restarts: number;
  readonly lastExit: { readonly code: number | null; readonly at: number } | null;
  /** When it restarts, while it waits for its backoff. */
  readonly restartAt: number | null;
}

/** Whether a policy restarts a process that exited with `code` (null: a signal ended it). */
export const restarts = (policy: RestartPolicy, code: number | null) =>
  policy === "always" || (policy === "on-failure" && code !== 0);

/** The wait before restart number `streak` (0 for the first in a row). */
export const backoffMs = (streak: number) => Math.min(FIRST_BACKOFF_MS * 2 ** streak, MAX_BACKOFF_MS);

const recordFileOf = (data: string, cardId: CardId) => join(appFolderOf(data, cardId), "service.json");

/** Cuts the spool to its last `SPOOL_KEEP_BYTES`, so a service that crashes in a loop cannot fill the disk. */
function trimSpool(file: string) {
  if (!existsSync(file) || statSync(file).size <= SPOOL_KEEP_BYTES) return;
  const bytes = readFileSync(file);
  writeFileSync(file, bytes.subarray(bytes.byteLength - SPOOL_KEEP_BYTES), { mode: 0o600 });
}

export interface ServicePluginOptions {
  readonly data: string;
  readonly access?: AccessTable;
  readonly log?: (text: string) => void;
  /** What a service starts with besides its own variables (the PATH of the daemon). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Tests make time and the wait short. */
  readonly now?: () => number;
  readonly backoff?: (streak: number) => number;
}

interface Supervised {
  record: ServiceRecord;
  env: Readonly<Record<string, string>>;
  process: ReturnType<typeof Bun.spawn> | null;
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  streak: number;
  status: ServiceStatus;
  /** Set when an op stopped it, so its exit restarts nothing. */
  stopping: boolean;
}

export function servicePlugin(options: ServicePluginOptions): MachinePlugin & { stopAll(): void } {
  const { data, access, log = () => {} } = options;
  const now = options.now ?? Date.now;
  const wait = options.backoff ?? backoffMs;
  const running = new Map<CardId, Supervised>();
  /** The env of each service as `service.apply` sent it, for `service.start` after a stop. Memory only. */
  const envs = new Map<CardId, Readonly<Record<string, string>>>();
  const record = (cardId: CardId) => readJson<ServiceRecord | null>(recordFileOf(data, cardId), null);
  const records = (): ServiceRecord[] => {
    const folder = join(data, "apps");
    if (!existsSync(folder)) return [];
    return readdirSync(folder).flatMap((cardId) => record(cardId as CardId) ?? []);
  };

  function start(entry: Supervised) {
    const { record: service } = entry;
    const folders = prepareAppFolders(data, service.cardId);
    const spool = join(folders.logDir, LOG_FILE);
    trimSpool(spool);
    const out = openSync(spool, "a", 0o600);
    const env = {
      ...Object.fromEntries(
        Object.entries(options.baseEnv ?? process.env).filter(
          (pair): pair is [string, string] => pair[1] !== undefined,
        ),
      ),
      ...appEnv(
        access,
        service.cardId,
        folders,
        { recipeKey: service.recipeKey ?? undefined, environment: service.environment ?? undefined },
        entry.env,
        { socketDir: appSocketFolder(data, service.cardId), port: service.port },
      ),
    };
    try {
      const child = Bun.spawn([...service.command], {
        cwd:
          service.cwd === null
            ? folders.dataDir
            : service.cwd.startsWith("/")
              ? service.cwd
              : join(folders.folder, service.cwd),
        env,
        stdin: "ignore",
        stdout: out,
        stderr: out,
      });
      entry.process = child;
      entry.startedAt = now();
      entry.status = { ...entry.status, state: "running", pid: child.pid, restartAt: null };
      void child.exited.then((code) => exited(entry, child, code));
    } catch (error) {
      log(`service ${service.cardId} did not start: ${errorText(error)}`);
      exited(entry, null, null);
    } finally {
      closeSync(out);
    }
  }

  function exited(entry: Supervised, child: ReturnType<typeof Bun.spawn> | null, code: number | null) {
    if (entry.process !== child) return;
    entry.process = null;
    const at = now();
    const lastExit = { code, at };
    if (entry.stopping || !restarts(entry.record.restart, code)) {
      entry.status = {
        ...entry.status,
        state: entry.stopping || code === 0 ? "stopped" : "failed",
        pid: null,
        lastExit,
        restartAt: null,
      };
      return;
    }
    if (at - entry.startedAt >= HEALTHY_RUN_MS) entry.streak = 0;
    const delay = wait(entry.streak);
    entry.streak += 1;
    entry.status = {
      state: "waiting",
      pid: null,
      restarts: entry.status.restarts + 1,
      lastExit,
      restartAt: at + delay,
    };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.stopping && running.get(entry.record.cardId) === entry) start(entry);
    }, delay);
  }

  function stop(cardId: CardId): Promise<void> {
    const entry = running.get(cardId);
    if (entry === undefined) return Promise.resolve();
    entry.stopping = true;
    if (entry.timer !== null) clearTimeout(entry.timer);
    running.delete(cardId);
    const child = entry.process;
    if (child === null) return Promise.resolve();
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    return child.exited.then(() => clearTimeout(kill));
  }

  function launch(service: ServiceRecord, env: Readonly<Record<string, string>>) {
    const entry: Supervised = {
      record: service,
      env,
      process: null,
      timer: null,
      startedAt: now(),
      streak: 0,
      status: { state: "running", pid: null, restarts: 0, lastExit: null, restartAt: null },
      stopping: false,
    };
    running.set(service.cardId, entry);
    start(entry);
  }

  // A service that should run starts again with the daemon, unless it had an env: that went with the old process, and
  // a service never starts without its secrets. It waits for the next `service.apply`.
  for (const service of records()) if (service.running && service.hasEnv !== true) launch(service, {});

  const statusOf = (cardId: CardId): ServiceStatus =>
    running.get(cardId)?.status ?? {
      state: record(cardId)?.running === true ? "needs-env" : "stopped",
      pid: null,
      restarts: 0,
      lastExit: null,
      restartAt: null,
    };

  return {
    name: "service",
    capability: { workload: ["service"] },
    version: "3.0.0",
    stopAll: () => {
      for (const cardId of running.keys()) void stop(cardId);
    },
    services: () =>
      records().flatMap((service) =>
        service.port === null
          ? []
          : [{ cardId: service.cardId, service: { kind: "port" as const, port: service.port } }],
      ),
    exposures: (): Exposure[] =>
      records().flatMap((service) =>
        service.port === null
          ? []
          : service.hostnames.map((hostname) => ({
              kind: "tunnel" as const,
              cardId: service.cardId,
              hostname,
              service: { kind: "port" as const, port: service.port! },
            })),
      ),
    async backup(cardId): Promise<BackupHook | null> {
      if (record(cardId) === null) return null;
      return { paths: [{ name: "data", folder: join(appFolderOf(data, cardId), "data") }] };
    },
    ops: {
      "service.apply": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "service.apply");
          const input: ApplyInput = decode(ApplyInput, context.input);
          const service: ServiceRecord = {
            cardId,
            command: input.command as unknown as readonly [string, ...string[]],
            cwd: input.cwd ?? null,
            restart: input.restart ?? "on-failure",
            port: input.port ?? null,
            hostnames: [...(input.hostnames ?? [])],
            recipeKey: input.recipeKey ?? null,
            environment: input.environment ?? null,
            running: true,
            hasEnv: Object.keys(input.env ?? {}).length > 0,
          };
          prepareAppFolders(data, cardId);
          writeJson(recordFileOf(data, cardId), service);
          await stop(cardId);
          envs.set(cardId, input.env ?? {});
          launch(service, input.env ?? {});
          return { status: statusOf(cardId) };
        },
      },
      "service.start": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "service.start");
          const service = record(cardId);
          if (service === null)
            throw new Error(`${cardId} is no service on this machine: run service.apply.`);
          const env = envs.get(cardId);
          if (service.hasEnv === true && env === undefined)
            throw new Error(
              `${cardId} needs its env, which the daemon lost when it restarted: run service.apply.`,
            );
          writeJson(recordFileOf(data, cardId), { ...service, running: true });
          if (!running.has(cardId)) launch({ ...service, running: true }, env ?? {});
          return { status: statusOf(cardId) };
        },
      },
      "service.stop": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "service.stop");
          const service = record(cardId);
          if (service !== null) writeJson(recordFileOf(data, cardId), { ...service, running: false });
          await stop(cardId);
          return { status: statusOf(cardId) };
        },
      },
      "service.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "service.remove");
          await stop(cardId);
          envs.delete(cardId);
          rmSync(recordFileOf(data, cardId), { force: true });
          return {};
        },
      },
      "service.status": {
        mode: "call",
        level: "view",
        async run(context) {
          const cardId = cardOf(context, "service.status");
          return { status: statusOf(cardId), service: record(cardId) };
        },
      },
      "service.logs": {
        mode: "call",
        level: "use",
        async run(context) {
          const cardId = cardOf(context, "service.logs");
          const { lines = 200 } = decode(LogsInput, context.input);
          const file = join(appFolderOf(data, cardId), "logs", LOG_FILE);
          if (!existsSync(file)) return { lines: [] };
          return { lines: readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-lines) };
        },
      },
    },
  };
}
