// Safe Compose deploys (#384, K-829): releases, blue/green slots, the health check gate, the cutover and boot recovery.
//
// A deploy runs in a Compose project: `<cardId>` for an app that never switched slots, else `<cardId>-b` or
// `<cardId>-g`. `recreate` updates the active project in place; `blue-green` starts the other slot, checks it, and
// switches traffic with no Cloudflare call:
// - a Unix socket app: `<sockets>/default.sock` (the tunnel target) becomes a symlink to `<slot>/default.sock`, moved
//   into place with one rename;
// - a loopback port app: the daemon listens on the recipe port and forwards to the port of the active slot.
// Each deploy that succeeds keeps a release: its images tagged `kitshn-rel/<cardId>:<key>-<release>-<service>` and its Compose
// settings with `${VAR}` lines left as they are, except in the mounts, which hold only paths (`keepMounts`). So no
// secret lands on disk. A rollback starts a kept release again.
//
// K-818: every rollout (deploy, bundle deploy and rollback) runs the Compose guard (compose-guard.ts) before anything
// starts, and refuses every risk that the owner did not approve exactly (`hostAccess` of the signed grant table; a
// preview gets none, K-830). A card with proxies gets its proxy bridge (mesh.ts) in its env: the `kitshn-mesh` sidecar
// on Linux, the card's loopback port on Docker Desktop. Neither lands in the kept settings of the release.
import { createSecretScrubber } from "@kitshn/core";
import { listen, stream } from "../../kept.ts";
import {
  APP_SOCKET,
  MESH_CONTAINER_DIR,
  MESH_CONTAINER_SOCKET,
  appFolderOf,
  connectSafeUnixSocket,
  prepareMeshFolder,
  safeUnixAgent,
} from "../apphost.ts";
import {
  DEPLOY_SLOTS,
  HEALTHCHECK_LIMITS,
  KEEP_RELEASES,
  type CardId,
  type DeploySlot,
  type DeployStrategy,
  type MeshProxyTarget,
  isRecord,
} from "@kitshn/core/client";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join, relative, resolve } from "node:path";
import { inPath } from "../backup.ts";
import { holdPorts, withLastingPort } from "../lasting-port.ts";
import { PROXY_SOCKET, type BridgeInfo } from "../mesh.ts";
import type { PreviewPlan } from "../preview-limits.ts";
import {
  CARD_BUSY,
  type Caller,
  type DeployReport,
  type Healthcheck,
  type Service,
  actionEnvProblem,
} from "../protocol.ts";
import { type Runner, errorText, must } from "../run.ts";
import { readJson, writeJson } from "./common.ts";
import {
  MESH_SIDECAR,
  type Roots,
  composeRisks,
  envFileRisks,
  rawRisks,
  assertNotForbidden,
  realpathOnDisk,
  sourceRisks,
  unapproved,
  under,
  withKitshnVars,
  namesInDocker,
  publishesPort,
} from "./compose-guard.ts";

/** The socket file that a Compose app serves in `$KITSHN_SOCKET_DIR` (`$KITSHN_DEFAULT_SOCKET`). */
/** The image repository of the kept releases of a card. */
export const releaseRepo = (cardId: CardId) => `kitshn-rel/${cardId}`;
/**
 * K-825: every image that kitshn builds or keeps for an app has a part that only this machine knows, so no other app can
 * name it.
 */
function imageKey(data: string, cardId: CardId): string {
  const file = join(appFolderOf(data, cardId), "image-key.json");
  const kept = readJson<string | null>(file, null);
  if (kept !== null) return kept;
  const made = randomBytes(16).toString("hex");
  writeJson(file, made);
  return made;
}
const imageOf = (data: string, cardId: CardId, name: string) =>
  `${releaseRepo(cardId)}:${imageKey(data, cardId)}-${name}`;

