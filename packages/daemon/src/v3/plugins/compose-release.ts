// Safe Compose deploys (#384, K-829): releases, blue/green slots, the health check gate, the cutover and boot recovery.
//
// A deploy runs in a Compose project: `<cardId>` for an app that never switched slots, else `<cardId>-b` or
// `<cardId>-g`. `recreate` updates the active project in place; `blue-green` starts the other slot, checks it, and
// switches traffic with no Cloudflare call:
// - a Unix socket app: `<sockets>/default.sock` (the tunnel target) becomes a symlink to `<slot>/default.sock`, moved
//   into place with one rename;
// - a loopback port app: the daemon listens on the recipe port and forwards to the port of the active slot.
// Each deploy that succeeds keeps a release: its images tagged `kitshn-rel/<cardId>:<release>-<service>` and its Compose
// settings with `${VAR}` lines left as they are, so no value lands on disk. A rollback starts a kept release again.
import {
  APP_SOCKET,
  MESH_CONTAINER_DIR,
  MESH_CONTAINER_SOCKET,
  appFolderOf,
  prepareMeshFolder,
} from "../apphost.ts";
import {
  DEPLOY_SLOTS,
  HEALTHCHECK_LIMITS,
  KEEP_RELEASES,
  type CardId,
  type DeploySlot,
  type DeployStrategy,
} from "@kitshn/core/client";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { PreviewPlan } from "../preview-limits.ts";
import type { DeployReport, Healthcheck, Service } from "../protocol.ts";
import { type Runner, errorText, must } from "../run.ts";
import { readJson, writeJson } from "./common.ts";

/** The socket file that a Compose app serves in `$KITSHN_SOCKET_DIR` (`$KITSHN_DEFAULT_SOCKET`). */
/** The image repository of the kept releases of a card. */
export const releaseRepo = (cardId: CardId) => `kitshn-rel/${cardId}`;

/** What `apps/<cardId>/kitshn.json` holds. The fields after `dump` came with #384, so an old record has none. */
export interface AppRecord {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly hostnames?: readonly string[];
  readonly service: Service;
  readonly dump: { readonly service: string; readonly command: readonly string[] } | null;
  /** The recipe port; null or missing: the app serves `$KITSHN_DEFAULT_SOCKET`. */
  readonly port?: number | null;
  readonly strategy?: DeployStrategy;
  readonly healthcheck?: Healthcheck;
  readonly recipeKey?: string;
  readonly environment?: string;
  /** Null or missing: the project `<cardId>`, from before slots. */
  readonly activeSlot?: DeploySlot | null;
  readonly activeRelease?: string | null;
  /** A blue/green port app: the loopback port that the active slot listens on (`$KITSHN_PORT`). */
  readonly activePort?: number | null;
  readonly commit?: string | null;
  /** The kept releases, newest first. */
  readonly releases?: readonly string[];
  /** K-906: the shared cap that the last deploy of this preview applied. */
  readonly preview?: PreviewPlan;
}

/** `apps/<cardId>/pending.json`: a blue/green slot that started and did not take over yet. */
interface Pending {
  readonly slot: DeploySlot;
  readonly fromSlot: DeploySlot | null;
  readonly release: string;
  readonly port: number | null;
}

/** `releases/<tag>/meta.json`. */
interface ReleaseMeta {
  readonly releaseTag: string;
  readonly commit: string | null;
  readonly imageDigest: string | null;
  readonly strategy: DeployStrategy;
  readonly services: readonly string[];
  readonly createdAt: number;
}

export const recordFileOf = (data: string, cardId: CardId) => join(appFolderOf(data, cardId), "kitshn.json");
const pendingFileOf = (data: string, cardId: CardId) => join(appFolderOf(data, cardId), "pending.json");
const releasesFolderOf = (data: string, cardId: CardId) => join(appFolderOf(data, cardId), "releases");
export const readRecord = (data: string, cardId: CardId) =>
  readJson<AppRecord | null>(recordFileOf(data, cardId), null);

