// Daemon v3 wiring: the tables, the plugin host with the six built-in plugins, the link proxy, the plugin socket, the
// session endpoint and the Jobs, the backup engine, the events and deliveries, and the `/connect` loop. `main.ts` loads this file after the
// start gate.
import type { CardId, CardIssue, PlaceMeshMode, UidCheckMode } from "@kitshn/core/client";
import { fingerprintOf, parsePrivateKey, type MachinePrivateKey } from "@kitshn/core/machine";
import { MachinePolicy } from "./policy.ts";
import { tunnelGate } from "./tunnel-gate.ts";
import {
  KEEPALIVE_MS,
  SESSION_CLOSE,
  SESSION_PATH,
  probeSession,
  sessionHostname,
} from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type Stats,
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { publicAddresses } from "../doors.ts";
import { bindMetricsPort, isTunnelRemoved } from "../tunnel.ts";
import { type Platform, capLogFile, macLogFile, ownUid, pathsFor } from "../service.ts";
import { skillUpdates } from "../skill.ts";
import { oldBinaries } from "../update.ts";
import { type BackupEnv, backup, finishRestores, restore, resumeQuiesced, startProxy } from "./backup.ts";
import {
  type Connection,
  recoveryFiles,
  type JobRunner,
  type MachineIdentity,
  ExposureOutcomes,
  LinkHealth,
  MachineInfo,
  PluginStates,
  FAST_RETRY_WINDOW_MS,
  connectLoop,
  redeemOverLink,
} from "./connect.ts";
import { cacheCleaner } from "./build-cache.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { LanDoors, wantedDoors } from "./lan-doors.ts";
import { LocalDoor } from "./local-door.ts";
import { Jobs } from "./jobs.ts";
import { withLastingPort } from "./lasting-port.ts";
import { ReachTable, serveLinks } from "./link.ts";
import { CardMeshSockets, type MeshServer, meshPortOf, serveMesh } from "./mesh.ts";
import { PluginHost } from "./plugin.ts";
import { activeProjectOf, composeApps, composePlugin, composePreviewLimits } from "./plugins/compose.ts";
import { configuredGateway } from "./gateway.ts";
import { appSocketFolder } from "./apphost.ts";
import { recoverReleases, setComposeContainment } from "./plugins/compose-release.ts";
import { sitePlugin } from "./plugins/site.ts";
import { servicePlugin, serviceActionContext } from "./plugins/service.ts";
import { METRICS_INTERVAL_MS, Metrics, readHost } from "./metrics.ts";
import { holds } from "../kept.ts";
import { opening } from "./opening.ts";
import { beamPlugin, desktopNotify, inboxOf, sweepStaleParts } from "./plugins/beam.ts";
import { copiesRoot, copyKeeper } from "./copies.ts";
import { dropDrainer } from "./drops.ts";
import { DeliveryWorker } from "./deliveries.ts";
import { checkouts } from "./event-checkout.ts";
import { CommandPath } from "./command-path.ts";
import { commandHandler, daemonEnv } from "./event-command.ts";
import { eventFiles } from "./event-file.ts";
import { recipeChildEnv, recipeRuntime } from "kitshn/recipe-callback";
import { LocalEvents } from "./events.ts";
import { AppEvents } from "./app-events.ts";
import { FACTS_INTERVAL_MS, type Facts, probeFacts } from "./facts.ts";
import { machineOps } from "./machine-ops.ts";
import { Outbox } from "./outbox.ts";
import { PlaceWatch, osProbes } from "./place-events.ts";
import { recipeHandler, spawnEventRun } from "./recipe-handler.ts";
import { releasePublisher } from "./release-files.ts";
import { publishSubmission, siteCalls } from "./site-calls.ts";
import { Triggers } from "./triggers.ts";
import { localhostPlugin } from "./plugins/localhost.ts";
import { sshAgentEnv, sshAgentPlugin } from "./plugins/ssh-agent.ts";
import { type PublicAddresses, portsPlugin } from "./plugins/ports.ts";
import { type Argv, type Runner, bunRunner, errorText } from "./run.ts";
import {
  type Passes,
  edgeSource,
  largePasses,
  probeEdge,
  probeTunnel,
  sessionProblem,
  singleSince,
  tunnelStatus,
} from "./session-health.ts";
import {
  CALM,
  LargeAnswers,
  type TunnelWatch,
  dropPin,
  serviceTunnelWatch,
  watchTunnel,
} from "./tunnel-watchdog.ts";
import { type SessionListen, SessionServer, execPlugin, execPort } from "./sessions.ts";
import { keepCaKey, sshProblem } from "./ssh.ts";
import {
  DEFAULT_ALLOWED_PLUGINS,
  OWNER_ONLY,
  type SocketAccess,
  servePlugins,
  socketAccess,
} from "./socket.ts";
import { PLUGIN_NAME, SESSION_EXPOSURE_PLUGIN, type Service, V3_PROTOCOL } from "./protocol.ts";
import type { DaemonConfig } from "./main.ts";
import { selfCommand } from "./self.ts";
import { TlsHelper } from "./tls-helper.ts";
import { UpdateHub, type UpdateSessions, UpdateWatch, nodeUpdateIo, selfUpdater } from "./update.ts";

/** The jobs of the kernel `jobs` table: backups and restores through the plugin's hook, and the self-update. */
export function jobRunner(
  host: PluginHost,
  env: BackupEnv,
  update: (version: string) => Promise<{ ok: boolean; output: string }>,
): JobRunner {
  return {
    async run(command) {
      switch (command.kind) {
        case "update":
          return update(command.version);
        case "backup": {
          const report = await backup(env, command, await host.backupHook(command.cardId));
          return {
            ok: true,
            output: `backed up ${command.cardId} as ${command.runId} (${report.mode})`,
            backup: report,
          };
        }
        case "restore":
          return restore(env, command, await host.backupHook(command.cardId));
      }
    },
  };
}

export interface DaemonOptions {
  readonly identity: MachineIdentity;
  readonly version: string;
  /** The private data folder of the daemon (mode 0700). */
  readonly data: string;
  readonly publicAddresses: () => Promise<PublicAddresses>;
  readonly update: (version: string, sessions: UpdateSessions) => Promise<{ ok: boolean; output: string }>;
  /** Resolves once the last update counts (`UpdateWatch`). Missing: none waits for that. */
  readonly updateConfirmed?: Promise<void>;
  readonly log: (text: string) => void;
  readonly runner?: Runner;
  /** The plugin socket: `plugins.sock` in `data`, or the `kitshn-plugins` pipe on Windows (main.ts). */
  readonly pluginSocket: string;
  /** Who may open the plugin socket (`socketAccess`). Missing: the daemon user only. */
  readonly pluginSocketAccess?: SocketAccess;
  /** K-629: kitshn accepted a connection. */
  readonly onAccepted?: () => void;
  /** K-629: a connection that kitshn accepted closed. */
  readonly onDropped?: () => void;
  /** The external plugin names that may register on the plugin socket (`allowedPlugins`). */
  readonly allowedPlugins: ReadonlySet<string>;
  /** What commands find on this machine. Missing: they get the PATH of the daemon. */
  readonly commandPath?: CommandPath;
  /** The argv that starts this binary for a job-shim (`shimLauncher`). */
  readonly shimCommand?: () => Promise<Argv>;
  /**
   * Where the session endpoint listens: a loopback port on every platform. cloudflared refuses a WebSocket upgrade to a
   * `unix:` origin ("http: no Host in request URL"), so a socket file would refuse every Session through the tunnel.
   * Known limit: other users of the machine can reach the port, and the Pass and its key proof stop them (K-637).
   * Revisit with a socket file when cloudflared upgrades WebSockets to `unix:` origins.
   */
  readonly sessionListen?: SessionListen;
  /** How often the daemon pings kitshn (`KEEPALIVE_MS`). */
  readonly keepaliveMs?: number;
  /** Until when a link that kitshn never accepted retries every few seconds (`connectLoop`). Missing: two minutes. */
  readonly fastRetryUntil?: number;
  /** How often the daemon samples its metrics (`METRICS_INTERVAL_MS`); 0 samples nothing. */
  readonly metricsMs?: number;
  /** The port of the loopback mesh (mesh.ts), 0 for a free one, null for none. Missing: `KITSHN_MESH_PORT`. */
  readonly meshPort?: number | null;
  /**
   * The inbox of `beam.send` and of offline drops. Missing: `KITSHN_INBOX_DIR`, else `Downloads/kitshn-inbox` in the
   * home folder.
   */
  readonly inbox?: string;
  /** How `beam.send` and offline drops show a desktop notification. Missing: the one of this platform. */
  readonly notify?: (title: string, body: string) => void;
  /** The upstream agent socket of `ssh-agent.sign`, or null for none. Missing: `KITSHN_SSH_AGENT_UPSTREAM`. */
  readonly sshAgentUpstream?: string | null;
  /** Restarts a stuck tunnel service (tunnel-watchdog.ts). Missing: no restart, as in a dev `kitshn run`. */
  readonly tunnelWatch?: TunnelWatch;
  /** How often the daemon checks direct Sessions and the tunnel. Missing: every minute. */
  readonly sessionCheckMs?: number;
  /** How long a request waits for the first policy, `OPENING_MS` when missing. */
  readonly openingMs?: number;
  /** Whether TCP to the tunnel edge connects (`probeEdge`); tests inject one. */
  readonly probeEdge?: () => Promise<boolean>;
}

