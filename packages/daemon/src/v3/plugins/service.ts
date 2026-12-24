// The `service` machine plugin: a `service` workload is one process that the daemon keeps running, with no Docker
// (a dev server, a sync tool, a bot from a dotfiles recipe). It shares the app host of every app (apphost.ts): the app
// folder with its data and logs, the socket folder, and the kitshn variables (K-822). `service.apply` writes its record
// and (re)starts it; the restart policy decides what an exit does (`always`, `on-failure`, `never`), with a backoff
// that doubles from 1 s to 1 min and starts over after a run of a minute. Its output goes to a spool file in the log
// folder (`service.masked.log`, cut to its last 1 MiB on each start), which `service.logs` reads.
// Known limit: the daemon supervises the process itself, so a daemon restart restarts each service that should run and
// has no env; one with an env waits in `needs-env` for the next `service.apply`.
// Revisit with a KeepAlive job-shim if a service must outlive its daemon.
import { createSecretByteScrubber, expandSecretVariants, secretValuesOf } from "@kitshn/core";
import type { CardId } from "@kitshn/core/client";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { appEnv, appFolderOf, appSocketFolder, prepareAppFolders } from "../apphost.ts";
import type { BackupHook } from "../backup.ts";
import type { AccessTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { Exposure } from "../protocol.ts";
import { PIPE_GRACE_MS } from "../job-shim.ts";
import { KILL_GRACE_MS } from "../run.ts";
import { checkBundle, OTHER_FILES, readTarGz } from "@kitshn/core/bundle";
import { receiveBundle } from "./compose.ts";
import { withCardLock } from "./compose-release.ts";
import { cardOf, decode, readJson, writeJson } from "./common.ts";

import {
  RESTART_POLICIES,
  ApplyInput,
  ServicePublishInput,
  ServiceLogsInput as LogsInput,
} from "../driver-contracts.ts";
export { RESTART_POLICIES } from "../driver-contracts.ts";
export type RestartPolicy = (typeof RESTART_POLICIES)[number];

/** The first wait before a restart; each restart in a row doubles it, up to `MAX_BACKOFF_MS`. */
export const FIRST_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60_000;
/** A run this long counts as healthy: the next restart waits `FIRST_BACKOFF_MS` again. */
export const HEALTHY_RUN_MS = 60_000;
/** The spool keeps this much output across starts. */
const SPOOL_KEEP_BYTES = 1024 * 1024;
// The old service.log can hold raw output. Never append to it or return it from service.logs.
const LOG_FILE = "service.masked.log";

type ApplyInput = typeof ApplyInput.Type;

/** What a service keeps on disk (`apps/<cardId>/service.json`). The env and its masks stay in memory. */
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

function serviceDirectory(folder: string, cwd: string | null) {
  return cwd === null ? join(folder, "data") : cwd.startsWith("/") ? cwd : join(folder, cwd);
}

/** Resolve the same generation as the supervisor without borrowing the service environment. */
export function serviceActionContext(data: string, cardId: CardId) {
  const service = readJson<ServiceRecord | null>(recordFileOf(data, cardId), null);
  if (!service) return null;
  const folder = appFolderOf(data, cardId);
  return {
    cwd: serviceDirectory(folder, service.cwd),
    env: {
      KITSHN_DATA_DIR: join(folder, "data"),
      KITSHN_LOG_DIR: join(folder, "logs"),
      KITSHN_DEPLOYMENT: cardId,
    },
  };
}

/** Cuts the spool to its last `SPOOL_KEEP_BYTES`, so a service that crashes in a loop cannot fill the disk. */
function trimSpool(file: string) {
  if (!existsSync(file) || statSync(file).size <= SPOOL_KEEP_BYTES) return;
  const bytes = readFileSync(file);
  writeFileSync(file, bytes.subarray(bytes.byteLength - SPOOL_KEEP_BYTES), { mode: 0o600 });
}

export interface ServicePluginOptions {
  readonly onPublished?: () => void;
  readonly data: string;
  readonly access?: AccessTable;
  readonly log?: (text: string) => void;
  /** What a service starts with besides its own variables (the PATH of the daemon). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Tests make time and the wait short. */
  readonly now?: () => number;
  readonly backoff?: (streak: number) => number;
}

interface ServiceEnv {
  readonly values: Readonly<Record<string, string>>;
  readonly secretKeys: readonly string[];
}

/** `stored`: the record of the last deploy, which keeps its addresses when this one names none. */
function serviceOf(
  cardId: CardId,
  raw: unknown,
  stored: ServiceRecord | null,
): { service: ServiceRecord; env: ServiceEnv } {
  let input: ApplyInput;
  try {
    input = decode(ApplyInput, raw);
  } catch {
    // Schema errors can quote the caller's env.
    throw new Error("Invalid service.apply input. Check the command, options, env and secretKeys.");
  }
  // A caller without secretKeys cannot distinguish plain values from secrets.
  const values = input.env ?? {};
  const secretKeys = input.secretKeys ?? Object.keys(values);
  if (secretKeys.some((key) => !Object.hasOwn(values, key)))
    throw new Error("Each service secret key needs a value in env.");
  // Only declared secrets can disqualify settings. A plain value can also be the recipe key.
  const variants = expandSecretVariants(secretValuesOf(values, secretKeys));
  const fields = [
    ...input.command,
    input.cwd,
    input.environment,
    input.recipeKey,
    ...(input.hostnames ?? []),
  ];
  if (
    input.secretKeys !== undefined &&
    fields.some((field) => field && variants.some((secret) => field.includes(secret)))
  )
    throw new Error("Pass service secrets only through env. Other service settings go to disk.");
  const service: ServiceRecord = {
    cardId,
    command: input.command as unknown as readonly [string, ...string[]],
    cwd: input.cwd ?? null,
    restart: input.restart ?? "on-failure",
    port: input.port ?? null,
    // The card keeps the addresses that a deploy does not name, so they stay open. An empty list closes all of them.
    hostnames: [...(input.hostnames ?? stored?.hostnames ?? [])],
    recipeKey: input.recipeKey ?? null,
    environment: input.environment ?? null,
    running: true,
    hasEnv: Object.keys(values).length > 0,
  };
  return { service, env: { values, secretKeys } };
}

const emptyEnv: ServiceEnv = { values: {}, secretKeys: [] };

interface Supervised {
  record: ServiceRecord;
  env: ServiceEnv;
  finished: Promise<void>;
  process: ReturnType<typeof Bun.spawn> | null;
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  streak: number;
  status: ServiceStatus;
  /** Set when an op stopped it, so its exit restarts nothing. */
  stopping: boolean;
}

/** Each pipe needs its own tail. A write to stderr must never interrupt a match on stdout. */
async function spoolOutput(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  out: number,
  secrets: readonly string[],
  onError: () => void,
) {
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  let failed = false;
  const keep = (bytes: Uint8Array) => {
    if (failed || !bytes.length) return;
    try {
      writeFileSync(out, bytes);
    } catch {
      // Keep draining both pipes even if the disk fills.
      failed = true;
      onError();
    }
  };
  const pumps = readers.map(async (reader) => {
    const scrubber = createSecretByteScrubber(secrets);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        keep(scrubber.push(value));
      }
      keep(scrubber.flush());
    } catch {
      onError();
    }
  });
  const code = await child.exited.catch(() => null);
  // A descendant can inherit either pipe and hold it past the supervised process's exit.
  const grace = setTimeout(() => {
    for (const reader of readers) void reader.cancel().catch(() => {});
  }, PIPE_GRACE_MS);
  try {
    await Promise.all(pumps);
  } finally {
    clearTimeout(grace);
    try {
      closeSync(out);
    } catch {
      onError();
    }
  }
  return code;
}

