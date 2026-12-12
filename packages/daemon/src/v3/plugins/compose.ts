// The `compose` machine plugin: Docker Compose apps (`compose-app` cards). By default the app listens on a Unix socket
// at `$KITSHN_DEFAULT_SOCKET` (`$KITSHN_SOCKET_DIR/default.sock`), so no host port is taken (K-607); a recipe may name
// a free loopback port instead. Releases, blue/green slots and rollbacks are in compose-release.ts (#384).
import { COMMIT_SHA, DEPLOY_STRATEGIES, type CardId } from "@kitshn/core/client";
import { createSecretScrubber, expandSecretVariants, scrubSecrets, secretValuesOf } from "@kitshn/core";
import { Schema } from "effect";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import type { BackupHook, BackupPath } from "../backup.ts";
import type { AccessTable } from "../grants.ts";
import type { ExitStatus, MachinePlugin, SessionIo } from "../plugin.ts";
import type { PreviewLimitsView } from "@kitshn/core/client";
import {
  BundleHeader,
  ComposeBundleInput,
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
import {
  APP_SOCKET,
  type AppFolders,
  appEnv,
  appFolderOf,
  appSocketFolder,
  prepareAppFolders,
} from "../apphost.ts";
import { Command, Hostname, Port, Text, cardOf, decode } from "./common.ts";
import {
  type AppRecord,
  type RolloutPlan,
  type Source,
  activeProjectOf,
  allProjects,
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
/** The keys of `env` that are secrets, whose values the output and the error of a deploy mask (K-1834). Missing: none. */
const SecretKeys = Schema.optionalKey(Schema.Array(Schema.String));
const DeployInput = Schema.Struct({
  compose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COMPOSE_BYTES)),
  /**
   * The app's own values (store values and params). They go to `docker compose` in its environment, never to disk;
   * each service gets them (K-822), and `${VAR}` in the Compose file reads them too.
   */
  env: Env,
  secretKeys: SecretKeys,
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
  secretKeys: SecretKeys,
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

/** K-822: the names of the kitshn variables of an app env, which every service gets. */
export const kitshnNames = (env: Readonly<Record<string, string>>) =>
  Object.keys(env).filter((name) => name.startsWith("KITSHN_"));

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
 * K-822: the Compose settings for `up`. Every service gets the variables of kitshn (`KITSHN_*`: the Access values, the
 * socket, the folders), so an app needs no Compose change for them; a value that the app sets itself wins. The env of
 * the app (its secrets and values) fills `${VAR}` lines and a service that names a key (`environment: [KEY]`), and no
 * other container: a service that omits a secret never gets it. Each kitshn variable goes in with no value, and Compose
 * fills it in from its own environment at `up`. The result holds the values that `${VAR}` lines interpolated, so it
 * goes to `up` on stdin and never to disk or a log. Every slot shares the app's named volumes (`pinVolumes`).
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
      const settings = pinVolumes(withAppEnv(config, { fromEnv: kitshnNames(env) }), cardId, project);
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

/** The most bytes of a bundle as it comes over the Session (compressed). */
export const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
/** The most bytes of a bundle after gunzip, so a gzip bomb fails before it fills memory or the disk. */
export const MAX_BUNDLE_TAR_BYTES = 1024 * 1024 * 1024;

/**
 * Validates every entry in a gzipped tar archive before extraction so crafted archives cannot escape the staging
 * directory via absolute paths, `..` traversal, unsafe symlinks, symlinked ancestors, hardlinks, or device nodes. A
 * symlink target may climb only before its first name (`../../a`, never `a/../..`) and never through another symlink
 * of the archive, so no chain of links leaves the root. `symlinks: false` refuses every symlink.
 */
export function validateTarGz(
  bytes: Uint8Array,
  { symlinks: allowSymlinks = true, maxTarBytes = MAX_BUNDLE_TAR_BYTES } = {},
): void {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: maxTarBytes });
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE")
      throw new Error(`source bundle unpacks to more than ${maxTarBytes} bytes.`);
    throw error;
  }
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
          if (key === "size") {
            throw new Error("source bundle contains disallowed pax size header.");
          }
          if (typeFlag === "x") {
            if (key === "path") nextPath = val;
            else if (key === "linkpath") nextLink = val;
          }
        }
        pos += recLen;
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
        if (!allowSymlinks) throw new Error(`source bundle contains a symlink '${entryPath}'.`);
        if (linkTarget === "" || linkTarget.includes("\0") || linkTarget.startsWith("/")) {
          throw new Error(`source bundle contains unsafe symlink '${entryPath}' -> '${linkTarget}'.`);
        }
        const targetSegments = linkTarget.split("/").filter((seg) => seg !== "" && seg !== ".");
        const firstName = targetSegments.findIndex((seg) => seg !== "..");
        if (firstName >= 0 && targetSegments.slice(firstName).includes("..")) {
          throw new Error(`source bundle symlink '${entryPath}' -> '${linkTarget}' climbs after a name.`);
        }
        const resolved = posix.normalize(posix.join(posix.dirname(normalized), linkTarget));
        if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) {
          throw new Error(`source bundle symlink '${entryPath}' escapes archive root.`);
        }
        const through = resolved.split("/");
        for (let i = 1; i <= through.length; i++) {
          const passed = through.slice(0, i).join("/");
          if (symlinks.has(passed))
            throw new Error(`source bundle symlink '${entryPath}' passes through symlink '${passed}'.`);
        }
        symlinks.add(normalized);
      }
    }
    offset = nextOffset;
  }
}

