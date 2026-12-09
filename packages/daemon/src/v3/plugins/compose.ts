// The `compose` machine plugin: Docker Compose apps (`compose-app` cards). By default the app listens on a Unix socket
// at `$KITSHN_DEFAULT_SOCKET` (`$KITSHN_SOCKET_DIR/default.sock`), so no host port is taken (K-607); a recipe may name
// a free loopback port instead. Releases, blue/green slots and rollbacks are in compose-release.ts (#384).
import { COMMIT_SHA, DEPLOY_STRATEGIES, type CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import type { BackupHook, BackupPath } from "../backup.ts";
import type { JobOutcome, MachineIdentity } from "../connect.ts";
import type { AccessTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { PreviewLimitsView } from "@kitshn/core/client";
import {
  type ComposeDeployCommand,
  type Exposure,
  Healthcheck,
  previewDeployFields,
  type Service,
} from "../protocol.ts";
import {
  preparePreviewGroup,
  previewCap,
  previewLimitsView,
  releasePreviewGroup,
  withPreviewLimits,
  type CgroupDeps,
  type PreviewLimits,
  type PreviewPlan,
} from "../preview-limits.ts";
import { type Runner, errorText, must } from "../run.ts";
import { withAppEnv } from "../../appEnv.ts";
import { Command, Hostname, Port, Text, cardOf, decode } from "./common.ts";
import {
  APP_SOCKET,
  type AppRecord,
  type RolloutPlan,
  type Source,
  activeProjectOf,
  allProjects,
  appFolderOf,
  keepReleases,
  pinVolumes,
  previousRelease,
  projectOf,
  readRecord,
  recordFileOf,
  releaseFile,
  removeReleases,
  rollout,
  withCardLock,
} from "./compose-release.ts";

export { APP_SOCKET, activeProjectOf, projectOf };
const MAX_COMPOSE_BYTES = 1024 * 1024;
/** Maximum output tail returned in a jobResult summary. */
const MAX_OUTPUT_CHARS = 64 * 1024;

const Strategy = Schema.Literals(DEPLOY_STRATEGIES);
const Commit = Schema.String.check(Schema.isPattern(COMMIT_SHA));
const Env = Schema.Record(Schema.String, Schema.String);
const DeployInput = Schema.Struct({
  compose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COMPOSE_BYTES)),
  /**
   * The app's own values (store values and params). They go to `docker compose` in its environment, never to disk;
   * each service gets them (K-822), and `${VAR}` in the Compose file reads them too.
   */
  env: Env,
  /** `KITSHN_RECIPE` and `KITSHN_ENVIRONMENT`. Optional, so a CLI from before them still deploys. */
  recipeKey: Schema.optionalKey(Text),
  environment: Schema.optionalKey(Text),
  hostname: Hostname,
  /** Optional full hostname list (first is primary); overrides `[hostname]` when set. */
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5))),
  /** null: the app serves `$KITSHN_DEFAULT_SOCKET`. A port: the app listens on this loopback port. */
  port: Schema.NullOr(Port),
  /** Capability 7: a zero-downtime dump, such as `sqlite3 /data/app.db ".backup /data/dump.db"`. */
  dump: Schema.NullOr(Schema.Struct({ service: Text, command: Command })),
  /** #384. Missing: `recreate`, as from a CLI before it. */
  strategy: Schema.optionalKey(Strategy),
  healthcheck: Schema.optionalKey(Healthcheck),
  commit: Schema.optionalKey(Commit),
  /** K-906: only for a preview card (preview-limits.ts). */
  ...previewDeployFields,
});
const LogsInput = Schema.Struct({ tail: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })) });
const RemoveInput = Schema.Struct({ volumes: Schema.Boolean });
const RestartInput = Schema.Struct({
  service: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/))),
});
const RollbackInput = Schema.Struct({
  releaseTag: Schema.optionalKey(Text),
  /** The values that the release starts with: the Worker reads them from the stores, or the caller sends them. */
  env: Schema.optionalKey(Env),
});