/**
 * The settings of `up` (JSON) with the folder of the card's own mesh socket bound read-only into every service at
 * `/run/kitshn`, so `$KITSHN_MESH_SOCKET` (`/run/kitshn/mesh.sock`) reaches the socket without letting the container
 * mutate the host folder or learn the host user/path layout. A service that mounts `/run/kitshn` already keeps its own.
 */
export function withMeshMount(settings: string, folder: string): string {
  const config = JSON.parse(settings) as { services?: Record<string, { volumes?: unknown[] }> };
  if (typeof config.services !== "object" || config.services === null) return settings;
  const mount = { type: "bind", source: folder, target: MESH_CONTAINER_DIR, read_only: true };
  for (const service of Object.values(config.services)) {
    const volumes = Array.isArray(service.volumes) ? service.volumes : [];
    const taken = volumes.some(
      (volume) =>
        typeof volume === "object" &&
        volume !== null &&
        (volume as { target?: unknown }).target === MESH_CONTAINER_DIR,
    );
    if (!taken) service.volumes = [...volumes, mount];
  }
  return JSON.stringify(config);
}

/** A Compose project name: Docker takes only lowercase, so a card id with uppercase is refused, never folded. */
export function projectOf(cardId: CardId): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cardId))
    throw new Error(
      `the card id ${cardId} is not a valid Compose project name (lowercase letters, digits, - and _)`,
    );
  return cardId;
}

export const slotProject = (cardId: CardId, slot: DeploySlot | null) =>
  slot === null ? projectOf(cardId) : `${projectOf(cardId)}-${slot}`;

/** Every project that an app may run in, for a teardown. */
export const allProjects = (cardId: CardId) =>
  [null, ...DEPLOY_SLOTS].map((slot) => slotProject(cardId, slot));

/** The project that serves an app now: logs, restarts, backups and Actions go to it. */
export const activeProjectOf = (data: string, cardId: CardId) =>
  slotProject(cardId, readRecord(data, cardId)?.activeSlot ?? null);

/** The socket folder of a slot: one character below the app's folder, so a path keeps under 104 bytes on macOS. */
export const slotSockets = (sockets: string, slot: DeploySlot | null) =>
  slot === null ? sockets : join(sockets, slot);

const nextSlot = (slot: DeploySlot | null): DeploySlot => (slot === "b" ? "g" : "b");

/** `KITSHN_KEEP_RELEASES`, kept within its bounds; anything that is no number gives the default. */
export function keepReleases(raw: string | undefined): number {
  const value = Number(raw);
  if (raw === undefined || raw === "" || !Number.isInteger(value)) return KEEP_RELEASES.default;
  return Math.min(KEEP_RELEASES.max, Math.max(KEEP_RELEASES.min, value));
}

/** A release tag: the UTC time to the second, the short commit when there is one, and 4 random hex digits. */
export function newReleaseTag(now: Date, commit: string | null): string {
  const time = now.toISOString().replaceAll(/[-:T]/g, "").slice(0, 14);
  return `${time}-${commit === null ? "" : `${commit.slice(0, 7)}-`}${randomBytes(2).toString("hex")}`;
}

// ── one op per card at a time ────────────────────────────────────────────────

const busy = new Set<string>();

/** Runs `run` while no other deploy, rollback, restart or remove of the card runs; else fails at once. */
export async function withCardLock<T>(data: string, cardId: CardId, run: () => Promise<T>): Promise<T> {
  const key = `${data}\0${cardId}`;
  if (busy.has(key)) throw new Error(`invalid: an op on ${cardId} is in progress; try again when it ends.`);
  busy.add(key);
  try {
    return await run();
  } finally {
    busy.delete(key);
  }
}

// ── the TCP proxy of blue/green port apps ────────────────────────────────────

interface Proxy {
  readonly server: Server;
  upstream: number;
}
const proxies = new Map<string, Proxy>();
const proxyKey = (data: string, cardId: CardId) => `${data}\0${cardId}`;

/**
 * Listens on `127.0.0.1:<port>` and forwards each connection to the active slot. A cutover changes only the port of
 * new connections; open ones finish on the old slot until it stops.
 */
