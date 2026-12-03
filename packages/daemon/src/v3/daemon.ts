// Daemon v3 wiring: the tables, the plugin host with the four built-in plugins, the link proxy, the plugin socket, the
// backup engine and the `/connect` loop. `main.ts` loads this file after the start gate. The v2 entry (`../entry.ts`)
// stays the release binary until the cutover (docs/v3/roadmap.md, WP5) switches the release to `--v3`.
import type { CardId } from "@kitshn/core/client";
import { fingerprintOf, parsePrivateKey, type MachinePrivateKey } from "@kitshn/edge/machine";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { publicAddresses } from "../doors.ts";
import { keyPlan } from "../keys.ts";
import { type BackupEnv, backup, finishRestores, restore, resumeQuiesced, startProxy } from "./backup.ts";
import {
  type Connection,
  type JobRunner,
  type MachineIdentity,
  PluginStates,
  connectLoop,
} from "./connect.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable, serveLinks } from "./link.ts";
import { PluginHost } from "./plugin.ts";
import { composePlugin } from "./plugins/compose.ts";
import { execPlugin } from "./plugins/exec.ts";
import { localhostPlugin } from "./plugins/localhost.ts";
import { type PublicAddresses, portsPlugin } from "./plugins/ports.ts";
import { type Runner, bunRunner } from "./run.ts";
import { DEFAULT_ALLOWED_PLUGINS, servePlugins } from "./socket.ts";
import { PLUGIN_NAME, V3_PROTOCOL } from "./protocol.ts";
import type { DaemonConfig } from "./main.ts";
import { UpdateWatch, nodeUpdateIo, selfUpdater } from "./update.ts";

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
  readonly update: (version: string) => Promise<{ ok: boolean; output: string }>;
  readonly log: (text: string) => void;
  readonly runner?: Runner;
  /** How often the daemon probes shared localhost ports. Local only: the Worker never polls. */
  readonly probeMs?: number;
  /** The plugin socket: `plugins.sock` in `data`, or the `kitshn-plugins` pipe on Windows (main.ts). */
  readonly pluginSocket: string;
  /** K-629: kitshn accepted a connection. */
  readonly onAccepted?: () => void;
  /** K-629: a connection that kitshn accepted closed. */
  readonly onDropped?: () => void;
  /** The external plugin names that may register on the plugin socket (`allowedPlugins`). */
  readonly allowedPlugins: ReadonlySet<string>;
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

/** Starts the daemon and returns its stop function. */
export async function startDaemon(options: DaemonOptions): Promise<() => void> {
  const { identity, data, log } = options;
  // The link socket, the plugin socket and the backups live here, for the daemon user only.
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const runner = options.runner ?? bunRunner;
  const grants = new GrantTable();
  const access = new AccessTable();
  const reach = new ReachTable();
  const states = new PluginStates();
  const localhost = localhostPlugin({ data });
  const host = new PluginHost([
    composePlugin({ data, runner }),
    localhost,
    portsPlugin({ data, runner, grants, publicAddresses: options.publicAddresses, log }),
    execPlugin({ runner }),
  ]);
  const env: BackupEnv = {
    runner,
    data,
    proxy: (repository, folder) => startProxy(identity, repository, folder),
  };
  // K-1816, K-1820: a daemon that stopped in the middle of a backup or a restore finishes it first.
  await resumeQuiesced(env, log);
  await finishRestores(env, log);

  let current: Connection | null = null;
  /** Whether kitshn accepted the current connection. */
  let accepted = false;
  const linkSocket = process.platform === "win32" ? "\\\\.\\pipe\\kitshn-link" : join(data, "link.sock");
  const links = await serveLinks(linkSocket, {
    reach,
    token: () => identity,
    log,
    audit: (cardId, name, status) => current?.linkAudit(cardId, name, status),
  });
  const plugins = await servePlugins(options.pluginSocket, {
    host,
    grants,
    access,
    reach,
    states,
    worker: () => current,
    linkSocket,
    identity,
    allowedPlugins: options.allowedPlugins,
    log,
    status: () => ({
      version: options.version,
      protocol: V3_PROTOCOL,
      connected: accepted,
      machineId: identity.machineId,
      server: identity.server,
      plugins: host.report(),
      grantsCount: grants.size,
    }),
  });

  const lastStatus = new Map<CardId, "online" | "offline">();
  const probe = setInterval(() => {
    void localhost.statuses().then((statuses) => {
      for (const { cardId, status } of statuses) {
        if (lastStatus.get(cardId) === status) continue;
        lastStatus.set(cardId, status);
        current?.cardStatus(cardId, status);
      }
    });
  }, options.probeMs ?? 15_000);

  const stopping = new AbortController();
  void connectLoop(
    {
      identity,
      version: options.version,
      os: `${process.platform} ${process.arch}`,
      host,
      grants,
      access,
      reach,
      states,
      jobs: jobRunner(host, env, options.update),
      log,
      onAccepted: () => {
        accepted = true;
        options.onAccepted?.();
      },
    },
    stopping.signal,
    (connection) => {
      current = connection;
      if (connection !== null) return;
      // A new connection hears every status again.
      lastStatus.clear();
      if (accepted) options.onDropped?.();
      accepted = false;
    },
  );
  return () => {
    stopping.abort();
    current?.close();
    clearInterval(probe);
    links.stop();
    plugins.stop();
  };
}