/** The Compose apps of a data folder, from their records. Reads files only: no Docker. */
export function composeApps(data: string): AppRecord[] {
  const appsFolder = join(data, "apps");
  if (!existsSync(appsFolder)) return [];
  return readdirSync(appsFolder).flatMap((cardId) => {
    try {
      const app = readRecord(data, cardId as CardId);
      return app === null ? [] : [app];
    } catch {
      return [];
    }
  });
}

/** The cap of a preview app as `compose.stats` shows it, or null for an app with none. */
export function composePreviewLimits(data: string, cardId: CardId): PreviewLimitsView | null {
  const app = readRecord(data, cardId);
  return app?.preview === undefined ? null : previewLimitsView(app.preview);
}

/**
 * K-906: the plan of a preview deploy, or null for production and for a deploy with no cap. `count` takes the other
 * previews of the group that this machine runs, and this one.
 */
async function planPreview(
  cgroup: CgroupDeps,
  data: string,
  cardId: CardId,
  input: { readonly previewGroup?: CardId | undefined; readonly previewLimits?: PreviewLimits | undefined },
): Promise<PreviewPlan | null> {
  const cap = previewCap(cardId, input.previewGroup, input.previewLimits);
  if (cap === null) return null;
  const others = composeApps(data).filter(
    (app) => app.cardId !== cardId && app.preview?.group === cap.group,
  ).length;
  return preparePreviewGroup(cgroup, cap.group, cap.limits, others + 1);
}

/** K-607: short and fixed in length, so the socket path fits the 104-byte limit of macOS. */
export const composeSocketFolder = (data: string, cardId: CardId) =>
  join(data, "s", createHash("sha256").update(cardId).digest("hex").slice(0, 16));

/** Creates app runtime folders with container-writable socket permissions (needed for rootless Docker). */
function prepareAppFolders(data: string, cardId: CardId) {
  const folder = appFolderOf(data, cardId);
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

type AppFolders = ReturnType<typeof prepareAppFolders>;

/**
 * K-822: the variables of a Compose app: its Access values, its own `env`, then the kitshn values, which win over
 * `env`. The Access values come from the table that the Worker pushes, so each deploy reads the current ones. The
 * socket folder and the port are those of the slot that the app starts in (compose-release.ts).
 */
function appEnv(
  access: AccessTable | undefined,
  cardId: CardId,
  folders: AppFolders,
  recipe: { readonly recipeKey?: string | undefined; readonly environment?: string | undefined },
  env: Readonly<Record<string, string>>,
  slot: { readonly socketDir: string; readonly port: number | null },
): Record<string, string> {
  const teamDomain = access?.teamDomain ?? null;
  const audiences = access?.audiences(cardId) ?? [];
  return {
    ...(teamDomain !== null && teamDomain !== "" && audiences.length > 0
      ? {
          KITSHN_ACCESS_TEAM_DOMAIN: teamDomain,
          KITSHN_ACCESS_AUDIENCES: audiences.map((each) => each.aud).join(","),
        }
      : {}),
    ...env,
    ...(recipe.recipeKey === undefined ? {} : { KITSHN_RECIPE: recipe.recipeKey }),
    ...(recipe.environment === undefined ? {} : { KITSHN_ENVIRONMENT: recipe.environment }),
    KITSHN_DEPLOYMENT: cardId,
    KITSHN_SOCKET_DIR: slot.socketDir,
    KITSHN_DEFAULT_SOCKET: join(slot.socketDir, APP_SOCKET),
    ...(slot.port === null ? {} : { KITSHN_PORT: String(slot.port) }),
    KITSHN_DATA_DIR: folders.dataDir,
    KITSHN_LOG_DIR: folders.logDir,
    KITSHN_PARAMS_FILE: folders.paramsFile,
  };
}

/** `docker compose config --format json` of a file, as parsed JSON. `--no-interpolate` leaves `${VAR}` lines. */
async function readConfig(
  runner: Runner,
  project: string,
  file: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  interpolate: boolean,
): Promise<unknown> {
  const text = await must(
    runner,
    "docker compose config",
    [
      "docker",
      "compose",
      "-p",
      project,
      "-f",
      file,
      "config",
      ...(interpolate ? [] : ["--no-interpolate"]),
      "--format",
      "json",
    ],
    { cwd, env },
  );
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("docker compose config gave no JSON settings.");
  }
}