interface DockerBuild {
  readonly context?: string;
  readonly dockerfile?: string;
  readonly dockerfile_inline?: string;
  readonly args?: Readonly<Record<string, string | number | boolean | null>>;
  additional_contexts?: Record<string, unknown>;
}
/** The images that a Dockerfile names in `FROM`, `COPY --from` and `RUN --mount`, without its own stages. */
function imagesInDockerfile({ context, dockerfile, dockerfile_inline: inline, args }: DockerBuild): string[] {
  const file = resolve(context ?? ".", dockerfile ?? "Dockerfile");
  const text = inline ?? (existsSync(file) ? readFileSync(file, "utf8") : "");
  const values = new Map<string, string>();
  for (const [, name, value = ""] of text.matchAll(/^\s*ARG\s+(\w+)=["']?([^\s"']*)/gim))
    values.set(name!, value);
  for (const [name, value] of Object.entries(args ?? {})) if (value !== null) values.set(name, String(value));
  const filled = (word: string) =>
    word.replace(/\$(?:\{(\w+)(?::-([^}]*))?\}|(\w+))/g, (_, a?: string, other?: string, b?: string) => {
      return values.get((a ?? b)!) ?? other ?? "";
    });
  const stages = new Set<string>();
  const images: string[] = [];
  for (const line of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    const used = from
      ? [from[1]!]
      : [...line.matchAll(/(?:--from=|[,=]from=)([^\s,]+)/g)].map(([, name]) => name!);
    for (const name of used.map(filled))
      if (name !== "" && !stages.has(name.toLowerCase())) images.push(name);
    if (from?.[2]) stages.add(from[2].toLowerCase());
  }
  return [...new Set(images)];
}
/** `additional_contexts` came with this version of Docker Compose. */
const SHARED_BASE_COMPOSE = [2, 17] as const;
async function checkSharedBase(runner: Runner, first: readonly string[]) {
  const said = (
    await must(runner, "docker compose version", ["docker", "compose", "version", "--short"])
  ).trim();
  const [major = 0, minor = 0] = said.replace(/^v/, "").split(".").map(Number);
  const [needsMajor, needsMinor] = SHARED_BASE_COMPOSE;
  if (major < needsMajor || (major === needsMajor && minor < needsMinor))
    throw new Error(
      `kitshn cannot build this app here: another service builds on the image of ${first.join(", ")}, which needs Docker Compose ${SHARED_BASE_COMPOSE.join(".")}, and this machine has ${said || "an unknown version"}. Update Docker Compose there.`,
    );
}

/**
 * The settings of `up` with a name of the app for each image that it builds, whatever its Compose file calls it. A
 * service that uses the image of another one by that name gets the new one too, also in a `FROM` line. `first`: the
 * services whose images others build on, in the order in which they have to be there.
 */
export function withOwnImages(settings: string, project: string, named: (service: string) => string) {
  type Built = { image?: unknown; build?: unknown };
  const config = JSON.parse(settings) as { services?: Record<string, Built> };
  const services = Object.entries(config.services ?? {});
  const latest = (image: string) => (/:[^/]*$/.test(image) ? image : `${image}:latest`);
  const names = new Map<string, string>();
  const makers = new Map<string, string>();
  for (const [service, { build, image }] of services)
    if (build !== undefined)
      for (const each of [image, `${project}-${service}`])
        if (typeof each === "string") {
          names.set(latest(each), named(service));
          makers.set(latest(each), service);
        }
  const needs = new Map<string, string[]>();
  for (const [service, { build }] of services) {
    if (typeof build !== "object" || build === null) continue;
    const own = build as DockerBuild;
    for (const base of imagesInDockerfile(own)) {
      const maker = makers.get(latest(base));
      if (maker === undefined || maker === service) continue;
      needs.set(service, [...(needs.get(service) ?? []), maker]);
      // One of the Compose file wins.
      const context = base.replace(/:latest$/, "");
      own.additional_contexts = { [context]: `docker-image://${named(maker)}`, ...own.additional_contexts };
    }
  }
  const first: string[] = [];
  const visit = (service: string, above: readonly string[]) => {
    for (const base of needs.get(service) ?? []) {
      if (above.includes(base) || first.includes(base)) continue;
      visit(base, [...above, base]);
      first.push(base);
    }
  };
  for (const service of needs.keys()) visit(service, [service]);
  const images: string[] = [];
  for (const [service, settings] of services)
    if (settings.build !== undefined) {
      images.push((settings.image = named(service)) as string);
      if (typeof settings.build === "object") delete (settings.build as { tags?: unknown }).tags;
    } else if (typeof settings.image === "string")
      settings.image = names.get(latest(settings.image)) ?? settings.image;
  return { settings: JSON.stringify(config), images, first };
}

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
  /** K-830: the app card of a preview, so a rollback of a preview gets no host access either. */
  readonly previewGroup?: CardId;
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
export const readRecord = (data: string, cardId: CardId): AppRecord | null => {
  const record = readJson<AppRecord | null>(recordFileOf(data, cardId), null);
  // Key records strictly by their folder name so a tampered file can never claim another card's identity.
  return record !== null && record.cardId === cardId ? record : null;
};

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

// ── K-818: containment ───────────────────────────────────────────────────────

/** What the daemon tells the rollouts of a data folder: the signed approvals and the proxy bridge of each card. */
export interface ComposeContainment {
  /** The exact risk strings that the owner approved for the card (`grants.get(cardId)?.hostAccess ?? []`). */
  readonly hostAccess: (cardId: CardId) => readonly string[];
  /** The proxies of the card (`meshProxies` of its grant table), for `KITSHN_MESH_PROXY_<ALIAS>`. */
  readonly meshProxies: (cardId: CardId) => readonly MeshProxyTarget[];
  /** How the containers of the card reach its proxies (`CardMeshSockets.bridgeInfo`). */
  readonly bridge: (cardId: CardId) => BridgeInfo | null;
  /** Another card that has this port of the machine, or null. */
  readonly portHolder: (port: number, cardId: CardId) => CardId | null;
  /** Whether this caller may know of the card. */
  readonly sees: (cardId: CardId, caller: Caller) => boolean;
  /** Whether kitshn places a card with this id on this machine, also one with no record here (`projectHolder`). */
  readonly places: (cardId: CardId) => boolean;
  /** The OS of the Docker host; `process.platform` when missing (tests). */
  readonly platform?: NodeJS.Platform;
}

const containments = new Map<string, ComposeContainment>();

/**
 * Gives the rollouts of `data` the approvals and bridges of the daemon (daemon.ts). Without it a rollout approves no
 * risk and injects no bridge (fail closed). Returns the function that takes it back.
 */
export function setComposeContainment(data: string, containment: ComposeContainment): () => void {
  containments.set(data, containment);
  return () => {
    if (containments.get(data) === containment) containments.delete(data);
  };
}

/** The pinned image of the `kitshn-mesh` sidecar: the socat of `kitshn try` (`SOCAT_IMAGE` of packages/kitshn). */
export const SOCAT_IMAGE =
  "alpine/socat:1.8.1.1@sha256:7f9a06753033f2b7de18edc2353f2c15153413d95a039163c6db270fc7a6c3b0";
/** The port of the sidecar on the networks of the app: `http://kitshn-mesh:4783`. */
export const MESH_SIDECAR_PORT = 4783;

/** The name of a proxy in `KITSHN_MESH_PROXY_<ALIAS>`: its slug, else its card id, in capitals, `_` for the rest. */
export const proxyAlias = (slugOrId: string) => slugOrId.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/**
 * The env of a card's proxy bridge: `KITSHN_MESH_URL` and one `KITSHN_MESH_PROXY_<ALIAS>` per proxy, below `base`. Two
 * proxies whose alias collides get their card ids in place of their slugs; one that still collides gets none.
 */
export function meshProxyEnv(base: string, proxies: readonly MeshProxyTarget[]): Record<string, string> {
  const env: Record<string, string> = { KITSHN_MESH_URL: base };
  const byName = new Map<string, number>();
  for (const { cardId, slug, alias } of proxies) {
    const preferred = proxyAlias(alias ?? slug ?? cardId);
    byName.set(preferred, (byName.get(preferred) ?? 0) + 1);
  }
  for (const { cardId, slug, alias } of proxies) {
    const preferred = proxyAlias(alias ?? slug ?? cardId);
    const resolved = (byName.get(preferred) ?? 0) > 1 ? proxyAlias(cardId) : preferred;
    const name = `KITSHN_MESH_PROXY_${resolved}`;
    if (name in env) continue;
    env[name] = `${base}/${cardId}`;
  }
  return env;
}

type Json = Record<string, unknown>;
const recordOf = (value: unknown): Json => (isRecord(value) ? value : {});

/**
 * The networks of a config that are the app's own (never `external`), and that its services use: the sidecar joins each,
 * so every service can reach `kitshn-mesh`.
 */
export function internalNetworks(config: unknown): string[] {
  const top = recordOf(config);
  const declared = recordOf(top["networks"]);
  const used = new Set<string>();
  for (const [name, service] of Object.entries(recordOf(top["services"]))) {
    if (name === MESH_SIDECAR) continue;
    const s = recordOf(service);
    if (s["network_mode"] !== undefined) continue;
    const networks = Array.isArray(s["networks"]) ? s["networks"] : Object.keys(recordOf(s["networks"]));
    if (networks.length === 0) used.add("default");
    for (const network of networks) if (typeof network === "string") used.add(network);
  }
  const own = [...used].filter((name) => recordOf(declared[name])["external"] !== true).sort();
  return own.length > 0 || used.size > 0 ? own : ["default"];
}

/**
 * The settings of `up` (JSON) with the env of the card's proxy bridge in every service, and on Linux the `kitshn-mesh`
 * sidecar: the pinned socat, on every own network of the app, that forwards HTTP to `/run/kitshn/proxy.sock`. It
 * mounts only the card's mesh folder, read-only, and runs with no capability. Never on disk: `up` reads it on stdin.
 */
export function withMeshBridge(
  settings: string,
  bridge: {
    readonly env: Readonly<Record<string, string>>;
    readonly sidecar: { readonly folder: string } | null;
  },
): string {
  const config = JSON.parse(settings) as Json;
  const services = recordOf(config["services"]);
  for (const [name, service] of Object.entries(services)) {
    const s = recordOf(service);
    services[name] = { ...s, environment: { ...recordOf(s["environment"]), ...bridge.env } };
  }
  if (bridge.sidecar !== null)
    services[MESH_SIDECAR] = {
      image: SOCAT_IMAGE,
      pull_policy: "missing",
      command: [
        `TCP-LISTEN:${MESH_SIDECAR_PORT},fork,reuseaddr`,
        `UNIX-CONNECT:${MESH_CONTAINER_DIR}/${PROXY_SOCKET}`,
      ],
      restart: "unless-stopped",
      read_only: true,
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
      networks: Object.fromEntries(internalNetworks(config).map((network) => [network, null])),
      volumes: [{ type: "bind", source: bridge.sidecar.folder, target: MESH_CONTAINER_DIR, read_only: true }],
    };
  return JSON.stringify({ ...config, services });
}

/** Why a rollout may not start, with the exact risks that no approval lets through. */
export class ContainmentRefused extends Error {
  constructor(
    readonly cardId: CardId,
    readonly risks: readonly string[],
    preview: boolean,
    /** The card that has the port, if the caller may know of it. */
    holder: CardId | null = null,
  ) {
    super(
      preview
        ? `kitshn refused to start ${cardId}: a pull request preview never gets host access (K-830), and its Compose settings need ${risks.join(", ")}.`
        : `kitshn refused to start ${cardId}: its Compose settings need host access that the owner did not approve (K-818): ${risks.join(", ")}. Approve these exact settings on the card, or remove them from the Compose file.${risks.some((risk) => risk.startsWith("port:")) ? `${holder === null ? "" : ` The card ${holder} has this port.`} A port is its own when one of its services publishes it on 127.0.0.1 and no other card has it.` : ""}`,
    );
  }
}

/**
 * K-824: what this app would take from another one on the machine. Each needs an approval, as the settings of the guard
 * do. `port:<port>`: another card has it, or no container of this app would. `image:<name>` and `volume:<name>`:
 * Compose made it for another app. The port that the app has already stays, also when another card has it too. An image
 * from a registry has the label of the computer that built it, so its project counts only if it is on this machine. The
 * image of a kept release passed when it was deployed.
 */
async function foreignRisks(
  runner: Runner,
  data: string,
  cardId: CardId,
  config: unknown,
  project: string,
  builds: boolean,
  port: { readonly asked: number | null; readonly listens: number | null; readonly has: number | null },
  portHolder: ComposeContainment["portHolder"] | undefined,
): Promise<string[]> {
  const risks: string[] = [];
  if (
    port.asked !== null &&
    port.listens !== null &&
    (!publishesPort(config, port.listens) ||
      (port.asked !== port.has && portHolder !== undefined && portHolder(port.asked, cardId) !== null))
  )
    risks.push(`port:${port.asked}`);
  const own = { image: projectsOf(data, cardId), volume: allProjects(cardId) };
  const isHere = async (maker: string) => {
    const app = (each: string) =>
      readRecord(data, each as CardId) !== null || containments.get(data)?.places(each as CardId) === true;
    if (app(maker) || app(maker.replace(/-[bg]$/, ""))) return true;
    const label = `label=com.docker.compose.project=${maker}`;
    return (await must(runner, "docker ps", ["docker", "ps", "-a", "-q", "--filter", label])).trim() !== "";
  };
  const names = namesInDocker(config, project, builds);
  for (const [kind, format] of [
    ["image", "{{json .Config.Labels}}"],
    ["volume", "{{json .Labels}}"],
  ] as const)
    for (const name of new Set(names[`${kind}s`])) {
      if (kind === "image" && name.startsWith(`${releaseRepo(cardId)}:`)) continue;
      const found = await runner.run(["docker", kind, "inspect", "--format", format, name]);
      if (found.code !== 0) {
        if (/no such/i.test(found.stderr)) continue;
        throw new Error(`kitshn cannot look at the Docker ${kind} ${name}: ${found.stderr.trim()}`);
      }
      const labels = JSON.parse(found.stdout.trim() || "null") as Record<string, string> | null;
      const maker = labels?.["com.docker.compose.project"];
      if (maker === undefined || own[kind].includes(maker)) continue;
      if (kind === "volume" || (await isHere(maker))) risks.push(`${kind}:${name}`);
    }
  return risks;
}

/**
 * The variables of the app that would also change how the Docker program itself runs, such as `HTTPS_PROXY`, stay in the
 * settings: each service or build that names one gets its value there, and the program does not see it.
 */
export function apartFromDocker(settings: string, env: Readonly<Record<string, string>>) {
  const own = Object.keys(env).filter(
    (name) => !name.startsWith("KITSHN_") && actionEnvProblem(name) !== null,
  );
  const config = JSON.parse(settings) as {
    services?: Record<string, { environment?: unknown; build?: { args?: unknown } | string }>;
  };
  const fill = (values: unknown) => {
    if (typeof values !== "object" || values === null || Array.isArray(values)) return;
    const map = values as Record<string, unknown>;
    // Compose reads `$$` as one `$`.
    for (const name of own) if (map[name] === null) map[name] = env[name]!.replaceAll("$", "$$$$");
  };
  for (const service of Object.values(config.services ?? {})) {
    fill(service.environment);
    if (typeof service.build === "object" && service.build !== null) fill(service.build.args);
  }
  return {
    stdin: own.length === 0 ? settings : JSON.stringify(config),
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !own.includes(name))),
  };
}