/** The machine paths of this platform; kitshn runs on Linux, macOS and Windows only (K-601). */
const PLATFORM: Platform =
  process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";

/** A status pings kitshn for at most this long; `kitshn status` waits a little longer for the daemon. */
export const STATUS_PING_MS = 2500;

/**
 * The live checks of a status: a ping of kitshn and a probe of sshd. They run at the same time, so the daemon answers
 * within the wait of `kitshn status` (`STATUS_TIMEOUT_MS` of machine-cli.ts), which is shorter than both in a row.
 */
export async function liveChecks(
  ping: () => Promise<number | null>,
  ssh: () => Promise<string | null>,
): Promise<{ readonly pingMs: number | null; readonly sshProblem: string | null }> {
  const [pingMs, sshProblem] = await Promise.all([ping(), ssh()]);
  return { pingMs, sshProblem };
}

/**
 * The argv that starts a job-shim. Under a systemd service, a stop of the daemon ends every process of its cgroup,
 * so a shim starts in its own scope (`systemd-run --user --scope`) and outlives a restart and an update. Known limit:
 * where that scope cannot start, a Job ends with the daemon service; the daemon logs it once. Revisit if a machine
 * runs the daemon under another supervisor that kills its whole tree.
 */
export function shimLauncher(log: (text: string) => void): () => Promise<Argv> {
  let launcher: Promise<Argv> | null = null;
  return () =>
    (launcher ??= (async () => {
      if (process.platform !== "linux" || !process.env["INVOCATION_ID"]) return selfCommand();
      const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect"];
      const probe = spawnSync(scope[0]!, [...scope.slice(1), "true"], { stdio: "ignore" });
      if (probe.status === 0) return [...scope, ...selfCommand()] as unknown as Argv;
      log("systemd-run --user --scope does not work here, so a restart of the daemon service ends its Jobs");
      return selfCommand();
    })());
}

/**
 * A loopback port of this daemon, kept in the file `name` of the data folder. It stays the same across starts, because
 * the tunnel leads there. When another program has it by now, a new one takes its place, so the start goes on.
 */
export async function keptPort(
  data: string,
  name: "session-port" | "gate-port" | "local-port",
): Promise<number> {
  const file = join(data, name);
  const kept = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
  if (holds({ host: "127.0.0.1", port: kept })) return kept;
  if (Number.isInteger(kept) && kept > 0 && kept < 65536 && (await bindMetricsPort(kept)) !== null)
    return kept;
  return withLastingPort(data, (port) => {
    writeFileSync(file, String(port), { mode: 0o600 });
    return port;
  });
}

/**
 * The external plugins that may register: the defaults, plus the comma-separated `KITSHN_ALLOWED_PLUGINS`, plus the
 * `allowedPlugins` list of machine.json. A name that is no plugin name stops the daemon (K-006).
 */
export function allowedPlugins(env: string | undefined, fromFile: unknown): ReadonlySet<string> {
  if (
    fromFile !== undefined &&
    !(Array.isArray(fromFile) && fromFile.every((name) => typeof name === "string"))
  )
    throw new Error("allowedPlugins in machine.json is a list of plugin names.");
  const extra = [...(env ?? "").split(","), ...((fromFile as string[] | undefined) ?? [])]
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of extra) if (!PLUGIN_NAME.test(name)) throw new Error(`${name} is no plugin name.`);
  return new Set([...DEFAULT_ALLOWED_PLUGINS, ...extra]);
}

/** The gid of a group name in /etc/group, or null. Known limit: groups of a directory service stay unknown; use a gid. */
export function groupIdOf(name: string, groupFile = "/etc/group"): number | null {
  if (!existsSync(groupFile)) return null;
  for (const line of readFileSync(groupFile, "utf8").split("\n")) {
    const [group, , gid] = line.split(":");
    if (group === name && gid !== undefined && gid !== "" && Number.isSafeInteger(Number(gid)))
      return Number(gid);
  }
  return null;
}

const MAX_ANCESTOR_SYMLINKS = 40;

function checkDirEntry(path: string, lst: Stats, access: SocketAccess, uid: number | undefined): void {
  if (!lst.isDirectory()) throw new Error(`ancestor ${path} of the plugin socket is not a directory.`);
  const sticky = (lst.mode & 0o1000) !== 0;
  const worldWritable = (lst.mode & 0o002) !== 0;
  const groupWritable = (lst.mode & 0o020) !== 0;
  const foreignOwner = uid !== undefined && lst.uid !== 0 && lst.uid !== uid;
  if (((worldWritable || groupWritable) && !sticky) || foreignOwner)
    throw new Error(
      `ancestor folder ${path} of the plugin socket is writable by another user; place the socket under a trusted root- or daemon-owned directory such as /run/kitshn.`,
    );
  if (
    access.group !== null &&
    (lst.mode & 0o001) === 0 &&
    !(lst.gid === access.group && (lst.mode & 0o010) !== 0)
  )
    throw new Error(
      `ancestor folder ${path} of the plugin socket is not traversable by group ${access.group}.`,
    );
}

/**
 * Rejects an ancestor directory that another non-root user could use to rename or replace our socket folder
 * (non-sticky world- or group-writable dirs, or dirs owned by another non-root user), and checks that the configured
 * group can traverse every existing ancestor. Walks components left-to-right using filesystem semantics so intermediate
 * symlinks are expanded and validated before any subsequent `..` is applied, checking symlink ownership and every
 * directory along the resolved target chain.
 */