export function servicePlugin(options: ServicePluginOptions): MachinePlugin & { stopAll(): Promise<void> } {
  const { data, access, log = () => {} } = options;
  const now = options.now ?? Date.now;
  const wait = options.backoff ?? backoffMs;
  let shuttingDown = false;
  const running = new Map<CardId, Supervised>();
  /** The env of each service as `service.apply` sent it, for `service.start` after a stop. Memory only. */
  const envs = new Map<CardId, ServiceEnv>();
  const record = (cardId: CardId) => readJson<ServiceRecord | null>(recordFileOf(data, cardId), null);
  const records = (): ServiceRecord[] => {
    const folder = join(data, "apps");
    if (!existsSync(folder)) return [];
    return readdirSync(folder).flatMap((cardId) => record(cardId as CardId) ?? []);
  };

  function start(entry: Supervised) {
    const { record: service } = entry;
    const secrets = secretValuesOf(entry.env.values, entry.env.secretKeys);
    let out: number | undefined;
    try {
      const folders = prepareAppFolders(data, service.cardId);
      const spool = join(folders.logDir, LOG_FILE);
      trimSpool(spool);
      out = openSync(spool, "a", 0o600);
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
          entry.env.values,
          { socketDir: appSocketFolder(data, service.cardId), port: service.port },
          // Host-supervised services already require machine control to run arbitrary commands, so their runtime env
          // is not restricted by Compose's Docker-CLI variable guard.
          { validateComposeEnv: false },
        ),
      };
      const child = Bun.spawn([...service.command], {
        cwd: serviceDirectory(folders.folder, service.cwd),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      entry.process = child;
      entry.startedAt = now();
      entry.status = { ...entry.status, state: "running", pid: child.pid, restartAt: null };
      entry.finished = spoolOutput(child, out, secrets, () =>
        log(`service ${service.cardId} lost output`),
      ).then((code) => exited(entry, child, code));
    } catch {
      if (out !== undefined) closeSync(out);
      // Bun can include an env value in a spawn error.
      log(`service ${service.cardId} did not start`);
      exited(entry, null, null);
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

  async function stop(cardId: CardId) {
    const entry = running.get(cardId);
    if (entry === undefined) return;
    if (!entry.stopping) {
      entry.stopping = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      const child = entry.process;
      if (child !== null && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
        await child.exited.catch(() => {});
        clearTimeout(kill);
      }
    }
    await entry.finished;
    if (running.get(cardId) === entry) running.delete(cardId);
  }

  function launch(service: ServiceRecord, env: ServiceEnv) {
    if (shuttingDown) throw new Error("The service supervisor stopped.");
    const entry: Supervised = {
      record: service,
      env,
      finished: Promise.resolve(),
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
  for (const service of records()) if (service.running && service.hasEnv !== true) launch(service, emptyEnv);

  const statusOf = (cardId: CardId): ServiceStatus =>
    running.get(cardId)?.status ?? {
      state: record(cardId)?.running === true ? "needs-env" : "stopped",
      pid: null,
      restarts: 0,
      lastExit: null,
      restartAt: null,
    };

  async function activate({ service, env }: ReturnType<typeof serviceOf>, upload?: AbortSignal) {
    const { cardId } = service;
    prepareAppFolders(data, cardId);
    const previous = running.get(cardId);
    const resume = previous && (previous.status.state === "running" || previous.status.state === "waiting");
    await stop(cardId);
    if (shuttingDown) throw new Error("The service supervisor stopped.");
    try {
      upload?.throwIfAborted();
      // For an upload, keep the old record and env until the new process actually spawns.
      if (upload) {
        launch(service, env);
        if (statusOf(cardId).state !== "running") throw new Error("Service did not start.");
      }
      writeJson(recordFileOf(data, cardId), service);
      envs.set(cardId, env);
      if (!upload) launch(service, env);
    } catch (error) {
      await stop(cardId);
      if (resume && !shuttingDown) launch(previous.record, previous.env);
      throw error;
    }
    return { status: statusOf(cardId) };
  }

  return {
    name: "service",
    capability: { workload: ["service"] },
    version: "3.0.0",
    stopAll: async () => {
      shuttingDown = true;
      await Promise.all([...running.keys()].map(stop));
      envs.clear();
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
      "service.publish": {
        mode: "session",
        level: "control",
        async open(context, io) {
          const cardId = cardOf(context, "service.publish");
          const { files, ...settings } = decode(ServicePublishInput, context.input);
          return withCardLock(data, cardId, async () => {
            const { folder } = prepareAppFolders(data, cardId);
            const stage = mkdtempSync(join(folder, "source-"));
            const archive = join(folder, basename(stage) + ".tar.gz");
            let failure = "Service upload failed. Check the connection and the bundle header.";
            try {
              const { env, secretKeys } = await receiveBundle(io.stdin, archive, { requireSecretKeys: true });
              failure = "Invalid service settings. Check the command and keep secret values in env.";
              const candidate = serviceOf(
                cardId,
                { ...settings, env, secretKeys, cwd: basename(stage) },
                record(cardId),
              );
              failure = "Invalid service archive. Check the committed source and remove symbolic links.";
              readTarGz(readFileSync(archive), { symlinks: false });
              failure =
                "Cannot unpack the service archive. Check tar and available disk space on the machine.";
              const tar = Bun.spawn(
                process.platform === "linux"
                  ? ["tar", "--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", stage]
                  : ["tar", "-xzf", archive, "-C", stage],
                { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
              );
              if ((await tar.exited) !== 0 || io.signal.aborted)
                throw new Error("Source upload interrupted.");
              failure = OTHER_FILES;
              checkBundle(stage, files);
              failure =
                "Service activation failed. Check the command, executable permissions and service.status.";
              await activate(candidate, io.signal);
              // Activation has committed. A route notification failure cannot undo it or
              // turn a running service into a failed deployment in the placement record.
              try {
                options.onPublished?.();
              } catch {
                const warning =
                  "Service activated, but route notification failed. Check the service address.";
                log(`service ${cardId}: ${warning}`);
                await io.write(new TextEncoder().encode(warning + "\n"), "stderr").catch(() => {});
              }
              return { code: 0, signal: null };
            } catch {
              // Header errors can contain secrets. A committed generation may still be needed for restart.
              if (record(cardId)?.cwd !== basename(stage)) rmSync(stage, { recursive: true, force: true });
              await io.write(
                new TextEncoder().encode(
                  (io.signal.aborted
                    ? "Service upload interrupted. Check service.status before retrying."
                    : failure) + "\n",
                ),
                "stderr",
              );
              return { code: 1, signal: null };
            } finally {
              rmSync(archive, { force: true });
            }
          });
        },
      },
      "service.apply": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "service.apply");
          return withCardLock(data, cardId, () => activate(serviceOf(cardId, context.input, record(cardId))));
        },
      },
      "service.start": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "service.start");
          return withCardLock(data, cardId, async () => {
            const service = record(cardId);
            if (service === null)
              throw new Error(`${cardId} is no service on this machine: run service.apply.`);
            const env = envs.get(cardId);
            if (service.hasEnv === true && env === undefined)
              throw new Error(
                `${cardId} needs its env, which the daemon lost when it restarted: run service.apply.`,
              );
            writeJson(recordFileOf(data, cardId), { ...service, running: true });
            const state = statusOf(cardId).state;
            if (state !== "running" && state !== "waiting")
              launch({ ...service, running: true }, env ?? emptyEnv);
            return { status: statusOf(cardId) };
          });
        },
      },
      "service.stop": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "service.stop");
          return withCardLock(data, cardId, async () => {
            const service = record(cardId);
            if (service !== null) writeJson(recordFileOf(data, cardId), { ...service, running: false });
            await stop(cardId);
            return { status: statusOf(cardId) };
          });
        },
      },
      "service.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "service.remove");
          return withCardLock(data, cardId, async () => {
            await stop(cardId);
            envs.delete(cardId);
            rmSync(recordFileOf(data, cardId), { force: true });
            return {};
          });
        },
      },
      "service.status": {
        mode: "call",
        level: "view",
        async run(context) {
          const cardId = cardOf(context, "service.status");
          // View access must not reveal command arguments or paths, even from a legacy record.
          const service = record(cardId);
          const status = statusOf(cardId);
          if (service === null) return { status, service: null };
          const { restart, port, hostnames, running, hasEnv } = service;
          return { status, service: { cardId, restart, port, hostnames, running, hasEnv } };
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