/** The most bytes of the header line of the stdin of `compose.deploy_bundle` (`{ "env": {...} }`). */
const BUNDLE_HEADER_MAX_BYTES = 1024 * 1024;

/**
 * How long `receiveBundle` waits for the next chunk. A client that stops sending without closing its Session (a dead
 * network) would else hold the card lock of the deploy for good.
 */
export const BUNDLE_IDLE_MS = 60_000;

/**
 * Takes the stdin of `compose.deploy_bundle`: its first line is the JSON header (the env of the app), and the rest the
 * tar.gz bundle, which goes to `archiveFile` as it comes. Answers the env, its secret keys and the size of the bundle.
 * It fails, and deletes `archiveFile`, when no chunk comes for `idleMs`.
 */
export async function receiveBundle(
  stdin: AsyncIterable<Uint8Array>,
  archiveFile: string,
  { maxBytes = MAX_BUNDLE_BYTES, idleMs = BUNDLE_IDLE_MS }: { maxBytes?: number; idleMs?: number } = {},
): Promise<{
  readonly env: Readonly<Record<string, string>>;
  readonly secretKeys: readonly string[];
  readonly bytes: number;
}> {
  let head = new Uint8Array(0);
  let header: typeof BundleHeader.Type | null = null;
  let bytes = 0;
  let received = false;
  const file = openSync(archiveFile, "w", 0o600);
  const chunks = stdin[Symbol.asyncIterator]();
  const nextChunk = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<never>((_, failed) => {
      timer = setTimeout(
        () => failed(new Error(`the client sent no bundle bytes for ${Math.round(idleMs / 1000)} s.`)),
        idleMs,
      );
    });
    try {
      return await Promise.race([chunks.next(), idle]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const take = (chunk: Uint8Array) => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error(`the bundle is larger than ${maxBytes} bytes.`);
      writeSync(file, chunk);
    };
    for (let next = await nextChunk(); next.done !== true; next = await nextChunk()) {
      const chunk = next.value;
      if (header !== null) {
        take(chunk);
        continue;
      }
      const joined = new Uint8Array(head.byteLength + chunk.byteLength);
      joined.set(head);
      joined.set(chunk, head.byteLength);
      const newline = joined.indexOf(10);
      if (newline < 0) {
        if (joined.byteLength > BUNDLE_HEADER_MAX_BYTES) throw new Error("the bundle header is too long.");
        head = joined;
        continue;
      }
      header = decode(BundleHeader, JSON.parse(new TextDecoder().decode(joined.subarray(0, newline))));
      take(joined.subarray(newline + 1));
    }
    if (header === null) throw new Error("the Session ended before the bundle header.");
    if (bytes === 0) throw new Error("the Session sent no bundle.");
    received = true;
    return { env: header.env, secretKeys: header.secretKeys ?? [], bytes };
  } finally {
    // Closed before the delete, which Windows refuses for an open file.
    closeSync(file);
    if (!received) rmSync(archiveFile, { force: true });
  }
}

/**
 * `compose.deploy_bundle`: a Compose deploy from a source bundle that the client streams over the Session (no copy
 * rests in kitshn). Extracts it into a fresh staging folder under `apps/<cardId>`, rolls the release out (build, then
 * `up` in place or in the other slot), streams the output to the client, and cleans up old source folders. The release
 * goes back with the end of the Job (`ExitStatus.deploy`).
 */