/**
 * K-822: the Compose settings for `up`, in which every service gets each variable of `env`, so the Compose file needs
 * no `${VAR}` line; a value that the app sets itself wins. Each one goes in with no value, and Compose fills it in
 * from its own environment at `up`. The result holds the values that `${VAR}` lines interpolated, so it goes to
 * `up` on stdin and never to disk or a log. Every slot shares the app's named volumes (`pinVolumes`).
 *
 * K-906: a preview cap goes on the settings of the slot only, never on a kept release, so a rollback starts with the
 * cap of the app record. Known limit: during a blue/green cutover both slots run under the cap (a cgroup mode) or each
 * with its own share (`compose-divided`) until the old slot goes.
 */
function sourceOf(
  runner: Runner,
  cardId: CardId,
  file: string,
  where: {
    readonly projectDir: string;
    readonly cwd: string;
    readonly build: boolean;
    readonly release: string | null;
  },
  preview: PreviewPlan | null,
): Source {
  return {
    ...where,
    async config(project, env) {
      const config = await readConfig(runner, project, file, where.cwd, env, true);
      const settings = pinVolumes(withAppEnv(config, { fromEnv: Object.keys(env) }), cardId, project);
      return JSON.stringify(preview === null ? settings : withPreviewLimits(settings, preview));
    },
    keep: (project) =>
      where.release !== null
        ? null
        : readConfig(runner, project, file, where.cwd, {}, false).then((raw) =>
            pinVolumes(raw, cardId, project),
          ),
  };
}

function recordHostnames(app: AppRecord): readonly string[] {
  return app.hostnames !== undefined && app.hostnames.length > 0 ? app.hostnames : [app.hostname];
}

/** The settings of a deploy, a bundle deploy or a rollback that a rollout needs. */
function planOf(
  access: AccessTable | undefined,
  cardId: CardId,
  folders: AppFolders,
  input: {
    readonly env: Readonly<Record<string, string>>;
    readonly recipeKey?: string | undefined;
    readonly environment?: string | undefined;
    readonly hostnames: readonly string[];
    readonly port: number | null;
    readonly dump: AppRecord["dump"];
    readonly strategy?: AppRecord["strategy"] | undefined;
    readonly healthcheck?: AppRecord["healthcheck"] | undefined;
    readonly commit?: string | null | undefined;
    readonly preview: PreviewPlan | null;
  },
): RolloutPlan {
  const defaultSocket = join(folders.sockets, APP_SOCKET);
  const service: Service =
    input.port === null ? { kind: "unix", path: defaultSocket } : { kind: "port", port: input.port };
  return {
    cardId,
    sockets: folders.sockets,
    env: (slot) => appEnv(access, cardId, folders, input, input.env, slot),
    strategy: input.strategy ?? "recreate",
    healthcheck: input.healthcheck,
    port: input.port,
    commit: input.commit ?? null,
    record: {
      cardId,
      hostname: input.hostnames[0]!,
      hostnames: [...input.hostnames],
      service,
      dump: input.dump,
      ...(input.recipeKey === undefined ? {} : { recipeKey: input.recipeKey }),
      ...(input.environment === undefined ? {} : { environment: input.environment }),
      ...(input.preview === null ? {} : { preview: input.preview }),
    },
  };
}

const KEEP = () => keepReleases(process.env["KITSHN_KEEP_RELEASES"]);