/** K-1702: the key in a file, or null when the file is missing. A broken file throws (K-006). */
function readKeyFile(file: string): MachinePrivateKey | null {
  if (!existsSync(file)) return null;
  const key = parsePrivateKey(JSON.parse(readFileSync(file, "utf8")));
  if (key === null)
    throw new Error(`${file} holds no Ed25519 key. Use Reset key on the map, then kitshn rekey <code>.`);
  return key;
}

/**
 * K-1703 to K-1706: the key that signs a challenge that names the key `expected`, picked as kitshn 2 picks it. A
 * pending key that kitshn took becomes `machine.key` first: `machine.key.rekey` from `kitshn join` or `kitshn rekey`,
 * or `machine.key.next` from a kitshn 2 rotation. A rotation that kitshn never took goes. A key from a code stays
 * until a challenge names it, so a code that kitshn refused never replaces a valid key.
 */
export async function signingKey(keyFile: string, expected: string): Promise<MachinePrivateKey | null> {
  const files = { next: `${keyFile}.next`, fromCode: `${keyFile}.rekey` } as const;
  const fingerprint = async (file: string) => {
    const key = readKeyFile(file);
    return key === null ? null : fingerprintOf(key.x);
  };
  const plan = keyPlan(expected, {
    current: await fingerprint(keyFile),
    next: await fingerprint(files.next),
    fromCode: await fingerprint(files.fromCode),
  });
  if (plan.promote !== null) {
    renameSync(files[plan.promote], keyFile);
    // The writer made the file 0600; a copy by hand may not have.
    if (process.platform !== "win32") chmodSync(keyFile, 0o600);
  }
  if (plan.dropNext) rmSync(files.next, { force: true });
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
  for (const file of [config.keyFile, `${config.keyFile}.next`, `${config.keyFile}.rekey`]) readKeyFile(file);
  return {
    server: config.server ?? text("server"),
    machineId: text("machineId"),
    signingKey: (expected) => signingKey(config.keyFile, expected),
    attestKey: () => readKeyFile(config.keyFile),
    clientId: text("clientId"),
    clientSecret: text("clientSecret"),
  };
}

/** Starts the daemon of a `kitshn run` with its self-update, and returns its stop function. */
export async function startMachine(
  config: DaemonConfig,
  version: string,
  log: (text: string) => void,
): Promise<() => void> {
  const identity = readIdentity(config);
  const machine: unknown = JSON.parse(readFileSync(config.machineFile, "utf8"));
  const allowed = allowedPlugins(
    process.env["KITSHN_ALLOWED_PLUGINS"],
    typeof machine === "object" && machine !== null ? Reflect.get(machine, "allowedPlugins") : undefined,
  );
  log(
    `machine ${identity.machineId} connects to ${identity.server}${existsSync(config.keyFile) ? "" : existsSync(`${config.keyFile}.rekey`) ? " with a key from a code that becomes machine.key when kitshn names it" : " with no key, so it gets status only (K-1708)"}`,
  );
  const io = nodeUpdateIo(config.data, config.os, log);
  const watch = new UpdateWatch(io.watch, version);
  watch.start();
  const stop = await startDaemon({
    identity,
    version,
    data: config.data,
    // Known limit: the address that the internet sees (K-2003) is not refreshed, so a declared address always counts.
    // Revisit when the ports plugin opens doors on a machine behind NAT.
    publicAddresses: async () => publicAddresses(),
    update: selfUpdater(
      io.update,
      { binary: process.execPath, version, os: config.os, arch: process.arch },
      () => watch.pending,
    ),
    log,
    pluginSocket: config.pluginSocket,
    allowedPlugins: allowed,
    onAccepted: () => watch.accepted(),
    onDropped: () => watch.dropped(),
  });
  return () => {
    watch.stop();
    stop();
  };
}
