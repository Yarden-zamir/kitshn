// `/connect`: the one WebSocket from the daemon to the Worker (docs/v3/architecture.md sections 1 and 3).
// 1. The Worker sends `challenge`; the daemon signs `connectText` with its machine key (K-1704) and names V3_PROTOCOL.
// 2. After `accepted`, the daemon sends `status` and `exposures`, and the Worker pushes `grants`, `access`, `reach`
//    and plugin `state`. Ops arrive as `op` and get a JSON `result`. No bytes cross this link: they flow in Sessions,
//    whose Passes the daemon redeems here (`session-redeem`), and Jobs report their life here (`job-report`).
// 3. The daemon sends `CONNECT_PING` every `KEEPALIVE_MS` to a Worker of protocol 4. A ping with no answer by the next
//    one means a dead link, such as the half-open socket that a Worker deploy can leave: the daemon drops the socket
//    and connects again.
// The daemon reads no other message before `accepted`. A message that does not decode closes the connection.
import { PLAN_LIMIT_CLOSE, parseReset, planMessage, planReset } from "@kitshn/core/usage";
import { connectText, fingerprintOf, signText, type MachinePrivateKey } from "@kitshn/core/machine";
import type {
  CardHealth,
  CardId,
  CardIssue,
  DaemonGrants,
  JobId,
  PlaceMeshMode,
  UidCheckMode,
} from "@kitshn/core/client";
import type { MachinePolicy } from "./policy.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./plugins/common.ts";
import { writeJsonFile } from "./job-shim.ts";
import { POLICY_REFRESH_MS, KEEPALIVE_MS, type SignalName } from "@kitshn/core/client";
import type {
  BackupReport,
  DeployReport,
  ExposureOutcome,
  JobOutput,
  JobSpec,
  Redeemed,
} from "./protocol.ts";
import type { JobEvent } from "./jobs.ts";
import type { RedeemRequest } from "./sessions.ts";
import type { AccessTable, GrantTable } from "./grants.ts";
import type { ReachTable } from "./link.ts";
import type { PluginHost } from "./plugin.ts";
import {
  SESSION_EXPOSURE_PLUGIN,
  CONNECT_PING,
  CONNECT_PONG,
  FIRST_INSTALLATION,
  type DaemonV3Message,
  type JobCommand,
  type StateScope,
  V3_PROTOCOL,
  speaksContainment,
  speaksDrops,
  speaksEvents,
  speaksIdentityProjection,
  speaksPolicy,
  speaksStats,
  speaksTunnel,
  type WorkerMessage,
  decodeDaemonMessage,
  decodeWorkerMessage,
} from "./protocol.ts";
import { errorText } from "./run.ts";

export interface MachineIdentity {
  /** The kitshn server, such as `https://kit.example.com`. */
  readonly server: string;
  readonly machineId: string;
  /**
   * K-1704: the key that signs a challenge that names the key `expected`. Each challenge reads the key files again,
   * so a key from `kitshn join` signs the next connection. Null when the machine has no key (K-1708).
   */
  readonly signingKey: (expected: string) => Promise<MachinePrivateKey | null>;
  /** The key of `machine.key` that signs plugin attestations, or null when the machine has no key (K-1708). */
  readonly attestKey: () => MachinePrivateKey | null;
  /** K-107: the Access service token of this machine. */
  readonly clientId: string;
  readonly clientSecret: string;
}

export type JobOutcome = {
  readonly ok: boolean;
  readonly output: string;
  readonly backup?: BackupReport;
  /** A Compose deploy: the release that it left running (#384). */
  readonly deploy?: DeployReport;
};

/** The jobs of the kernel `jobs` table that run on this machine. */
export interface JobRunner {
  run(command: JobCommand, onProgress?: (chunk: string) => void): Promise<JobOutcome>;
}

/** Capability 5: the last desired state of each plugin in each scope that the Worker pushed. */
export class PluginStates {
  readonly #states = new Map<string, { blob: unknown; rev: string | null }>();
  readonly #listeners = new Set<(plugin: string, scope: StateScope) => void>();

  get(plugin: string, scope: StateScope) {
    return this.#states.get(`${scope}:${plugin}`) ?? null;
  }