export interface ComposeBundleDeps {
  readonly data: string;
  readonly runner: Runner;
  readonly identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">;
  readonly access?: AccessTable;
  readonly fetcher?: typeof fetch;
  readonly onDeployed?: (cardId: CardId) => void;
  /** K-906: how a preview cap reaches cgroups; `runner` on this platform when missing. */
  readonly cgroup?: CgroupDeps;
}

/**
 * Validates every entry in a gzipped tar archive before extraction so crafted archives cannot escape the staging
 * directory via absolute paths, `..` traversal, unsafe symlinks, symlinked ancestors, hardlinks, or device nodes.
 */
export function validateTarGz(bytes: Uint8Array): void {
  const tar = gunzipSync(bytes);
  const decoder = new TextDecoder();
  const readStr = (start: number, len: number): string => {
    let end = start;
    while (end < start + len && tar[end] !== 0) end++;
    return decoder.decode(tar.subarray(start, end));
  };
  const readSize = (start: number): number => {
    const first = tar[start] ?? 0;
    if ((first & 0x80) !== 0) {
      let value = 0;
      for (let i = start + 1; i < start + 12; i++) value = value * 256 + (tar[i] ?? 0);
      return value;
    }
    const raw = readStr(start, 12).trim();
    return raw === "" ? 0 : Number.parseInt(raw, 8);
  };
  const symlinks = new Set<string>();
  let nextPath: string | null = null;
  let nextLink: string | null = null;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    let empty = true;
    for (let i = offset; i < offset + 512; i++) {
      if (tar[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;
    const size = readSize(offset + 124);
    if (!Number.isFinite(size) || size < 0) throw new Error("source bundle has an invalid tar entry size.");
    const typeByte = tar[offset + 156] ?? 0;
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("source bundle is truncated.");
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      nextPath = decoder.decode(tar.subarray(dataStart, dataEnd)).replace(/\0+$/, "");
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "K") {
      nextLink = decoder.decode(tar.subarray(dataStart, dataEnd)).replace(/\0+$/, "");
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") {
      if (typeFlag === "x") {
        const pax = decoder.decode(tar.subarray(dataStart, dataEnd));
        let pos = 0;
        while (pos < pax.length) {
          const sp = pax.indexOf(" ", pos);
          if (sp < 0) break;
          const recLen = Number.parseInt(pax.slice(pos, sp), 10);
          if (!Number.isFinite(recLen) || recLen <= 0) break;
          const rec = pax.slice(sp + 1, pos + recLen).replace(/\n$/, "");
          const eq = rec.indexOf("=");
          if (eq > 0) {
            const key = rec.slice(0, eq);
            const val = rec.slice(eq + 1);
            if (key === "path") nextPath = val;
            else if (key === "linkpath") nextLink = val;
          }
          pos += recLen;
        }
      }
      offset = nextOffset;
      continue;
    }

    if (typeFlag !== "0" && typeFlag !== "5" && typeFlag !== "2") {
      throw new Error(`source bundle contains disallowed tar entry type '${typeFlag}'.`);
    }

    const magic = readStr(offset + 257, 6);
    const rawName = readStr(offset, 100);
    const prefix = magic.startsWith("ustar") ? readStr(offset + 345, 155) : "";
    const entryPath = nextPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const linkTarget = nextLink ?? readStr(offset + 157, 100);
    nextPath = null;
    nextLink = null;

    if (entryPath.includes("\0") || entryPath.includes("\\") || entryPath.startsWith("/")) {
      throw new Error(`source bundle contains unsafe path '${entryPath}'.`);
    }
    const stripped = entryPath.replace(/\/+$/, "");
    if (stripped !== "" && stripped !== ".") {
      const segments = stripped.split("/");
      if (segments.some((seg) => seg === "..")) {
        throw new Error(`source bundle contains path traversal '${entryPath}'.`);
      }
      const normalized = posix.normalize(stripped);
      if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        throw new Error(`source bundle contains path traversal '${entryPath}'.`);
      }
      const parts = normalized.split("/");
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join("/");
        if (symlinks.has(ancestor)) {
          throw new Error(`source bundle entry '${entryPath}' traverses symlink '${ancestor}'.`);
        }
      }
      if (typeFlag === "2") {
        if (linkTarget === "" || linkTarget.includes("\0") || linkTarget.startsWith("/")) {
          throw new Error(`source bundle contains unsafe symlink '${entryPath}' -> '${linkTarget}'.`);
        }
        const resolved = posix.normalize(posix.join(posix.dirname(normalized), linkTarget));
        if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) {
          throw new Error(`source bundle symlink '${entryPath}' escapes archive root.`);
        }
        symlinks.add(normalized);
      }
    }
    offset = nextOffset;
  }
}