/** What the guard of one rollout reads. */
export interface GuardInput {
  readonly cardId: CardId;
  /** The project of the slot, then the project of the card. */
  readonly projects: readonly [string, ...string[]];
  /** The raw Compose file (YAML or the JSON of a kept release). */
  readonly rawText: string;
  /** `docker compose config --no-interpolate`. */
  readonly uninterpolated: unknown;
  /** `docker compose config`, interpolated, before kitshn adds its own mounts and sidecar. */
  readonly interpolated: unknown;
  readonly roots: Roots;
  /** The folder of the Compose file, where its relative paths start. */
  readonly from?: string;
  /** The kitshn variables of the slot, which alone fill a `$` in the path of an env file. */
  readonly kitshnVars: Readonly<Record<string, string>>;
  /** Env files outside the source that the app may read: its params file. */
  readonly allowedFiles: readonly string[];
  /** The loopback port of the slot, which the app publishes with no allowance. */
  readonly ownPorts?: readonly number[];
  /** Allowed bind/file roots when narrower than `roots` (excludes `apps/<cardId>` with `kitshn.json`). */
  readonly bindRoots?: readonly string[];
  /** Writable bind sources of currently running releases of this card, for cross-release nested-bind checks. */
  readonly extraWritable?: readonly string[];
  readonly real?: (path: string) => string;
}

/** K-818: every risk of a rollout, from the raw file, the env files and the interpolated settings. Throws on a forbidden one. */
export function containmentRisks(input: GuardInput): string[] {
  const real = input.real ?? realpathOnDisk;
  assertNotForbidden(input.interpolated);
  // Compose cleans a path before it fills the variable at its start, so only the file itself says what it reads.
  const envFiles = [input.uninterpolated, Bun.YAML.parse(input.rawText)].flatMap((config) =>
    envFileRisks(config, input.roots, real, input),
  );
  return [
    ...new Set([
      ...rawRisks(input.rawText),
      ...envFiles,
      ...composeRisks(input.interpolated, input.projects, input.roots, real, {
        ownPorts: input.ownPorts ?? [],
        ...(input.bindRoots === undefined ? {} : { bindRoots: input.bindRoots }),
        ...(input.extraWritable === undefined ? {} : { extraWritable: input.extraWritable }),
      }),
    ]),
  ].sort();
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

/**
 * The other app that holds `project`, one of the project names of `cardId`, or null. `shop-b` is a slot of `shop` and
 * also a valid id of an app of its own. A project belongs to the app that has it as its id, unless that app never ran
 * here while `shop` uses slots. The rollout refuses each deploy that would make two apps share one.
 */
function projectHolder(data: string, cardId: CardId, project: string): CardId | null {
  const usesSlots = (each: CardId) => (readRecord(data, each)?.activeSlot ?? null) !== null;
  if (project !== cardId) {
    const other = project as CardId;
    if (readRecord(data, other) !== null) return other;
    return !usesSlots(cardId) && containments.get(data)?.places(other) === true ? other : null;
  }
  const slot = DEPLOY_SLOTS.find((each) => project.endsWith(`-${each}`));
  if (slot === undefined || readRecord(data, cardId) !== null) return null;
  const other = project.slice(0, -slot.length - 1) as CardId;
  return other !== "" && usesSlots(other) ? other : null;
}

const allProjects = (cardId: CardId) => [null, ...DEPLOY_SLOTS].map((slot) => slotProject(cardId, slot));

/** Every project that an app may run in, without those of another app. */
const projectsOf = (data: string, cardId: CardId) =>
  allProjects(cardId).filter((project) => projectHolder(data, cardId, project) === null);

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
  if (busy.has(key)) throw new Error(`invalid: an op on ${cardId} ${CARD_BUSY}`);
  busy.add(key);
  try {
    return await run();
  } finally {
    busy.delete(key);
  }
}

// ── one op per Docker project at a time ──────────────────────────────────────

/** The projects that a running op starts, stops or deletes, and the app of the op. */
const inUse = new Map<string, CardId>();