  set(plugin: string, scope: StateScope, blob: unknown, rev: string | null) {
    this.#states.set(`${scope}:${plugin}`, { blob, rev });
    for (const listener of this.#listeners) listener(plugin, scope);
  }

  onChange(listener: (plugin: string, scope: StateScope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/** What a machine knows of itself from `accepted`. */
export interface MachineFacts {
  /** The title of the place card; the machine id before the first `accepted` that names one. */
  readonly machineName: string;
  /** The DNS zone of tunnel exposures; null before the first `accepted` that names one. */
  readonly zone: string | null;
}

/**
 * The machine name and the zone of the last `accepted`. A plugin can register before the first `accepted`, so the
 * plugin socket pushes each change (`machine-changed`). Known limit: the facts live in memory only, so a plugin that
 * registers while the daemon is offline after a restart waits for the next `accepted`; revisit if a plugin needs the
 * zone with no connection to kitshn.
 */
export class MachineInfo {
  #facts: MachineFacts;
  readonly #listeners = new Set<(facts: MachineFacts) => void>();

  constructor(machineId: string) {
    this.#facts = { machineName: machineId, zone: null };
  }

  get(): MachineFacts {
    return this.#facts;
  }

  /** Takes the fields of an `accepted`. A null field keeps its last value: an old Worker sends none. */
  accept(accepted: { readonly machineName: string | null; readonly zone: string | null }) {
    const next: MachineFacts = {
      machineName: accepted.machineName ?? this.#facts.machineName,
      zone: accepted.zone ?? this.#facts.zone,
    };
    if (next.machineName === this.#facts.machineName && next.zone === this.#facts.zone) return;
    this.#facts = next;
    for (const listener of this.#listeners) listener(next);
  }

  onChange(listener: (facts: MachineFacts) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/**
 * The last `exposure-result` of the Worker for each plugin. The plugin socket pushes each change to the owning plugin
 * (`exposures-changed`) and sends the current one after `register`. An outcome outlives the socket of its plugin and
 * the connection to kitshn, as the stored exposures of the Worker do. Known limit: it lives in memory only, so a plugin
 * hears nothing after a daemon restart until it sends `expose`; revisit if a plugin needs it before its first `expose`.
 */
export class ExposureOutcomes {
  readonly #outcomes = new Map<string, ExposureOutcome>();
  readonly #listeners = new Set<(plugin: string, outcome: ExposureOutcome) => void>();

  get(plugin: string): ExposureOutcome | null {
    return this.#outcomes.get(plugin) ?? null;
  }

  /** Takes one `exposure-result`. The same outcome again (a reconnect, or a list that changed no hostname) is silent. */
  set(plugin: string, outcome: ExposureOutcome) {
    const next: ExposureOutcome = { accepted: outcome.accepted, dropped: outcome.dropped };
    const last = this.#outcomes.get(plugin);
    if (last !== undefined && JSON.stringify(last) === JSON.stringify(next)) return;
    this.#outcomes.set(plugin, next);
    for (const listener of this.#listeners) listener(plugin, next);
  }

  onChange(listener: (plugin: string, outcome: ExposureOutcome) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/**
 * What the daemon knows of its link to kitshn across connections: when kitshn last sent anything, and whether the
 * current Worker answers `CONNECT_PING`. Only `kitshn status` reads it. A pong never renews authority.
 */
export class LinkHealth {
  lastHeardAt: number | null = null;
  /** The Worker of the last `accepted` answers pings (protocol 4 or later). */
  pings = false;

  heard(now = Date.now()) {
    this.lastHeardAt = now;
  }
}

/** The Jobs and Sessions of this machine, as the Worker drives them (sessions.ts `execPort`). */
export interface ExecPort {
  /** `job-start`: resolves `{}` once the process runs, or the `WaitResult` with `wait`. */
  start(
    jobId: JobId,
    spec: JobSpec,
    wait: { readonly timeoutMs: number; readonly maxBytes: number } | null,
  ): Promise<unknown>;
  stop(jobId: JobId, signal: SignalName): Promise<void>;
  output(jobId: JobId, from: { readonly out: number; readonly err: number }, maxBytes: number): JobOutput;
  closeSessions(jobIds: readonly JobId[] | null, reason: string): void;
  /** kitshn accepted a connection: the ends of Jobs that it has not heard go out now. */
  accepted(): void;
}

/** The connection closed before the Worker answered. A redeem tries the next connection (`redeemOverLink`). */
export class LinkClosedError extends Error {
  constructor() {
    super("the connection to kitshn closed");
  }
}

/** The Worker answers a redeem in this time, or the Session fails. */
const REDEEM_ANSWER_MS = 30_000;
/** During a Worker deploy `/connect` drops for a moment: a redeem waits this long for the next connection. */
export const REDEEM_WAIT_MS = 30_000;
/** The close code of a socket that the daemon dropped because kitshn answered no ping, or no handshake in time. */
export const DEAD_LINK = 4008;
/**
 * kitshn sends `challenge` and `accepted` in this time after the daemon opens `/connect`, or the daemon drops the socket
 * and connects again: a socket that went half-open during the handshake gets no keepalive yet.
 */
export const HANDSHAKE_MS = 30_000;

export interface ConnectionDeps {
  readonly identity: MachineIdentity;
  readonly version: string;
  /**
   * A random id of this daemon process, which `status` sends (K-639): a new id after a reconnect
   * tells kitshn that the daemon restarted, so its Sessions with no job-shim are gone.
   */
  readonly bootId: string;
  /** The name of the state folder (`recoveryFiles`), so kitshn tells another computer from a restart. */
  readonly installation?: string;
  readonly os: string;
  /** K-638: the OS user that the daemon runs as, the only principal of `exec.ssh`; missing when the OS names none. */
  readonly user?: string;
  readonly host: PluginHost;
  readonly grants: GrantTable;
  readonly policy?: MachinePolicy;
  readonly tunnelPort?: number;
  readonly acknowledge?: (id: JobId) => void;
  readonly access: AccessTable;
  readonly reach: ReachTable;
  readonly states: PluginStates;
  /** Missing: the daemon keeps no `exposure-result` (tests of other parts). */
  readonly exposures?: ExposureOutcomes;
  readonly jobs: JobRunner;
  /** Survives WebSocket reconnects so running jobs deliver progress and results on the active connection. */
  readonly jobHub?: JobHub;
  /** Missing: the daemon runs no Jobs and no Sessions (tests of other parts). */
  readonly exec?: ExecPort;
  readonly health?: LinkHealth;
  /** How often the daemon pings; `KEEPALIVE_MS` when missing. */
  readonly keepaliveMs?: number;
  /** How long the handshake may take; `HANDSHAKE_MS` when missing. */
  readonly handshakeMs?: number;
  /** Why direct Sessions to this machine do not work, for `status`. */
  readonly sessionProblem?: () => string | null;
  /** Why `exec.ssh` does not work yet, for the map's join dialog; null when it does, undefined before the first check. */
  readonly sshProblem?: () => string | null | undefined;
  /** Protocol 4.1: the metrics of this machine (metrics.ts). Missing: `stats` fails and no health goes out. */
  readonly metrics?: {
    stats(target: StatsTarget, windowMs: number, maxPoints: number): unknown;
    /** Every card with a problem, for `card-health-sync`. */
    health(): Record<CardId, CardHealth>;
  };
  /** Protocol 4.2: pulls the offline drops of this machine (drops.ts). Missing: the daemon pulls none. */
  readonly drops?: { ready(): void };
  /** Protocol 4.11: looks for new copies of kitshn (copies.ts). Missing: the daemon keeps none. */
  readonly copies?: { ready(): void };
  /** Protocol 4.6: active plugin-reported card issues for `card-issue-sync` on reconnect; null skips syncing during startup grace. */
  readonly cardIssues?: () => Readonly<Record<CardId, readonly CardIssue[]>> | null;
  /**
   * Protocol 4.6: the effective containment of this machine for `status`: the loopback mesh after `KITSHN_MESH_PORT`,
   * its OS-user check (K-701), and whether Compose deploys run the guard (K-818). Missing: `status` names none.
   */
  readonly containment?: () => {
    readonly mesh: PlaceMeshMode;
    readonly uidCheck: UidCheckMode;
    readonly composeGuard: boolean;
  };
  /** The `docker` and `gpu` facts for `status`; null before the first probe ends, so `status` names none. */
  readonly facts?: () => { readonly docker: boolean; readonly gpu: boolean } | null;
  /** Protocol 4.3: the `events` message (subscribed types and offline triggers). Missing: the daemon ignores it. */
  readonly events?: (message: EventsMessage) => void;
  /** Protocol 4.3: claims deliveries (deliveries.ts) on `deliveries.wake`, and on each accept after a heartbeat. */
  readonly deliveries?: { wake(): void; accepted(): void };
  /** `/connect` was refused with this status (`refusedUpgrade`): kitshn or Access refuses this machine itself. */
  readonly refused?: (status: number) => void;
  readonly limited?: (resetAt: number) => void;
  readonly log: (text: string) => void;
  /**
   * K-629: kitshn accepted this connection, so a new daemon can start to confirm its update. It names the title of
   * the place card and the DNS zone of tunnel exposures, when the Worker sends them.
   */
  readonly onAccepted?: (accepted: {
    readonly machineName: string | null;
    readonly zone: string | null;
    readonly sshCaPublicKey: string | null;
  }) => void;
}

/** The target of a `stats` request of the Worker. */
export type StatsTarget = Extract<WorkerMessage, { type: "stats" }>["target"];
/** The `events` message of a Worker of protocol 4.3. */
export type EventsMessage = Extract<WorkerMessage, { type: "events" }>;

type Place = Pick<MachineIdentity, "server" | "machineId">;

function recoveryPaths(data: string, identity: Place) {
  const key = JSON.stringify([new URL(identity.server).origin, identity.machineId]);
  // Like the Job id hash, keep this short enough for the shim's Unix socket.
  const folder = join(data, createHash("sha256").update(key).digest("hex").slice(0, 16));
  return { folder, cursor: join(folder, "policy-revision") };
}

/** Names this folder. A machine from before the names has `FIRST_INSTALLATION`, which the Worker assumes too. */
function installationOf(file: string, older: boolean) {
  const saved = readJson<string | null>(file, null);
  if (saved !== null) return saved;
  const made = older ? FIRST_INSTALLATION : randomUUID();
  writeJsonFile(file, made);
  return made;
}

/**
 * The state of one machine of one kitshn. Another machine or server must not mix revisions, pending results or Job
 * spools with it. A computer that connects again to the same card finds its Jobs here.
 */
export function recoveryFiles(data: string, identity: Place) {
  const { folder, cursor } = recoveryPaths(data, identity);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return {
    folder,
    installation: installationOf(join(folder, "installation"), existsSync(cursor)),
    results: join(folder, "job-results.json"),
    cursor: {
      read: () => readJson<number>(cursor, 0),
      write: (revision: number) => writeJsonFile(cursor, revision),
    },
  };
}

/**
 * `kitshn join` starts the policy revisions again. A kitshn that came back from a copy counts from a lower number, and
 * the daemon would refuse each policy of it. The Jobs and their results stay: they belong to the card.
 */
export function restartRevisions(data: string, identity: Place) {
  const { cursor } = recoveryPaths(data, identity);
  if (existsSync(cursor)) writeJsonFile(cursor, 0);
}

type ResultMessage = Extract<DaemonV3Message, { type: "jobResult" }>;

/** Serializes disk jobs. Progress is live, and their terminal results survive a restart. */
export class JobHub {
  #active: Connection | null = null;
  #queue: Promise<void> = Promise.resolve();
  readonly #pendingResults = new Map<number, ResultMessage>();
  readonly #queued = new Set<number>();
  #dirty = false;

  constructor(
    private readonly files?: ReturnType<typeof recoveryFiles>,
    private readonly log?: (line: string) => void,
  ) {
    if (!files) return;
    for (const saved of readJson<unknown[]>(files.results, [])) {
      const message = decodeDaemonMessage(saved);
      if (message.type !== "jobResult") throw new Error("Invalid pending Job result.");
      this.#pendingResults.set(message.id, message);
    }
  }

  #save() {
    if (!this.files) return;
    try {
      writeJsonFile(this.files.results, [...this.#pendingResults.values()]);
      this.#dirty = false;
    } catch {
      // Continue reporting from memory and retry persistence on the next resend.
      this.#dirty = true;
      this.log?.("Cannot save pending Job results. Restart can lose reports until storage recovers.");
    }
  }

  acknowledge(id: number) {
    if (this.#pendingResults.delete(id)) this.#save();
  }

  attach(connection: Connection) {
    this.#active = connection;
    if (this.#dirty) this.#save();
    for (const message of this.#pendingResults.values()) connection.sendJobMessage(message);
  }

  detach(connection: Connection) {
    if (this.#active === connection) this.#active = null;
  }

  protected tell(message: Extract<DaemonV3Message, { type: "jobProgress" }>) {
    this.#active?.sendJobMessage(message);
  }

  /** `again`: the job did not end and goes on elsewhere, so nobody hears of an end. */
  enqueue(jobs: JobRunner, id: number, command: JobCommand, again: () => boolean = () => false) {
    if (this.#queued.has(id) || this.#pendingResults.has(id)) return;
    this.#queued.add(id);
    this.#queue = this.#queue.then(async () => {
      let result: JobOutcome;
      const progress = (chunk: string) => {
        if (chunk === "") return;
        for (let start = 0; start < chunk.length; start += 16_384) {
          this.#active?.sendJobMessage({
            type: "jobProgress",
            id,
            chunk: chunk.slice(start, start + 16_384),
          });
        }
      };
      try {
        result = await jobs.run(command, progress);
      } catch (error) {
        result = { ok: false, output: errorText(error) };
      }
      this.#queued.delete(id);
      if (again()) return;
      const message: ResultMessage = {
        type: "jobResult",
        id,
        result,
        ...(command.kind === "update" && !result.ok ? { updateVersion: command.version } : {}),
      };
      // A successful swap leaves the installation guard in place, even after a rollback.
      if (command.kind !== "update" || !result.ok) {
        this.#pendingResults.set(id, message);
        this.#save();
      }
      this.#active?.sendJobMessage(message);
    });
  }
}

/** What the connection needs of a WebSocket. Tests pass a real one against a fake Worker. */
export interface Transport {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Closed by the daemon: the Worker sent a message that the protocol does not allow. */
export const PROTOCOL_ERROR = 4400;

export class Connection {
  readonly generation = crypto.randomUUID();
  #reportsTunnel = false;
  reportTunnel(health: Omit<Extract<DaemonV3Message, { type: "session-health" }>, "type">) {
    if (this.accepted && this.#reportsTunnel) this.#send({ type: "session-health", ...health });
  }
  #phase: "challenged" | "answered" | "accepted" | "closed" = "challenged";
  /** kitshn has no key for this machine: it sent its challenge and waits for nothing more (K-1708). */
  #keyless = false;
  /** The ops that run now; each stops when the WebSocket closes, as nobody waits for its answer. */
  readonly #calls = new Set<AbortController>();
  readonly #requests = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  readonly #sentExposures = new Map<string, string>();
  readonly #redeems = new Map<string, { resolve: (job: Redeemed) => void; reject: (error: Error) => void }>();
  readonly #pongWaiters = new Set<(answered: boolean) => void>();
  /** The Worker of this connection answers `CONNECT_PING`. */
  #workerPings = false;
  #leased = false;
  #identityProjection = false;
  #refreshAt = 0;
  #retryReportsAt = 0;
  /** The Worker of this connection reads `card-health` (protocol 4.1). */
  #workerStats = false;
  /** The Worker of this connection reads `card-issue` / `card-issue-sync` (protocol 4.6). */
  #workerContainment = false;
  /** A keepalive ping went out and nothing came back since. */
  #awaitingPong = false;
  readonly #unsubscribe: () => void;
  readonly #jobHub: JobHub;
  #nextRequest = 1;

  constructor(
    private readonly deps: ConnectionDeps,
    private readonly transport: Transport,
  ) {
    this.#jobHub = deps.jobHub ?? new JobHub();
    this.#unsubscribe = deps.host.onChange((change) => {
      if (this.#phase !== "accepted") return;
      if (change === "plugins") this.#sendStatus();
      else this.#sendExposures(false);
    });
  }

  get accepted() {
    return this.#phase === "accepted";
  }

  /** The daemon still waits for a message of the handshake. A keyless connection waits for none. */
  get handshaking() {
    return (this.#phase === "challenged" || this.#phase === "answered") && !this.#keyless;
  }

  #send(message: DaemonV3Message) {
    if (this.#phase === "closed") return;
    this.transport.send(JSON.stringify(message));
  }

  /** Sends a job progress/result message if this connection is accepted. Returns false when not open/accepted. */
  sendJobMessage(message: Extract<DaemonV3Message, { type: "jobProgress" | "jobResult" }>): boolean {
    if (this.#phase !== "accepted") return false;
    this.transport.send(JSON.stringify(message));
    return true;
  }

  #sendStatus() {
    const sshProblem = this.deps.sshProblem?.();
    const facts = this.deps.facts?.() ?? null;
    this.#send({
      type: "status",
      version: this.deps.version,
      os: this.deps.os,
      bootId: this.deps.bootId,
      ...(this.deps.installation === undefined ? {} : { installation: this.deps.installation }),
      ...(this.#reportsTunnel ? { generation: this.generation } : {}),
      plugins: this.deps.host.report(),
      ...(this.deps.user === undefined ? {} : { user: this.deps.user }),
      ...(this.#reportsTunnel || this.deps.sessionProblem === undefined
        ? {}
        : { sessionProblem: this.deps.sessionProblem() }),
      ...(sshProblem === undefined ? {} : { sshProblem }),
      ...(facts === null ? {} : { facts: { docker: facts.docker, gpu: facts.gpu } }),
      ...(this.deps.containment === undefined ? {} : this.deps.containment()),
    });
  }

  /** Sends `status` again, after `sessionProblem`, `sshProblem`, a fact or the containment changed. */
  refreshStatus() {
    if (this.#phase === "accepted") this.#sendStatus();
  }

  #sendExposures(all: boolean) {
    for (const { plugin, exposures } of this.deps.host.exposureBuckets()) {
      const port = this.deps.tunnelPort;
      const reported = exposures.map((exposure) => {
        if (exposure.kind !== "tunnel" || port === undefined || plugin === SESSION_EXPOSURE_PLUGIN)
          return exposure;
        // Keep Host for routing. The gate restores any localhost override at the origin.
        const { httpHostHeader: _header, ...rest } = exposure;
        return {
          ...rest,
          service: { kind: "port" as const, port },
          ...(plugin === "site" && exposure.service.kind === "unix"
            ? { siteSocket: exposure.service.path }
            : {}),
        };
      });
      const encoded = JSON.stringify(reported);
      if (!all && this.#sentExposures.get(plugin) === encoded) continue;
      this.#sentExposures.set(plugin, encoded);
      this.#send({ type: "exposures", plugin, exposures: reported });
    }
  }

  /** Handles one WebSocket message. Never throws: a broken message closes the connection. */
  async receive(data: string | Uint8Array): Promise<void> {
    if (this.#phase === "closed") return;
    // Anything from kitshn shows that the link lives.
    this.#awaitingPong = false;
    this.deps.health?.heard();
    if (data === CONNECT_PONG) {
      for (const answered of this.#pongWaiters) answered(true);
      this.#pongWaiters.clear();
      return;
    }
    if (typeof data !== "string")
      return this.#refuse("the Worker sent a binary frame, and no stream reads input");
    let message: WorkerMessage;
    try {
      message = decodeWorkerMessage(JSON.parse(data));
    } catch (error) {
      return this.#refuse(`the Worker sent a message that daemon v3 cannot read: ${errorText(error)}`);
    }
    if (message.type === "challenge") return this.#answer(message);
    if (message.type === "accepted") {
      if (this.#phase !== "answered")
        return this.#refuse("the Worker accepted a connection that did not answer");
      this.#phase = "accepted";
      this.#workerPings = Number(message.protocol.split(".")[0]) >= 4;
      this.#reportsTunnel = speaksTunnel(message.protocol);
      this.#workerStats = speaksStats(message.protocol);
      this.#workerContainment = speaksContainment(message.protocol);
      this.#leased = speaksPolicy(message.protocol);
      this.#identityProjection = speaksIdentityProjection(message.protocol);
      this.#refreshAt = Date.now() + POLICY_REFRESH_MS;
      this.#retryReportsAt = this.#refreshAt;
      if (this.deps.health) this.deps.health.pings = this.#workerPings;
      this.deps.onAccepted?.({
        machineName: message.machineName ?? null,
        zone: message.zone ?? null,
        sshCaPublicKey: message.sshCaPublicKey ?? null,
      });
      // Replay exits and failed installs before status marks Jobs lost or checks the update guard.
      this.deps.exec?.accepted();
      this.#jobHub.attach(this);
      this.#sendStatus();
      this.#sendExposures(true);
      // Healthy cards are left out, so a reconnect of a healthy machine sends an empty map and the Worker writes nothing.
      if (this.#workerStats && this.deps.metrics !== undefined)
        this.#send({ type: "card-health-sync", cards: this.deps.metrics.health() });
      // Protocol 4.6: sync active plugin-reported card issues; identical syncs cost 0 DO writes.
      if (this.#workerContainment && this.deps.cardIssues !== undefined) {
        const cards = this.deps.cardIssues();
        if (cards !== null) this.#send({ type: "card-issue-sync", cards });
      }
      // An older Worker serves no `/connect/drops`, so the daemon asks only a Worker of 4.2.
      if (speaksDrops(message.protocol)) this.deps.drops?.ready();
      // A Worker before 4.3 has no deliveries.
      if (speaksEvents(message.protocol)) this.deps.deliveries?.accepted();
      return;
    }
    if (this.#phase !== "accepted") return this.#refuse(`the Worker sent ${message.type} before accepted`);
    this.#handle(message);
  }

  async #answer(message: Extract<WorkerMessage, { type: "challenge" }>) {
    const { identity, log } = this.deps;
    if (this.#phase !== "challenged") return this.#refuse("the Worker sent a second challenge");
    if (message.fingerprint === null) {
      this.#keyless = true;
      log(
        "kitshn has no key for this machine. Use Connect again on its card. Until then the daemon gets no Jobs (K-1708).",
      );
      return;
    }
    let key: MachinePrivateKey | null;
    try {
      key = await identity.signingKey(message.fingerprint);
    } catch (error) {
      return this.#refuse(`the machine key cannot sign: ${errorText(error)}`);
    }
    if (key === null) {
      log(
        `kitshn expects the key ${message.fingerprint}, and this machine has no key. Use Connect again on its card.`,
      );
      return;
    }
    const signature = await signText(
      key,
      connectText(identity.server, identity.machineId, message.challenge),
    );
    this.#phase = "answered";
    this.#send({ type: "answer", signature, protocol: V3_PROTOCOL });
    const signing = await fingerprintOf(key.x);
    if (signing !== message.fingerprint)
      log(
        `kitshn expects the key ${message.fingerprint}, but this machine has ${signing}. Use Connect again on its card.`,
      );
  }

  #handle(message: Exclude<WorkerMessage, { type: "challenge" | "accepted" }>) {
    const { deps } = this;
    switch (message.type) {
      case "job-ack":
        deps.acknowledge?.(message.jobId);
        return;
      case "result-ack":
        this.#jobHub.acknowledge(message.id);
        return;
      case "policy-lease":
        if (!this.#leased || !deps.policy) return;
        if (deps.policy.extend(message.revision, message.expiresAt))
          this.#refreshAt = Math.min(Date.now() + POLICY_REFRESH_MS, message.expiresAt - KEEPALIVE_MS);
        else {
          const current = deps.policy.appliedRevision();
          if (current === undefined || current === message.revision) this.#send({ type: "policy-refresh" });
        }
        return;
      case "grants":
        if (
          message.policy?.identityProjection &&
          (!this.#identityProjection || !deps.policy || !message.places)
        )
          return this.#refuse("Identity grants require a negotiated policy lease.");
        if (deps.policy) {
          const { policy, tables, places } = message;
          if (!policy || !places || !this.#leased) return;
          deps.access.requestCheck = () => this.#send({ type: "policy-refresh", checkAccess: true });
          this.#refreshAt = Math.min(Date.now() + POLICY_REFRESH_MS, policy.expiresAt - KEEPALIVE_MS);
          void deps.policy
            .apply(policy, { tables, places, peers: policy.peers, revoked: policy.revoked })
            .then((applied) => {
              if (applied)
                this.#send({ type: "policy-applied", revision: policy.revision, supportsLeaseExtend: true });
            })
            .catch(() => this.#refuse("Machine policy did not apply."));
          return;
        }
        deps.grants.replace(message.tables satisfies readonly DaemonGrants[], message.hash, message.places);
        return;
      case "access":
        if (deps.policy) return;
        deps.access.replace(message.teamDomain, message.cards);
        return;
      case "reach":
        if (deps.policy) return;
        deps.reach.replace(message.peers);
        return;
      case "state":
        deps.states.set(message.plugin, message.scope ?? "machine", message.blob, message.rev);
        return;
      case "drops.ready":
        deps.drops?.ready();
        return;
      case "copies.ready":
        deps.copies?.ready();
        return;
      case "events":
        deps.events?.(message);
        return;
      case "deliveries.wake":
        deps.deliveries?.wake();
        return;
      case "exposure-result":
        // The Worker checks a list only when it gets it. So a bucket with a dropped hostname goes out again with the
        // next exposure change of any plugin, and on each `expose` of its plugin (`PluginHost.recheckExposures`).
        // Known limit: a hostname that another machine frees stays dropped until then or until the next connection;
        // revisit when the Worker stores dropped exposures and checks them again itself.
        if (message.dropped.length > 0) this.#sentExposures.delete(message.plugin);
        deps.exposures?.set(message.plugin, message);
        return;
      case "request-answer": {
        const pending = this.#requests.get(message.requestId);
        if (pending === undefined) return;
        this.#requests.delete(message.requestId);
        if (message.error === null) pending.resolve();
        else pending.reject(new Error(message.error));
        return;
      }
      case "op":
        void this.#call(message);
        return;
      case "job":
        // Jobs run one after another, as in kitshn 2, so two backups never compete for the disk.
        this.#jobHub.enqueue(deps.jobs, message.id, message.command);
        return;
      case "job-start":
        return void this.#respond(message.id, () =>
          this.#exec().start(message.jobId, message.spec, message.wait),
        );
      case "job-stop":
        return void this.#respond(message.id, async () => {
          await this.#exec().stop(message.jobId, message.signal);
          return {};
        });
      case "stats":
        return void this.#respond(message.id, async () => {
          if (deps.metrics === undefined) throw new Error("this daemon keeps no metrics");
          return deps.metrics.stats(message.target, message.windowMs, message.maxPoints);
        });
      case "job-output":
        return void this.#respond(message.id, async () =>
          this.#exec().output(message.jobId, message.from, message.maxBytes),
        );
      case "session-redeemed": {
        const pending = this.#redeems.get(message.requestId);
        if (pending === undefined) return;
        this.#redeems.delete(message.requestId);
        if (message.ok) pending.resolve(message.job);
        else pending.reject(new Error(message.error));
        return;
      }
      case "sessions-close":
        if (message.jobIds === null) deps.policy?.clear();
        deps.exec?.closeSessions(message.jobIds, message.reason);
        return;
      case "pong":
        return;
    }
  }

  #exec(): ExecPort {
    if (this.deps.exec === undefined) throw new Error("this daemon runs no Jobs");
    return this.deps.exec;
  }

  /** Answers a request of the Worker with `result`. */
  async #respond(id: string, work: () => Promise<unknown>) {
    try {
      const data = await work();
      this.#send({ type: "result", id, ok: true, data: data ?? null });
    } catch (error) {
      this.#send({ type: "result", id, ok: false, error: errorText(error) });
    }
  }

  /**
   * One keepalive tick: sends `CONNECT_PING` to a Worker that answers it. False when the ping of the last tick got
   * no answer, so the link is dead.
   */
  keepalive(): boolean {
    if (this.#phase !== "accepted" || !this.#workerPings) return true;
    if (this.#awaitingPong) return false;
    if (this.#leased && this.deps.policy && Date.now() >= this.#refreshAt) {
      this.#refreshAt = Date.now() + POLICY_REFRESH_MS;
      const revision = this.deps.policy.appliedRevision();
      this.#send({ type: "policy-refresh", ...(revision === undefined ? {} : { revision }) });
    }
    if (this.#leased && Date.now() >= this.#retryReportsAt) {
      this.#retryReportsAt = Date.now() + POLICY_REFRESH_MS;
      this.deps.exec?.accepted();
      this.#jobHub.attach(this);
    }
    this.#awaitingPong = true;
    this.transport.send(CONNECT_PING);
    return true;
  }

  /** The round trip of one ping in ms, for `kitshn status`; null with no answer in `timeoutMs` or no ping. */
  ping(timeoutMs: number): Promise<number | null> {
    if (this.#phase !== "accepted" || !this.#workerPings) return Promise.resolve(null);
    const sent = Date.now();
    return new Promise((resolve) => {
      const answered = (ok: boolean) => {
        clearTimeout(timer);
        this.#pongWaiters.delete(answered);
        resolve(ok ? Date.now() - sent : null);
      };
      const timer = setTimeout(() => answered(false), timeoutMs);
      this.#pongWaiters.add(answered);
      this.transport.send(CONNECT_PING);
    });
  }

  /** Redeems a Pass: the Worker checks it and answers the job spec. */
  redeem(request: RedeemRequest): Promise<Redeemed> {
    if (this.#phase !== "accepted") return Promise.reject(new LinkClosedError());
    const requestId = `s${this.#nextRequest++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#redeems.delete(requestId))
          reject(new Error("kitshn did not answer the redeem of the Pass"));
      }, REDEEM_ANSWER_MS);
      this.#redeems.set(requestId, {
        resolve: (job) => {
          clearTimeout(timer);
          resolve(job);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#send({ type: "session-redeem", requestId, ...request });
    });
  }

  /** Sends a `job-report`. False when this connection is not accepted, so the report waits for the next one. */
  reportJob(jobId: JobId, event: JobEvent): boolean {
    if (this.#phase !== "accepted") return false;
    this.#send({ type: "job-report", jobId, event });
    return true;
  }

  async #call(message: Extract<WorkerMessage, { type: "op" }>) {
    const controller = new AbortController();
    this.#calls.add(controller);
    try {
      const data = await this.deps.host.call(message.op, { ...message, signal: controller.signal });
      this.#send({ type: "result", id: message.id, ok: true, data: data ?? null });
    } catch (error) {
      this.#send({ type: "result", id: message.id, ok: false, error: errorText(error) });
    } finally {
      this.#calls.delete(controller);
    }
  }

  /**
   * Capability 5: asks the Worker to store a plugin's opaque state of this machine, or the shared one of every machine.
   * Resolves when the Worker answers. With `expectedRev`, the Worker refuses the write when the stored revision is
   * another one (null: no state yet).
   */
  setState(
    plugin: string,
    blob: unknown,
    expectedRev?: string | null,
    scope: StateScope = "machine",
  ): Promise<void> {
    if (this.#phase !== "accepted") return Promise.reject(new Error("the daemon is not connected to kitshn"));
    const requestId = `r${this.#nextRequest++}`;
    return new Promise((resolve, reject) => {
      this.#requests.set(requestId, { resolve, reject });
      this.#send({
        type: "state-set",
        requestId,
        plugin,
        blob,
        ...(expectedRev === undefined ? {} : { expectedRev }),
        // A machine state names no scope, so a Worker from before shared state still reads it.
        ...(scope === "machine" ? {} : { scope }),
      });
    });
  }

  /**
   * K-1610: the audit name of one call of the link proxy; never its body. No Worker records it yet (K-1108), and each
   * frame wakes the hibernated Durable Object and spends its free-plan reads (budget/socket-quiet), so the daemon drops it.
   */
  linkAudit(_cardId: CardId, _name: string, _status: number) {}

  /** Protocol 4.1: a change of the health of a card. A Worker before 4.1 gets nothing. */
  cardHealth(cardId: CardId, health: CardHealth | null) {
    if (this.#phase !== "accepted" || !this.#workerStats) return;
    this.#send({ type: "card-health", cardId, health });
  }

  /** Protocol 4.6: active issues of a card changed (empty clears). A Worker before 4.6 gets nothing. */
  cardIssue(cardId: CardId, issues: readonly CardIssue[]) {
    if (this.#phase !== "accepted" || !this.#workerContainment) return;
    this.#send({ type: "card-issue", cardId, issues });
  }

  /** Protocol 4.6: sync every card's active issues (used after the startup grace window elapses). */
  cardIssueSync(cards: Readonly<Record<CardId, readonly CardIssue[]>>) {
    if (this.#phase !== "accepted" || !this.#workerContainment) return;
    this.#send({ type: "card-issue-sync", cards });
  }

  /** Like `linkAudit`: no Worker reads a card status yet (K-1108), so the daemon sends none (budget/socket-quiet). */
  cardStatus(_cardId: CardId, _status: "online" | "offline") {}

  #refuse(reason: string) {
    this.deps.log(reason);
    this.transport.close(PROTOCOL_ERROR, reason.slice(0, 120));
    this.closed();
  }

  /** The daemon stops: it closes the WebSocket itself. */
  close() {
    this.transport.close(1000, "the daemon stops");
    this.closed();
  }

  /** The WebSocket closed: every op and stream stops and every waiting request fails. */
  closed() {
    if (this.#phase === "closed") return;
    this.#phase = "closed";
    this.#jobHub.detach(this);
    this.#unsubscribe();
    for (const controller of this.#calls) controller.abort();
    this.#calls.clear();
    for (const pending of this.#requests.values())
      pending.reject(new Error("the connection to kitshn closed"));
    this.#requests.clear();
    for (const pending of this.#redeems.values()) pending.reject(new LinkClosedError());
    this.#redeems.clear();
    for (const answered of this.#pongWaiters) answered(false);
  }
}

/**
 * Redeems a Pass on the current connection. When there is none, or it closes before the answer, the redeem waits for
 * the next one, for at most `waitMs`: a Worker deploy drops `/connect` for a moment.
 */
export async function redeemOverLink(
  link: () => Connection | null,
  request: RedeemRequest,
  waitMs = REDEEM_WAIT_MS,
): Promise<Redeemed> {
  const end = Date.now() + waitMs;
  for (;;) {
    const connection = link();
    if (connection?.accepted)
      try {
        return await connection.redeem(request);
      } catch (error) {
        if (!(error instanceof LinkClosedError)) throw error;
      }
    if (Date.now() >= end)
      throw new Error("this machine has no connection to kitshn, so it cannot check the Pass");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Opens `/connect` with the machine's Access service token, and resolves when it closes. */
export function connect(
  deps: ConnectionDeps,
  onOpen?: (connection: Connection) => void,
  signal?: AbortSignal,
): Promise<number> {
  const url = new URL("/connect", deps.identity.server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url, {
    headers: {
      "CF-Access-Client-Id": deps.identity.clientId,
      "CF-Access-Client-Secret": deps.identity.clientSecret,
    },
  });
  ws.binaryType = "arraybuffer";
  const connection = new Connection(deps, wsTransport(ws));
  const keepaliveMs = deps.keepaliveMs ?? KEEPALIVE_MS;
  const handshakeMs = deps.handshakeMs ?? HANDSHAKE_MS;
  return new Promise((resolve) => {
    let done = false;
    const finish = (code: number, probe = false) => {
      if (done) return;
      done = true;
      clearInterval(keepalive);
      clearTimeout(handshake);
      connection.closed();
      if (!probe) return resolve(code);
      // Finish the existing diagnostic before scheduling a retry. A late refusal must never
      // clear the policy of a newer, accepted connection.
      void refusedUpgrade(deps.identity, fetch, signal)
        .then((result) => {
          if (signal?.aborted) return;
          if (typeof result === "number") deps.refused?.(result);
          else if (result) deps.limited?.(result.resetAt);
        })
        .catch(() => deps.log("Could not handle the connection refusal."))
        .finally(() => resolve(code));
    };
    /** A half-open socket never finishes a close handshake, so the daemon drops it and does not wait. */
    const drop = (reason: string) => {
      deps.log(`${reason}, so the link is dead: the daemon connects again`);
      const socket = ws as WebSocket & { terminate?: () => void };
      if (socket.terminate) socket.terminate();
      else socket.close(DEAD_LINK, reason.slice(0, 120));
      finish(DEAD_LINK);
    };
    const keepalive = setInterval(() => {
      if (!connection.keepalive()) drop(`kitshn answered no ping in ${keepaliveMs} ms`);
    }, keepaliveMs);
    const handshake = setTimeout(() => {
      if (connection.handshaking) drop(`kitshn did not finish the handshake in ${handshakeMs} ms`);
    }, handshakeMs);
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      onOpen?.(connection);
    });
    ws.addEventListener("message", (event) => {
      const data: unknown = event.data;
      void connection.receive(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
    });
    ws.addEventListener("error", (event) => {
      // A transport failure closes with 1006. Log only the error code (POSIX or TLS), since the message can include the URL.
      const code = transportErrorCode(event.error);
      if (code !== null) deps.log(`The kitshn WebSocket failed (${code}).`);
    });
    ws.addEventListener("close", (event) => {
      // A connected machine can reach a row limit before the next handshake.
      if (!done && event.code === PLAN_LIMIT_CLOSE) {
        const reset = parseReset(event.reason);
        if (reset !== null) {
          deps.limited?.(reset);
          return finish(event.code);
        }
      }
      // A WebSocket hides the status of a refused upgrade, so one plain request asks for it.
      finish(event.code, !opened && (deps.refused !== undefined || deps.limited !== undefined));
    });
  });
}

/** A bounded uppercase error code (POSIX `E*` or TLS `CERT_*`/`DEPTH_*`) safe to log without URLs or messages. */
export function transportErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : null;
}

/** The statuses of `/connect` that refuse this machine itself: no token, a token of no place, or no such kitshn. */
const REFUSALS: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * The status of a plain request to `/connect` with this machine's token when kitshn or Access refuses the machine
 * (`REFUSALS`), or the daily reset for a known limit. Null for any other answer (a known machine gets 426, an outage 5xx) and when kitshn is unreachable.
 */
export async function refusedUpgrade(
  identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<number | { resetAt: number } | null> {
  try {
    const response = await fetcher(new URL("/connect", identity.server), {
      headers: {
        "CF-Access-Client-Id": identity.clientId,
        "CF-Access-Client-Secret": identity.clientSecret,
      },
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(800), ...(signal ? [signal] : [])]),
    });
    await response.body?.cancel();
    const resetAt = planReset(response);
    if (resetAt !== null) return { resetAt };
    return REFUSALS.has(response.status) ? response.status : null;
  } catch {
    return null;
  }
}

/**
 * The transport of a WebSocket. A send on a socket that is not open goes nowhere: a WebSocket throws on a send before
 * it opens, and a socket that closes is about to end its connection anyway.
 */
export function wsTransport(ws: WebSocket): Transport {
  return {
    send(data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: (code, reason) => ws.close(code, reason),
  };
}

/** Cap the delay while joining or recovering a recently accepted connection. */
export const FAST_RETRY_MS = 3000;
/** Recovery retries do not change the lifetime of the last signed machine policy. */
export const FAST_RETRY_WINDOW_MS = 2 * 60_000;
const MAX_RETRY_MS = 60_000;

/**
 * The wait before the next try: 1 s doubling to 60 s, and back to 1 s after a connection that held for a minute. While
 * joining or recovering a recent disconnect, it never waits more than `FAST_RETRY_MS`.
 */
export function nextConnectDelay(previous: number, heldMs: number, fastRemainingMs: number): number {
  if (heldMs > 60_000) return 1000;
  const next = Math.min(previous * 2, MAX_RETRY_MS);
  return fastRemainingMs > 0 ? Math.min(next, FAST_RETRY_MS) : next;
}

/**
 * Only an accepted connection earns a fresh recovery window. A server that refuses the upgrade
 * or never completes the handshake cannot keep the daemon on fast retries indefinitely.
 */
export async function connectLoop(
  deps: ConnectionDeps,
  signal: AbortSignal,
  onConnection: (connection: Connection | null) => void,
  fastUntil: number = Date.now() + FAST_RETRY_WINDOW_MS,
): Promise<void> {
  let acceptedAt: number | undefined;
  let offlineSince: number | undefined;
  let resetAt = 0;
  const loopDeps: ConnectionDeps = {
    ...deps,
    limited: (at) => {
      resetAt = at;
      deps.log(planMessage(at));
    },
    jobHub: deps.jobHub ?? new JobHub(),
    onAccepted: (handshake) => {
      acceptedAt = Date.now();
      if (offlineSince !== undefined)
        deps.log(`kitshn reconnected after ${Math.max(0, acceptedAt - offlineSince)} ms offline`);
      offlineSince = undefined;
      deps.onAccepted?.(handshake);
    },
  };
  let delay = 1000;
  while (!signal.aborted) {
    let code: number;
    try {
      code = await connect(loopDeps, onConnection, signal);
    } catch {
      // A constructor failure has no WebSocket close event. Never log request headers.
      deps.log("Could not open the kitshn WebSocket.");
      code = DEAD_LINK;
    }
    onConnection(null);
    if (signal.aborted) return;
    const now = Date.now();
    offlineSince ??= now;
    const held = acceptedAt === undefined ? 0 : Math.max(0, now - acceptedAt);
    if (acceptedAt !== undefined) fastUntil = now + FAST_RETRY_WINDOW_MS;
    // Check occasionally in case the owner upgrades. Never extend a lease or treat a
    // daily limit as a revoked machine. An ordinary failure after reset resumes normal backoff.
    delay =
      resetAt > now
        ? Math.min(15 * 60_000, Math.max(1000, resetAt - now))
        : nextConnectDelay(delay, held, fastUntil - now);
    resetAt = 0;
    const phase = acceptedAt === undefined ? "before acceptance" : `after ${held} ms online`;
    deps.log(`the connection to kitshn closed (${code}) ${phase}. Retrying in ${delay} ms`);
    acceptedAt = undefined;
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, delay);
      signal.addEventListener("abort", wake, { once: true });
    });
  }
}