/**
 * Runs a `compose-deploy` job from a source archive stored in R2: downloads the tarball with the machine's Access
 * service token, extracts into a fresh staging folder under `apps/<cardId>`, rolls the release out (build, then
 * `up` in place or in the other slot), streams output to `onProgress`, and cleans up old source folders.
 */
export async function deployComposeBundle(
  deps: ComposeBundleDeps,
  command: ComposeDeployCommand,
  onProgress?: (chunk: string) => void,
): Promise<JobOutcome> {
  const { cardId } = command;
  let output = "";
  const emit = (text: string) => {
    output = (output + text).slice(-MAX_OUTPUT_CHARS);
    onProgress?.(text);
  };
  try {
    projectOf(cardId);
    return await withCardLock(deps.data, cardId, async () => {
      const folders = prepareAppFolders(deps.data, cardId);
      const { folder } = folders;
      const stage = mkdtempSync(join(folder, "src-"));
      const archiveFile = join(stage, ".kitshn-bundle.tar.gz");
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
        validateTarGz(bytes);
        writeFileSync(archiveFile, bytes);
        const extractArgs: [string, ...string[]] =
          process.platform === "linux"
            ? ["tar", "--no-same-owner", "--no-same-permissions", "-xzf", archiveFile, "-C", stage]
            : ["tar", "-xzf", archiveFile, "-C", stage];
        await must(deps.runner, "tar extract", extractArgs);
        rmSync(archiveFile, { force: true });

        const candidate = resolve(stage, command.file);
        if (!existsSync(candidate)) throw new Error(`compose file ${command.file} does not exist in bundle.`);
        const realStage = realpathSync(stage);
        const realCompose = realpathSync(candidate);
        if (realCompose !== realStage && !realCompose.startsWith(realStage + sep))
          throw new Error(`compose file ${command.file} points outside the source bundle.`);

        const preview = await planPreview(deps.cgroup ?? { runner: deps.runner }, deps.data, cardId, command);
        if (preview?.warning) emit(`kitshn: warning: ${preview.warning}\n`);
        emit(`kitshn: building and starting ${cardId} (${command.file})...\n`);
        const { onDeployed } = deps;
        const report = await rollout(
          {
            data: deps.data,
            runner: deps.runner,
            keep: KEEP(),
            emit,
            ...(onDeployed ? { onRecord: () => onDeployed(cardId) } : {}),
          },
          planOf(deps.access, cardId, folders, { ...command, hostnames: command.hostnames, preview }),
          sourceOf(
            deps.runner,
            cardId,
            realCompose,
            { projectDir: dirname(realCompose), cwd: stage, build: true, release: null },
            preview,
          ),
        );
        // Clean up previous `src-*` staging folders now that the new containers are running.
        for (const entry of readdirSync(folder)) {
          if (entry.startsWith("src-") && join(folder, entry) !== stage)
            rmSync(join(folder, entry), { recursive: true, force: true });
        }
        return { ok: true, output, deploy: report };
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        throw error;
      }
    });
  } catch (error) {
    return { ok: false, output: `${output}\n${errorText(error)}`.trim() };
  }
}

