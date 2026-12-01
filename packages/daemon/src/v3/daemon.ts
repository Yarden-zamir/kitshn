// Daemon v3 wiring: the tables, the plugin host with the four built-in plugins, the link proxy, the plugin socket, the
// backup engine and the `/connect` loop. The v2 entry (`main.ts`) stays until the cutover (docs/v3/roadmap.md, WP5)
// switches the binary to `startDaemon`.
import type { CardId } from "@kitshn/core/client";
import { join } from "node:path";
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
import { servePlugins } from "./socket.ts";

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
}

/** Starts the daemon and returns its stop function. */
export async function startDaemon(options: DaemonOptions): Promise<() => void> {
  const { identity, data, log } = options;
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
  const linkSocket = process.platform === "win32" ? "\\\\.\\pipe\\kitshn-link" : join(data, "link.sock");
  const links = await serveLinks(linkSocket, {
    reach,
    token: () => identity,
    log,
    audit: (cardId, name, status) => current?.linkAudit(cardId, name, status),
  });
  const pluginSocket =
    process.platform === "win32" ? "\\\\.\\pipe\\kitshn-plugins" : join(data, "plugins.sock");
  const plugins = await servePlugins(pluginSocket, {
    host,
    grants,
    access,
    reach,
    states,
    worker: () => current,
    linkSocket,
    log,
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
    },
    stopping.signal,
    (connection) => {
      current = connection;
      // A new connection hears every status again.
      if (connection === null) lastStatus.clear();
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