export async function bindProxy(data: string, cardId: CardId, port: number, upstream: number): Promise<void> {
  const key = proxyKey(data, cardId);
  const current = proxies.get(key);
  if (current !== undefined) {
    current.upstream = upstream;
    return;
  }
  const proxy: Proxy = { server: createServer(), upstream };
  proxy.server.on("connection", (client: Socket) => {
    const target = connect({ host: "127.0.0.1", port: proxy.upstream });
    const close = () => {
      client.destroy();
      target.destroy();
    };
    client.on("error", close).on("close", close);
    target.on("error", close).on("close", close);
    client.pipe(target).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.server.once("error", reject);
    proxy.server.listen({ host: "127.0.0.1", port }, () => resolve());
  });
  proxies.set(key, proxy);
}

export function stopProxy(data: string, cardId: CardId): void {
  const key = proxyKey(data, cardId);
  proxies.get(key)?.server.close();
  proxies.delete(key);
}

export const proxyUpstream = (data: string, cardId: CardId) =>
  proxies.get(proxyKey(data, cardId))?.upstream ?? null;

/** A loopback port that nothing listens on now, for a new slot of a port app. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => resolve());
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no free loopback port");
  return address.port;
}

// ── the health check ─────────────────────────────────────────────────────────

/** Where a slot serves: its Unix socket, or its loopback port. */
export type Target = { readonly unix: string } | { readonly port: number };

/** One probe: an HTTP GET that answers 200 to 399 when `path` is set, else a connection that opens. */
function probe(target: Target, path: string | undefined, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (path === undefined) {
      const socket =
        "unix" in target ? connect({ path: target.unix }) : connect({ host: "127.0.0.1", port: target.port });
      socket.setTimeout(timeoutMs, () => socket.destroy());
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.once("close", () => resolve(false));
      return;
    }
    const where = "unix" in target ? { socketPath: target.unix } : { host: "127.0.0.1", port: target.port };
    const call = request(
      { ...where, path, method: "GET", headers: { host: "localhost" }, timeout: timeoutMs },
      (answer) => {
        answer.resume();
        const status = answer.statusCode ?? 0;
        resolve(status >= 200 && status < 400);
      },
    );
    call.once("timeout", () => call.destroy());
    call.once("error", () => resolve(false));
    call.end();
  });
}

/** Probes every `intervalMs` until one passes or `timeoutMs` ran out. */
export async function waitHealthy(target: Target, check: Healthcheck | undefined): Promise<boolean> {
  const interval = check?.intervalMs ?? HEALTHCHECK_LIMITS.intervalMs.default;
  const timeout = check?.timeoutMs ?? HEALTHCHECK_LIMITS.timeoutMs.default;
  const until = Date.now() + timeout;
  for (;;) {
    if (await probe(target, check?.path, Math.min(interval * 4, 5000))) return true;
    if (Date.now() + interval > until) return false;
    await new Promise((done) => setTimeout(done, interval));
  }
}

// ── the cutover of a Unix socket app ─────────────────────────────────────────

/** Points `<sockets>/default.sock` at the socket of `slot` with one rename, over a socket file from before slots too. */
export function swapSocket(sockets: string, slot: DeploySlot): void {
  const temporary = join(sockets, `.swap-${randomBytes(4).toString("hex")}`);
  symlinkSync(join(slot, APP_SOCKET), temporary);
  renameSync(temporary, join(sockets, APP_SOCKET));
}