export interface ComposeOptions {
  readonly data: string;
  readonly runner: Runner;
  /** K-822: the Access values that each app gets. */
  readonly access?: AccessTable;
  /** K-906: how a preview cap reaches cgroups; `runner` on this platform when missing. */
  readonly cgroup?: CgroupDeps;
  /** A deploy or a rollback succeeded, so a health problem clears at once (metrics.ts). */
  readonly onDeployed?: (cardId: CardId) => void;
  /** An app went, so its samples go too (metrics.ts). */
  readonly onRemoved?: (cardId: CardId) => void;
  readonly log?: (text: string) => void;
}

export function composePlugin({
  data,
  runner,
  access,
  cgroup = { runner },
  onDeployed,
  onRemoved,
  log = () => {},
}: ComposeOptions): MachinePlugin {
  const appFolder = (cardId: CardId) => appFolderOf(data, cardId);
  const recordFile = (cardId: CardId) => recordFileOf(data, cardId);
  const socketFolder = (cardId: CardId) => composeSocketFolder(data, cardId);
  const record = (cardId: CardId) => readRecord(data, cardId);
  const records = (): AppRecord[] => composeApps(data);
  /** A command for the project that serves the app now. */
  const compose = (cardId: CardId, ...args: string[]) =>
    ["docker", "compose", "-p", activeProjectOf(data, cardId), ...args] as const;
  const rolloutDeps = (cardId: CardId, emit: (text: string) => void = () => {}) => ({
    data,
    runner,
    keep: KEEP(),
    emit,
    ...(onDeployed ? { onRecord: () => onDeployed(cardId) } : {}),
  });

  return {
    name: "compose",
    capability: { workload: ["compose"] },
    version: "3.1.0",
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
          return withCardLock(data, cardId, async () => {
            const folders = prepareAppFolders(data, cardId);
            const { folder } = folders;
            writeFileSync(join(folder, "compose.yaml"), input.compose);
            const hostnames = input.hostnames ?? [input.hostname];
            const preview = await planPreview(cgroup, data, cardId, input);
            const plan = planOf(access, cardId, folders, { ...input, hostnames, preview });
            let output = "";
            // The record goes last, so a failed `up` leaves no exposure to an app that never came up.
            const deploy = await rollout(
              rolloutDeps(cardId, (text) => (output = (output + text).slice(-MAX_OUTPUT_CHARS))),
              plan,
              sourceOf(
                runner,
                cardId,
                "compose.yaml",
                { projectDir: folder, cwd: folder, build: false, release: null },
                preview,
              ),
            ).catch((error: unknown) => {
              throw new Error(`${errorText(error)}${output.trim() === "" ? "" : `\n${output.trim()}`}`);
            });
            return {
              service: plan.record.service,
              deploy,
              ...(preview?.warning ? { warning: preview.warning } : {}),
            };
          });
        },
      },
      "compose.rollback": {
        mode: "call",
        level: "control",
        ask: { text: "roll {card} back[ to the release {releaseTag}]", secret: ["env"] },
        async run(context) {
          const cardId = cardOf(context, "compose.rollback");
          const input = decode(RollbackInput, context.input);
          return withCardLock(data, cardId, async () => {
            const app = record(cardId);
            if (app === null) throw new Error(`no Compose app ${cardId} runs on this machine.`);
            const tag = input.releaseTag ?? previousRelease(app);
            const file = releaseFile(data, cardId, tag);
            const folders = prepareAppFolders(data, cardId);
            let output = "";
            const deploy = await rollout(
              rolloutDeps(cardId, (text) => (output = (output + text).slice(-MAX_OUTPUT_CHARS))),
              planOf(access, cardId, folders, {
                env: input.env ?? {},
                recipeKey: app.recipeKey,
                environment: app.environment,
                hostnames: recordHostnames(app),
                port: app.port ?? (app.service.kind === "port" ? app.service.port : null),
                dump: app.dump,
                strategy: app.strategy,
                healthcheck: app.healthcheck,
                commit: null,
                // K-906: the release runs again under the cap of the last deploy of this preview.
                preview: app.preview ?? null,
              }),
              sourceOf(
                runner,
                cardId,
                file,
                { projectDir: dirname(file), cwd: dirname(file), build: false, release: tag },
                app.preview ?? null,
              ),
            ).catch((error: unknown) => {
              throw new Error(`${errorText(error)}${output.trim() === "" ? "" : `\n${output.trim()}`}`);
            });
            const { releaseTag, previousReleaseTag, commit, imageDigest, strategy, retainedReleases } =
              deploy;
            return {
              releaseTag,
              previousReleaseTag,
              commit,
              imageDigest,
              strategy,
              retainedReleases,
              deploy,
            };
          });
        },
      },
      "compose.restart": {
        mode: "call",
        level: "control",
        ask: { text: "restart {card}[ (only the service {service})]" },
        async run(context) {
          const cardId = cardOf(context, "compose.restart");
          const { service } = decode(RestartInput, context.input);
          return withCardLock(data, cardId, async () => {
            const app = record(cardId);
            if (app === null) throw new Error(`no Compose app ${cardId} runs on this machine.`);
            await must(runner, "docker compose restart", [
              ...compose(cardId, "restart", ...(service === undefined ? [] : ["--", service])),
            ]);
            return {
              restarted: true,
              activeSlot: app.activeSlot ?? null,
              releaseTag: app.activeRelease ?? null,
            };
          });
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
      /** A Session that follows the logs from the last 100 lines until the client closes it. */
      "compose.logs_live": {
        mode: "session",
        level: "use",
        async open(context, io) {
          const cardId = cardOf(context, "compose.logs_live");
          const code = await runner.stream(
            [...compose(cardId, "logs", "--no-color", "--follow", "--tail", "100")],
            (bytes, output) => io.write(bytes, output),
            io.signal,
          );
          return { code, signal: null };
        },
      },
      "compose.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "compose.remove");
          const { volumes } = decode(RemoveInput, context.input);
          projectOf(cardId);
          return withCardLock(data, cardId, async () => {
            const preview = record(cardId)?.preview;
            await removeReleases(runner, data, cardId, volumes);
            onRemoved?.(cardId);
            rmSync(socketFolder(cardId), { recursive: true, force: true });
            // The data folder stays unless the volumes go too.
            if (volumes) rmSync(appFolder(cardId), { recursive: true, force: true });
            else {
              rmSync(recordFile(cardId), { force: true });
              rmSync(join(appFolder(cardId), "compose.yaml"), { force: true });
              if (existsSync(appFolder(cardId))) {
                for (const entry of readdirSync(appFolder(cardId))) {
                  if (entry.startsWith("src-"))
                    rmSync(join(appFolder(cardId), entry), { recursive: true, force: true });
                }
              }
            }
            // The cgroup of a group goes with its last preview.
            if (
              preview !== undefined &&
              !records().some((app) => app.cardId !== cardId && app.preview?.group === preview.group)
            )
              await releasePreviewGroup(cgroup, preview, log);
            return null;
          });
        },
      },
    },
    /**
     * K-1811: the named volumes of the app and its data folder; K-1816: pause only a running app. A volume carries the
     * label of the project that made it, which can be any slot, so the list takes each project of the app.
     */
    async backup(cardId): Promise<BackupHook | null> {
      const app = record(cardId);
      if (app === null) return null;
      const names = new Set<string>();
      for (const project of allProjects(cardId)) {
        const listed = await must(runner, "docker volume ls", [
          "docker",
          "volume",
          "ls",
          "-q",
          "--filter",
          `label=com.docker.compose.project=${project}`,
        ]);
        for (const name of listed
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean))
          names.add(name);
      }
      const paths: BackupPath[] = [...names].map((volume) => ({ name: `volume-${volume}`, volume }));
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