/** What one op of an app holds of the Docker project names, until it ends. */
interface ProjectClaims {
  /**
   * Holds `project` for this op and answers null, or answers why another app has it. The check and the hold are one step
   * with no `await`, so no other op can get between them.
   */
  readonly take: (project: string) => { readonly app: CardId; readonly running: boolean } | null;
  /** Gives back a project that the op does not touch after all. */
  readonly drop: (project: string) => void;
  readonly has: (project: string) => boolean;
}

/** Runs an op that starts, stops or deletes Docker projects of `cardId`, each of which it takes first. */
async function withProjects<T>(
  data: string,
  cardId: CardId,
  run: (claims: ProjectClaims) => Promise<T>,
): Promise<T> {
  const held = new Set<string>();
  const keyOf = (project: string) => `${data}\0${project}`;
  const drop = (project: string) => {
    if (held.delete(project)) inUse.delete(keyOf(project));
  };
  try {
    return await run({
      take: (project) => {
        if (held.has(project)) return null;
        const holder = projectHolder(data, cardId, project);
        if (holder !== null) return { app: holder, running: false };
        const user = inUse.get(keyOf(project));
        if (user !== undefined) return { app: user, running: true };
        inUse.set(keyOf(project), cardId);
        held.add(project);
        return null;
      },
      drop,
      has: (project) => held.has(project),
    });
  } finally {
    for (const project of held) drop(project);
  }
}

const projectInUse = (project: string, app: CardId) =>
  new Error(`invalid: an op on ${app} uses the Docker project ${project}; try again when it ends.`);

// ── the TCP proxy of blue/green port apps ────────────────────────────────────

interface Upstream {
  readonly port: number;
  /** Whether the container of the slot has the port, and not another program. Null: Docker did not say it in time. */
  readonly has: () => Promise<boolean | null>;
  /** The proxy starts to refuse visitors, because `has` said no. */
  readonly refuses: () => void;
}
interface Proxy {
  readonly server: Server;
  upstream: Upstream;
  /** Whether `has` said yes for this upstream, and no connection was refused since. */
  sure: boolean;
  /** Whether the visitors who wait may go on. */
  asking: Promise<boolean> | null;
  refusing: boolean;
}
/** What the next version needs to know of a stream (kept.ts). Its slot may be another one than that of new callers. */
interface ProxyStream {
  readonly cardId: CardId;
}
const proxies = new Map<string, Proxy>();
const proxyKey = (data: string, cardId: CardId) => `${data}\0${cardId}`;

/**
 * Listens on `127.0.0.1:<port>` and forwards each connection to the active slot. A cutover changes only the port of
 * new connections; open ones finish on the old slot until it stops.
 *
 * `sure`: the slot just passed its health check. Else the first connection asks Docker, because another program can have
 * the port after a restart of the machine, and Docker can start later than the daemon. A Docker that is too busy to
 * answer keeps nobody away from an app that runs, and the next connection asks again. Known limit: when the container
 * stops while the daemon runs, only a refused connection makes the proxy ask again.
 */
export async function bindProxy(
  data: string,
  cardId: CardId,
  port: number,
  upstream: Upstream,
  sure: boolean,
): Promise<void> {
  const key = proxyKey(data, cardId);
  const current = proxies.get(key);
  if (current !== undefined) {
    Object.assign(current, { upstream, sure, asking: null, refusing: false });
    return;
  }
  const proxy: Proxy = { server: createServer(), upstream, sure, asking: null, refusing: false };
  const ask = () =>
    (proxy.asking ??= (async (asked) => {
      const has = await asked.has().catch(() => false);
      // A cutover meanwhile already answered for its own slot.
      if (proxy.upstream !== asked) return proxy.sure;
      if (has === false && !proxy.refusing) asked.refuses();
      Object.assign(proxy, { sure: has === true, asking: null, refusing: has === false });
      return has !== false;
    })(proxy.upstream));
  proxy.server.on("connection", async (client: Socket) => {
    client.on("error", () => client.destroy());
    if (!proxy.sure && !(await ask())) client.destroy();
    if (client.destroyed) return;
    const asked = proxy.upstream;
    const target = connect({ host: "127.0.0.1", port: asked.port });
    target.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" && proxy.upstream === asked) proxy.sure = false;
    });
    stream(proxy.server, { cardId } satisfies ProxyStream, client, target);
  });
  // Who may use the port decides whoever connects to it. But it can belong to another card by now.
  const resume = (info: ProxyStream, client: Socket, target: Socket) => {
    if (info?.cardId === cardId) stream(proxy.server, info, client, target);
    else client.destroy();
  };
  await listen(proxy.server, { host: "127.0.0.1", port }, { resume });
  proxies.set(key, proxy);
}

export function stopProxy(data: string, cardId: CardId): void {
  const key = proxyKey(data, cardId);
  proxies.get(key)?.server.close();
  proxies.delete(key);
}

export const proxyUpstream = (data: string, cardId: CardId) =>
  proxies.get(proxyKey(data, cardId))?.upstream.port ?? null;

/**
 * The slot `project` on this port of the machine. Its running container has the port, or it is in the network of the
 * machine: that one publishes none, so there kitshn cannot tell. Without a running Docker the answer is no, also when it
 * left the containers running (`live-restore`), because nobody knows then who has the port.
 */
function upstreamOf(
  runner: Runner,
  cardId: CardId,
  project: string,
  port: number,
  log: (text: string) => void,
): Upstream {
  const has = async () => {
    const label = `label=com.docker.compose.project=${project}`;
    for (const filter of [`publish=${port}`, "network=host"]) {
      const argv = ["docker", "ps", "-q", "--filter", label, "--filter", filter] as const;
      const listed = await runner.run(argv, { timeoutMs: 10_000 });
      if (listed.code === 0 && listed.stdout.trim() !== "") return true;
      if (listed.timedOut) return null;
    }
    return false;
  };
  const refuses = () =>
    log(
      `kitshn: ${cardId} gets no visitors now, because Docker shows no running container of ${project} with the port ${port}. Another program can have it. If the app does not come back, deploy it again.`,
    );
  return { port, has, refuses };
}

// ── the health check ─────────────────────────────────────────────────────────

/** Where a slot serves: its Unix socket, or its loopback port. */
export type Target = { readonly unix: string } | { readonly port: number };

/** One probe: an HTTP GET that answers 200 to 399 when `path` is set, else a connection that opens. */
async function probe(target: Target, path: string | undefined, timeoutMs: number): Promise<boolean> {
  if ("unix" in target) {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let socket: Socket;
    try {
      socket = await Promise.race([
        connectSafeUnixSocket(target.unix).then((sock) => {
          if (timedOut) {
            sock.destroy();
            throw new Error("timeout");
          }
          return sock;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error("timeout"));
          }, timeoutMs);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    if (path === undefined) {
      socket.destroy();
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      const call = request(
        {
          agent: safeUnixAgent(socket),
          path,
          method: "GET",
          headers: { host: "localhost" },
          timeout: timeoutMs,
        },
        (answer) => {
          answer.resume();
          const status = answer.statusCode ?? 0;
          resolve(status >= 200 && status < 400);
        },
      );
      call.once("timeout", () => {
        call.destroy();
        socket.destroy();
      });
      call.once("error", () => {
        socket.destroy();
        resolve(false);
      });
      call.end();
    });
  }
  return await new Promise<boolean>((resolve) => {
    if (path === undefined) {
      const socket = connect({ host: "127.0.0.1", port: target.port });
      socket.setTimeout(timeoutMs, () => socket.destroy());
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.once("close", () => resolve(false));
      return;
    }
    const call = request(
      {
        host: "127.0.0.1",
        port: target.port,
        path,
        method: "GET",
        headers: { host: "localhost" },
        timeout: timeoutMs,
      },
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
  /** The image of each service that has one. */
  tagged: ReadonlyMap<string, string>,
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
        const image = tagged.get(service);
        if (image === undefined) return [service, settings];
        const { build: _build, ...kept } = settings;
        return [service, { ...kept, image, pull_policy: "never" }];
      }),
    ),
  };
}

