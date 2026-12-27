// The `service` machine plugin: a `service` workload is one process that the daemon keeps running, with no Docker
// (a dev server, a sync tool, a bot from a dotfiles recipe). It shares the app host of every app (apphost.ts): the app
// folder with its data and logs, the socket folder, and the kitshn variables (K-822). `service.apply` writes its record
// and (re)starts it; the restart policy decides what an exit does (`always`, `on-failure`, `never`), with a backoff
// that doubles from 1 s to 1 min and starts over after a run of a minute. Its output goes to a spool file in the log
// folder (`service.masked.log`, cut to its last 1 MiB on each start), which `service.logs` reads.
// An update hands each service and its env to the next version (`takePrograms`), so it goes on.
// Known limit: another end of the daemon ends its services. Then one that should run starts again, or with an env waits
// in `needs-env` for the next `service.apply`, because the env never goes to the disk.
import { createSecretByteScrubber, holdsSecret, secretValuesOf } from "@kitshn/core";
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
import { rm } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { type Child, childOf, isLeaving, openPipe, stopsForGood, takePrograms } from "../../kept.ts";
import { appEnv, appFolderOf, appSocketFolder, prepareAppFolders } from "../apphost.ts";
import type { BackupHook } from "../backup.ts";
import type { AccessTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { Exposure } from "../protocol.ts";
import { PIPE_GRACE_MS } from "../job-shim.ts";
import { KILL_GRACE_MS, errorText } from "../run.ts";
import { OTHER_FILES, unpackBundle } from "@kitshn/core/bundle";
import { OTHER_ENV, receiveBundle } from "./compose.ts";
import { withCardLock } from "./compose-release.ts";
import { cardOf, decode, readEach, readJson, writeJson } from "./common.ts";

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
/** The spool keeps at least this much output, and at most twice as much. */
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
   * `service.apply` sent an env (secrets and values). The daemon keeps it in memory only, so after another end of it the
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
  return cwd === null ? join(folder, "data") : isAbsolute(cwd) ? cwd : join(folder, cwd);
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

/** Cuts a long spool to its last whole lines. Only the daemon writes to it, and not meanwhile, so none gets lost. */
function trimSpool(file: string) {
  if (!existsSync(file) || statSync(file).size <= 2 * SPOOL_KEEP_BYTES) return;
  const bytes = readFileSync(file);
  const cut = bytes.byteLength - SPOOL_KEEP_BYTES;
  // A line can begin exactly at the cut. Without a line break, such as in a progress bar, it cuts there too.
  writeFileSync(file, bytes.subarray(bytes.indexOf(10, cut - 1) + 1 || cut), { mode: 0o600 });
}

export interface ServicePluginOptions {
  readonly onPublished?: () => void;
  /** Whether a running Job still uses a folder. */
  readonly inUse?: (folder: string) => boolean;
  readonly data: string;
  readonly access?: AccessTable;
  readonly log?: (text: string) => void;
  /** What a service starts with besides its own variables. Read at each start, so it can be a getter. */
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
  const fields = [
    ...input.command,
    input.cwd,
    input.environment,
    input.recipeKey,
    ...(input.hostnames ?? []),
  ];
  if (input.secretKeys !== undefined && holdsSecret(fields, values, secretKeys))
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
  process: AppProcess | null;
  /** One for each output. They can hold the start of a secret back. */
  masks: ReturnType<typeof createSecretByteScrubber>[];
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  streak: number;
  status: ServiceStatus;
  /** Set when an op stopped it, so its exit restarts nothing. */
  stopping: boolean;
}

/** `files`: the pipes of its outputs, which can go along with an update. */
type AppProcess = Child & { readonly files: readonly number[] };
type Outputs = ReadonlyArray<ReadableStream<Uint8Array>>;

/** Each pipe needs its own tail. A write to stderr must never interrupt a match on stdout. */
async function spoolOutput(
  child: AppProcess,
  outputs: Outputs,
  spool: { readonly file: string; readonly out: number } | null,
  masks: Supervised["masks"],
  onError: () => void,
) {
  const readers = outputs.map((output) => output.getReader());
  if (spool === null) onError();
  let failed = false;
  const keep = (bytes: Uint8Array) => {
    if (failed || spool === null || !bytes.length) return;
    try {
      writeFileSync(spool.out, bytes);
      trimSpool(spool.file);
    } catch {
      // Keep draining both pipes even if the disk fills.
      failed = true;
      onError();
    }
  };
  const pumps = readers.map(async (reader, at) => {
    const scrubber = masks[at]!;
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
      for (const fd of [...(spool ? [spool.out] : []), ...child.files]) closeSync(fd);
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
  const readRecord = (cardId: CardId) => readJson<ServiceRecord | null>(recordFileOf(data, cardId), null);
  /** One that cannot be read counts as the one that runs, or as none, so a deploy or a stop still works. */
  const record = (cardId: CardId) => {
    try {
      return readRecord(cardId);
    } catch {
      return running.get(cardId)?.record ?? null;
    }
  };
  const records = () => readEach(join(data, "apps"), (cardId) => record(cardId as CardId));

  function start(entry: Supervised) {
    const { record: service } = entry;
    let spool: ReturnType<typeof openSpool> | undefined;
    let pipes: Array<NonNullable<ReturnType<typeof openPipe>>> = [];
    try {
      const folders = prepareAppFolders(data, service.cardId);
      spool = openSpool(service.cardId);
      pipes = [openPipe(), openPipe()].filter((pipe) => pipe !== null);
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
        stdout: pipes[0]?.write ?? "pipe",
        stderr: pipes[1]?.write ?? "pipe",
        windowsHide: true,
      });
      entry.startedAt = now();
      entry.status = { ...entry.status, state: "running", pid: child.pid, restartAt: null };
      const app: AppProcess = {
        pid: child.pid,
        ended: () => (child.exitCode === null && child.signalCode === null ? undefined : child.exitCode),
        exited: child.exited,
        kill: (signal) => child.kill(signal),
        files: pipes.map(({ read }) => read),
      };
      // Without own pipes, the runtime has them.
      follow(entry, app, spool, pipes.length > 0 ? undefined : ([child.stdout, child.stderr] as Outputs));
    } catch {
      for (const fd of [spool?.out, ...pipes.map(({ read }) => read)]) if (fd !== undefined) closeSync(fd);
      // Bun can include an env value in a spawn error.
      log(`service ${service.cardId} did not start`);
      exited(entry, null, null);
    } finally {
      // The app has its own, and its output ends with the last one.
      for (const { write } of pipes) closeSync(write);
    }
  }

  function openSpool(cardId: CardId) {
    const file = join(prepareAppFolders(data, cardId).logDir, LOG_FILE);
    trimSpool(file);
    return { file, out: openSync(file, "a", 0o600) };
  }

  /** Keeps the output of a process, and acts on its end. `held`: what the masks of the version before held back. */
  function follow(
    entry: Supervised,
    child: AppProcess,
    spool: ReturnType<typeof openSpool> | null,
    outputs: Outputs = child.files.map((fd) => Bun.file(fd).stream()),
    held: readonly string[] = [],
  ) {
    const secrets = secretValuesOf(entry.env.values, entry.env.secretKeys);
    entry.masks = [0, 1].map(() => createSecretByteScrubber(secrets));
    held.forEach((tail, at) => entry.masks[at]!.push(Buffer.from(tail, "base64")));
    entry.process = child;
    entry.finished = spoolOutput(child, outputs, spool, entry.masks, () =>
      log(`service ${entry.record.cardId} lost output`),
    ).then((code) => exited(entry, child, code));
  }

  function exited(entry: Supervised, child: AppProcess | null, code: number | null) {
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
    later(entry, delay);
  }

  function later(entry: Supervised, delay: number) {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      // In the middle of an update, the next version starts it.
      if (!entry.stopping && !shuttingDown && running.get(entry.record.cardId) === entry) start(entry);
    }, delay);
  }

  async function stop(cardId: CardId) {
    const entry = running.get(cardId);
    if (entry === undefined) return;
    if (!entry.stopping) {
      entry.stopping = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      const child = entry.process;
      if (child !== null && child.ended() === undefined) {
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
      masks: [],
      timer: null,
      startedAt: now(),
      streak: 0,
      status: { state: "running", pid: null, restarts: 0, lastExit: null, restartAt: null },
      stopping: false,
    };
    running.set(service.cardId, entry);
    start(entry);
  }

  /** `code`: it ended, and nobody acted on that yet. */
  const programOf = (cardId: CardId) => {
    const before = running.get(cardId);
    const child = before?.process;
    const held = before?.masks.map((mask) => Buffer.from(mask.held()).toString("base64"));
    const entry = before && { ...before, process: null, timer: null, masks: [] };
    const info = { cardId, env: envs.get(cardId), entry, code: child?.ended(), held };
    return { pid: child?.pid ?? null, files: child?.files ?? [], info };
  };
  for (const { pid, files, info } of takePrograms(() =>
    [...new Set([...envs.keys(), ...running.keys()])].map(programOf),
  )) {
    const { cardId, env, entry, code, held } = info as ReturnType<typeof programOf>["info"];
    if (env !== undefined) envs.set(cardId, env);
    if (entry === undefined) continue;
    running.set(cardId, entry);
    if (pid !== null) {
      let spool = null;
      try {
        spool = openSpool(cardId);
      } catch {
        // It runs, so it keeps its owner, and its output still has to go somewhere.
      }
      follow(entry, { ...childOf(pid, code), files }, spool, undefined, held);
      // The version before crashed in the middle of this. The new stop is a whole one.
      if (entry.stopping) {
        entry.stopping = false;
        void stop(cardId);
      }
    } else if (entry.status.restartAt !== null) later(entry, Math.max(0, entry.status.restartAt - now()));
  }

  // A service that should run starts again with the daemon, unless its env went with the old process: a service never
  // starts without its secrets. It waits for the next `service.apply`. An update brings the env along.
  const broken = (cardId: string, error: unknown) =>
    log(
      `cannot read the record of the service ${cardId}, so ${running.has(cardId as CardId) ? "it runs on as it is" : "it does not start"}. Deploy it again. ${errorText(error)}`,
    );
  for (const service of readEach(join(data, "apps"), (cardId) => readRecord(cardId as CardId), broken)) {
    const env = envs.get(service.cardId) ?? (service.hasEnv ? undefined : emptyEnv);
    if (service.running && env !== undefined && !running.has(service.cardId)) launch(service, env);
  }

  const statusOf = (cardId: CardId): ServiceStatus =>
    running.get(cardId)?.status ?? {
      state: record(cardId)?.running === true ? "needs-env" : "stopped",
      pid: null,
      restarts: 0,
      lastExit: null,
      restartAt: null,
    };

  /** Deletes the uploaded sources of a service, except `keep` and those of running Jobs. Nothing waits for it. */
  function dropSources(cardId: CardId, keep: readonly unknown[]) {
    const folder = appFolderOf(data, cardId);
    for (const entry of existsSync(folder) ? readdirSync(folder) : []) {
      const old = join(folder, entry);
      if (/^source-\w{6}$/.test(entry) && !keep.includes(entry) && options.inUse?.(old) === false)
        void rm(old, { recursive: true, force: true }).catch(() => log(`${old} did not go`));
    }
  }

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
      // An update takes them along, except one that an op stops just now.
      const update = isLeaving() && !stopsForGood();
      await Promise.all([...running.keys()].filter((id) => !update || running.get(id)!.stopping).map(stop));
      if (update) return;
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
          const { files, envNames, ...settings } = decode(ServicePublishInput, context.input);
          return withCardLock(data, cardId, async () => {
            const { folder } = prepareAppFolders(data, cardId);
            const before = record(cardId)?.cwd;
            const stage = mkdtempSync(join(folder, "source-"));
            const archive = join(folder, basename(stage) + ".tar.gz");
            let failure = "Service upload failed. Check the connection and the bundle header.";
            try {
              const { env, secretKeys } = await receiveBundle(io.stdin, archive, {
                requireSecretKeys: true,
                envNames,
              });
              failure = "Invalid service settings. Check the command and keep secret values in env.";
              const candidate = serviceOf(
                cardId,
                { ...settings, env, secretKeys, cwd: basename(stage) },
                record(cardId),
              );
              failure =
                "Invalid service archive. Check the committed source, remove symbolic links, and check the disk space on the machine.";
              await unpackBundle(archive, stage, files, { symlinks: false });
              if (io.signal.aborted) throw new Error("Source upload interrupted.");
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
              // A Job that starts just now can still have read the folder of before, so that one stays too.
              dropSources(cardId, [basename(stage), before]);
              return { code: 0, signal: null };
            } catch (error) {
              const said = errorText(error);
              if (said === OTHER_FILES || said === OTHER_ENV) failure = said;
              // Other header errors can contain secrets. A committed generation may still be needed for restart.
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
            dropSources(cardId, []);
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