export async function deployComposeSession(
  deps: {
    readonly data: string;
    readonly runner: Runner;
    readonly access?: AccessTable;
    readonly cgroup?: CgroupDeps;
    readonly onDeployed?: (cardId: CardId) => void;
  },
  cardId: CardId,
  input: ComposeBundleInput,
  io: SessionIo,
): Promise<ExitStatus> {
  const encoder = new TextEncoder();
  let output: Promise<void> = Promise.resolve();
  const write = (text: string) => {
    if (text !== "") output = output.then(() => io.write(encoder.encode(text), "stdout"));
  };
  // The secrets of the app env show as `[secret]` from the moment the header brings them.
  let scrubber = createSecretScrubber([]);
  const emit = (text: string) => write(scrubber.push(text));
  const end = async () => {
    write(scrubber.flush());
    await output;
  };
  try {
    projectOf(cardId);
    const deploy = await withCardLock(deps.data, cardId, async () => {
      const folders = prepareAppFolders(deps.data, cardId);
      const { folder } = folders;
      const stage = mkdtempSync(join(folder, "src-"));
      const archiveFile = join(stage, ".kitshn-bundle.tar.gz");
      try {
        const { env, secretKeys, bytes } = await receiveBundle(io.stdin, archiveFile);
        scrubber = createSecretScrubber(secretValuesOf(env, secretKeys));
        emit(`kitshn: received the source bundle of ${cardId} (${Math.round(bytes / 1024)} KB).\n`);
        // Known limit: the check reads the whole archive (at most MAX_BUNDLE_BYTES) and its tar (at most
        // MAX_BUNDLE_TAR_BYTES) into memory. Revisit if bundles grow past a few hundred MB.
        validateTarGz(readFileSync(archiveFile));
        const extractArgs: [string, ...string[]] =
          process.platform === "linux"
            ? ["tar", "--no-same-owner", "--no-same-permissions", "-xzf", archiveFile, "-C", stage]
            : ["tar", "-xzf", archiveFile, "-C", stage];
        await must(deps.runner, "tar extract", extractArgs);
        rmSync(archiveFile, { force: true });

        const candidate = resolve(stage, input.file);
        if (!existsSync(candidate)) throw new Error(`compose file ${input.file} does not exist in bundle.`);
        const realStage = realpathSync(stage);
        const realCompose = realpathSync(candidate);
        if (realCompose !== realStage && !realCompose.startsWith(realStage + sep))
          throw new Error(`compose file ${input.file} points outside the source bundle.`);

        const command = { ...input, env };
        const preview = await planPreview(deps.cgroup ?? { runner: deps.runner }, deps.data, cardId, command);
        if (preview?.warning) emit(`kitshn: warning: ${preview.warning}\n`);
        emit(`kitshn: building and starting ${cardId} (${input.file})...\n`);
        const { onDeployed } = deps;
        const report = await rollout(
          {
            data: deps.data,
            runner: deps.runner,
            keep: KEEP(),
            emit,
            ...(onDeployed ? { onRecord: () => onDeployed(cardId) } : {}),
          },
          planOf(deps.access, cardId, folders, { ...command, hostnames: input.hostnames, preview }),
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
        return report;
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        throw error;
      }
    });
    emit(`kitshn: ${cardId} runs release ${deploy.releaseTag}.\n`);
    await end();
    return { code: 0, signal: null, deploy };
  } catch (error) {
    emit(`${errorText(error)}\n`);
    await end();
    return { code: 1, signal: null };
  }
}

/** The error of a failed rollout with the tail of its output, with the secrets of the app env masked. */
const failedRollout = (
  error: unknown,
  output: string,
  input: { readonly env?: Readonly<Record<string, string>>; readonly secretKeys?: readonly string[] },
) =>
  new Error(
    scrubSecrets(
      `${errorText(error)}${output.trim() === "" ? "" : `\n${output.trim()}`}`,
      expandSecretVariants(secretValuesOf(input.env ?? {}, input.secretKeys ?? [])),
    ),
  );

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
  const socketFolder = (cardId: CardId) => appSocketFolder(data, cardId);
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
    services: () => records().map((app) => ({ cardId: app.cardId, service: app.service })),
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
              throw failedRollout(error, output, input);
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
              throw failedRollout(error, output, input);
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
      "compose.deploy_bundle": {
        mode: "session",
        level: "control",
        async open(context, io) {
          const cardId = cardOf(context, "compose.deploy_bundle");
          return deployComposeSession(
            {
              data,
              runner,
              ...(access === undefined ? {} : { access }),
              cgroup,
              ...(onDeployed ? { onDeployed } : {}),
            },
            cardId,
            decode(ComposeBundleInput, context.input),
            io,
          );
        },
      },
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