/**
 * A relative folder that the source of a deploy does not have is data of the app: `./data` becomes its data folder,
 * `./logs` its log folder, and `./uploads` becomes `mounts/uploads` beside them, because no folder that the app can
 * write to may hold another mount. Git keeps no empty folder, so one with only a `.gitkeep` counts as missing too.
 * Changes the settings of `up`. A missing path that is named like a file stays, unless it lies in `./data` or `./logs`
 * or the app has it already: Compose does not say which of the two it is.
 */
function placeFolders(
  settings: unknown,
  source: Source,
  appFolder: string,
  allowed: readonly string[],
  emit: (text: string) => void,
): void {
  const [root, from] = [realpathOnDisk(source.cwd), realpathOnDisk(source.projectDir)];
  const isOwn = (path: string) => ["data", "logs"].some((name) => under(path, join(from, name)));
  const place = (path: string) => {
    // Before every deploy sent a bundle, an app without a build had its folders right here, each with an approval.
    const before = join(appFolder, relative(root, path));
    const approved = [before, realpathOnDisk(before)].find((each) => allowed.includes(`bind:${each}`));
    if (approved !== undefined) return approved;
    return isOwn(path)
      ? join(appFolder, relative(from, path))
      : join(appFolder, "mounts", relative(root, path));
  };
  for (const [name, service] of Object.entries(recordOf(recordOf(settings)["services"])))
    for (const volume of ((recordOf(service)["volumes"] ?? []) as unknown[]).map(recordOf)) {
      if (volume["type"] !== "bind" || typeof volume["source"] !== "string") continue;
      const path = realpathOnDisk(volume["source"].replaceAll("$$", "$"));
      if (!under(path, root)) continue;
      const found = lstatSync(path, { throwIfNoEntry: false });
      const empty =
        source.build &&
        found?.isDirectory() === true &&
        readdirSync(path).every((entry) => /^\.(git)?(keep|ignore)$/.test(entry));
      const looksLikeFile = /\/(\.env[^/]*|[^/]+\.[^/.]+)$/.test(path);
      const taken = found ? !empty : looksLikeFile && !isOwn(path) && !existsSync(place(path));
      if (!taken) volume["source"] = place(path).replaceAll("$", "$$$$");
      else if (source.build && volume["read_only"] !== true && found?.isDirectory())
        emit(
          `kitshn: warning: ${name} can write to ./${relative(from, path)}, which comes with the source, so the next deploy does not get those changes. Add :ro, or mount a folder that the source does not have.\n`,
        );
    }
}

/**
 * The mounts of a kept release are those that `up` gets, because `--no-interpolate` gives other types, paths and even
 * another number of them. The folders of kitshn stay variables, also as a path in the container: each slot has its own
 * socket folder.
 */
function keepMounts(kept: unknown, settings: unknown, vars: Readonly<Record<string, string>>): void {
  const named = (value: unknown, name: string) => {
    const folder = String(vars[name]).replaceAll("$", "$$$$");
    return typeof value === "string" && under(value, folder)
      ? `\${${name}}${value.slice(folder.length)}`
      : value;
  };
  const own = JSON.parse(JSON.stringify(settings), (_key, value: unknown) =>
    ["KITSHN_DATA_DIR", "KITSHN_LOG_DIR", "KITSHN_SOCKET_DIR"].reduce(named, value),
  ) as unknown;
  for (const section of ["services", "configs", "secrets"])
    for (const [name, each] of Object.entries(recordOf(recordOf(own)[section]))) {
      const { volumes, file } = recordOf(each);
      const release = recordOf(recordOf(recordOf(kept)[section])[name]);
      Object.assign(release, section === "services" ? { volumes } : { file });
    }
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
  /**
   * K-818: the raw Compose file that `config` reads, for the guard of `include`, `extends` and merge keys. Missing:
   * `<projectDir>/compose.yaml`, and a rollout with neither is refused.
   */
  readonly file?: string;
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
  /** K-830: the app card of a preview deploy. A preview gets no host access; a rollback reads it from the record. */
  readonly previewGroup?: CardId | null;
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
  readonly caller: Caller;
  /** The output of the deploy. */
  readonly emit: (text: string) => void;
  /** The log of the daemon. */
  readonly log: (text: string) => void;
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
    // The sidecar is kitshn's own: no release tag, no digest of the app.
    if (service && image && service !== MESH_SIDECAR) images.set(service, image);
  }
  return images;
}

/** Removes the images of this project that have no name any more, such as one of a deploy that failed. */
const dropNameless = (runner: Runner, project: string) =>
  runner.run([
    "docker",
    "image",
    "prune",
    "--force",
    "--filter",
    `label=com.docker.compose.project=${project}`,
  ]);

async function down(runner: Runner, project: string, emit: (text: string) => void, extra: string[] = []) {
  const ran = await runner.run([...compose(project, "down", "--remove-orphans", ...extra)]);
  if (ran.code !== 0) emit(`kitshn: docker compose down of ${project} failed: ${ran.stderr.trim()}\n`);
}

/**
 * The projects of `cardId` that run now, held for the op, without those of another app. K-818: and the writable bind sources of their containers, so a new release cannot bind a path
 * strictly inside a folder that a still-running container can swap for a symlink between the guard and `up`. Fails
 * closed if Docker refuses `ps` or `inspect`.
 */
