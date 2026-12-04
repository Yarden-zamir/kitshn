// The `compose` machine plugin: Docker Compose apps (`compose-app` cards). By default the app listens on a Unix socket
// at `$KITSHN_DEFAULT_SOCKET` (`$KITSHN_SOCKET_DIR/default.sock`), so no host port is taken (K-607); a recipe may name
// a free loopback port instead.
import type { CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { BackupHook, BackupPath } from "../backup.ts";
import type { JobOutcome, MachineIdentity } from "../connect.ts";
import type { AccessTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { ComposeDeployCommand, Exposure, Service } from "../protocol.ts";
import { type Runner, errorText, must } from "../run.ts";
import { parseSiteFile } from "../../sites.ts";
import { Command, Hostname, Port, Text, cardOf, decode, readJson, writeJson } from "./common.ts";

/** The socket file that a Compose app serves in `$KITSHN_SOCKET_DIR` (`$KITSHN_DEFAULT_SOCKET`). */
export const APP_SOCKET = "default.sock";
const MAX_COMPOSE_BYTES = 1024 * 1024;
/** Maximum output tail returned in a jobResult summary. */
const MAX_OUTPUT_CHARS = 64 * 1024;

const DeployInput = Schema.Struct({
  compose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COMPOSE_BYTES)),
  /** Values for `${VAR}` in the Compose file. They go to `docker compose` in its environment, never to disk. */
  env: Schema.Record(Schema.String, Schema.String),
  hostname: Hostname,
  /** Optional full hostname list (first is primary); overrides `[hostname]` when set. */
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5))),
  /** null: the app serves `$KITSHN_DEFAULT_SOCKET`. A port: the app listens on this loopback port. */
  port: Schema.NullOr(Port),
  /** Capability 7: a zero-downtime dump, such as `sqlite3 /data/app.db ".backup /data/dump.db"`. */
  dump: Schema.NullOr(Schema.Struct({ service: Text, command: Command })),
});
const LogsInput = Schema.Struct({ tail: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })) });
const RemoveInput = Schema.Struct({ volumes: Schema.Boolean });

interface AppRecord {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly hostnames?: readonly string[];
  readonly service: Service;
  readonly dump: { readonly service: string; readonly command: readonly string[] } | null;
}

/** A Compose project name: Docker takes only lowercase, so a card id with uppercase is refused, never folded. */
export function projectOf(cardId: CardId): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cardId))
    throw new Error(
      `the card id ${cardId} is not a valid Compose project name (lowercase letters, digits, - and _)`,
    );
  return cardId;
}

/** K-607: short and fixed in length, so the socket path fits the 104-byte limit of macOS. */
export const composeSocketFolder = (data: string, cardId: CardId) =>
  join(data, "s", createHash("sha256").update(cardId).digest("hex").slice(0, 16));