/** The slot that `<sockets>/default.sock` points at, or null for a socket file or nothing. */
export function linkedSlot(sockets: string): DeploySlot | null {
  const file = join(sockets, APP_SOCKET);
  try {
    if (!lstatSync(file).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const slot = readlinkSync(file).split("/")[0];
  return DEPLOY_SLOTS.find((each) => each === slot) ?? null;
}

// ── Compose settings ─────────────────────────────────────────────────────────

/**
 * Every slot shares the named volumes of the app: `docker compose config -p <cardId>-b` names a volume
 * `<cardId>-b_<key>`, so a volume with that generated name gets `<cardId>_<key>`, the name from before slots. An
 * external volume or a volume with its own name stays as it is.
 */
export function pinVolumes(config: unknown, cardId: CardId, project: string): unknown {
  if (typeof config !== "object" || config === null) return config;
  const volumes = (config as { volumes?: unknown }).volumes;
  if (typeof volumes !== "object" || volumes === null) return config;
  const pinned = Object.fromEntries(
    Object.entries(volumes as Record<string, Record<string, unknown> | null>).map(([key, volume]) => {
      const own = volume ?? {};
      const generated = own["name"] === undefined || own["name"] === `${project}_${key}`;
      return [
        key,
        own["external"] === true || !generated ? own : { ...own, name: `${projectOf(cardId)}_${key}` },
      ];
    }),
  );
  return { ...config, volumes: pinned };
}

/**
 * The settings that a release keeps: `${VAR}` lines left as they are (`config --no-interpolate`), and each tagged
 * service on its tagged image with no build and no pull. So a rollback needs neither the source nor a registry. A
 * service with no container (a profile that did not run) has no image to tag, so it stays as the source wrote it.
 */
export function releaseSettings(
  raw: unknown,
  cardId: CardId,
  tag: string,
  tagged: ReadonlySet<string>,
): unknown {
  if (typeof raw !== "object" || raw === null) throw new Error("docker compose config gave no settings.");
  const services = (raw as { services?: unknown }).services;
  if (typeof services !== "object" || services === null)
    throw new Error("the Compose settings have no services.");
  const { name: _name, ...rest } = raw as Record<string, unknown>;
  return {
    ...rest,
    services: Object.fromEntries(
      Object.entries(services as Record<string, Record<string, unknown>>).map(([service, settings]) => {
        if (!tagged.has(service)) return [service, settings];
        const { build: _build, ...kept } = settings;
        return [
          service,
          { ...kept, image: `${releaseRepo(cardId)}:${tag}-${service}`, pull_policy: "never" },
        ];
      }),
    ),
  };
}

// ── a rollout ────────────────────────────────────────────────────────────────

/** How a rollout gets the Compose settings of a slot: from the source of a deploy, or from a kept release. */
export interface Source {
  /** `docker compose config` of the source for the env of a slot, interpolated, as `up` reads it on stdin. */
  config(project: string, env: Readonly<Record<string, string>>): Promise<string>;
  /**
   * A deploy: the settings to keep, with `${VAR}` lines as they are. Null for a rollback of a kept release. It gets no
   * app env: Compose fills a bare `environment: [KEY]` from its environment even with `--no-interpolate` (K-822).
   */
  keep(project: string): Promise<unknown> | null;
  readonly projectDir: string;
  readonly cwd: string;
  readonly build: boolean;
  /** A rollback: the kept release that runs again. Null: a new release. */
  readonly release: string | null;
}

export interface RolloutPlan {
  readonly cardId: CardId;
  readonly sockets: string;
  /** The variables of the app (`appEnv`) for a socket folder, a socket and a port. */
  readonly env: (slot: { socketDir: string; port: number | null }) => Record<string, string>;
  readonly strategy: DeployStrategy;
  readonly healthcheck: Healthcheck | undefined;
  readonly port: number | null;
  readonly commit: string | null;
  /** The parts of the record that a deploy sets: hostnames, service, dump, recipe. */
  readonly record: Omit<
    AppRecord,
    "activeSlot" | "activeRelease" | "activePort" | "releases" | "strategy" | "healthcheck" | "commit"
  >;
}

export interface RolloutDeps {
  readonly data: string;
  readonly runner: Runner;
  readonly keep: number;
  readonly emit: (text: string) => void;
  /** Called once the new record is written, so the exposures go out at once. */
  readonly onRecord?: () => void;
}

const compose = (project: string, ...args: string[]) =>
  ["docker", "compose", "-p", project, ...args] as const;

/** `service sha256:...` per container of a project, to tag its images. `-a`: a one-shot init service has exited. */
async function imagesOf(runner: Runner, project: string): Promise<Map<string, string>> {
  const ids = (await must(runner, "docker compose ps", [...compose(project, "ps", "-a", "-q")]))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (ids.length === 0) return new Map();
  const listed = await must(runner, "docker inspect", [
    "docker",
    "inspect",
    "--format",
    '{{index .Config.Labels "com.docker.compose.service"}} {{.Image}}',
    ...ids,
  ]);
  const images = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [service, image] = line.trim().split(" ");
    if (service && image) images.set(service, image);
  }
  return images;
}

async function down(runner: Runner, project: string, emit: (text: string) => void, extra: string[] = []) {
  const ran = await runner.run([...compose(project, "down", "--remove-orphans", ...extra)]);
  if (ran.code !== 0) emit(`kitshn: docker compose down of ${project} failed: ${ran.stderr.trim()}\n`);
}

/**
 * Starts a release in its slot and switches to it. A blue/green failure leaves the running slot, its socket and its
 * proxy as they were, and removes the new slot (never its volumes).
 */
export async function rollout(deps: RolloutDeps, plan: RolloutPlan, source: Source): Promise<DeployReport> {
  const { data, runner, emit } = deps;
  const { cardId, sockets, strategy } = plan;
  const previous = readRecord(data, cardId);
  const fromSlot = previous?.activeSlot ?? null;
  const blueGreen = strategy === "blue-green";
  const slot = blueGreen ? nextSlot(fromSlot) : fromSlot;
  const project = slotProject(cardId, slot);
  const fromProject = slotProject(cardId, fromSlot);
  const socketDir = slotSockets(sockets, slot);
  mkdirSync(socketDir, { recursive: true });
  // Rootless Docker writes the socket as another user (prepareAppFolders).
  if (process.platform !== "win32" && slot !== null) chmodSync(socketDir, 0o777);
  // A blue/green port app listens on a port of its own, behind the proxy on the recipe port. A recreate app listens on
  // the recipe port itself, so the proxy of an earlier blue/green deploy stops before `up` (below).
  const slotPort = plan.port === null ? null : blueGreen ? await freePort() : plan.port;
  // The card's own mesh socket (mesh.ts): its folder goes read-only into every container at /run/kitshn.
  const meshFolder = process.platform === "win32" ? null : prepareMeshFolder(data, cardId);
  const env = {
    ...plan.env({ socketDir, port: slotPort }),
    ...(meshFolder === null ? {} : { KITSHN_MESH_SOCKET: MESH_CONTAINER_SOCKET }),
  };
  const release = source.release ?? newReleaseTag(new Date(), plan.commit);
  const settings = await source.config(project, env);
  const config = meshFolder === null ? settings : withMeshMount(settings, meshFolder);
  const kept = await source.keep(project);
  const pendingFile = pendingFileOf(data, cardId);
  if (blueGreen) writeJson(pendingFile, { slot: slot!, fromSlot, release, port: slotPort } satisfies Pending);
  const clearPending = () => rmSync(pendingFile, { force: true });

  const timeoutSeconds = Math.ceil(
    (plan.healthcheck?.timeoutMs ?? HEALTHCHECK_LIMITS.timeoutMs.default) / 1000,
  );
  if (!blueGreen) stopProxy(data, cardId);
  emit(`kitshn: starting ${cardId} release ${release} in ${project} (${strategy})...\n`);
  const decoder = new TextDecoder();
  const code = await runner.stream(
    [
      ...compose(project, "--project-directory", source.projectDir, "-f", "-", "up", "-d"),
      ...(blueGreen ? ["--wait", "--wait-timeout", String(timeoutSeconds)] : []),
      ...(source.build ? ["--build"] : []),
      "--remove-orphans",
    ],
    (chunk) => emit(decoder.decode(chunk, { stream: true })),
    new AbortController().signal,
    { cwd: source.cwd, env, stdin: config },
  );
  const tail = decoder.decode();
  if (tail) emit(tail);

  const fail = async (why: string): Promise<never> => {
    if (blueGreen) {
      const logs = await runner.run([...compose(project, "logs", "--no-color", "--tail", "50")]);
      if (logs.stdout.trim() !== "") emit(`kitshn: the last lines of ${project}:\n${logs.stdout}\n`);
      await down(runner, project, emit);
      clearPending();
      throw new Error(previous === null ? why : `${why} ${fromProject} still serves.`);
    }
    throw new Error(why);
  };
  if (code !== 0) await fail(`docker compose up failed (exit code ${String(code)}).`);
  if (blueGreen) {
    const target: Target = slotPort === null ? { unix: join(socketDir, APP_SOCKET) } : { port: slotPort };
    if (!(await waitHealthy(target, plan.healthcheck)))
      await fail(`the health check of ${project} did not pass within ${timeoutSeconds} s.`);
  }

  const keptMeta = () =>
    readJson<ReleaseMeta | null>(join(releasesFolderOf(data, cardId), release, "meta.json"), null);
  // Keep the release: tag its images and write its settings, which hold no value.
  let imageDigest: string | null = null;
  let services: readonly string[] = [];
  if (kept !== null) {
    const images = await imagesOf(runner, project);
    services = [...images.keys()].toSorted();
    for (const service of services)
      await must(runner, "docker tag", [
        "docker",
        "tag",
        images.get(service)!,
        `${releaseRepo(cardId)}:${release}-${service}`,
      ]);
    imageDigest = services.length === 0 ? null : (images.get(services[0]!) ?? null);
    if (imageDigest !== null && !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) imageDigest = null;
    const folder = join(releasesFolderOf(data, cardId), release);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "compose.yaml"),
      JSON.stringify(releaseSettings(kept, cardId, release, new Set(services)), null, 2),
    );
    writeJson(join(folder, "meta.json"), {
      releaseTag: release,
      commit: plan.commit,
      imageDigest,
      strategy,
      services,
      createdAt: Date.now(),
    } satisfies ReleaseMeta);
  } else imageDigest = keptMeta()?.imageDigest ?? null;

  // The cutover. A port app from before slots holds the recipe port itself, so it stops before the proxy takes it.
  if (blueGreen && slot !== null) {
    if (slotPort === null) swapSocket(sockets, slot);
    else {
      if (proxyUpstream(data, cardId) === null && fromSlot === null && previous !== null)
        await down(runner, fromProject, emit, ["--timeout", "15"]);
      await bindProxy(data, cardId, plan.port!, slotPort);
    }
  }

  const older = (previous?.releases ?? []).filter((tag) => tag !== release);
  const releases = source.release === null ? [release, ...older] : (previous?.releases ?? [release]);
  // The active release always stays, even a rollback to one past the limit (KITSHN_KEEP_RELEASES went down).
  const head = releases.slice(0, deps.keep);
  const retained = head.includes(release) ? head : [...head.slice(0, -1), release];
  const pruned = releases.filter((tag) => !retained.includes(tag));
  writeJson(recordFileOf(data, cardId), {
    ...plan.record,
    port: plan.port,
    strategy,
    ...(plan.healthcheck === undefined ? {} : { healthcheck: plan.healthcheck }),
    activeSlot: slot,
    activeRelease: release,
    activePort: blueGreen ? slotPort : null,
    commit: source.release === null ? plan.commit : (keptMeta()?.commit ?? null),
    releases: retained,
  } satisfies AppRecord);
  clearPending();
  deps.onRecord?.();

  if (blueGreen && project !== fromProject && previous !== null)
    await down(runner, fromProject, emit, ["--timeout", "15"]);
  for (const tag of pruned) await dropRelease(runner, data, cardId, tag);

  const meta = keptMeta();
  return {
    releaseTag: release,
    previousReleaseTag: previous?.activeRelease ?? null,
    commit: meta?.commit ?? plan.commit,
    imageDigest,
    strategy,
    slot,
    retainedReleases: retained,
  };
}