async function runningProjects(
  runner: Runner,
  claims: ProjectClaims,
  cardId: CardId,
): Promise<{ readonly projects: readonly string[]; readonly writable: readonly string[] }> {
  const projects: string[] = [];
  const mounts = new Set<string>();
  for (const proj of allProjects(cardId)) {
    const needed = claims.has(proj);
    if (claims.take(proj) !== null) continue;
    const listed = await runner.run([
      "docker",
      "ps",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${proj}`,
    ]);
    if (listed.code !== 0)
      throw new Error(
        `kitshn cannot list running containers of ${cardId} to check mounts (K-818): ${listed.stderr.trim() || `exit ${String(listed.code)}`}`,
      );
    const ids = listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      if (!needed) claims.drop(proj);
      continue;
    }
    projects.push(proj);
    const inspected = await runner.run(["docker", "inspect", "--format", "{{json .Mounts}}", ...ids]);
    if (inspected.code !== 0)
      throw new Error(
        `kitshn cannot inspect running containers of ${cardId} to check mounts (K-818): ${inspected.stderr.trim() || `exit ${String(inspected.code)}`}`,
      );
    for (const line of inspected.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        throw new Error(
          `kitshn could not parse docker inspect mounts for ${cardId} (K-818): unexpected output.`,
        );
      }
      if (!Array.isArray(parsed))
        throw new Error(
          `kitshn could not parse docker inspect mounts for ${cardId} (K-818): expected array.`,
        );
      for (const each of parsed) {
        if (
          typeof each === "object" &&
          each !== null &&
          (each as { Type?: unknown }).Type === "bind" &&
          (each as { RW?: unknown }).RW === true &&
          typeof (each as { Source?: unknown }).Source === "string"
        )
          mounts.add((each as { Source: string }).Source);
      }
    }
  }
  return { projects, writable: [...mounts] };
}

/**
 * Starts a release in its slot and switches to it. A blue/green failure leaves the running slot, its socket and its
 * proxy as they were, and removes the new slot (never its volumes).
 */
export const rollout = (deps: RolloutDeps, plan: RolloutPlan, source: Source): Promise<DeployReport> =>
  withProjects(deps.data, plan.cardId, (claims) => {
    const start = (slotPort: number | null) => rolloutIn(claims, deps, plan, slotPort, source);
    // A blue/green port app listens on a port of its own, behind the proxy on the recipe port. A recreate app listens on
    // the recipe port itself, so the proxy of an earlier blue/green deploy stops before `up`.
    return plan.strategy === "blue-green" && plan.port !== null
      ? withLastingPort(deps.data, start, [plan.port])
      : holdPorts(plan.port === null ? [] : [plan.port], () => start(plan.port));
  });

async function rolloutIn(
  claims: ProjectClaims,
  deps: RolloutDeps,
  plan: RolloutPlan,
  slotPort: number | null,
  source: Source,
): Promise<DeployReport> {
  const { data, runner } = deps;
  const { cardId, sockets, strategy } = plan;
  const previous = readRecord(data, cardId);
  const containment = containments.get(data);
  const platform = containment?.platform ?? process.platform;
  // Docker prints the name of each image that it builds, and whoever reads that name could build on the image (K-825).
  // The secret of a loopback bridge is in the env of every service. Neither shows in the output of a Job.
  const hidden = imageKey(data, cardId);
  let scrubber = createSecretScrubber([hidden]);
  const tell = (text: string) => void (text !== "" && deps.emit(text));
  /** Docker sends pieces of its output, which can end within a name. */
  const piece = (text: string) => tell(scrubber.push(text));
  const flush = () => tell(scrubber.flush());
  const emit = (text: string) => {
    piece(text);
    flush();
  };
  const fromSlot = previous?.activeSlot ?? null;
  const blueGreen = strategy === "blue-green";
  const slot = blueGreen ? nextSlot(fromSlot) : fromSlot;
  const project = slotProject(cardId, slot);
  const fromProject = slotProject(cardId, fromSlot);
  const socketDir = slotSockets(sockets, slot);
  // A first blue/green deploy needs both slots: the next one goes to the other.
  const needed = blueGreen && fromSlot === null ? DEPLOY_SLOTS : [slot];
  for (const name of [projectOf(cardId), ...needed.map((each) => slotProject(cardId, each))]) {
    const other = claims.take(name);
    if (other?.running) throw projectInUse(name, other.app);
    if (other !== null)
      throw new Error(
        `kitshn did not deploy ${cardId}: ${name === cardId ? "it" : "its blue/green deploy"} needs the Docker project ${name}, which belongs to the app ${other.app} on this machine. Rename one of the two apps${name === cardId ? "" : `, or deploy ${cardId} with the strategy recreate`}.`,
      );
  }
  // The slot of now stops at the end, unless another app has its name.
  const stopsFrom = claims.take(fromProject) === null;

  // K-818: check raw Compose YAML (tags, directives, Unicode line breaks, unapproved `include`/`extends`, and
  // forbidden `kitshn-mesh`) BEFORE creating/chmodding slot directories or executing `docker compose config`.
  const previewGroup =
    source.release === null
      ? (plan.previewGroup ?? plan.record.preview?.group ?? null)
      : (previous?.previewGroup ?? plan.previewGroup ?? plan.record.preview?.group ?? null);
  const allowed = previewGroup !== null ? [] : (containment?.hostAccess(cardId) ?? []);
  const rawFile = source.file ?? join(source.projectDir, "compose.yaml");
  if (!existsSync(rawFile))
    throw new Error(`kitshn cannot check the Compose file of ${cardId}: ${rawFile} is missing (K-818).`);
  const rawText = readFileSync(rawFile, "utf8");
  const preRefused = unapproved(rawRisks(rawText), allowed);
  if (preRefused.length > 0) throw new ContainmentRefused(cardId, preRefused, previewGroup !== null);

  const isSymlink = (path: string): boolean => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (isSymlink(socketDir))
    throw new Error(`kitshn refuses to use symlinked socket folder ${socketDir} (K-818).`);
  mkdirSync(socketDir, { recursive: true });
  // The card's own mesh socket (mesh.ts): its folder goes read-only into every container at /run/kitshn.
  const meshFolder = process.platform === "win32" ? null : prepareMeshFolder(data, cardId);
  const env = {
    ...plan.env({ socketDir, port: slotPort }),
    ...(meshFolder === null ? {} : { KITSHN_MESH_SOCKET: MESH_CONTAINER_SOCKET }),
  };
  const release = source.release ?? newReleaseTag(new Date(), plan.commit);
  const kitshnVars: Record<string, string> = Object.fromEntries(
    Object.entries(env).filter(([name]) => name.startsWith("KITSHN_")),
  );
  const from = realpathOnDisk(source.projectDir);
  const appFolder = appFolderOf(data, cardId);
  const dataDir = join(appFolder, "data");
  const logDir = join(appFolder, "logs");
  // K-818: `apps/<cardId>` holds kitshn.json and releases/, so it is never a bind root; only data, mounts, logs, sockets
  // and the `src-*` folder of this release may be bound without hostAccess approval. The text of a kept release names it.
  const named = sourceFolders(appFolder).filter((each) => rawText.includes(each));
  const keptSource = named.length === 1 ? join(appFolder, named[0]!) : appFolder;
  const sourceFolder = source.release === null ? source.cwd : keptSource;
  const roots: Roots = [sourceFolder, dataDir, join(appFolder, "mounts"), logDir, sockets];
  const bindRoots = sourceFolder === appFolder ? roots.slice(1) : roots;
  const allowedFiles = [kitshnVars["KITSHN_PARAMS_FILE"]].filter((each) => each !== undefined);
  // `docker compose config` reads the env files, so their paths pass first.
  const files = envFileRisks(Bun.YAML.parse(rawText), roots, realpathOnDisk, {
    from,
    kitshnVars,
    allowedFiles,
  });
  const early = unapproved(files, allowed);
  if (early.length > 0) throw new ContainmentRefused(cardId, early, previewGroup !== null);
  const parsed = JSON.parse(await source.config(project, env)) as unknown;
  // `--no-interpolate` joins a path to the folder of the file, also if a variable at its start holds a whole path.
  const kept = JSON.parse(JSON.stringify(await source.keep(project)), (_key, value: unknown) => {
    const rest =
      typeof value === "string" && value.startsWith(`${from}/$`) ? value.slice(from.length + 1) : "";
    return isAbsolute(withKitshnVars(rest, kitshnVars)) ? rest : value;
  }) as unknown;
  if (source.release === null) placeFolders(parsed, source, appFolder, allowed, emit);
  keepMounts(kept, parsed, kitshnVars);
  const settings = JSON.stringify(parsed);

  // K-818: the full guard, before anything of this rollout starts or stops.
  const interpolated = withoutPreviewParent(parsed, plan.record.preview ?? null);
  const { projects: running, writable: allRunningWritable } = await runningProjects(runner, claims, cardId);
  // The slot of now, and any other one: its stop failed, or somebody deleted the data folder of the daemon.
  const others = running.filter((each) => each !== project);
  const realSockets = realpathOnDisk(sockets);
  // Migrating a socket app from `recreate` (`fromSlot === null`, which binds `<sockets>`) to `blue-green` (which
  // binds `<sockets>/a` or `<sockets>/b`): stop the old `recreate` project before the late `sourceRisks` check and
  // `up` so it cannot race `<sockets>/<slot>`, while letting the migration pass `containmentRisks`.
  const stopRecreateForBlueGreen =
    blueGreen && fromSlot === null && allRunningWritable.some((each) => realpathOnDisk(each) === realSockets);
  const extraWritable = stopRecreateForBlueGreen
    ? allRunningWritable.filter((each) => realpathOnDisk(each) !== realSockets)
    : allRunningWritable;
  const risks = containmentRisks({
    cardId,
    projects: [project, projectOf(cardId)],
    rawText,
    uninterpolated: kept ?? (Bun.YAML.parse(rawText) as unknown),
    interpolated,
    roots,
    from,
    bindRoots,
    extraWritable,
    kitshnVars,
    allowedFiles,
    ownPorts: slotPort === null ? [] : [slotPort],
  });
  const refused = unapproved(risks, allowed);
  if (refused.length > 0) throw new ContainmentRefused(cardId, refused, previewGroup !== null);
  const foreign = await foreignRisks(
    runner,
    data,
    cardId,
    interpolated,
    project,
    source.build,
    { asked: plan.port, listens: slotPort, has: previous?.port ?? null },
    containment?.portHolder,
  );
  const taken = unapproved(foreign, allowed);
  if (taken.length > 0) {
    const holder = plan.port === null ? null : (containment?.portHolder(plan.port, cardId) ?? null);
    const known = holder !== null && containment?.sees(holder, deps.caller) === true;
    throw new ContainmentRefused(cardId, taken, previewGroup !== null, known ? holder : null);
  }

  // The proxy bridge of the card (mesh.ts), in memory only.
  const proxies = containment?.meshProxies(cardId) ?? [];
  const bridge = proxies.length === 0 ? null : (containment?.bridge(cardId) ?? null);
  let bridged = settings;
  if (proxies.length > 0 && platform === "linux" && meshFolder !== null) {
    bridged = withMeshBridge(settings, {
      env: meshProxyEnv(`http://${MESH_SIDECAR}:${MESH_SIDECAR_PORT}`, proxies),
      sidecar: { folder: meshFolder },
    });
  } else if (bridge?.mode === "loopback") {
    scrubber = createSecretScrubber([hidden, bridge.secret]);
    bridged = withMeshBridge(settings, {
      env: meshProxyEnv(`http://host.docker.internal:${bridge.port}/${bridge.secret}`, proxies),
      sidecar: null,
    });
  } else if (proxies.length > 0)
    emit(
      `kitshn: warning: the proxies of ${cardId} have no bridge on this machine yet; deploy again once it serves.\n`,
    );
  const own = withOwnImages(
    meshFolder === null ? bridged : withMeshMount(bridged, meshFolder),
    project,
    (service) => imageOf(data, cardId, `build-${slot ?? "app"}-${service}`),
  );
  // Without a build, the image of the last one has to be there. An app from before has it under the name of Compose.
  const built = source.build
    ? own.images
    : own.images.length > 0 &&
        (await runner.run(["docker", "image", "inspect", "--format", "{{.Id}}", ...own.images])).code === 0
      ? own.images
      : [];
  const config =
    built.length === own.images.length
      ? own.settings
      : meshFolder === null
        ? bridged
        : withMeshMount(bridged, meshFolder);
  if (source.build && own.first.length > 0) await checkSharedBase(runner, own.first);
  const pendingFile = pendingFileOf(data, cardId);
  if (blueGreen) writeJson(pendingFile, { slot: slot!, fromSlot, release, port: slotPort } satisfies Pending);
  const clearPending = () => rmSync(pendingFile, { force: true });

  const timeoutSeconds = Math.ceil(
    (plan.healthcheck?.timeoutMs ?? HEALTHCHECK_LIMITS.timeoutMs.default) / 1000,
  );
  if (stopRecreateForBlueGreen) await down(runner, fromProject, emit);
  // Rootless Docker writes the socket as another user (prepareAppFolders). Verify `socketDir` is still a real folder
  // directly under `sockets` after any recreate container has stopped, before chmod or `up` (K-818).
  if (slot !== null) {
    if (
      isSymlink(socketDir) ||
      !existsSync(socketDir) ||
      !lstatSync(socketDir).isDirectory() ||
      realpathOnDisk(socketDir) !== join(realpathOnDisk(sockets), slot)
    ) {
      clearPending();
      throw new Error(`kitshn refuses to chmod socket folder ${socketDir} outside ${sockets} (K-818).`);
    }
    if (process.platform !== "win32") chmodSync(socketDir, 0o777);
  }
  // K-818: the bind and file sources once more, right before `up`: a link that changed since the guard is refused.
  const lateWritable = stopRecreateForBlueGreen
    ? (await runningProjects(runner, claims, cardId)).writable
    : extraWritable;
  const late = unapproved(sourceRisks(interpolated, bindRoots, realpathOnDisk, lateWritable), allowed);
  if (late.length > 0) {
    clearPending();
    throw new ContainmentRefused(cardId, late, previewGroup !== null);
  }
  if (!blueGreen) stopProxy(data, cardId);
  emit(`kitshn: starting ${cardId} release ${release} in ${project} (${strategy})...\n`);
  const decoder = new TextDecoder();
  // One that hangs would keep the app from every later deploy, and its machine from its update.
  const hour = AbortSignal.timeout(60 * 60_000);
  const run = (...args: string[]) =>
    runner.stream(
      [...compose(project, "--project-directory", source.projectDir, "-f", "-"), ...args],
      (chunk) => piece(decoder.decode(chunk, { stream: true })),
      hour,
      { cwd: source.cwd, ...apartFromDocker(config, env) },
    );
  let code: number | null = 0;
  // Docker builds services beside each other, so an image that another one builds on comes first.
  for (const service of source.build ? own.first : []) if (code === 0) code = await run("build", service);
  if (code === 0)
    code = await run(
      "up",
      "-d",
      ...(blueGreen ? ["--wait", "--wait-timeout", String(timeoutSeconds)] : []),
      source.build ? "--build" : "--no-build",
      "--remove-orphans",
    );
  const tail = decoder.decode();
  emit(tail);

  /** Before K-825, Compose called what it built `<project>-<service>:latest`. Docker keeps an image that runs. */
  const dropOldNames = async () => {
    for (const image of await madeFor(runner, [project], "image"))
      if (image.startsWith(`${project}-`) && /^[^/]+:latest$/.test(image))
        await runner.run(["docker", "image", "rm", image]);
  };
  const dropBuilt = async () => {
    if (!source.build) return;
    for (const image of built) await runner.run(["docker", "image", "rm", image]);
    await dropNameless(runner, project);
  };
  const fail = async (why: string): Promise<never> => {
    if (blueGreen) {
      const logs = await runner.run([...compose(project, "logs", "--no-color", "--tail", "50")]);
      if (logs.stdout.trim() !== "") emit(`kitshn: the last lines of ${project}:\n${logs.stdout}\n`);
      await down(runner, project, emit);
      await dropBuilt().catch(() => {});
      clearPending();
      throw new Error(
        previous === null
          ? why
          : stopRecreateForBlueGreen
            ? `${why} ${fromProject} was stopped for the blue/green switch and is not running; redeploy or roll back to bring it back.`
            : `${why} ${fromProject} still serves.`,
      );
    }
    await dropBuilt().catch(() => {});
    throw new Error(why);
  };
  if (code !== 0)
    await fail(
      hour.aborted
        ? "kitshn stopped this deploy, because it did not end within an hour."
        : `docker compose up failed (exit code ${String(code)}).`,
    );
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
        imageOf(data, cardId, `${release}-${service}`),
      ]);
    imageDigest = services.length === 0 ? null : (images.get(services[0]!) ?? null);
    if (imageDigest !== null && !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) imageDigest = null;
    const folder = join(releasesFolderOf(data, cardId), release);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "compose.yaml"),
      JSON.stringify(
        releaseSettings(
          kept,
          new Map(services.map((each) => [each, imageOf(data, cardId, `${release}-${each}`)])),
        ),
        null,
        2,
      )
        .replace(/\u0085/g, "\\u0085")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029"),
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
      if (
        proxyUpstream(data, cardId) === null &&
        fromSlot === null &&
        (previous !== null || others.includes(fromProject))
      )
        await down(runner, fromProject, emit, ["--timeout", "15"]);
      await bindProxy(
        data,
        cardId,
        plan.port!,
        upstreamOf(runner, cardId, project, slotPort, deps.log),
        true,
      );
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
    ...(previewGroup === null ? {} : { previewGroup }),
  } satisfies AppRecord);
  clearPending();

  // The release runs and its record is written, so nothing from here on fails the deploy.
  try {
    deps.onRecord?.();
    // Each deploy stops all of them, so the next one does what failed here.
    if (previous !== null && project !== fromProject && stopsFrom) others.push(fromProject);
    for (const each of new Set(others)) await down(runner, each, emit, ["--timeout", "15"]);
    for (const tag of pruned) await dropRelease(runner, data, cardId, tag);
    await dropSources(runner, data, cardId, source.cwd);
    // A failed deploy without blue/green still ran its image, and this build took over the name.
    if (source.build) {
      await dropOldNames();
      await dropNameless(runner, project);
    }
  } catch (error) {
    emit(`kitshn: warning: ${cardId} runs, but the clean-up after its deploy failed: ${errorText(error)}\n`);
  }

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