/** Creates app runtime folders with container-writable socket permissions (needed for rootless Docker). */
function prepareAppFolders(data: string, cardId: CardId) {
  const folder = join(data, "apps", cardId);
  const dataDir = join(folder, "data");
  const logDir = join(folder, "logs");
  const paramsFile = join(folder, "params.env");
  const socketsRoot = join(data, "s");
  const sockets = composeSocketFolder(data, cardId);
  mkdirSync(folder, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(sockets, { recursive: true });
  if (!existsSync(paramsFile)) writeFileSync(paramsFile, "", { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(socketsRoot, 0o775);
    chmodSync(sockets, 0o777);
  }
  return { folder, dataDir, logDir, paramsFile, sockets };
}

function recordHostnames(app: AppRecord): readonly string[] {
  return app.hostnames !== undefined && app.hostnames.length > 0 ? app.hostnames : [app.hostname];
}

/** Removes any legacy `sites.json` entry whose socket lived under this card's folders, so `legacy-sites` drops it. */
function pruneLegacySite(data: string, cardId: CardId) {
  const file = join(data, "sites.json");
  if (!existsSync(file)) return;
  try {
    const parsed = parseSiteFile(JSON.parse(readFileSync(file, "utf8")));
    if (parsed === null) return;
    const shortPrefix = `unix:${composeSocketFolder(data, cardId)}${sep}`;
    const oldPrefix = `unix:${join(data, "apps", cardId)}${sep}`;
    const kept = parsed.filter(
      (site) => !site.target.startsWith(shortPrefix) && !site.target.startsWith(oldPrefix),
    );
    if (kept.length !== parsed.length) writeJson(file, kept);
  } catch {
    // Keep going if sites.json is unreadable; compose.remove still tore down the containers.
  }
}

export interface ComposeBundleDeps {
  readonly data: string;
  readonly runner: Runner;
  readonly identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">;
  readonly access?: AccessTable;
  readonly fetcher?: typeof fetch;
  readonly onDeployed?: () => void;
}

/**
 * Runs a `compose-deploy` job from a source archive stored in R2: downloads the tarball with the machine's Access
 * service token, extracts into a fresh staging folder under `apps/<cardId>`, runs `docker compose up -d --build`,
 * streams output to `onProgress`, writes `kitshn.json` with all hostnames, and cleans up old source folders.
 */
export async function deployComposeBundle(
  deps: ComposeBundleDeps,
  command: ComposeDeployCommand,
  onProgress?: (chunk: string) => void,
): Promise<JobOutcome> {
  const { cardId } = command;
  projectOf(cardId);
  const { folder, dataDir, logDir, paramsFile, sockets } = prepareAppFolders(deps.data, cardId);
  const stage = mkdtempSync(join(folder, "src-"));
  const archiveFile = join(stage, ".kitshn-bundle.tar.gz");
  let output = "";
  const emit = (text: string) => {
    output = (output + text).slice(-MAX_OUTPUT_CHARS);
    onProgress?.(text);
  };
  try {
    const url = new URL(`/connect/bundle/${encodeURIComponent(command.bundleId)}`, deps.identity.server);
    emit(`kitshn: downloading source bundle for ${cardId}...\n`);
    const response = await (deps.fetcher ?? fetch)(url, {
      headers: {
        "CF-Access-Client-Id": deps.identity.clientId,
        "CF-Access-Client-Secret": deps.identity.clientSecret,
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`bundle download failed (HTTP ${response.status}): ${detail.slice(0, 300)}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    writeFileSync(archiveFile, bytes);
    const extractArgs: [string, ...string[]] =
      process.platform === "linux"
        ? ["tar", "--no-same-owner", "-xzf", archiveFile, "-C", stage]
        : ["tar", "-xzf", archiveFile, "-C", stage];
    await must(deps.runner, "tar extract", extractArgs);
    rmSync(archiveFile, { force: true });

    const candidate = resolve(stage, command.file);
    if (!existsSync(candidate)) throw new Error(`compose file ${command.file} does not exist in bundle.`);
    const realStage = realpathSync(stage);
    const realCompose = realpathSync(candidate);
    if (realCompose !== realStage && !realCompose.startsWith(realStage + sep))
      throw new Error(`compose file ${command.file} points outside the source bundle.`);

    const defaultSocket = join(sockets, APP_SOCKET);
    const service: Service =
      command.port === null ? { kind: "unix", path: defaultSocket } : { kind: "port", port: command.port };
    const teamDomain = deps.access?.teamDomain ?? null;
    const audiences = deps.access?.audiences(cardId) ?? [];
    const accessEnv: Record<string, string> =
      teamDomain !== null && teamDomain !== "" && audiences.length > 0
        ? {
            KITSHN_ACCESS_TEAM_DOMAIN: teamDomain,
            KITSHN_ACCESS_AUDIENCES: audiences.map((each) => each.aud).join(","),
          }
        : {};
    const runtimeEnv: Record<string, string> = {
      ...accessEnv,
      ...command.env,
      KITSHN_RECIPE: command.recipeKey,
      KITSHN_ENVIRONMENT: command.environment,
      KITSHN_DEPLOYMENT: cardId,
      KITSHN_SOCKET_DIR: sockets,
      KITSHN_DEFAULT_SOCKET: defaultSocket,
      KITSHN_DATA_DIR: dataDir,
      KITSHN_LOG_DIR: logDir,
      KITSHN_PARAMS_FILE: paramsFile,
    };

    emit(`kitshn: building and starting ${cardId} (${command.file})...\n`);
    const decoder = new TextDecoder();
    const code = await deps.runner.stream(
      [
        "docker",
        "compose",
        "-p",
        projectOf(cardId),
        "-f",
        realCompose,
        "up",
        "-d",
        "--build",
        "--remove-orphans",
      ],
      (chunk) => emit(decoder.decode(chunk, { stream: true })),
      new AbortController().signal,
      { cwd: stage, env: runtimeEnv },
    );
    const tail = decoder.decode();
    if (tail) emit(tail);
    if (code !== 0) {
      rmSync(stage, { recursive: true, force: true });
      return { ok: false, output: `${output}\ndocker compose up failed (exit code ${String(code)}).` };
    }

    const hostnames = [...command.hostnames];
    writeJson(join(folder, "kitshn.json"), {
      cardId,
      hostname: hostnames[0]!,
      hostnames,
      service,
      dump: command.dump,
    } satisfies AppRecord);
    deps.onDeployed?.();

    // Clean up previous `src-*` staging folders now that the new containers are running.
    for (const entry of readdirSync(folder)) {
      if (entry.startsWith("src-") && join(folder, entry) !== stage)
        rmSync(join(folder, entry), { recursive: true, force: true });
    }
    return { ok: true, output };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    return { ok: false, output: `${output}\n${errorText(error)}`.trim() };
  }
}

export interface ComposeOptions {
  readonly data: string;
  readonly runner: Runner;
}

export function composePlugin({ data, runner }: ComposeOptions): MachinePlugin {
  const appsFolder = join(data, "apps");
  const appFolder = (cardId: CardId) => join(appsFolder, cardId);
  const recordFile = (cardId: CardId) => join(appFolder(cardId), "kitshn.json");
  const socketFolder = (cardId: CardId) => composeSocketFolder(data, cardId);
  const record = (cardId: CardId) => readJson<AppRecord | null>(recordFile(cardId), null);
  const records = (): AppRecord[] =>
    existsSync(appsFolder)
      ? readdirSync(appsFolder)
          .map((cardId) => record(cardId as CardId))
          .filter((app) => app !== null)
      : [];
  const compose = (cardId: CardId, ...args: string[]) =>
    ["docker", "compose", "-p", projectOf(cardId), ...args] as const;

  return {
    name: "compose",
    version: "3.0.0",
    exposures: (): Exposure[] =>
      records().flatMap((app) =>
        recordHostnames(app).map((hostname) => ({
          kind: "tunnel" as const,
          cardId: app.cardId,
          hostname,
          service: app.service,
        })),
      ),
    ops: {
      "compose.deploy": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "compose.deploy");
          const input = decode(DeployInput, context.input);
          projectOf(cardId);
          const { folder, dataDir, logDir, paramsFile, sockets } = prepareAppFolders(data, cardId);
          writeFileSync(join(folder, "compose.yaml"), input.compose);
          const defaultSocket = join(sockets, APP_SOCKET);
          const service: Service =
            input.port === null ? { kind: "unix", path: defaultSocket } : { kind: "port", port: input.port };
          await must(
            runner,
            "docker compose up",
            [...compose(cardId, "-f", "compose.yaml", "up", "-d", "--remove-orphans")],
            {
              cwd: folder,
              env: {
                ...input.env,
                KITSHN_DEPLOYMENT: cardId,
                KITSHN_SOCKET_DIR: sockets,
                KITSHN_DEFAULT_SOCKET: defaultSocket,
                KITSHN_DATA_DIR: dataDir,
                KITSHN_LOG_DIR: logDir,
                KITSHN_PARAMS_FILE: paramsFile,
              },
            },
          );
          const hostnames = input.hostnames ?? [input.hostname];
          // The record goes last, so a failed `up` leaves no exposure to an app that never came up.
          writeJson(recordFile(cardId), {
            cardId,
            hostname: hostnames[0]!,
            hostnames,
            service,
            dump: input.dump,
          } satisfies AppRecord);
          return { service };
        },
      },
      "compose.logs": {
        mode: "call",
        level: "use",
        async run(context) {
          const cardId = cardOf(context, "compose.logs");
          const { tail } = decode(LogsInput, context.input);
          return {
            text: await must(runner, "docker compose logs", [
              ...compose(cardId, "logs", "--no-color", "--tail", String(tail)),
            ]),
          };
        },
      },
      "compose.logs_live": {
        mode: "stream",
        level: "use",
        async run(context, sink) {
          const cardId = cardOf(context, "compose.logs_live");
          await runner.stream(
            [...compose(cardId, "logs", "--no-color", "--follow", "--tail", "100")],
            sink.write,
            sink.signal,
          );
        },
      },
      "compose.remove": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "compose.remove");
          const { volumes } = decode(RemoveInput, context.input);
          await must(runner, "docker compose down", [
            ...compose(cardId, "down", "--remove-orphans", ...(volumes ? ["--volumes"] : [])),
          ]);
          rmSync(socketFolder(cardId), { recursive: true, force: true });
          pruneLegacySite(data, cardId);
          // The data folder stays unless the volumes go too.
          if (volumes) rmSync(appFolder(cardId), { recursive: true, force: true });
          else {
            rmSync(recordFile(cardId), { force: true });
            rmSync(join(appFolder(cardId), "compose.yaml"), { force: true });
          }
          return null;
        },
      },
    },
    /** K-1811: the named volumes of the project and its data folder; K-1816: pause only a running app. */
    async backup(cardId): Promise<BackupHook | null> {
      const app = record(cardId);
      if (app === null) return null;
      const listed = await must(runner, "docker volume ls", [
        "docker",
        "volume",
        "ls",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${projectOf(cardId)}`,
      ]);
      const paths: BackupPath[] = listed
        .split("\n")
        .map((name) => name.trim())
        .filter(Boolean)
        .map((volume) => ({ name: `volume-${volume}`, volume }));
      const dataFolder = join(appFolder(cardId), "data");
      if (existsSync(dataFolder)) paths.push({ name: "data", folder: dataFolder });
      const running =
        (
          await must(runner, "docker compose ps", [...compose(cardId, "ps", "-q", "--status", "running")])
        ).trim() !== "";
      return {
        paths,
        stop: [...compose(cardId, "stop")],
        start: [...compose(cardId, "start")],
        ...(app.dump
          ? { dump: [...compose(cardId, "exec", "-T", app.dump.service, ...app.dump.command)] }
          : {}),
        // An app with no running container writes nothing, so it needs no pause.
        ...(running
          ? { quiesce: [...compose(cardId, "pause")], resume: [...compose(cardId, "unpause")] }
          : {}),
      };
    },
  };
}