/** Best effort: removes the images and the folder of a release that the machine no longer keeps. */
async function dropRelease(runner: Runner, data: string, cardId: CardId, tag: string): Promise<void> {
  const folder = join(releasesFolderOf(data, cardId), tag);
  const meta = readJson<ReleaseMeta | null>(join(folder, "meta.json"), null);
  for (const service of meta?.services ?? [])
    await runner.run(["docker", "image", "rm", `${releaseRepo(cardId)}:${tag}-${service}`]);
  rmSync(folder, { recursive: true, force: true });
}

/** The settings file of a kept release, or an error that names the releases that the machine keeps. */
export function releaseFile(data: string, cardId: CardId, tag: string): string {
  const record = readRecord(data, cardId);
  const file = join(releasesFolderOf(data, cardId), tag, "compose.yaml");
  if (!(record?.releases ?? []).includes(tag) || !existsSync(file))
    throw new Error(
      `${cardId} keeps no release ${tag}. Kept: ${(record?.releases ?? []).join(", ") || "none"}.`,
    );
  return file;
}

/** The release that a rollback with no tag starts: the one before the active release. */
export function previousRelease(record: AppRecord | null): string {
  const releases = record?.releases ?? [];
  const index = releases.indexOf(record?.activeRelease ?? "");
  const before = index < 0 ? releases[1] : releases[index + 1];
  if (before === undefined)
    throw new Error("there is no earlier release to roll back to. A deploy from #384 on keeps releases.");
  return before;
}