/** The settings without the `cgroup_parent` that kitshn itself set for a preview cap (K-906), for the guard. */
function withoutPreviewParent(config: unknown, preview: PreviewPlan | null): unknown {
  const parent = preview?.cgroupParent ?? null;
  if (parent === null) return config;
  const top = recordOf(config);
  return {
    ...top,
    services: Object.fromEntries(
      Object.entries(recordOf(top["services"])).map(([name, service]) => {
        const { cgroup_parent: own, ...rest } = recordOf(service);
        return [name, own === parent || own === undefined ? rest : { ...rest, cgroup_parent: own }];
      }),
    ),
  };
}

const sourceFolders = (appFolder: string) =>
  existsSync(appFolder) ? readdirSync(appFolder).filter((entry) => entry.startsWith("src-")) : [];

/** Deletes a folder of an app. The daemon is not root, so a container deletes what a container wrote there as root. */
export async function removeFolder(runner: Runner, folder: string): Promise<void> {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    await inPath(runner, "the removal", { name: folder, folder }, "find /s -mindepth 1 -delete");
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Deletes the `src-*` folders that no kept release names in its settings, except `live`, the source of what runs. */
export async function dropSources(
  runner: Runner,
  data: string,
  cardId: CardId,
  live?: string,
): Promise<void> {
  const folder = appFolderOf(data, cardId);
  const settings = (tag: string) => readJson<unknown>(join(folder, "releases", tag, "compose.yaml"), null);
  const kept = JSON.stringify((readRecord(data, cardId)?.releases ?? []).map(settings));
  for (const entry of sourceFolders(folder))
    if (!kept.includes(entry) && join(folder, entry) !== live)
      await removeFolder(runner, join(folder, entry));
}

/** Best effort: removes the images and the folder of a release that the machine no longer keeps. */
async function dropRelease(runner: Runner, data: string, cardId: CardId, tag: string): Promise<void> {
  const folder = join(releasesFolderOf(data, cardId), tag);
  const meta = readJson<ReleaseMeta | null>(join(folder, "meta.json"), null);
  for (const service of meta?.services ?? [])
    // One from before K-825 has only the release in its name.
    for (const image of [
      `${releaseRepo(cardId)}:${tag}-${service}`,
      imageOf(data, cardId, `${tag}-${service}`),
    ])
      await runner.run(["docker", "image", "rm", image]);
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

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** The names of the volumes or images that Compose made for these projects, by their label. */
async function madeFor(runner: Runner, projects: readonly string[], kind: "volume" | "image") {
  const name = kind === "image" ? "{{.Repository}}:{{.Tag}}" : "{{.Name}}";
  const names = new Set<string>();
  for (const project of projects) {
    const label = `label=com.docker.compose.project=${project}`;
    const argv = ["docker", kind, "ls", "--format", name, "--filter", label] as const;
    for (const each of lines(await must(runner, `docker ${kind} ls`, argv))) names.add(each);
  }
  return [...names];
}

/** The named volumes of an app. One carries the label of the project that made it, which can be any slot. */
export const namedVolumes = (runner: Runner, data: string, cardId: CardId) =>
  madeFor(runner, projectsOf(data, cardId), "volume");

/** The volumes without a name that the containers of these projects have. */
async function namelessVolumes(runner: Runner, projects: readonly string[]) {
  const names: string[] = [];
  for (const project of projects) {
    const label = `label=com.docker.compose.project=${project}`;
    const ids = lines(await must(runner, "docker ps", ["docker", "ps", "-a", "-q", "--filter", label]));
    if (ids.length === 0) continue;
    const format = "{{range .Mounts}}{{println .Name}}{{end}}";
    names.push(
      ...lines(await must(runner, "docker inspect", ["docker", "inspect", "--format", format, ...ids])),
    );
  }
  return names.filter((name) => /^[0-9a-f]{64}$/.test(name));
}

/**
 * Removes the containers, the images and the releases of an app from this machine, without a project of another app.
 * `volumes`: also its volumes. `docker compose down` leaves the images that it built, a volume that another slot made,
 * and a volume without a name that a second container took over.
 */
export const removeReleases = (
  runner: Runner,
  data: string,
  cardId: CardId,
  volumes: boolean,
): Promise<void> =>
  withProjects(data, cardId, async (claims) => {
    // All of them before the first stop, so a removal that must wait changes nothing.
    const own = allProjects(cardId).filter((project) => {
      const other = claims.take(project);
      if (other?.running) throw projectInUse(project, other.app);
      return other === null;
    });
    const nameless = volumes ? await namelessVolumes(runner, own) : [];
    const extra = ["--remove-orphans", ...(volumes ? ["--volumes"] : [])];
    for (const project of own)
      await must(runner, "docker compose down", [...compose(project, "down", ...extra)]);
    stopProxy(data, cardId);
    // An app of before can have left a volume with the same label. Those of this app are named `<app>_<key>`
    // (`pinVolumes`), and one with an approval can hold the data of somebody else.
    const named = (volumes ? await madeFor(runner, own, "volume") : []).filter((name) =>
      name.startsWith(`${projectOf(cardId)}_`),
    );
    const approved = containments.get(data)?.hostAccess(cardId) ?? [];
    const left = [...named, ...nameless].filter((name) => !approved.includes(`volume:${name}`));
    if (left.length > 0)
      await must(runner, "docker volume rm", ["docker", "volume", "rm", "--force", ...left]);
    // Compose calls an image that it builds `<project>-<service>:latest`. One from a registry can have the label too.
    const built = (await madeFor(runner, own, "image")).filter(
      (image) => image.startsWith(`${projectOf(cardId)}-`) && /^[^/]+:latest$/.test(image),
    );
    const format = "{{.Repository}}:{{.Tag}}";
    const kept = await runner.run(["docker", "image", "ls", "--format", format, releaseRepo(cardId)]);
    for (const image of [...built, ...lines(kept.stdout)]) await runner.run(["docker", "image", "rm", image]);
    rmSync(releasesFolderOf(data, cardId), { recursive: true, force: true });
    rmSync(pendingFileOf(data, cardId), { force: true });
  });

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
  const stop = (cardId: CardId, slot: DeploySlot | null) =>
    withProjects(data, cardId, async (claims) => {
      const project = slotProject(cardId, slot);
      if (claims.take(project) === null) await down(runner, project, (text) => log(text.trim()));
    });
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
          if (pending.fromSlot !== pending.slot) await stop(cardId, pending.fromSlot);
          log(`kitshn: finished the cutover of ${cardId} to ${pending.release} after a restart.`);
        } else {
          await stop(cardId, pending.slot);
          log(`kitshn: removed the unfinished slot ${pending.slot} of ${cardId} after a restart.`);
        }
        rmSync(pendingFileOf(data, cardId), { force: true });
      }
      const now = readRecord(data, cardId);
      if (now?.strategy === "blue-green" && now.port != null && now.activePort != null) {
        const project = slotProject(cardId, now.activeSlot ?? null);
        const upstream = upstreamOf(runner, cardId, project, now.activePort, log);
        await bindProxy(data, cardId, now.port, upstream, false);
      }
    } catch (error) {
      log(`kitshn: could not recover the Compose app ${cardId}: ${errorText(error)}`);
    }
  }
}