function checkAncestors(folder: string, access: SocketAccess, uid = process.getuid?.()): void {
  checkDirEntry("/", lstatSync("/"), access, uid);
  const stack: string[] = [];
  const pending: Array<{ seg: string; fromSymlink: boolean }> = dirname(folder)
    .split("/")
    .filter((s) => s !== "")
    .map((seg) => ({ seg, fromSymlink: false }));
  let symlinks = 0;

  while (pending.length > 0) {
    const item = pending.shift()!;
    if (item.seg === "" || item.seg === ".") continue;
    if (item.seg === "..") {
      stack.pop();
      continue;
    }
    const next = "/" + [...stack, item.seg].join("/");
    let lst: Stats;
    try {
      lst = lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !item.fromSymlink && pending.every((p) => !p.fromSymlink && p.seg !== ".."))
        return;
      throw new Error(
        `ancestor ${next} of the plugin socket cannot be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (lst.isSymbolicLink()) {
      if (uid !== undefined && lst.uid !== 0 && lst.uid !== uid)
        throw new Error(
          `ancestor symlink ${next} of the plugin socket is owned by another user; place the socket under a trusted root- or daemon-owned directory such as /run/kitshn.`,
        );
      if (++symlinks > MAX_ANCESTOR_SYMLINKS)
        throw new Error(`ancestor symlink ${next} of the plugin socket exceeds symlink depth limit.`);
      const raw = readlinkSync(next);
      const parts = raw
        .split("/")
        .filter((s) => s !== "")
        .map((seg) => ({ seg, fromSymlink: true }));
      if (raw.startsWith("/")) stack.length = 0;
      pending.unshift(...parts);
    } else {
      checkDirEntry(next, lst, access, uid);
      stack.push(item.seg);
    }
  }
}

/** Creates each missing directory segment up to `folder`, setting group ownership and explicit mode 0750 on every segment. */
function makeGroupFolders(folder: string, access: SocketAccess): void {
  const missing: string[] = [];
  let cur = folder;
  while (!existsSync(cur)) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const dir of missing.reverse()) {
    mkdirSync(dir, { mode: 0o750 });
    if (access.group !== null) chownSync(dir, process.getuid?.() ?? -1, access.group);
    // Apply 0750 explicitly so a restrictive process umask (e.g. 0077) cannot strip group traversal,
    // while preserving an inherited setgid bit when access.group is null so nested dirs and sockets keep the gid.
    const setgid = access.group === null ? lstatSync(dir).mode & 0o2000 : 0;
    chmodSync(dir, setgid | 0o750);
  }
}

/**
 * Effective group a 0660 socket will inherit when no explicit group is configured.
 * Walks to the nearest existing ancestor directory so missing folders created beneath a setgid parent (or on
 * macOS/BSD, where new entries inherit the parent's gid) validate against the group the new folder and sockets
 * will actually inherit.
 */
function effectiveSocketGroup(folder: string, access: SocketAccess): number | null {
  if (access.group !== null) return access.group;
  let cur = folder;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (existsSync(cur)) {
    const real = resolveRealDir(cur) ?? cur;
    const st = lstatSync(real);
    if (st.isDirectory() && (process.platform === "darwin" || (st.mode & 0o2000) !== 0)) return st.gid;
  }
  return process.getgid?.() ?? null;
}

/**
 * Makes or checks the folder of a group socket. The processes of the group need to pass through the folder, and the
 * data folder stays 0700 because `machine.key`, `machine.json` and the backups live there. So a group socket in the
 * data folder (including through a symlink) throws. A missing folder is made with mode 0750 and the socket's group; an
 * existing folder must be a real directory owned by the daemon user, not writable by group or others (so shared
 * directories such as `/tmp` are refused), traversable by the configured (or inherited) group, and under
 * non-attacker-writable ancestors.
 */
export function prepareSocketFolder(
  socket: string,
  data: string,
  access: SocketAccess,
  selfUid = process.getuid?.(),
): void {
  if (access.mode === OWNER_ONLY.mode) return;
  if (socket.split("/").includes(".."))
    throw new Error(`the plugin socket path ${socket} must not contain '..' segments.`);
  const folder = dirname(resolve(socket));
  const dataPath = resolve(data);
  if (folder === dataPath)
    throw new Error(
      `a plugin socket for a group needs its own folder, so ${data} stays 0700. Set KITSHN_PLUGINS_SOCKET or --socket to a path such as /run/kitshn/plugins.sock.`,
    );
  const checkAccess: SocketAccess = {
    mode: access.mode,
    group: effectiveSocketGroup(folder, access),
  };
  checkAncestors(folder, checkAccess, selfUid);
  if (existsSync(folder)) {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error(`the plugin socket folder ${folder} must be a real directory, not a symlink.`);
    if (selfUid !== undefined && stat.uid !== selfUid)
      throw new Error(`the plugin socket folder ${folder} must be owned by the daemon user.`);
    if ((stat.mode & 0o022) !== 0)
      throw new Error(
        `the plugin socket folder ${folder} must not be group- or world-writable (use mode 0750).`,
      );
    if (
      checkAccess.group !== null &&
      (stat.mode & 0o001) === 0 &&
      !(stat.gid === checkAccess.group && (stat.mode & 0o010) !== 0)
    )
      throw new Error(
        `the plugin socket folder ${folder} is not traversable by group ${checkAccess.group} (expected group ${checkAccess.group} with mode 0750).`,
      );
    if (existsSync(dataPath) && realpathSync(folder) === realpathSync(dataPath))
      throw new Error(
        `a plugin socket for a group needs its own folder, so ${data} stays 0700. Set KITSHN_PLUGINS_SOCKET or --socket to a path such as /run/kitshn/plugins.sock.`,
      );
    return;
  }
  makeGroupFolders(folder, access);
}

/**
 * Resolves a POSIX path component by component in filesystem order (expanding each symlink before applying
 * subsequent `..`), without Node/Bun's `path.resolve` pre-collapsing `symlink/..`. Returns null if any
 * component cannot be stat'd or exceeds MAX_ANCESTOR_SYMLINKS.
 */
function resolveRealDir(path: string): string | null {
  const raw = path.startsWith("/") ? path : `${process.cwd()}/${path}`;
  const stack: string[] = [];
  const pending = raw.split("/").filter((s) => s !== "");
  let symlinks = 0;
  while (pending.length > 0) {
    const seg = pending.shift()!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      stack.pop();
      continue;
    }
    const next = "/" + [...stack, seg].join("/");
    let lst: Stats;
    try {
      lst = lstatSync(next);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) {
      if (++symlinks > MAX_ANCESTOR_SYMLINKS) return null;
      const target = readlinkSync(next);
      const parts = target.split("/").filter((s) => s !== "");
      if (target.startsWith("/")) stack.length = 0;
      pending.unshift(...parts);
    } else {
      stack.push(seg);
    }
  }
  return "/" + stack.join("/");
}

/**
 * Resolves a socket path (or its existing parent directory) using filesystem component semantics before appending
 * the basename, so symlinked aliases — including paths with an intermediate symlink followed by `..` — are detected.
 */
function canonicalSocketPath(path: string): string {
  const existing = resolveRealDir(path);
  if (existing !== null) return existing;
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const dir = slash < 0 ? "." : slash === 0 ? "/" : trimmed.slice(0, slash);
  const base = slash < 0 ? trimmed : trimmed.slice(slash + 1);
  if (base !== "" && base !== "." && base !== "..") {
    const realDir = resolveRealDir(dir);
    if (realDir !== null) return join(realDir, base);
  }
  return resolve(path);
}

/**
 * Where the link proxy (K-1609) listens. In group-socket mode, it sits next to `plugins.sock` in the group folder
 * instead of `data` (which stays 0700 for `machine.key`), so group plugins such as T3 and claude-proxy can reach peers.
 */
export function linkSocketPath(
  data: string,
  pluginSocket: string,
  access: SocketAccess,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return "\\\\.\\pipe\\kitshn-link";
  const linkPath =
    access.mode === OWNER_ONLY.mode
      ? join(data, "link.sock")
      : join(dirname(resolve(pluginSocket)), "link.sock");
  if (canonicalSocketPath(linkPath) === canonicalSocketPath(pluginSocket))
    throw new Error(
      `the plugin socket path ${pluginSocket} collides with link.sock. Name the plugin socket plugins.sock instead.`,
    );
  return linkPath;
}

/** Starts the daemon and returns its stop function. */
export async function startDaemon(options: DaemonOptions): Promise<() => Promise<void>> {
  const { identity, data, log } = options;
  // First of all, because timers and callbacks of the parts below read it while the start still goes on.
  const stopping = new AbortController();
  // Backups live here, and in default 0600 mode the link and plugin sockets do too; stays 0700 for the daemon user only.
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(data, 0o700);
  const pluginAccess = options.pluginSocketAccess ?? OWNER_ONLY;
  if (process.platform !== "win32") prepareSocketFolder(options.pluginSocket, data, pluginAccess);
  const runner = options.runner ?? bunRunner;
  const grants = new GrantTable();
  const placeId = identity.machineId as CardId;
  const gateway = configuredGateway(
    process.env["KITSHN_GATEWAY_CONFIG"],
    placeId,
    data,
    () => grants.policyTime(),
    (id) => host.localService(id),
    log,
  );

  const until = opening(options.openingMs);
  const lanDoors = new LanDoors({
    allows: (id, port) => grants.get(id)?.lanPort === port,
    localService: (cardId) => host.localService(cardId),
    log,
    until,
  });
  grants.validUntil = 0;
  const access = new AccessTable();
  const reach = new ReachTable();
  const states = new PluginStates();
  const exposures = new ExposureOutcomes();
  exposures.onChange((plugin, outcome) => {
    for (const { cardId, hostname, reason } of outcome.dropped)
      log(`kitshn dropped the exposure ${hostname} of ${cardId} (plugin ${plugin}): ${reason}`);
  });
  const localhost = localhostPlugin({ data });
  const machine = new MachineInfo(identity.machineId);
  const listen = options.sessionListen ?? { port: await keptPort(data, "session-port") };
  const sessionService: Service =
    "unix" in listen ? { kind: "unix", path: listen.unix } : { kind: "port", port: listen.port };
  // The direct route on the local network (#930): on the map, and `KITSHN_LOCAL_NETWORK=off` wins.
  const localDoor = new LocalDoor({
    service: sessionService,
    port: await keptPort(data, "local-port"),
    wanted: () => process.env["KITSHN_LOCAL_NETWORK"] !== "off" && policy?.localNetwork() === "direct",
    log,
  });
  const sshAgent = sshAgentEnv(process.env);
  let current: Connection | null = null;
  const cleanCache = cacheCleaner({ data, runner, log });
  const metrics = new Metrics({
    runner,
    apps: () => new Map(composeApps(data).map((app) => [activeProjectOf(data, app.cardId), app.cardId])),
    previewLimits: (cardId) => composePreviewLimits(data, cardId),
    onHealth: (cardId, health) => current?.cardHealth(cardId, health),
    onDisk: (issues) => void cardIssues.report("kitshn", placeId, issues),
    host: () => readHost(data),
    log,
  });
  const inbox = options.inbox ?? inboxOf(process.env, homedir());
  const notify = options.notify ?? desktopNotify();
  // One startup sweep of leftover `.part` files: beams and offline drops wait for it before they write their own.
  const swept = sweepStaleParts(inbox).catch(() => 0);
  const drops = dropDrainer({ identity, inbox, swept, notify, log });
  const copies = copyKeeper({
    identity,
    root: copiesRoot(data),
    log,
    onReport: () => reportSoon(),
    protect: async (folder) => (await import("../winpipe.ts")).onlyForThisUser(folder),
  });
  /** What every command of a person starts with. The daemon itself keeps its own PATH, also to choose a runtime. */
  const { commandPath } = options;
  const commandEnv = () => commandPath?.env() ?? daemonEnv();
  const service = servicePlugin({
    data,
    get baseEnv() {
      return commandEnv();
    },
    access,
    log,
    onPublished: () => host.refreshExposures(),
    inUse: (folder) => jobs.uses(folder),
  });
  const ports = portsPlugin({ data, runner, grants, publicAddresses: options.publicAddresses, log });
  const sites = sitePlugin({
    data,
    grants,
    access,
    log,
    calls: siteCalls(identity, log),
    events: {
      takes: (type) => localEvents.takes(type),
      publish: (event) => publishSubmission(ops, event),
    },
    onChanged: () => host.refreshExposures(),
  });
  const host = new PluginHost([
    composePlugin({
      data,
      runner,
      access,
      log,
      // A bundle deploy ends outside an op call, so the host reads its exposures again here.
      onDeployed: (cardId) => {
        metrics.deployed(cardId);
        host.refreshExposures();
      },
      onBuilt: () => void cleanCache(),
      onRemoved: (cardId) => metrics.remove(cardId),
    }),
    localhost,
    sites,
    service,
    ports,
    execPlugin(placeId, machine, () => sessionService),
    beamPlugin({ inbox, swept, notify, log }),
    sshAgentPlugin({
      data,
      upstream: options.sshAgentUpstream === undefined ? sshAgent.upstream : options.sshAgentUpstream,
      allow: sshAgent.allow,
      allowRaw: sshAgent.allowRaw,
      ownSockets: [
        options.pluginSocket,
        ...(process.platform === "win32" ? [] : [linkSocketPath(data, options.pluginSocket, pluginAccess)]),
        ...("unix" in listen ? [listen.unix] : []),
      ],
      log,
    }),
  ]);
  // The session host follows the zone of `accepted`.
  machine.onChange(() => host.refreshExposures());
  const env: BackupEnv = {
    runner,
    data,
    proxy: (repository, folder) => startProxy(identity, repository, folder),
  };
  // K-1816, K-1820: a daemon that stopped in the middle of a backup or a restore finishes it first.
  await resumeQuiesced(env, log);
  await finishRestores(env, log);
  // #384: a blue/green rollout that a stop cut short finishes or goes, and port apps get their proxy again.
  await recoverReleases(data, runner, (cardId) => appSocketFolder(data, cardId), log);

  /** New on each start, so kitshn tells a restart from a reconnect (`ConnectionDeps.bootId`). */
  const bootId = randomUUID();
  /** Whether kitshn accepted the current connection. */
  let accepted = false;
  const health = new LinkHealth();
  const recovery = recoveryFiles(data, identity);
  const jobs = new Jobs({
    data: recovery.folder,
    shimCommand: options.shimCommand ?? shimLauncher(log),
    log,
    report: (jobId, event) => {
      // It can have installed something.
      if (event.kind !== "start") commandPath?.look();
      return current?.reportJob(jobId, event) ?? false;
    },
  });
  // A restarted daemon follows the Jobs that still run, and reports the ones that ended or are lost.
  await jobs.recover();
  let policy: MachinePolicy | undefined;
  /** The session host of a machine, or null before kitshn named its zone. */
  const sessionOrigin = (machineId: string) => {
    const { zone } = machine.get();
    const host = zone === null ? null : sessionHostname(machineId, zone);
    return host === null ? null : `https://${host}`;
  };
  const sessions = new SessionServer({
    broke: () => large?.soon(),
    generation: () => (current?.accepted ? current.generation : null),
    authorized: (id) => policy?.allowsSession(id) ?? false,
    jobs,
    host,
    redeem: (request) => redeemOverLink(() => current, request),
    log,
    home: homedir(),
    get env() {
      return commandEnv();
    },
    projectOf: (cardId) => activeProjectOf(data, cardId),
    serviceContext: (cardId) => serviceActionContext(data, cardId),
  });
  sessions.listen(listen);

  /** Why direct Sessions and `exec.ssh` do not work; `ssh` is omitted from `status` until the first check ends. */
  let problems: { session: string | null; ssh: string | null | undefined } = {
    session: null,
    ssh: undefined,
  };
  let checking = false;
  const edgeProbe = options.probeEdge ?? (() => probeEdge());
  const { tunnelWatch } = options;
  let watchState = CALM;
  /** Set while the tunnel service restarts, so the watchdog does not count the restart itself. */
  let restarting = false;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  const restartTunnel = async (watch: TunnelWatch, restarts: number, tunnel: "down" | "stopped") => {
    restarting = true;
    try {
      const why =
        tunnel === "stopped"
          ? "the tunnel (cloudflared) is stopped"
          : "the tunnel has no connection to Cloudflare";
      log(`${why}, while the tunnel edge answers: restart ${restarts} of the tunnel service`);
      const { ok, output } = await watch.restart();
      log(ok ? "restarted the tunnel service" : `the restart of the tunnel service failed: ${output}`);
    } catch (error) {
      log(`the restart of the tunnel service failed: ${errorText(error)}`);
    } finally {
      restarting = false;
    }
    if (stopping.signal.aborted) return;
    clearTimeout(recheck);
    recheck = setTimeout(() => void checkSessions(), watch.recheckMs);
    recheck.unref?.();
  };
  const places = osProbes(runner);
  let boot: Promise<string | null> | undefined;
  const large =
    tunnelWatch &&
    new LargeAnswers({
      data,
      log,
      large: async () => {
        const origin = sessionOrigin(placeId);
        return origin === null ? "unsure" : largePasses(origin, identity, 15_000);
      },
      small: async () => {
        const [origin, generation] = [sessionOrigin(placeId), current?.generation];
        if (origin === null || generation === undefined) return false;
        const login = {
          "cf-access-client-id": identity.clientId,
          "cf-access-client-secret": identity.clientSecret,
        };
        const url = new URL(SESSION_PATH, origin);
        return (await probeSession(fetch, url, login, generation)).outcome === "reached";
      },
      place: async () => {
        boot ??= places.bootKey().catch(() => null);
        const [started, source] = await Promise.all([boot, edgeSource()]);
        return source === null ? null : `${started} ${source}`;
      },
      http2: async (on) => {
        if (!tunnelWatch.installed() || isTunnelRemoved(data)) return false;
        restarting = true;
        try {
          return await tunnelWatch.http2(on);
        } finally {
          restarting = false;
        }
      },
    });
  let checkAfterAccept = false;
  let single: number | null = null;
  const checkSessions = async () => {
    if (checking || stopping.signal.aborted) return;
    checking = true;
    try {
      const connection = current;
      // A TCP probe of sshd shows in its log, so only `kitshn status` makes one (`status` below).
      const ssh = await sshProblem(data, PLATFORM, async () => true);
      const probe = await probeTunnel(data);
      const tunnel = probe.state;
      const observedAt = Date.now();
      single = singleSince(single, probe, observedAt);
      const edge = tunnel === "down" || tunnel === "stopped" ? await edgeProbe() : null;
      const { zone } = machine.get();
      const factsForSession = {
        placeId,
        hostname: zone === null ? null : sessionHostname(placeId, zone),
        zone,
        tunnel,
        edge,
        exposure: exposures.get(SESSION_EXPOSURE_PLUGIN),
        ssh,
      };
      const session = sessionProblem(factsForSession);
      const keptCopies = copies.report();
      const { since: lost = null, changedAt = null } = large?.state() ?? {};
      if (connection === current)
        connection?.reportTunnel({
          sample: { observedAt, state: tunnelStatus(factsForSession) },
          ...(single === null ? {} : { singleMs: Math.max(0, observedAt - single) }),
          ...(lost === null && changedAt === null
            ? {}
            : {
                large: {
                  ...(lost === null ? {} : { lostMs: Math.max(0, observedAt - lost) }),
                  ...(changedAt === null ? {} : { changedMs: Math.max(0, observedAt - changedAt) }),
                },
              }),
          update: updates.waits(),
          ...(keptCopies === undefined ? {} : { copies: keptCopies }),
        });
      const changed = session !== problems.session || ssh !== problems.ssh;
      problems = { session, ssh };
      if (changed) current?.refreshStatus();
      if (tunnelWatch !== undefined && !restarting) {
        const facts = {
          tunnel,
          edge,
          installed: tunnelWatch.installed(),
          removed: isTunnelRemoved(data),
          now: Date.now(),
        };
        const step = watchTunnel(watchState, facts, tunnelWatch.policy);
        watchState = step.state;
        if (step.restart && (tunnel === "down" || tunnel === "stopped"))
          void restartTunnel(tunnelWatch, step.state.restarts, tunnel);
        else void large?.look(tunnelStatus(factsForSession) === "ready" && connection?.accepted === true);
      }
    } finally {
      checking = false;
      if (checkAfterAccept) {
        checkAfterAccept = false;
        void checkSessions();
      }
    }
  };
  /** A check that runs already can miss what is new now. */
  const reportSoon = () => {
    if (checking) checkAfterAccept = true;
    else void checkSessions();
  };
  exposures.onChange((plugin) => {
    if (plugin === SESSION_EXPOSURE_PLUGIN) void checkSessions();
  });
  const sessionCheck = setInterval(() => {
    sites.drain();
    void checkSessions();
  }, options.sessionCheckMs ?? 60_000);
  const prune = () => {
    void jobs.prune().catch(() => log("Could not prune old Jobs. Will retry next hour."));
  };
  const firstPrune = setTimeout(prune, 60_000);
  const hourlyPrune = setInterval(prune, 3600_000);
  const stopSessions = () => {
    metrics.stop();
    clearInterval(sessionCheck);
    clearTimeout(recheck);
    policy?.clear();
    clearTimeout(firstPrune);
    clearInterval(hourlyPrune);
    sessions.stop();
    jobs.close();
  };
  const linkSocket = linkSocketPath(data, options.pluginSocket, pluginAccess);
  // Windows has no update in place, so there a helper would only cost memory.
  const helper =
    process.platform === "win32"
      ? null
      : new TlsHelper({ data, command: selfCommand(), lease: () => grants.validUntil, log });
  const through = new Map<string, Promise<Passes>>();
  const linkOptions = {
    // Many requests can wait for one machine, and one look tells all of them.
    through: (machineId: string) => {
      const origin = sessionOrigin(machineId);
      if (origin === null) return Promise.resolve<Passes>("unsure");
      const look =
        through.get(machineId) ??
        largePasses(origin, identity, 8000).finally(() => through.delete(machineId));
      through.set(machineId, look);
      return look;
    },
    ...(helper === null ? {} : { helper }),
    reach,
    token: () => identity,
    log,
    zone: () => machine.get().zone,
    audit: (cardId: CardId, name: string, status: number) => current?.linkAudit(cardId, name, status),
    until,
  };
  const links = await serveLinks(linkSocket, linkOptions, pluginAccess);
  /** Set once the plugin socket serves; `status` cannot run before. Null while the mesh is off. */
  let mesh: MeshServer | null = null;
  /** Active plugin-reported issues per plugin and card, synced on reconnect (`card-issue-sync`). */
  const cardIssues = new CardIssueStore({
    onCardIssue: (cardId, issues) => current?.cardIssue(cardId, issues),
    onSync: (cards) => current?.cardIssueSync(cards),
  });
  /** K-701: the effective mesh (it listens), its OS-user check, and the Compose guard (K-818) of this daemon. */
  const containment = (): { mesh: PlaceMeshMode; uidCheck: UidCheckMode; composeGuard: boolean } => {
    const on = mesh !== null && mesh.port !== null;
    return { mesh: on ? "loopback" : "off", uidCheck: on ? mesh!.uidCheck : "off", composeGuard: true };
  };
  let plugins: Awaited<ReturnType<typeof servePlugins>>;
  try {
    plugins = await servePlugins(
      options.pluginSocket,
      {
        host,
        grants,
        access,
        reach,
        until,
        states,
        exposures,
        machine,
        worker: () => current,
        linkSocket,
        identity,
        allowedPlugins: options.allowedPlugins,
        log,
        onCardIssue: (plugin, cardId, issues) => cardIssues.report(plugin, cardId, issues),
        onPluginClosed: (plugin) => cardIssues.pluginClosed(plugin),
        status: async () => {
          const checks = await liveChecks(
            async () => (await current?.ping(STATUS_PING_MS)) ?? null,
            () => sshProblem(data, PLATFORM),
          );
          const { pingMs } = checks;
          return {
            version: options.version,
            pid: process.pid,
            protocol: V3_PROTOCOL,
            // A live check: kitshn must answer this ping.
            connected: accepted && pingMs !== null,
            machineId: identity.machineId,
            ...machine.get(),
            server: identity.server,
            plugins: host.report(),
            grantsCount: grants.size,
            link: { lastHeardAt: health.lastHeardAt, pingMs },
            sessionProblem: problems.session,
            sshProblem: checks.sshProblem,
            linkSocket,
            mesh: {
              port: mesh?.port ?? null,
              mode: containment().mesh,
              uidCheck: containment().uidCheck,
              routes: mesh?.routes() ?? [],
            },
            composeGuard: true,
            localRoute: true,
            otherKitshn: commandPath?.other() ?? null,
            lanDoors: lanDoors.list(),
          };
        },
      },
      pluginAccess,
    );
  } catch (err) {
    links.stop();
    helper?.stop();
    stopSessions();
    throw err;
  }
  // A bad KITSHN_MESH_PORT turns the mesh off, never the daemon, which the map needs to fix it.
  let meshPort: number | null = null;
  try {
    meshPort = options.meshPort === undefined ? meshPortOf(process.env) : options.meshPort;
  } catch (error) {
    log(`the loopback mesh is off: ${errorText(error)}`);
  }
  // K-701: the place turns the mesh on (`loopback`, the default) or `off` on the map; `KITSHN_MESH_PORT=off` wins. A
  // lease that names no mode keeps the last one.
  let meshMode: PlaceMeshMode = "loopback";
  let meshStopped = false;
  let meshSwitch: Promise<void> = Promise.resolve();
  const syncMesh = (): Promise<void> => {
    meshSwitch = meshSwitch
      .then(async () => {
        meshMode = policy?.mesh() ?? meshMode;
        const wanted = !meshStopped && meshPort !== null && meshMode === "loopback";
        if (wanted && mesh === null) {
          mesh = await serveMesh(meshPort!, {
            ...linkOptions,
            localTargets: (cardId) => host.localService(cardId),
          });
          if (meshStopped) {
            mesh.stop();
            mesh = null;
            return;
          }
          if (mesh.port !== null) log(`the loopback mesh serves http://<card>.kitshn.localhost:${mesh.port}`);
          current?.refreshStatus();
        } else if (!wanted && mesh !== null) {
          mesh.stop();
          mesh = null;
          if (!meshStopped) log("the loopback mesh is off: the place turned it off on the map");
          current?.refreshStatus();
        }
      })
      .catch((error: unknown) => log(`the loopback mesh did not switch: ${errorText(error)}`));
    return meshSwitch;
  };
  await syncMesh();

  const tellLocal = () => localDoor.tell(current);
  const localTimer = setInterval(() => void tellLocal(), KEEPALIVE_MS);
  localTimer.unref?.();

  // Placement facts (`place:docker`, `place:gpu`): probed in the background, so a slow `docker info` never holds the
  // start; a change sends `status` again.
  let facts: Facts | null = null;
  const probeFactsNow = async () => {
    const next = await probeFacts(runner);
    const changed = facts === null || next.docker !== facts.docker || next.gpu !== facts.gpu;
    facts = next;
    if (changed) current?.refreshStatus();
  };
  void probeFactsNow();
  const factsTimer = setInterval(() => void probeFactsNow(), FACTS_INTERVAL_MS);
  factsTimer.unref?.();

  // Events (section 1.6): local events with their offline triggers and outbox, and the delivery worker.
  const ops = machineOps(identity);
  const triggers = new Triggers({ data, server: identity.server, placeId, log });
  const localEvents = new LocalEvents({
    placeId,
    outbox: new Outbox(data, log),
    triggers,
    ops,
    log,
    env: commandEnv,
  });
  // Apart from KITSHN_MESH_PORT: each socket is in the private data folder, reaches only the proxies of its card, and
  // sends the signals of its app as events of that card.
  const appEvents = new AppEvents({ ops, takes: () => localEvents.takes("app.event"), log });
  const cardMesh = new CardMeshSockets({
    ...linkOptions,
    data,
    grants,
    appEvents,
    // Each forward of a card names it to the proxy, signed by this machine, so the machine needs no Wire on the proxy.
    cardCall: { placeId, key: () => identity.attestKey() },
  });
  // K-818: the rollouts of this data folder read the signed approvals and the proxy bridge of each card.
  const dropContainment = setComposeContainment(data, {
    hostAccess: (cardId) => grants.get(cardId)?.hostAccess ?? [],
    meshProxies: (cardId) => grants.get(cardId)?.meshProxies ?? [],
    bridge: (cardId) => cardMesh.bridgeInfo(cardId),
    places: (cardId) => grants.has(cardId),
  });
  const gate = await tunnelGate(
    grants,
    access,
    () =>
      host
        .exposureBuckets()
        .flatMap(({ plugin, exposures: routes }) =>
          plugin === SESSION_EXPOSURE_PLUGIN
            ? []
            : routes.flatMap((route) =>
                route.kind === "tunnel" &&
                (plugin !== "compose" || !grants.get(route.cardId)?.siteRoute) &&
                (plugin !== "site" || grants.get(route.cardId)?.siteRoute) &&
                exposures
                  .get(plugin)
                  ?.accepted.some(
                    (item) => item.cardId === route.cardId && item.hostname === route.hostname.toLowerCase(),
                  )
                  ? [{ ...route, plugin }]
                  : [],
              ),
        ),
    await keptPort(data, "gate-port"),
    undefined,
    until,
    log,
  );
  policy = new MachinePolicy({
    gateway,
    grants,
    reach,
    access,
    log,
    cursor: recovery.cursor,
    renewDoors: () => {
      helper?.renew();
      return ports.syncDoors();
    },
    close: (ids, expired) => {
      if (ids === null) localDoor.close();
      sessions.close(
        ids,
        expired ? SESSION_CLOSE.lease : SESSION_CLOSE.revoked,
        expired ? "Machine policy expired." : "Access revoked.",
      );
    },
    async sync() {
      helper?.renew();
      cardIssues.pruneCards(grants, placeId);
      // Without a lease nothing is open, and that says nothing about the approvals.
      if (policy?.fresh() && localhost.closeEnded(grants)) host.refreshExposures();
      const wanted = wantedDoors(grants.all());
      void tellLocal();
      await Promise.all([lanDoors.sync(wanted), cardMesh.sync(), ports.syncDoors(), syncMesh()]);
      if (lanDoors.list().some((door) => door.problem !== null)) throw new Error("A LAN door did not open.");
      if (
        process.platform !== "win32" &&
        grants
          .all()
          .some((table) => table.meshProxies !== undefined && !cardMesh.cards().includes(table.cardId))
      )
        throw new Error("A mesh socket did not open.");
      if (
        process.platform !== "linux" &&
        grants
          .all()
          .some((table) => (table.meshProxies ?? []).length > 0 && !cardMesh.bridges().includes(table.cardId))
      )
        throw new Error("A proxy bridge did not open.");
    },
  });
  policy.clear();
  const placeWatch = new PlaceWatch({
    data,
    placeId,
    probes: places,
    emit: (event) => {
      if (event.type === "place.wake") large?.soon();
      localEvents.emit(event);
    },
    log,
  });
  void placeWatch.start().catch((error: unknown) => log(`the place events do not run: ${errorText(error)}`));
  const resolveRecipeRuntime = () => recipeRuntime(daemonEnv());
  const checkout = checkouts({ data, runner, log, stopping: stopping.signal });
  const functions = { runtime: resolveRecipeRuntime, zone: () => machine.get().zone };
  const deliveries = new DeliveryWorker({
    ops,
    handlers: {
      command: commandHandler(jobs, checkout, releasePublisher(), functions, commandEnv),
      recipe: recipeHandler({
        checkouts: checkout,
        zone: functions.zone,
        child: spawnEventRun(undefined, resolveRecipeRuntime),
        baseEnv: async () => recipeChildEnv(commandEnv()) as Record<string, string>,
      }),
    },
    files: eventFiles({ data, identity, log, local: (site, id) => sites.uploadFile(site as CardId, id) }),
    canRunRecipes: () => resolveRecipeRuntime() !== null,
    openRun: () => sessions.openRun(),
    log,
  });

  const updates = new UpdateHub(recovery, log, sessions, options.updateConfirmed);
  metrics.start(options.metricsMs ?? METRICS_INTERVAL_MS);
  void connectLoop(
    {
      identity,
      version: options.version,
      bootId,
      installation: recovery.installation,
      os: `${process.platform} ${process.arch}`,
      ...osUser(),
      host,
      access,
      states,
      exposures,
      jobs: jobRunner(host, env, (version) => options.update(version, updates.admission())),
      jobHub: updates,
      acknowledge: (id) => jobs.acknowledge(id),
      policy,
      tunnelPort: gate.port,
      metrics: {
        stats: (target, windowMs, maxPoints) =>
          target.kind === "place"
            ? metrics.placeStats(windowMs, maxPoints)
            : metrics.composeStats(target.cardId, windowMs, maxPoints),
        health: () => metrics.health.snapshot(),
      },
      exec: execPort(jobs, sessions, {
        home: homedir(),
        get env() {
          return commandEnv();
        },
        serviceContext: (cardId) => serviceActionContext(data, cardId),
      }),
      health,
      ...(options.keepaliveMs === undefined ? {} : { keepaliveMs: options.keepaliveMs }),
      sshProblem: () => problems.ssh,
      drops,
      copies,
      facts: () => facts,
      containment,
      cardIssues: () => cardIssues.syncSnapshot(),
      events: (message) => {
        triggers.replace(message.triggers);
        localEvents.online(message.subscribed);
      },
      deliveries,
      expectLocal: (name) => localDoor.expect(name),
      // A revoked or deleted machine stops its offline triggers at once.
      refused: () => {
        policy?.clear();
        triggers.clear();
      },
      log,
      onAccepted: (handshake) => {
        accepted = true;
        machine.accept(handshake);
        keepCaKey(data, handshake.sshCaPublicKey);
        reportSoon();
        void refreshVaultCache(identity, log);
        options.onAccepted?.();
      },
    },
    stopping.signal,
    (connection) => {
      current = connection;
      if (connection !== null) return;
      localEvents.offline();
      if (accepted) options.onDropped?.();
      accepted = false;
    },
    options.fastRetryUntil,
  );
  return async () => {
    stopping.abort();
    gateway?.stop();
    current?.close();
    clearInterval(factsTimer);
    clearInterval(localTimer);
    localDoor.close();
    placeWatch.stop();
    localEvents.stop();
    deliveries.stop();
    links.stop();
    helper?.stop();
    meshStopped = true;
    await meshSwitch;
    mesh?.stop();
    mesh = null;
    gate.stop();
    cardMesh.stop();
    dropContainment();
    lanDoors.stop();
    cardIssues.stop();
    plugins.stop();
    stopSessions();
    await service.stopAll();
  };
}

/** K-1702: the key in a file, or null when the file is missing. A broken file throws (K-006). */
function readKeyFile(file: string): MachinePrivateKey | null {
  if (!existsSync(file)) return null;
  const key = parsePrivateKey(JSON.parse(readFileSync(file, "utf8")));
  if (key === null) throw new Error(`${file} holds no Ed25519 key. Use Connect again on its card.`);
  return key;
}

/**
 * K-1704: the key that signs a challenge that names the key `expected`. A key from a code waits in `machine.key.rekey`
 * and becomes `machine.key` only when a challenge names it, so a code that kitshn refused never replaces a valid key.
 */
export async function signingKey(keyFile: string, expected: string): Promise<MachinePrivateKey | null> {
  const pending = `${keyFile}.rekey`;
  const fromCode = readKeyFile(pending);
  if (fromCode !== null && (await fingerprintOf(fromCode.x)) === expected) {
    renameSync(pending, keyFile);
    // The writer made the file 0600; a copy by hand may not have.
    if (process.platform !== "win32") chmodSync(keyFile, 0o600);
  }
  return readKeyFile(keyFile);
}

/** K-602, K-1702, K-1708: the identity of this machine from its join. A broken file stops the daemon (K-006). */
export function readIdentity(
  config: Pick<DaemonConfig, "machineFile" | "keyFile" | "server">,
): MachineIdentity {
  if (!existsSync(config.machineFile))
    throw new Error(`this machine has not joined yet (${config.machineFile} is missing).`);
  const secrets: unknown = JSON.parse(readFileSync(config.machineFile, "utf8"));
  const text = (name: string) => {
    const value = typeof secrets === "object" && secrets !== null ? Reflect.get(secrets, name) : undefined;
    if (typeof value !== "string" || value === "")
      throw new Error(`${config.machineFile} has no ${name}. Join the machine again.`);
    return value;
  };
  // K-006: a broken key file stops the daemon at its start, not at its first challenge.
  for (const file of [config.keyFile, `${config.keyFile}.rekey`]) readKeyFile(file);
  return {
    server: config.server ?? text("server"),
    machineId: text("machineId"),
    signingKey: (expected) => signingKey(config.keyFile, expected),
    attestKey: () => readKeyFile(config.keyFile),
    clientId: text("clientId"),
    clientSecret: text("clientSecret"),
  };
}

/**
 * Keeps the logs of the macOS LaunchAgents bounded (`capLogFile`). Known limit: it runs on each start only; updates
 * and restarts start the daemon often. Revisit if a log grows far past the cap between two starts.
 */
function capMacLogs(home: string, log: (text: string) => void) {
  for (const service of ["daemon", "tunnel"] as const)
    try {
      if (capLogFile(macLogFile(home, service)))
        log(`the ${service} log passed 5 MB and moved to its .1 file`);
    } catch (error) {
      log(`the ${service} log could not move to its .1 file: ${String(error)}`);
    }
}

/** K-620: on Windows, remove old binary copies. A copy still in use waits until a later start. */
export function startChores(os: Platform, binary: string, home: string, log: (text: string) => void): void {
  if (os === "darwin") capMacLogs(home, log);
  if (os !== "win32") return;
  for (const file of oldBinaries(binary, readdirSync(dirname(binary))))
    try {
      rmSync(file, { force: true });
    } catch (error) {
      // EBUSY or EPERM: the copy still runs, such as a kitshn 2 provider bridge.
      log(`${file} is still in use; a later start deletes it (${String(error)})`);
    }
}

/** `machine.json` younger than this marks a machine that just joined (`fastRetryUntil`). */
const FRESH_JOIN_MS = 3 * 60_000;

/** Starts the daemon of a `kitshn run` with its self-update, and returns its stop function. */
export async function startMachine(
  config: DaemonConfig,
  version: string,
  log: (text: string) => void,
): Promise<() => Promise<void>> {
  const identity = readIdentity(config);
  const machine: unknown = JSON.parse(readFileSync(config.machineFile, "utf8"));
  // A machine that just joined retries fast for a while: its Access service token may still be propagating.
  const fastRetryUntil = Math.max(
    Date.now() + FAST_RETRY_WINDOW_MS,
    statSync(config.machineFile).mtimeMs + FRESH_JOIN_MS,
  );
  const fromFile = (name: string): unknown =>
    typeof machine === "object" && machine !== null ? Reflect.get(machine, name) : undefined;
  const allowed = allowedPlugins(process.env["KITSHN_ALLOWED_PLUGINS"], fromFile("allowedPlugins"));
  const env = (name: string) => process.env[name] || undefined;
  const access = socketAccess(
    {
      mode: env("KITSHN_PLUGINS_SOCKET_MODE") ?? fromFile("pluginsSocketMode"),
      group: env("KITSHN_PLUGINS_SOCKET_GROUP") ?? fromFile("pluginsSocketGroup"),
    },
    (name) => groupIdOf(name),
  );
  // A group reaches the socket, never the secrets: the join files stay for the daemon user only.
  if (access.mode !== OWNER_ONLY.mode)
    for (const file of [config.machineFile, config.keyFile]) if (existsSync(file)) chmodSync(file, 0o600);
  log(
    `machine ${identity.machineId} connects to ${identity.server}${existsSync(config.keyFile) ? "" : existsSync(`${config.keyFile}.rekey`) ? " with a key from a code that becomes machine.key when kitshn names it" : " with no key, so it gets no Jobs until it connects again (K-1708)"}`,
  );
  startChores(config.os, process.execPath, homedir(), log);
  const paths = pathsFor(config.os, process.env);
  // A development daemon with a copied config or a server override must not rewrite the user's guide.
  const skill =
    resolve(config.machineFile) === resolve(paths.config) && identity.server === fromFile("server")
      ? skillUpdates(homedir(), identity.server, log)
      : null;
  // Only touch the installed user tunnel service when running against the machine's default data folder, so a
  // dev `kitshn run --data <dir>` with a copied folder never restarts the real tunnel service.
  const ownsTunnel = resolve(config.data) === resolve(paths.data);
  if (ownsTunnel) void dropPin(config.os, paths, ownUid(), bunRunner, log);
  let stopAll = async () => {};
  const io = nodeUpdateIo(config.data, config.os, log, () => stopAll());
  const watch = new UpdateWatch(io.watch, version);
  watch.start();
  const [program, ...source] = selfCommand();
  const stop = await startDaemon({
    identity,
    version,
    data: config.data,
    commandPath: new CommandPath({
      data: config.data,
      home: homedir(),
      log,
      ...(source.length === 0 ? { program } : {}),
    }),
    fastRetryUntil,
    // Known limit: the address that the internet sees (K-2003) is not refreshed, so a declared address always counts.
    // Revisit when the ports plugin opens doors on a machine behind NAT.
    publicAddresses: async () => publicAddresses(),
    update: selfUpdater(
      io.update,
      { binary: process.execPath, version, os: config.os, arch: process.arch },
      () => watch.pending,
    ),
    updateConfirmed: watch.confirmed,
    log,
    pluginSocket: config.pluginSocket,
    pluginSocketAccess: access,
    allowedPlugins: allowed,
    onAccepted: () => {
      watch.accepted();
      void skill?.accepted();
    },
    onDropped: () => {
      watch.dropped();
      skill?.dropped();
    },
    ...(ownsTunnel
      ? {
          tunnelWatch: serviceTunnelWatch(config.os, paths.tunnelService, ownUid(), bunRunner),
        }
      : {}),
  });
  stopAll = () => {
    skill?.dropped();
    watch.stop();
    return stop();
  };
  return stopAll;
}

/** K-638: the OS user of this daemon for `status`, or nothing when the OS has no entry for it (`exec.ssh` stays off). */
function osUser(): { readonly user?: string } {
  try {
    const { username } = userInfo();
    return username === "" ? {} : { user: username };
  } catch {
    return {};
  }
}

/**
 * The offline vault cache of this machine's own identity (`kitshn vault` run as the machine) follows kitshn at each
 * accepted connection: an entry is read again online, so a revoked Wire, a deleted card or an `offlineCacheTtl` that was
 * turned off drops it. Known limit: entries of a `kitshn login` of a person refresh only at that person's next online
 * read, since the daemon never holds their login; revisit if a machine keeps person logins that stay offline long.
 */
async function refreshVaultCache(identity: MachineIdentity, log: (text: string) => void): Promise<void> {
  try {
    const { opClient, refreshVaultCache: refresh } = await import("kitshn/v3");
    const client = opClient(identity.server, async () => ({
      "cf-access-client-id": identity.clientId,
      "cf-access-client-secret": identity.clientSecret,
    }));
    const { dropped } = await refresh({
      client,
      identity: `token:${identity.clientId}`,
      env: process.env,
      warn: log,
    });
    if (dropped > 0) log(`dropped ${dropped} entries of the offline vault cache that kitshn no longer gives`);
  } catch (error) {
    log(`the offline vault cache was not refreshed: ${errorText(error)}`);
  }
}

/** Matches the Worker's 15-minute debounce for transient warnings (`stats.ts`). */
export const ISSUE_DEBOUNCE_MS = 15 * 60_000;
/** Startup grace before sending an empty `card-issue-sync` while local plugins reconnect after daemon restart. */
export const ISSUE_STARTUP_GRACE_MS = 30_000;
const TRANSIENT_ISSUE_KINDS: ReadonlySet<string> = new Set(["accounts.expiring", "accounts.error"]);

export interface CardIssueStoreOptions {
  readonly onCardIssue: (cardId: CardId, issues: readonly CardIssue[]) => void;
  readonly onSync?: (cards: Readonly<Record<CardId, readonly CardIssue[]>>) => void;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly startupGraceMs?: number;
}

/**
 * Tracks active plugin-reported card issues per plugin and card:
 * - Merges issues from multiple plugins on the same card without clobbering.
 * - Clamps each issue's `since` to the daemon's own first-seen timestamp so a plugin cannot skip debounce with `since: 0`.
 * - Re-sends a card's issues once a transient warning crosses the 15-minute debounce even if the plugin stays quiet.
 * - Clears a plugin's issues when its socket closes.
 * - Delays an empty `card-issue-sync` on cold startup so reconnecting plugins do not cause a wipe-and-push storm.
 */
export class CardIssueStore {
  readonly #onCardIssue: (cardId: CardId, issues: readonly CardIssue[]) => void;
  readonly #onSync: ((cards: Readonly<Record<CardId, readonly CardIssue[]>>) => void) | undefined;
  readonly #now: () => number;
  readonly #debounceMs: number;
  readonly #startupGraceMs: number;
  readonly #startedAt: number;
  readonly #byPlugin = new Map<string, Map<CardId, readonly CardIssue[]>>();
  readonly #firstSeen = new Map<string, number>();
  readonly #timers = new Map<CardId, ReturnType<typeof setTimeout>>();
  readonly #skewRetries = new Set<CardId>();
  #startupTimer: ReturnType<typeof setTimeout> | null = null;
  #startupSynced = false;
  #stopped = false;

  constructor(options: CardIssueStoreOptions) {
    this.#onCardIssue = options.onCardIssue;
    this.#onSync = options.onSync;
    this.#now = options.now ?? Date.now;
    this.#debounceMs = options.debounceMs ?? ISSUE_DEBOUNCE_MS;
    this.#startupGraceMs = options.startupGraceMs ?? ISSUE_STARTUP_GRACE_MS;
    this.#startedAt = this.#now();
    if (this.#onSync !== undefined && this.#startupGraceMs > 0) {
      // Always fire once after the grace window so stale persisted issues on cards whose plugins never re-reported
      // are reconciled even when another plugin reported earlier during grace (identical syncs cost 0 DO writes).
      this.#startupTimer = setTimeout(() => {
        this.#startupTimer = null;
        this.#startupSynced = true;
        if (!this.#stopped) this.#onSync?.(this.snapshot());
      }, this.#startupGraceMs);
      this.#startupTimer.unref?.();
    } else {
      this.#startupSynced = true;
    }
  }

  report(plugin: string, cardId: CardId, incoming: readonly CardIssue[]): readonly CardIssue[] {
    const now = this.#now();
    const prefix = `${plugin}\u0000${cardId}\u0000`;
    const activeKeys = new Set<string>();
    const clamped: CardIssue[] = incoming.map((issue) => {
      const key = `${prefix}${issue.kind}\u0000${issue.slotId ?? ""}`;
      activeKeys.add(key);
      const transient = issue.severity === "warning" && TRANSIENT_ISSUE_KINDS.has(issue.kind);
      if (transient) {
        // Clamp `since` to daemon first-seen `[seen, now]` only on transient warnings so a plugin cannot bypass the
        // 15-minute debounce with `since: 0`, without rewriting non-transient issue timestamps across daemon restarts.
        const seen = this.#firstSeen.get(key) ?? now;
        this.#firstSeen.set(key, seen);
        const since = Math.min(Math.max(issue.since, seen), now);
        return since === issue.since ? issue : { ...issue, since };
      }
      const since = Math.min(issue.since, now);
      return since === issue.since ? issue : { ...issue, since };
    });
    for (const key of this.#firstSeen.keys()) {
      if (key.startsWith(prefix) && !activeKeys.has(key)) this.#firstSeen.delete(key);
    }
    let cards = this.#byPlugin.get(plugin);
    if (cards === undefined) {
      cards = new Map();
      this.#byPlugin.set(plugin, cards);
    }
    if (clamped.length === 0) cards.delete(cardId);
    else cards.set(cardId, clamped);
    if (cards.size === 0) this.#byPlugin.delete(plugin);

    const merged = this.#mergedFor(cardId);
    this.#skewRetries.delete(cardId);
    this.#scheduleDebounce(cardId, merged, now);
    this.#onCardIssue(cardId, merged);
    return merged;
  }

  pluginClosed(plugin: string): void {
    const cards = this.#byPlugin.get(plugin);
    const prefix = `${plugin}\u0000`;
    for (const key of this.#firstSeen.keys()) {
      if (key.startsWith(prefix)) this.#firstSeen.delete(key);
    }
    if (cards === undefined) return;
    const affected = [...cards.keys()];
    this.#byPlugin.delete(plugin);
    const now = this.#now();
    for (const cardId of affected) {
      const merged = this.#mergedFor(cardId);
      this.#scheduleDebounce(cardId, merged, now);
      this.#onCardIssue(cardId, merged);
    }
  }

  /** Drops the reports about cards that left the machine. Without a lease nobody knows which did, so all stay. */
  pruneCards(grants: Pick<GrantTable, "all" | "validUntil">, placeId: CardId): void {
    if (grants.validUntil === 0) return;
    const liveCards = new Set([placeId, ...grants.all().map((table) => table.cardId)]);
    for (const [plugin, cards] of this.#byPlugin) {
      for (const cardId of cards.keys()) {
        if (liveCards.has(cardId)) continue;
        cards.delete(cardId);
        const prefix = `${plugin}\u0000${cardId}\u0000`;
        for (const key of this.#firstSeen.keys()) {
          if (key.startsWith(prefix)) this.#firstSeen.delete(key);
        }
        this.#clearTimer(cardId);
      }
      if (cards.size === 0) this.#byPlugin.delete(plugin);
    }
  }

  /** Merged issues for every card with at least one active issue. */
  snapshot(): Record<CardId, readonly CardIssue[]> {
    const ids = new Set<CardId>();
    for (const cards of this.#byPlugin.values()) {
      for (const cardId of cards.keys()) ids.add(cardId);
    }
    const out: Record<CardId, readonly CardIssue[]> = {} as Record<CardId, readonly CardIssue[]>;
    for (const cardId of ids) {
      const merged = this.#mergedFor(cardId);
      if (merged.length > 0) out[cardId] = merged;
    }
    return out;
  }

  /** Snapshot for `card-issue-sync` on reconnect, or null during startup grace before the grace window ends. */
  syncSnapshot(): Record<CardId, readonly CardIssue[]> | null {
    if (!this.#startupSynced && this.#now() - this.#startedAt < this.#startupGraceMs) return null;
    return this.snapshot();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#startupTimer !== null) {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = null;
    }
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #mergedFor(cardId: CardId): CardIssue[] {
    const out: CardIssue[] = [];
    const seen = new Set<string>();
    for (const cards of this.#byPlugin.values()) {
      const list = cards.get(cardId);
      if (list === undefined) continue;
      for (const issue of list) {
        const key = `${issue.kind}\u0000${issue.slotId ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(issue);
      }
    }
    return out;
  }

  #clearTimer(cardId: CardId): void {
    const existing = this.#timers.get(cardId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#timers.delete(cardId);
    }
  }

  #scheduleDebounce(cardId: CardId, merged: readonly CardIssue[], now: number): void {
    this.#clearTimer(cardId);
    if (this.#stopped) return;
    let soonest: number | null = null;
    for (const issue of merged) {
      if (issue.severity !== "warning" || !TRANSIENT_ISSUE_KINDS.has(issue.kind)) continue;
      const remaining = this.#debounceMs - (now - issue.since);
      if (remaining > 0 && (soonest === null || remaining < soonest)) soonest = remaining;
    }
    if (soonest === null) return;
    // Pad by up to 5s (proportionally smaller in tests) plus one follow-up retry 60s later so modest daemon/Worker
    // clock skew never leaves a transient warning stuck after the 15-minute threshold.
    const cushion = Math.min(5_000, Math.max(25, Math.ceil(this.#debounceMs * 0.1)));
    const timer = setTimeout(() => {
      this.#timers.delete(cardId);
      if (this.#stopped) return;
      const current = this.#mergedFor(cardId);
      if (current.length === 0) return;
      this.#onCardIssue(cardId, current);
      this.#scheduleDebounce(cardId, current, this.#now());
      if (!this.#timers.has(cardId) && this.#debounceMs >= 60_000 && !this.#skewRetries.has(cardId)) {
        this.#skewRetries.add(cardId);
        const followUp = setTimeout(() => {
          this.#timers.delete(cardId);
          if (this.#stopped) return;
          const still = this.#mergedFor(cardId);
          if (still.length > 0) this.#onCardIssue(cardId, still);
        }, 60_000);
        followUp.unref?.();
        this.#timers.set(cardId, followUp);
      }
    }, soonest + cushion);
    timer.unref?.();
    this.#timers.set(cardId, timer);
  }
}