/** Stops every project of an app, drops its kept images and its releases, and stops its proxy. Volumes stay. */
export async function removeReleases(
  runner: Runner,
  data: string,
  cardId: CardId,
  volumes: boolean,
): Promise<void> {
  for (const project of allProjects(cardId))
    await must(runner, "docker compose down", [
      ...compose(project, "down", "--remove-orphans", ...(volumes ? ["--volumes"] : [])),
    ]);
  stopProxy(data, cardId);
  const listed = await runner.run([
    "docker",
    "image",
    "ls",
    "--format",
    "{{.Repository}}:{{.Tag}}",
    releaseRepo(cardId),
  ]);
  for (const image of listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean))
    await runner.run(["docker", "image", "rm", image]);
  rmSync(releasesFolderOf(data, cardId), { recursive: true, force: true });
  rmSync(pendingFileOf(data, cardId), { force: true });
}

// ── boot recovery ────────────────────────────────────────────────────────────

/**
 * A daemon that stopped during a blue/green rollout finishes it: before the cutover, the new slot goes; after it (the
 * socket points at the new slot, or the record names it), the new slot is the active one and the old one goes. Then
 * each blue/green port app gets its proxy again.
 */
export async function recoverReleases(
  data: string,
  runner: Runner,
  socketsOf: (cardId: CardId) => string,
  log: (text: string) => void,
): Promise<void> {
  const apps = join(data, "apps");
  if (!existsSync(apps)) return;
  for (const cardId of readdirSync(apps) as CardId[]) {
    try {
      const pending = readJson<Pending | null>(pendingFileOf(data, cardId), null);
      const record = readRecord(data, cardId);
      if (pending !== null) {
        const sockets = socketsOf(cardId);
        const swapped =
          pending.port === null
            ? linkedSlot(sockets) === pending.slot
            : record?.activeRelease === pending.release;
        const emit = (text: string) => log(text.trim());
        if (swapped) {
          if (record !== null && record.activeRelease !== pending.release)
            writeJson(recordFileOf(data, cardId), {
              ...record,
              activeSlot: pending.slot,
              activeRelease: pending.release,
              activePort: pending.port,
              releases: [
                pending.release,
                ...(record.releases ?? []).filter((tag) => tag !== pending.release),
              ],
            } satisfies AppRecord);
          if (pending.fromSlot !== pending.slot)
            await down(runner, slotProject(cardId, pending.fromSlot), emit);
          log(`kitshn: finished the cutover of ${cardId} to ${pending.release} after a restart.`);
        } else {
          await down(runner, slotProject(cardId, pending.slot), emit);
          log(`kitshn: removed the unfinished slot ${pending.slot} of ${cardId} after a restart.`);
        }
        rmSync(pendingFileOf(data, cardId), { force: true });
      }
      const now = readRecord(data, cardId);
      if (now?.strategy === "blue-green" && now.port != null && now.activePort != null)
        await bindProxy(data, cardId, now.port, now.activePort);
    } catch (error) {
      log(`kitshn: could not recover the Compose app ${cardId}: ${errorText(error)}`);
    }
  }
}
