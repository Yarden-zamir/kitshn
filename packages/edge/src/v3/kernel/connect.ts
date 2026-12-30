import { recordMachineIcon } from "./site-meta.ts";
import { publicName } from "./shown-members.ts";
import { forgetShare, NO_END, noteOutside, openerOf, type Opener } from "./openers.ts";
import type { Brought, BroughtEvent } from "./brought-events.ts";
import { isIP } from "node:net";
import { dailyLimit } from "../plan-limit.ts";
import { KITSHN_FEATURES, LOGIN_PASSKEY_PATH, type ActiveConfig } from "@kitshn/core/active-site";
import {
  currentProjection,
  externalFacts,
  machineProjectionMode,
  type Projection,
} from "./external-projection.ts";
import { awaitsResume } from "./closed.ts";
// `/connect`: the Worker side of the one WebSocket of each daemon (docs/v3/architecture.md sections 1.2, 3 and 7).
// 1. The Durable Object sends `challenge`; the daemon signs `connectText` with its machine key (K-1704).
// 2. A daemon of protocol 4.8 or later gets `accepted`, then `grants` on accept and after each graph or reconciler
//    change (K-706), its stored plugin `state`, and the machine plugin ops that passed the one rule. An older daemon, or
//    one of another major, gets no rights, plugin state or ops until it has its update (`UpgradeDaemonMessage`, K-724).
// 3. Each daemon on another daemon release gets one `update` job per release, so no machine is stranded (K-627).
// The schemas are the daemon's own, so both sides of the wire decode the same shapes.
import {
  machineOps,
  onHostOf,
  READ_CALLS,
  RELEASE_CALLS,
} from "../../../../daemon/src/v3/driver-contracts.ts";
import { withoutButtons } from "./preview-access.ts";
import { serviceCall, servicePage, withActions } from "./service-page.ts";
import {
  CONFIGURE_OP,
  actionsOfDeploy,
  checkActions,
  checkSize,
  stillStarts,
  stoppedActions,
  type Actions,
} from "./schedules.ts";
import { SERVICE_WORKS, startOnce, type StartRow } from "./starts.ts";
import type { ReservedTargets } from "./http-action.ts";
import { RecipeActions } from "../../../../kitshn/src/v3/recipe.ts";
import {
  foundApps,
  holdServicePlace,
  markMissing,
  SERVICE_APPLY_OP,
  SERVICE_PUBLISH_OP,
  SERVICE_STARTS,
  serviceProblem,
  serviceStops,
  teardownProblem,
} from "./workload-placement.ts";
import {
  RecipeEventsSchema,
  type RecipeEvents,
  KEEPALIVE_MS,
  LEASE_MS,
  machinePolicy,
  permissionChanges,
  compileAccess,
  cardTarget,
  daemonGrants,
  DOOR_REFUSAL,
  cardPort,
  portRequires,
  atLeast,
  externalPluginOf,
  higherLevel,
  isOpName,
  ownerPlace,
  placeGrantTable,
  runsOn,
  type Card,
  type Member,
  type OpenLook,
  utcTime,
  type CardId,
  type CardIssue,
  type Graph,
  type JobId,
  type Level,
  type MemberId,
  type Requirement,
  type RouteOpName,
  isPlaceCard,
  externalCapability,
  hasCapability,
  capabilityConfig,
  runtimeConfig,
  capabilityKeys,
  machinePlace,
  linksOf,
  cardHostnames,
  workloadDriver,
  buildCacheOf,
  localNetworkOf,
  placeMesh,
  type LocalRoute,
  type LocalRouteState,
  previewOf,
  READ_AGAIN,
  type MeshProxyTarget,
  type DaemonGrants,
  type PauseMode,
  type PlaceLive,
  type BuildCacheReport,
  type PlaceMeshMode,
  type UidCheckMode,
  type SshAgain,
  sshAgainOf,
  sshFirstOf,
  UNSTATED,
  afterOf,
  isRecord,
  withHostnames,
  proxySlug,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Option, Schema } from "effect";
import {
  HOSTNAME,
  SESSION_EXPOSURE_PLUGIN,
  V3_PROTOCOL,
  isRelease,
  speaksEventJobs,
  speaksSiteCalls,
  speaksSiteMoves,
  speaksUpdateReceipt,
  speaksIdentityProjection,
  speaksCopies,
  speaksLocalNetwork,
  type LocalDoorAt,
  BundleFiles,
  EnvNames,
  speaksBundleFiles,
  doorOp,
  speaksProjectionLease,
  speaksDoors,
  speaksApprovedPorts,
  speaksExactInput,
  speaksScripts,
  speaksKnownJobs,
  type PolicyView,
  decodeDaemonMessage,
  decodeUpgradeMessage,
  FIRST_INSTALLATION,
  type CardAccess,
  type DaemonV3Message,
  type Exposure as ReportedExposure,
  type JobCommand,
  type JobOutput,
  type JobSpec,
  type LegacyWorkerMessage,
  type OpSpec,
  type Peer,
  type PlaceClient,
  type PluginReport,
  type StateScope,
  UPDATE_REASON,
  type WaitingUpdate,
  type WorkerMessage,
} from "../../../../daemon/src/v3/protocol.ts";
import { connectText, newChallenge, verifyForHosts } from "@kitshn/core/machine";
import { captureCapabilitySync, settleCapabilitySync, type CapabilityDispatch } from "./capability-sync.ts";
import { sampleSql, storageKey } from "../db/cost.ts";
import { ACTIVE_JOB_STATES, type JobKind } from "../db/schema.ts";
import {
  SESSION_HOST_PREFIX,
  jsonSchemaProblem,
  sessionHostname,
  disconnected,
  type MachineConnection,
  type TunnelReport,
  validateJsonSchema,
  type JsonSchema,
  line,
  said,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { signedOutAt, siteLoginApps } from "./content.ts";
import { MachineAccess } from "./machine-access.ts";
import { noSuchRelease } from "./ask-names.ts";
import { clientGrants } from "./client-grants.ts";
import { ACCESS_KIND } from "./kinds.ts";
import { appKey, lanCardsOf } from "../reconcile/plan.ts";
import {
  CardIdSchema,
  PluginError,
  UnconfirmedCall,
  callOp,
  stillAllowed,
  type Found,
  type Need,
  type Plugin,
  type PluginCaller,
} from "../plugins/contract.ts";
import { BEAM_OP } from "kitshn/beam";
import { sha256Hex } from "./asks.ts";
import { hostAccessOf } from "./deploy.ts";
import { passesOn } from "../plugins/machine-contracts.ts";
import { retiredOp } from "../plugins/registry.ts";
import {
  NEVER_CAME,
  OTHER_COMPUTER,
  endJob,
  endUnheard,
  jobEvent,
  startedJob,
  UnconfirmedJobRequest,
} from "./exec.ts";
import {
  STATS_TIMEOUT_MS,
  applyCardHealth,
  applyCardHealthSync,
  recordCardIssue,
  syncCardIssues,
  type StatsRuntime,
  reportedCard,
} from "./stats.ts";
import { gatewayRoutes, readRoutes } from "./gateway-routes.ts";
import type { MachineLive, MachineSays } from "./machine-copies.ts";
import { endsByItself, type MachineUpdate } from "./waits.ts";
import { machineZoneRefusal, pauseModeOf } from "./op.ts";
import { COMPOSE_BUNDLE_OP } from "./starts.ts";
import {
  dropRevokedGates,
  OWN_SHARES,
  type Basis,
  preparePass,
  lookEndsAt,
  sessionOnApprovals,
  revokedJobs,
  type Holds,
  sessionUrls,
  storePass,
  type RedeemResult,
  type StoreEnv,
  allOf,
  SCRIPT_UPDATE,
} from "./passes.ts";
import { executionContext, type Broadcast } from "./events.ts";
import { openLooks } from "./looks.ts";
import { cardTitle, findLeaf, loadGraph, daemonCaller } from "./graph.ts";
import { unattendedGraph } from "./unattended.ts";
import {
  DAEMON_EXPOSURES_KIND,
  claimedHostnames,
  claimsOf,
  daemonTunnels,
  exposureScopeKey,
  ingressOf,
  type DaemonTunnel,
} from "./hosts.ts";
import { claimRequirements, type Claimer } from "./zones.ts";
import { startNeed } from "./app-rights.ts";
import { pluginServesCard } from "./plugin-capabilities.ts";
import { writeDeployedCapability } from "./capability-hooks.ts";
import { syncPlaceSets } from "./place-sets.ts";
import type { EventEngine } from "./pubsub.ts";
import { PROXY_CALL_OP, proxyConfigOf, proxyPath } from "../plugins/proxy.ts";

export { DAEMON_EXPOSURES_KIND, daemonTunnels, type DaemonTunnel };

/** Every daemon socket has this tag. A colon cannot be part of a Member id, so no tab tag equals it. */
export const DAEMON_TAG = "kitshn:connect";
export const placeTag = (placeId: string) => `kitshn:place:${placeId}`;

/** Closed by the Worker: the daemon sent what the protocol does not allow. The daemon uses the same code. */
export const PROTOCOL_ERROR = 4400;
/** A newer connection of the same machine replaced this one. */
export const REPLACED = 4001;
/** A cold kernel waits this long for its first listing of Cloudflare. A listing usually takes some hundred ms. */
const FIRST_LISTING_MS = 2000;
/** Somebody waits for the start of a Session, so that waits only this long. */
const SESSION_LISTING_MS = 300;
/** Another computer takes the place of this one, so its access ended. */
export const KEY_CHANGED = 4005;

/**
 * A machine op that gets no `result` in this time fails. Known limit: one fixed bound for every op; a long
 * `compose.rollback` can need more. Revisit when the daemon reports progress for an op.
 */
/** The longest list of config issues that a refused deploy names, so a big config never makes a huge error. */
const MAX_CONFIG_ISSUES_CHARS = 2000;
export const MACHINE_CALL_TIMEOUT_MS = 10 * 60 * 1000;
/** A piece of the output of a Job, and the time that a machine has for one. */
export const OUTPUT_PIECE_BYTES = 64 * 1024;
export const OUTPUT_PIECE_MS = 30_000;
/** After this long, a read answers with the pieces that it has. */
const OUTPUT_MOST_MS = 10_000;

export interface ConnectConfig {
  /** K-1209: the hosts that a daemon may sign: the admin host, then the old one during a host move. */
  readonly hosts: readonly string[];
  /** K-627: the release that a daemon on another release updates to. */
  readonly release: string;
  /** The SHA-256 of each daemon file of that release. A machine installs only the file that it names. */
  readonly sums?: Readonly<Record<string, string>>;
  /** A Worker update can change policy even when the daemon stays on the same release. */
  readonly workerVersion?: string;
  /** The id that Cloudflare gave this version of the Worker (`Deployment.id`). */
  readonly kernel?: string;
  /** K-627: false keeps every daemon on its release: none gets an `update` job. Missing counts as true. */
  readonly upgradeLegacy?: boolean;
  /** The Access team of the `access` push (K-1723). Missing or empty: daemons get no `access` push. */
  readonly teamDomain?: string;
  readonly listAccessApps?: () => Promise<readonly unknown[]>;
  /** K-414: the hook token client id of each card that a hook may call now (`KITSHN_HOOK_CLIENT_ID`). */
  readonly hookClientIds?: (graph: Graph, now: number) => ReadonlyMap<CardId, string>;
  /** Throws why a card may not hold these hostnames, before a machine deploy that names them (`deploy.start` too). */
  readonly validateHostnames?: (cardId: CardId, hostnames: readonly string[], viewer: MemberId) => void;
  /** The hosts and zones of kitshn itself, which no `http` Action calls. */
  readonly reservedTargets?: () => ReservedTargets;
  /** The Actions that a service brings. The card gets them once the start of this Job ended well. */
  readonly brings?: {
    begin(
      start: Pick<StartRow, "card_id" | "job" | "op" | "caller" | "approval">,
      actions: Actions | null,
      events: readonly BroughtEvent[],
    ): void;
    /** The subscriptions of the recipe, where several people decide about them. */
    events(caller: MemberId, events: RecipeEvents): Brought | null;
    land(job: string): void;
    end(job: string): void;
  };
  /** The DNS zone of tunnel exposures that daemons report. Missing or empty: the Worker takes none (fails closed). */
  readonly zone?: string;
  /** K-1111, K-817: further DNS zones from `KITSHN_ZONES` whose apex and subdomains cards may expose. */
  readonly extraZones?: readonly string[];
  /** Hostnames that the Worker serves itself besides `hosts`, so no daemon exposure can claim them. */
  readonly reservedHosts?: readonly string[];
  /** The name of this Worker at Cloudflare. Missing: no machine reaches a Site at Cloudflare. */
  readonly edgeScript?: string;
}

/** Capability 5: the `plugin_kv` kind of the plugin states of machines. The scope key is `<placeId>/<plugin>`. */
export const PLUGIN_STATE_KIND = "plugin-state";
/**
 * Capability 5: the `plugin_kv` kind of the shared plugin states, which every machine gets. The scope key is
 * `<plugin>`. Its own kind, so no place id can collide with it.
 */
export const PLUGIN_SHARED_STATE_KIND = "plugin-state-shared";
/** Capability 5: a plugin state holds at most this much JSON. */
export const PLUGIN_STATE_MAX_BYTES = 256 * 1024;

/** What a tunnel exposure of a daemon may claim. */
export interface ExposureRules {
  /** The primary DNS zone of tunnel hostnames (`*.<zone>`); null takes none. */
  readonly zone: string | null;
  /** K-1111, K-817: further DNS zones (`<extra>` or `*.<extra>`). */
  readonly extraZones?: readonly string[];
  /** The hosts of kitshn itself. */
  readonly reserved: ReadonlySet<string>;
  /** The hostnames that other cards hold already, and their card. */
  readonly claimed: ReadonlyMap<string, CardId>;
  /** Why the machine may not claim this hostname for this card under its zone card (zones.ts), or null. */
  readonly zoneRefusal?: (cardId: CardId, hostname: string) => string | null;
}

/**
 * Why a card may not hold `hostname` on a tunnel, or null when it may: a DNS name inside the primary zone
 * (`*.<zone>`) or a further zone of `KITSHN_ZONES` (`<extra>` or `*.<extra>`, K-817) that is no host of kitshn.
 * Without a primary zone only attached publishing domains qualify. `reserved` holds lowercase hosts.
 */
export function tunnelHostProblem(
  hostname: string,
  zone: string | null,
  reserved: ReadonlySet<string>,
  extraZones: readonly string[] = [],
): string | null {
  const host = hostname.toLowerCase();
  const inZone = zone?.toLowerCase() ?? null;
  if (inZone === null && !extraZones.length)
    return "this kitshn names no zone, so it takes no tunnel exposure";
  if (!HOSTNAME.test(host)) return `${host} is no DNS name`;
  const inPrimary = inZone !== null && host.endsWith(`.${inZone}`);
  const inExtra = extraZones.some((extra) => {
    const z = extra.toLowerCase();
    return host === z || host.endsWith(`.${z}`);
  });
  if (!inPrimary && !inExtra) return `${host} is not inside ${inZone ?? "a publishing domain"}`;
  if (reserved.has(host)) return `${host} is a host of kitshn itself`;
  if (isSessionHost(host)) return `${host} is a session host of a machine (${SESSION_HOST_PREFIX}*)`;
  return null;
}

/** Whether a hostname is a session host of a machine (`sessionHostname`). Only the daemon of that machine holds it. */
export const isSessionHost = (hostname: string) => hostname.toLowerCase().startsWith(SESSION_HOST_PREFIX);

/** A tunnel exposure that the Worker did not take, and why. `hostname` is lowercase. */
export interface DroppedExposure {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly reason: string;
}

/**
 * The tunnel exposures of the daemon of `placeId` that the Worker takes, and why it drops each other one. A tunnel
 * exposure needs a card that runs on that place and a hostname inside the zone that no other card, no host of kitshn
 * and no earlier exposure of the same report holds. Hostnames compare in lowercase. Known limit: `dns` exposures (the
 * `ports` plugin) stay out until the reconciler makes machine DNS records; revisit with the ports plugin cutover.
 */
export function acceptExposures(
  graph: Graph,
  placeId: CardId,
  reported: readonly ReportedExposure[],
  rules: ExposureRules,
  plugin?: string,
): { readonly accepted: DaemonTunnel[]; readonly dropped: DroppedExposure[] } {
  // The session host of the machine (K-637): only the daemon's own bucket claims it, for its own place
  // card. No card body and no other exposure can hold it, so no claim stands in its way.
  const sessionHost =
    plugin === SESSION_EXPOSURE_PLUGIN && rules.zone !== null ? sessionHostname(placeId, rules.zone) : null;
  const claimed = new Map([...rules.claimed].map(([host, cardId]) => [host.toLowerCase(), cardId]));
  const reserved = new Set([...rules.reserved].map((host) => host.toLowerCase()));
  const taken = new Set<string>();
  const accepted: DaemonTunnel[] = [];
  const dropped: DroppedExposure[] = [];
  for (const exposure of reported) {
    if (exposure.kind !== "tunnel") continue;
    const { cardId, service } = exposure;
    const hostname = exposure.hostname.toLowerCase();
    if (sessionHost !== null && hostname === sessionHost && cardId === placeId && !taken.has(hostname)) {
      taken.add(hostname);
      accepted.push({ cardId, hostname, service });
      continue;
    }
    const owner = claimed.get(hostname);
    const problem = !runsOn(graph, cardId, placeId)
      ? `the card ${cardId} does not run on ${placeId}`
      : (tunnelHostProblem(hostname, rules.zone, reserved, rules.extraZones) ??
        (owner !== undefined && owner !== cardId
          ? `${hostname} belongs to the card ${owner}`
          : taken.has(hostname)
            ? `${hostname} is in the report twice`
            : (rules.zoneRefusal?.(cardId, hostname) ?? null)));
    if (problem !== null) {
      dropped.push({ cardId, hostname, reason: problem });
      continue;
    }
    taken.add(hostname);
    accepted.push({
      cardId,
      hostname,
      service,
      ...(plugin === "site" && exposure.siteSocket ? { siteSocket: exposure.siteSocket } : {}),
      ...(plugin === "localhost" && exposure.approved ? { approved: exposure.approved } : {}),
    });
  }
  const order = (tunnel: DaemonTunnel) => `${tunnel.cardId} ${tunnel.hostname}`;
  return {
    accepted: accepted.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0)),
    dropped,
  };
}

/**
 * The machine of a place card, as the in-place importer (`body.machine`, the v2 `Machine`) and `POST /join/exchange`
 * (join.ts) write it. A place card without it cannot connect.
 */
const PlaceMachine = Schema.Struct({
  machine: Schema.Struct({
    /** Missing: the machine was cut off, and no computer connects as it until one uses a new join code. */
    clientId: Schema.optionalKey(Schema.String),
    /** The Member that made the join code (join.ts). Machines that joined before it was recorded have none. */
    joinedBy: Schema.optionalKey(Schema.String),
    /** Whether the joiner proved a passkey when creating the join code. */
    joinedPasskey: Schema.optionalKey(Schema.Boolean),
    /** K-107: the Access service token of the machine, which Access policies name. */
    serviceTokenId: Schema.optionalKey(Schema.String),
    /** K-603: the remotely managed tunnel of the machine. */
    tunnelId: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("public"),
          publicKey: Schema.String,
          fingerprint: Schema.String,
        }),
        // No computer has the key of this machine: it was cut off, or an older kitshn reset its key (K-1708).
        Schema.Struct({ kind: Schema.Literal("waiting") }),
      ]),
    ),
  }),
});
const decodePlaceMachine = Schema.decodeUnknownOption(PlaceMachine);

/** The machine of every place card that has one. */
export function placeMachines(graph: Graph): ReadonlyMap<CardId, (typeof PlaceMachine.Type)["machine"]> {
  const machines = new Map<CardId, (typeof PlaceMachine.Type)["machine"]>();
  for (const card of graph.cards.values()) {
    if (!isPlaceCard(card)) continue;
    const place = decodePlaceMachine(capabilityConfig(card, "place"));
    if (Option.isSome(place)) machines.set(card.id, place.value.machine);
  }
  return machines;
}

interface MachineKey {
  readonly publicKey: string;
  readonly fingerprint: string;
}

/**
 * K-1714: the place leaf of the machine that holds this Access service token, or null. A machine with no key (K-1708)
 * acts as no one, so a revoked key also stops its service token.
 */
export function machineMember(graph: Graph, clientId: string): MemberId | null {
  const place = placeOfClient(graph, clientId);
  return place === null || place.key === null ? null : findLeaf(graph, "place", place.placeId);
}

/** The place card whose machine holds this Access service token, and its key (null: it has none yet, K-1708). */
export function placeOfClient(
  graph: Graph,
  clientId: string,
): { readonly placeId: CardId; readonly key: MachineKey | null } | null {
  for (const [placeId, machine] of placeMachines(graph))
    if (machine.clientId === clientId)
      return { placeId, key: machine.key?.kind === "public" ? machine.key : null };
  return null;
}

/** How the daemon of a place is connected (`ConnectBridge.report`). */
export interface MachineReport {
  readonly connection?: MachineConnection;
  readonly protocol: "v3" | "legacy" | "offline";
  readonly version: string | null;
  /** The platform and architecture that the daemon reported, such as `win32 x64`. */
  readonly os: string | null;
  readonly plugins: readonly PluginReport[];
}

/** What the plugins of a status may take of the 16 KiB that a Durable Object keeps per socket (`serializeAttachment`). */
const PLUGINS_ATTACHMENT_BYTES = 12 * 1024;

const stripAccepts = (plugins: readonly PluginReport[]) =>
  plugins.map(({ accepts: _accepts, ...plugin }) => plugin);

const stripPluginExtras = (plugins: readonly PluginReport[]) =>
  plugins.map(({ accepts: _accepts, issues: _issues, ...plugin }) => plugin);

/**
 * The plugins of a status as the socket attachment keeps them. Drop accepts are capped per plugin (protocol.ts), but
 * many external plugins — or non-Latin1 text, which V8 structured-clone stores at 2 bytes per UTF-16 code unit — can
 * still pass the 16 KiB limit; then accepts (and if still over, issue declarations) go, so the rest
 * of the report still lands.
 */
export function fitAttachment(plugins: readonly PluginReport[]): readonly PluginReport[] {
  if (JSON.stringify(plugins).length * 2 <= PLUGINS_ATTACHMENT_BYTES) return plugins;
  const withoutAccepts = plugins.some((plugin) => plugin.accepts !== undefined)
    ? stripAccepts(plugins)
    : plugins;
  if (JSON.stringify(withoutAccepts).length * 2 <= PLUGINS_ATTACHMENT_BYTES) {
    if (withoutAccepts !== plugins)
      console.warn(
        "the drop accepts of a machine pass the socket attachment budget; the map gets none of them",
      );
    return withoutAccepts;
  }
  console.warn("plugin metadata of a machine passes the socket attachment budget; stripping optional fields");
  return stripPluginExtras(withoutAccepts);
}

const LastReport = Schema.Struct({
  at: Schema.Number,
  version: Schema.NullOr(Schema.String),
  /** The version of the kernel that heard it. */
  kernel: Schema.optional(Schema.String),
  /** The machine trusts an SSH key that kitshn had before. */
  sshAgain: Schema.optional(Schema.Boolean),
});
const decodeLastReports = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, LastReport)),
);

/**
 * How long a machine may be silent. It pings every `KEEPALIVE_MS` and connects again after a ping without an answer, so
 * one that is up is never this late, also not during an update of itself.
 */
export const SILENT_MS = 2.5 * KEEPALIVE_MS;
/** The same while no ping of its connection is known. Then only its reports count, and one comes each minute. */
const SILENT_REPORT_MS = 2.5 * 60_000;

/** So long after its connection a machine may still have to say where its Sessions come in. */
const SESSION_HOST_REPORT_MS = 10_000;

export const OFFLINE: MachineReport = { protocol: "offline", version: null, os: null, plugins: [] };

const sshAgainView = (again: Attachment["sshAgain"]) =>
  typeof again === "object" && again !== null ? { sshAgain: again } : {};

/** What a daemon socket keeps across hibernation. */
interface Attachment {
  readonly generation?: string;
  readonly tunnel?: TunnelReport;
  /** The update that the daemon said to wait with. null: it waits with none. Missing: it is too old to say. */
  readonly update?:
    | (Pick<MachineUpdate, "count" | "open"> & {
        readonly since: number;
        /** `endsByItself`, when the daemon said it. */
        readonly ends?: boolean;
      })
    | null;
  /** The daemon has an update, and did not say yet what is open there. Its next report ends this. */
  readonly updateTold?: true;
  readonly lastSeen?: number;
  /** The silence that kitshn noted (`lookForSilent`): when the machine last spoke before it. */
  readonly silent?: number;
  /** The version of the kernel that heard the report of `lastSeen`. */
  readonly kernel?: string;
  readonly placeId: CardId;
  readonly challenge: string;
  /** When its answer passed. Missing on a socket from before kitshn kept it. */
  readonly acceptedAt?: number;
  /**
   * `keyless`: only legacy daemons send status without a key (K-1708). `v3` and `legacy`: the answer
   * passed, and its protocol chose the path.
   */
  readonly phase: "challenged" | "keyless" | "v3" | "legacy";
  /** Protocol 4.11: what the machine said about the copies of kitshn. Missing: nothing since the last wake. */
  readonly copies?: MachineSays;
  /** The protocol of the `answer`. Missing on a socket that hibernated before it was kept; it reads as 3.0. */
  readonly protocol?: string;
  readonly version: string | null;
  readonly os?: string | null;
  /** K-638: the OS user of the daemon, from its `status`. */
  readonly user?: string | null;
  readonly sshReady?: boolean | null;
  /** What its SSH server needs before kitshn can log in again. Before 28 Dec 2026 only whether it needs it. */
  readonly sshAgain?: SshAgain | boolean | null;
  /** What it needs before the first login. */
  readonly sshFirst?: SshAgain | null;
  readonly mesh?: PlaceMeshMode;
  /** Where the machine takes direct Sessions. Only `invite` tells it, together with a Pass. */
  readonly local?: LocalDoorAt | null;
  readonly uidCheck?: UidCheckMode;
  readonly composeGuard?: boolean;
  readonly buildCache?: BuildCacheReport;
  readonly plugins: readonly PluginReport[];
  readonly revision?: number;
  readonly expiresAt?: number;
  readonly applied?: number;
  readonly supportsLeaseExtend?: boolean;
  readonly policyEpoch?: string;
  readonly policyConfig?: string;
  readonly nextTransitionAt?: number | null;
  readonly observeAccess?: boolean;
  readonly accessEvidence?: string | null;
  /** The hash of the last `events` push. */
  readonly eventsHash?: string;
  /** Whether the daemon reported a local runtime for pinned recipe functions on `deliveries.claim`. */
  readonly pinnedRecipes?: boolean;
  /**
   * K-627: the release of the last `update` job on this socket. `true` is the shape of a socket that hibernated before
   * the release was kept; it is not equal to any release, so the next Worker release sends its `update` job again.
   */
  readonly updateSent: boolean | string;
  /** The release whose update the daemon said to have failed, until this socket gets it again. */
  readonly updateFailed?: string;
}

/**
 * K-627: the `meta` key of the last `update` job that a place's daemon has (`{ release, id }`). Written once the
 * daemon says so, or on send for an older daemon, which cannot say it. So a lost `jobResult` after a roll-back (K-629)
 * stops instead of looping, and a job that went into a dead connection goes out again. Matched by place, so a result
 * arriving after a reconnect still clears the row on failure.
 * Known limit: the row stays when its place goes. Revisit if a manual daemon-update op or per-place meta cleanup is
 * added.
 */
const installedKey = (placeId: CardId) => `daemon-update:${placeId}` as const;
/** Another computer took the place of this machine, so an update that the old one got says nothing about it. */
export const forgetUpdate = (sql: SqlStorage, placeId: CardId) =>
  store.deleteMeta(sql, installedKey(placeId));

function readUpdateAttempt(
  sql: SqlStorage,
  placeId: CardId,
): { readonly release: string; readonly id: number } | null {
  const raw = store.getMeta(sql, installedKey(placeId));
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { release?: unknown }).release === "string" &&
      typeof (parsed as { id?: unknown }).id === "number"
    )
      return { release: (parsed as { release: string }).release, id: (parsed as { id: number }).id };
  } catch {
    // A bare release string written by an older build has no job id.
  }
  return { release: raw, id: -1 };
}

const largeSince = (
  { lostMs, changedMs }: { readonly lostMs?: number; readonly changedMs?: number },
  now: number,
): NonNullable<TunnelReport["large"]> => ({
  ...(lostMs === undefined ? {} : { lostSince: now - lostMs }),
  ...(changedMs === undefined ? {} : { changedAt: now - changedMs }),
});
/**
 * An update waits, and all that is open there ends by itself. With a terminal open, holding runs back would not bring it
 * any closer.
 */
const updatesFirst = (attachment: Attachment | undefined): boolean =>
  attachment?.updateTold === true || attachment?.update?.ends === true;

const waitingSince = ({ waitedMs, count, open }: WaitingUpdate, now: number) => ({
  since: now - waitedMs,
  count,
  open,
});

function evidence(a: Attachment): MachineConnection {
  return {
    agent: a.phase === "v3" ? "connected" : "legacy",
    generation: a.generation ?? null,
    tunnel: a.tunnel ?? null,
    ...(a.tunnel ? { tunnelAgeMs: Math.max(0, Date.now() - a.tunnel.observedAt) } : {}),
    lastSeen: a.lastSeen ?? null,
  };
}

const attachmentOf = (socket: WebSocket) => socket.deserializeAttachment() as Attachment | null;

/**
 * Keeps what a daemon reported with its socket, and returns what was kept. Structured-clone overhead can still pass the
 * 16 KiB on an edge-case shape. Then first the names of the open Jobs go, so only their number stays, and then the drop
 * accepts.
 */
function keep(socket: WebSocket, report: Attachment): Attachment {
  const smaller: ((report: Attachment) => Attachment)[] = [
    (each) => (each.update ? { ...each, update: { ...each.update, open: [] } } : each),
    (each) => ({ ...each, plugins: stripAccepts(each.plugins) }),
  ];
  for (let next = report; ;) {
    try {
      socket.serializeAttachment(next);
      return next;
    } catch (error) {
      const less = smaller.shift();
      if (less === undefined) throw error;
      console.warn("The report of a machine passes the socket attachment budget; storing less of it", error);
      next = less(next);
    }
  }
}

const AnswerMessage = Schema.Struct({
  type: Schema.Literal("answer"),
  signature: Schema.String,
  /** A daemon before K-724 names no protocol; it reads as protocol 2. */
  protocol: Schema.optionalKey(Schema.String),
});
const decodeAnswer = Schema.decodeUnknownOption(AnswerMessage);

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const send = (socket: WebSocket, message: WorkerMessage | LegacyWorkerMessage) =>
  socket.send(JSON.stringify(message));

/** The input part that picks the target card of a machine op; the daemon decodes the rest itself. */
const MachineTarget = Schema.Struct({ cardId: CardIdSchema });
const decodeTarget = Schema.decodeUnknownOption(MachineTarget);
const Address = Schema.String.check(Schema.isPattern(HOSTNAME));
const decodeAddresses = Schema.decodeUnknownOption(
  Schema.Struct({
    hostname: Schema.optionalKey(Address),
    hostnames: Schema.optionalKey(Schema.Array(Address).check(Schema.isMaxLength(5))),
  }),
);
/** The ops of a daemon that start a service with the addresses in their input. */
const ADDRESS_OPS: ReadonlySet<string> = new Set([SERVICE_APPLY_OP, SERVICE_PUBLISH_OP]);
/** What a request says of its bundle, so an approval covers it. */
const NamedBundle = Schema.Struct({ files: BundleFiles, envNames: EnvNames });
/**
 * The addresses that a machine deploy names, or null when it names none. `invalid`: the daemon would refuse them, or it
 * would not read them, and then the card alone would change.
 */
function namedAddresses(name: string, rawInput: unknown): readonly string[] | "invalid" | null {
  if (!ADDRESS_OPS.has(name)) return null;
  const decoded = decodeAddresses(rawInput);
  if (Option.isNone(decoded)) return "invalid";
  const { hostname, hostnames } = decoded.value;
  // The daemon reads only the list, which may give up the last address.
  return hostname === undefined ? (hostnames ?? null) : "invalid";
}
/** What a request with several approvals says about these, and why some of them ask nobody. */
const FOUND = {
  "ports.open_door": (): Found => ({
    says: [
      line.decides(
        "Everybody behind that address reaches the port, such as everybody in the same home or office.",
      ),
      line.decides("What answers there often asks for no password."),
    ],
    lost: "What somebody does over the port stays.",
  }),
  "localhost.share": (input: unknown, _ingress: unknown, addresses: readonly string[]): Found => ({
    says: [
      ...addresses.flatMap((each) =>
        isRecord(input) && input["hostname"] !== each
          ? [line.decides(`The card has the address ${each} too, and it opens with this one.`)]
          : [],
      ),
      line.decides("Whoever may open this card reaches the program behind the port at that address."),
      line.decides("Such a program often asks for no password, and can show the files of its folder."),
    ],
    lost: "What somebody does there stays.",
  }),
  [BEAM_OP]: (input: unknown): Found => {
    // Without it, the approvals would also count for another file with this name.
    if (!isRecord(input) || typeof input["sha256"] !== "string")
      throw new PluginError(
        "invalid",
        "Name the SHA-256 of the file, so that the approvals are for this file.",
      );
    return {
      says: [
        line.decides("It goes into the inbox folder of the machine. Nothing opens it there."),
        line.decides("kitshn does not see what is in the file."),
      ],
    };
  },
  // The approvals are for the port that is open there now. Another one on the same card is another question.
  "localhost.stop": (_input: unknown, open: string | undefined): Found => ({
    says: [
      line.decides("Nobody reaches the port at its address any more. The program behind it goes on."),
      ...(open ? [line.decides(said`Open there now: ${open}`.text)] : []),
    ],
  }),
} as const;

const DOOR_OP = "ports.open_door";
const LOCAL_PORT_OP = "localhost.share";
const isDoor = (look: OpenLook): look is OpenLook & { readonly from: string } =>
  look.terminal === DOOR_OP && look.from !== undefined;

const decodeShare = Schema.decodeUnknownOption(machineOps["localhost.share"].input);
const decodePort = Schema.decodeUnknownOption(machineOps["ports.set"].input);
const decodeEvents = Schema.decodeUnknownOption(RecipeEventsSchema);
const decodeActions = Schema.decodeUnknownOption(RecipeActions);
const decodePublish = Schema.decodeUnknownOption(machineOps["service.publish"].input, {
  onExcessProperty: "error",
});

/** The job kinds that a `call` op of a machine plugin records, by its short name. `remove` is the teardown of a card. */
const MACHINE_CALL_JOBS: Readonly<Record<string, JobKind>> = {
  deploy: "deploy",
  rollback: "rollback",
  restart: "restart",
  backup: "backup",
  restore: "restore",
  teardown: "teardown",
  remove: "teardown",
};

/**
 * The job kind of a `call` op of a machine plugin. The daemon reports no job kind, so the rule is its short name
 * (`compose.rollback` → `rollback`). A command on a machine is no machine op: `exec.*` are kernel ops (exec.ts).
 */
const jobOf = (short: string): JobKind | undefined =>
  Object.hasOwn(MACHINE_CALL_JOBS, short) ? MACHINE_CALL_JOBS[short] : undefined;

/** What waits for a machine starts after this time at the latest, also when it does not say which Jobs it knows. */
const SETTLE_MS = 15_000;
const LOOK_AT_JOB = "Look at that Job before you try again.";
/** Whoever repeats the command of a release gets its next step, and one that happened already changes nothing. */
const RELEASE_STEPS: ReadonlySet<string> = new Set([
  "site.check_shapes",
  "site.take",
  "site.activate_release",
]);

interface PendingCall {
  /** The connection that it went out on. No other one brings its answer. */
  socket: WebSocket;
  readonly unanswered: (reason: string) => void;
  /** Sends a read again, on a new connection. Null: nobody knows whether the machine did it already. */
  readonly again: ((on: WebSocket) => void) | null;
  readonly placeId: CardId;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** What the bridge asks of the Durable Object for Sessions (section 3). */
export interface SessionHooks {
  /** Whether a used request of combined approvals still holds (`Holds`). Missing: this kitshn has none. */
  readonly holds?: Holds;
  /** Several people approved a port, for this IP address or at an address of its own. Answers until when it is open. */
  readonly opens?: (request: string, from?: string) => number;
  /** `session-redeem` (passes.ts `redeemPass`). */
  readonly redeem: (
    placeId: CardId,
    message: Extract<DaemonV3Message, { type: "session-redeem" }>,
    protocol: string,
  ) => Promise<RedeemResult>;
  /** The OpenSSH public key line of the SSH CA of this machine; null when kitshn keeps no secret. */
  readonly sshCaPublicKey: (placeId: CardId) => Promise<string | null>;
}

/** The short name of the bundle deploy of a machine driver, which only `deploy.start` or `release.bundle` opens. */
const DEPLOY_BUNDLE_OP = "deploy_bundle";
/** The rollback of a Compose app, which gets its env from the stores when the caller sends none (#384). */
const COMPOSE_ROLLBACK_OP = "compose.rollback";

/** The close reason of the Sessions of a Job whose Wire went away, and of every Session in a lockdown. */
export const REVOKED_REASON = "revoked";
export const LOCKDOWN_REASON = "lockdown";
/** An update that is on its way for less time than this is no news. */
const UPDATE_STARTS_MS = 5 * 60_000;

/**
 * A5: the Job kinds that live in the daemon process itself, with no job-shim: a dial Session (`exec.ssh`,
 * `exec.forward`, `ports.connect`) or a Session of a plugin op. A restart of the daemon ends them.
 */
const IN_DAEMON_JOB_KINDS: readonly JobKind[] = ["exec.ssh", "exec.forward", "ports.connect", "session"];
/** The `meta` key of the `bootId` that the daemon of a place sent last. */
const bootKey = (placeId: CardId) => `daemon-boot:${placeId}` as const;
/** The `meta` key of the `installation` that the daemon of a place sent last. */
export const installationKey = (placeId: CardId) => `daemon-installation:${placeId}` as const;

/** A single statement fences graph writes and all other policy inputs, even after hibernation. */
function policyEpoch(sql: SqlStorage) {
  return sql
    .exec<{ epoch: string | null }>(
      `SELECT
    (SELECT value FROM meta WHERE key='graph_revision') || ':' ||
    (SELECT value FROM meta WHERE key='policy_epoch') AS epoch`,
    )
    .one().epoch;
}

/**
 * The daemon sockets of one Durable Object. Socket state lives in attachments, so it survives hibernation. Waiting
 * calls live in memory: a request that waits on them keeps the object awake.
 */
export class ConnectBridge {
  // If the DO hibernates before an acknowledgement, the next refresh captures pending work again.
  private readonly pending = new WeakMap<
    WebSocket,
    {
      revision: number;
      projectionRevision: string | undefined;
      dispatch: CapabilityDispatch;
      revoked: readonly JobId[];
    }
  >();
  private readonly calls = new Map<string, PendingCall>();
  readonly machineAccess: MachineAccess | undefined;
  private accessGraph: Graph | undefined;
  /** The wait for the first listing (`firstListing`). Null: it is over, or there was none. */
  private listing: Promise<void> | null | undefined;

  private readonly holds: Holds = (on, at) => this.sessions.holds?.(on, at) ?? false;
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly config: ConnectConfig,
    /** Pushes `job.updated` when a daemon reports the end of a job. */
    private readonly publish: (events: readonly Broadcast[]) => void,
    /** The stored daemon exposures changed: the reconciler runs, then daemons get their new `access` push. */
    private readonly exposuresChanged: () => void = () => {},
    /** The last socket of a place that was online closed, so its machine is offline now. */
    private readonly wentOffline: (placeId: CardId) => void = () => {},
    private readonly sessions: SessionHooks = {
      redeem: async () => ({ ok: false, error: "This kitshn takes no Sessions." }),
      sshCaPublicKey: async () => null,
    },
    /** A job that `sendJob` sent ended (a Compose bundle deploy writes its release state). */
    private readonly jobDone: (job: store.Job) => void = () => {},
    /** The production env of an app as a caller may read it from the stores, for a rollback with no env (#384). */
    private readonly appEnv: (
      cardId: CardId,
      caller: { readonly memberId: MemberId; readonly passkey: boolean; readonly preview?: boolean },
    ) => Promise<StoreEnv> = async () => ({ values: {}, secretKeys: [] }),
    /** The machine is online again: on a new connection, or it speaks again on the one that it had. */
    private readonly cameOnline: (
      placeId: CardId,
      connected: boolean,
      /** The starts that never came to it, or to the computer before it. */
      missed?: readonly JobId[],
    ) => void = () => {},
    /** A daemon of the place reported a boot id that kitshn has not heard: its daemon started (a boot or a login). */
    private readonly startedDaemon: (placeId: CardId) => void = () => {},
    /** The event engine, for the `events` push; null pushes none. */
    private readonly events: EventEngine | null = null,
    /** Newly shown card issues that should trigger lock-screen-safe Web Push (`notifyCardIssues`). */
    private readonly onCardIssues: (
      entries: readonly { readonly cardId: CardId; readonly added: readonly CardIssue[] }[],
    ) => void = () => {},
    /** The copies of kitshn on the one chosen machine (machine-copies.ts). */
    private readonly copies: {
      /** A machine connected. `computer`: the ID that its daemon gave itself. */
      connected(placeId: CardId, computer: string | undefined): void;
      said(placeId: CardId, says: MachineSays): void;
    } = { connected() {}, said() {} },
    /** A machine fell silent with its connection open, so its work goes to the others. */
    private readonly fellSilent: () => void = () => {},
  ) {
    if (config.listAccessApps)
      this.machineAccess = new MachineAccess(this.ctx.storage.sql, config.listAccessApps, (read) => {
        this.ctx.waitUntil(
          read.then((changed) => {
            if (changed) {
              // Provider proof changes need not involve a cf_objects write.
              store.putMeta(this.ctx.storage.sql, "policy_epoch", crypto.randomUUID());
              return this.pushGrants(externalFacts(this.ctx.storage.sql), Date.now());
            }
          }),
        );
      });
  }

  /** Whether Cloudflare confirmed that an address leads to this Worker (`routedScripts`). */
  private leadsHere(sql: SqlStorage): (host: string) => boolean {
    const { edgeScript } = this.config;
    return (host) => edgeScript !== undefined && routedScript(sql, host) === edgeScript;
  }

  /** The hosts of kitshn itself, in lowercase: no daemon exposure and no address of the direct path may name one. */
  private reservedHosts(): ReadonlySet<string> {
    return new Set(
      [...this.config.hosts, ...(this.config.reservedHosts ?? [])].map((host) => host.toLowerCase()),
    );
  }

  /**
   * When this connection last said anything. The Durable Object answers the pings of a machine without waking up, and
   * keeps the time of the last one.
   */
  private heardOn(socket: WebSocket, { lastSeen }: Attachment): { ping: number | null; at: number | null } {
    const ping = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? null;
    return { ping, at: ping === null ? (lastSeen ?? null) : Math.max(ping, lastSeen ?? 0) };
  }

  /**
   * When the machine behind an open connection last spoke before it fell silent, such as a laptop that sleeps. Null: it
   * still speaks. Cloudflare can take long to close such a connection. A daemon from before protocol 4.8 may ping in
   * another way, so it never counts as silent.
   */
  private silentSince(socket: WebSocket, attachment: Attachment): number | null {
    if (attachment.phase !== "v3") return null;
    const { ping, at } = this.heardOn(socket, attachment);
    return at !== null && Date.now() - at > (ping === null ? SILENT_REPORT_MS : SILENT_MS) ? at : null;
  }

  /** `silentSince` for an answer that somebody gets. Its return takes that answer back, so each silence is noted once. */
  private isSilent(socket: WebSocket, attachment: Attachment): boolean {
    const since = this.silentSince(socket, attachment);
    if (since !== null && since !== attachment.silent) this.lookSoon();
    return since !== null;
  }

  private looks = false;
  /** After the caller, because a read must not change anything on its way. */
  private lookSoon() {
    if (this.looks) return;
    this.looks = true;
    this.ctx.waitUntil(
      Promise.resolve().then(() => {
        this.looks = false;
        this.lookForSilent();
      }),
    );
  }

  /** The connections of a machine that passed the challenge. */
  private passed(placeId: CardId) {
    return this.ctx.getWebSockets(placeTag(placeId)).flatMap((socket) => {
      const attachment = attachmentOf(socket);
      return socket.readyState === WebSocket.OPEN && attachment !== null && attachment.phase !== "challenged"
        ? [{ socket, attachment }]
        : [];
    });
  }

  /** What the machine reported on the connection on which it still speaks. Null: it is offline or silent. */
  private present(placeId: CardId): Attachment | null {
    return (
      this.passed(placeId).find(({ socket, attachment }) => !this.isSilent(socket, attachment))?.attachment ??
      null
    );
  }

  /** When kitshn last heard the machine. Null: nobody knows. */
  heardAt(placeId: CardId): number | null {
    const open = this.passed(placeId).map(
      ({ socket, attachment }) => this.heardOn(socket, attachment).at ?? 0,
    );
    return Math.max(0, ...open) || (this.lastReport(placeId)?.at ?? null);
  }

  /**
   * Notes each machine that fell silent since the last look, and each one that spoke again: the map shows it, and its
   * work goes to the others or on. Each machine that is up reports once a minute, so this runs then and needs no alarm.
   * A ping wakes nobody, so a machine can speak and fall silent again between two looks. That is a new silence.
   */
  private lookForSilent(): void {
    const quiet = new Set<CardId>();
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) {
      const attachment = attachmentOf(socket);
      if (socket.readyState !== WebSocket.OPEN || attachment === null) continue;
      const since = this.silentSince(socket, attachment);
      if (since === null) {
        if (attachment.silent !== undefined) this.back(socket, attachment);
      } else if (since !== attachment.silent) {
        socket.serializeAttachment({ ...attachment, silent: since });
        quiet.add(attachment.placeId);
      }
    }
    for (const placeId of quiet)
      if (this.present(placeId) === null) {
        this.publishGone(placeId);
        this.fellSilent();
      }
  }

  private publishGone(placeId: CardId) {
    this.publish([{ event: { type: "place.status", placeId, status: null }, to: { card: placeId } }]);
  }

  /** The machine speaks again on the connection that it had before it fell silent. */
  private back(socket: WebSocket, before: Attachment): Attachment {
    const { silent: _, ...next } = before;
    const { placeId } = next;
    socket.serializeAttachment(next);
    this.cameOnline(placeId, false);
    const live = this.live(placeId);
    if (live !== null) {
      const status = { ...live, connection: evidence(next) };
      this.publish([{ event: { type: "place.status", placeId, status }, to: { card: placeId } }]);
    }
    return next;
  }

  /** The connection of a daemon of this protocol (Sessions and Jobs) that still speaks. */
  private speaking(placeId: CardId) {
    const found = this.socketOf(placeId);
    return found === null || this.isSilent(found.socket, found.attachment) ? null : found;
  }

  /** Whether a daemon of the place is connected now and speaks, and the version that it reported. */
  status(placeId: CardId): {
    readonly online: boolean;
    readonly silent?: true;
    readonly version: string | null;
    readonly os: string | null;
    readonly composeGuard?: boolean;
  } {
    const attachment = this.present(placeId);
    if (attachment === null) {
      const silent = this.passed(placeId).length > 0;
      return { online: false, ...(silent && { silent }), version: null, os: null };
    }
    return {
      online: true,
      version: attachment.version,
      os: attachment.os ?? null,
      ...(attachment.composeGuard === undefined ? {} : { composeGuard: attachment.composeGuard }),
    };
  }

  /** How many machines are connected now, and how many are or were connected to this version of the kernel. */
  machines(): { readonly connected: number; readonly reached: number } {
    const places = new Set<string>();
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) {
      const placeId = attachmentOf(socket)?.placeId;
      if (placeId && this.status(placeId).online) places.add(placeId);
    }
    const connected = places.size;
    for (const [placeId, { kernel }] of Object.entries(this.readReports()))
      if (kernel !== undefined && kernel === this.config.kernel) places.add(placeId);
    return { connected, reached: places.size };
  }

  /** The live status snapshot of a connected v3 daemon, matching `place.status` for `/api/state`. */
  live(placeId: CardId): PlaceLive | null {
    const found = this.speaking(placeId);
    if (found === null) return null;
    const { attachment } = found;
    if (attachment.version === null) return null;
    return {
      version: attachment.version,
      os: attachment.os ?? "unknown",
      plugins: attachment.plugins.map((plugin) => plugin.plugin),
      sshReady: attachment.sshReady ?? null,
      ...sshAgainView(attachment.sshAgain),
      ...(attachment.sshFirst ? { sshFirst: attachment.sshFirst } : {}),
      ...(attachment.protocol === undefined ? {} : { protocol: attachment.protocol }),
      ...(attachment.mesh === undefined ? {} : { mesh: attachment.mesh }),
      ...(attachment.uidCheck === undefined ? {} : { uidCheck: attachment.uidCheck }),
      ...(attachment.composeGuard === undefined ? {} : { composeGuard: attachment.composeGuard }),
      ...(attachment.buildCache === undefined ? {} : { buildCache: attachment.buildCache }),
    };
  }

  /**
   * Whether a caller with a Pass gets a direct route to the machine, or why not. Only the caller knows whether both are in
   * one network: a VPN gives either of them another public address, and one can come over IPv4 and the other over IPv6.
   */
  localRoute(place: Card): LocalRouteState {
    if (localNetworkOf(place) === "off") return "off";
    const attachment = this.socketOf(place.id)?.attachment;
    if (attachment?.local) return "ready";
    return speaksLocalNetwork(attachment?.protocol ?? "") ? "none" : "old";
  }

  /** Tells the machine that one caller comes over its local network, and answers where. Null: this one cannot. */
  invite(place: Card): LocalRoute | null {
    const found = this.speaking(place.id);
    if (!found?.attachment.local || this.localRoute(place) !== "ready") return null;
    const name = `${crypto.randomUUID().replaceAll("-", "")}.local.invalid`;
    send(found.socket, { type: "local-expect", name });
    return { ...found.attachment.local, name };
  }

  /** What the machine last said, if it connected after `since`: whether SSH needs its command again. Else null. */
  heardSince(placeId: CardId, since: number): { readonly sshAgain: boolean } | null {
    const found = this.socketOf(placeId);
    if (found !== null && found.attachment.version !== null) return { sshAgain: !!found.attachment.sshAgain };
    const last = this.lastReport(placeId);
    return last !== null && last.at >= since ? { sshAgain: last.sshAgain === true } : null;
  }

  /** Why a connected machine still runs an older version, or null. It reads no row for a machine that is up to date. */
  update(placeId: CardId, now: number): MachineUpdate | null {
    const { release } = this.config;
    if (this.config.upgradeLegacy === false || !isRelease(release)) return null;
    const older = (attachment: Attachment | null | undefined) =>
      attachment != null && ![null, "dev", release].includes(attachment.version);
    // `socketOf` reads rows, so the version comes first.
    if (!this.ctx.getWebSockets(placeTag(placeId)).some((socket) => older(attachmentOf(socket)))) return null;
    const attachment = this.socketOf(placeId)?.attachment;
    if (!attachment || !older(attachment)) return null;
    const { update, updateFailed, protocol = "" } = attachment;
    if (update) {
      const { ends, ...rest } = update;
      return rest.count > 0
        ? { why: "open", ...rest, ...(ends === undefined ? {} : { takesRuns: !ends }) }
        : { why: "starting", ...rest };
    }
    const failed = { why: "failed", since: null, count: 0, open: [] } as const;
    if (updateFailed === release) return failed;
    const sent = readUpdateAttempt(this.ctx.storage.sql, placeId);
    // The daemon says each minute what it does, and a download takes a moment.
    if (sent?.release !== release || now - sent.id < UPDATE_STARTS_MS) return null;
    // For an older daemon, an update that went back looks like one that never arrived.
    if (!speaksUpdateReceipt(protocol)) return { why: "unsaid", since: sent.id, count: 0, open: [] };
    return update === null ? failed : null;
  }

  /**
   * "Update now": closes these Jobs, so that the update that waits for them starts. The map learns it at once, not with
   * the next report. False: the machine is offline, so nothing closed.
   */
  closeForUpdate(placeId: CardId, jobIds: readonly JobId[]): boolean {
    const found = this.socketOf(placeId);
    if (found === null) return false;
    const { socket, attachment } = found;
    try {
      send(socket, { type: "sessions-close", jobIds, reason: UPDATE_REASON });
    } catch {
      return false;
    }
    if (attachment.update) {
      const open = attachment.update.open.filter(({ jobId }) => !jobIds.includes(jobId));
      const count = attachment.update.count - (attachment.update.open.length - open.length);
      const ends = endsByItself(this.ctx.storage.sql, placeId, { count, open });
      const next = { ...attachment, update: { ...attachment.update, count, open, ends } };
      socket.serializeAttachment(next);
      this.publishConnection(next);
    }
    return true;
  }

  /** Whether a daemon of this protocol (Sessions and Jobs) is connected for the place. */
  connected(placeId: CardId): boolean {
    return this.speaking(placeId) !== null;
  }

  /** Whether the connected daemon takes the rules of combined requirements; null without one that has a key. `report` hides this, since it shows a withheld daemon as legacy. */
  speaksIdentity(placeId: CardId): boolean | null {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const a = attachmentOf(socket);
      if (socket.readyState === WebSocket.OPEN && a && (a.phase === "v3" || a.phase === "legacy"))
        return a.phase === "v3" && speaksIdentityProjection(a.protocol ?? "");
    }
    return null;
  }

  /** An offline machine of which no daemon that takes rules with an end ever reported. An older one can hold rules without. */
  maybeOld = (placeId: CardId) => this.speaksIdentity(placeId) === null && this.lastReport(placeId) === null;

  /** When kitshn accepted the connection of a machine that is open now, or null. It reads no row. */
  connectedSince(placeId: CardId): number | null {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment?.phase === "v3" && socket.readyState === WebSocket.OPEN)
        return attachment.acceptedAt ?? null;
    }
    return null;
  }

  /**
   * Whether a connected machine told kitshn where its Sessions come in. It does so right after kitshn accepted it, so
   * one that connected just now counts too.
   */
  takesSessions(placeId: CardId): boolean {
    const found = this.speaking(placeId);
    if (found === null) return false;
    if (Date.now() - (found.attachment.acceptedAt ?? 0) < SESSION_HOST_REPORT_MS) return true;
    const key = exposureScopeKey(placeId, SESSION_EXPOSURE_PLUGIN);
    return store.getPluginKv(this.ctx.storage.sql, DAEMON_EXPOSURES_KIND, key) !== null;
  }

  /** Whether the daemon of a place checks an input before it starts a command. */
  checksInput(placeId: CardId): boolean {
    return speaksExactInput(this.socketOf(placeId)?.attachment.protocol ?? "");
  }

  /** Why the connected daemon of the place takes no script, or null. */
  scriptProblem(placeId: CardId): string | null {
    const { os, protocol = "" } = this.socketOf(placeId)?.attachment ?? {};
    if (os?.startsWith("win32"))
      return "A script needs Linux or macOS, and this machine runs Windows. Copy the file with kitshn cp, then run the program that starts it.";
    return speaksScripts(protocol) ? null : SCRIPT_UPDATE;
  }

  /** What the SSH server of the connected machine needs before kitshn can log in there again, or null. */
  sshAgain(placeId: CardId): SshAgain | null {
    return sshAgainView(this.socketOf(placeId)?.attachment.sshAgain).sshAgain ?? null;
  }

  /** K-638: the OS user that the connected daemon of the place runs as, or null. */
  osUser(placeId: CardId): string | null {
    return this.socketOf(placeId)?.attachment.user ?? null;
  }

  /** The last verified report of each machine that left: one stored row, since hibernation empties the memory. */
  private seen: Readonly<Record<string, typeof LastReport.Type>> | null = null;
  private readReports = () =>
    Option.getOrElse(
      decodeLastReports(store.getMeta(this.ctx.storage.sql, store.LAST_REPORTS_KEY)),
      () => ({}),
    );
  private lastReport(placeId: CardId): typeof LastReport.Type | null {
    this.seen ??= this.readReports();
    return Object.hasOwn(this.seen, placeId) ? this.seen[placeId]! : null;
  }
  connection(placeId: CardId): MachineConnection {
    const attachment = this.present(placeId);
    return attachment === null ? disconnected(this.heardAt(placeId)) : evidence(attachment);
  }
  /** A keyless daemon can appear connected without any report (K-1708). */
  report(placeId: CardId): MachineReport {
    const attachment = this.present(placeId);
    if (attachment !== null)
      return attachment.phase === "v3" && !this.withheld(attachment)
        ? {
            protocol: "v3",
            connection: evidence(attachment),
            version: attachment.version,
            os: attachment.os ?? null,
            plugins: attachment.plugins,
          }
        : {
            protocol: "legacy",
            connection: evidence(attachment),
            version: attachment.version,
            os: attachment.os ?? null,
            plugins: [],
          };
    const version = this.passed(placeId)[0]?.attachment.version ?? this.lastReport(placeId)?.version ?? null;
    return { ...OFFLINE, version, connection: disconnected(this.heardAt(placeId)) };
  }

  /** The plugins that every connected v3 daemon reports, for the rules of external capabilities. */
  allReports(): PluginReport[] {
    const reports: PluginReport[] = [];
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) {
      const attachment = attachmentOf(socket);
      if (attachment?.phase === "v3" && !this.withheld(attachment)) reports.push(...attachment.plugins);
    }
    return reports;
  }

  /**
   * The computer of this place lost its credentials: closes every socket of it. The place goes offline now, not when
   * the old computer confirms the close, so nothing takes it for the computer that comes next.
   */
  disconnect(placeId: CardId): void {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      socket.close(KEY_CHANGED, "Another computer takes the place of this one.");
      this.closed(socket);
      const attachment = attachmentOf(socket);
      if (attachment !== null) socket.serializeAttachment({ ...attachment, phase: "challenged" });
    }
  }

  /** Upgrades a daemon request. `clientId` is the Access service token that the Worker verified. */
  open(request: Request, graph: Graph, clientId: string): Response {
    // Check place ownership before the Upgrade header so a deleted machine's plain probe gets 403 and clears offline triggers.
    const place = placeOfClient(graph, clientId);
    if (place === null)
      return Response.json(
        { ok: false, error: { code: "refused", message: "This service token belongs to no place." } },
        { status: 403 },
      );
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return Response.json(
        { ok: false, error: { code: "invalid", message: "Expected a WebSocket." } },
        { status: 426 },
      );
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [DAEMON_TAG, placeTag(place.placeId)]);
    const challenge = newChallenge();
    const attachment: Attachment = {
      placeId: place.placeId,
      challenge,
      phase: place.key === null ? "keyless" : "challenged",
      version: null,
      plugins: [],
      updateSent: false,
    };
    server.serializeAttachment(attachment);
    send(server, { type: "challenge", challenge, fingerprint: place.key?.fingerprint ?? null });
    // K-1708: a keyless machine has no challenge to pass, so it counts as online once its socket opens.
    if (attachment.phase === "keyless") {
      this.cameOnline(place.placeId, true);
      this.publishConnection(attachment);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Handles one message of a daemon socket. Never throws: a message that breaks the protocol closes the socket. */
  async message(socket: WebSocket, data: string | ArrayBuffer, graph: () => Graph): Promise<void> {
    let attachment = attachmentOf(socket);
    if (attachment === null || socket.readyState !== WebSocket.OPEN) return;
    if (attachment.silent !== undefined)
      attachment = this.back(socket, { ...attachment, lastSeen: Date.now(), ...this.heardBy() });
    // Protocol 4 carries no bytes on `/connect`: they flow in Sessions.
    if (typeof data !== "string") return refuse(socket, "A binary message on /connect.");
    const json = parse(data);
    switch (attachment.phase) {
      case "challenged": {
        const answer = decodeAnswer(json);
        // K-1704: until the check passes, kitshn reads nothing else from the socket.
        if (Option.isNone(answer)) return refuse(socket, "The daemon sent a message before its answer.");
        return this.answer(
          socket,
          attachment,
          answer.value,
          () => currentProjection(this.ctx.storage.sql)?.facts ?? graph(),
        );
      }
      case "keyless":
      case "legacy":
        return this.legacy(socket, attachment, json);
      case "v3": {
        let message: DaemonV3Message;
        try {
          message = decodeDaemonMessage(json);
        } catch (error) {
          return refuse(socket, `A message that protocol ${V3_PROTOCOL} cannot read: ${String(error)}`);
        }
        return this.v3(socket, attachment, message, graph);
      }
    }
  }

  private async answer(
    socket: WebSocket,
    attachment: Attachment,
    answer: typeof AnswerMessage.Type,
    graph: () => Graph,
  ): Promise<void> {
    const before = placeKey(graph(), attachment.placeId);
    if (before === null) return refuse(socket, "The machine of this place has no key.");
    const protocol = answer.protocol ?? "2.0.0";
    const phase = speaksIdentityProjection(protocol) ? "v3" : "legacy";
    // Everything that needs time comes first. Once the connection counts, its first message is `accepted`: a daemon
    // closes a connection that brings anything else before it.
    const [valid, sshCaPublicKey] = await Promise.all([
      verifyForHosts(
        before.publicKey,
        this.config.hosts,
        (host) => connectText(host, attachment.placeId, attachment.challenge),
        answer.signature,
      ),
      phase === "v3" ? this.caOf(attachment.placeId) : null,
    ]);
    // The socket can close, and the key can change, during the check.
    if (socket.readyState !== WebSocket.OPEN) return;
    const now = placeKey(graph(), attachment.placeId);
    if (now === null || now.publicKey !== before.publicKey)
      return refuse(socket, "The key of this machine changed during the check.");
    if (!valid) return refuse(socket, `The answer does not carry a signature of ${before.fingerprint}.`);
    for (const old of this.ctx.getWebSockets(placeTag(attachment.placeId)))
      if (old !== socket) old.close(REPLACED, "A newer connection of this machine replaced it.");
    const accepted: Attachment = {
      ...attachment,
      phase,
      protocol,
      acceptedAt: Date.now(),
    };
    socket.serializeAttachment(accepted);
    // The daemon drops what it did for its old connection, and the close of that one can come much later, or never.
    const reads = this.leaveOld(attachment.placeId, socket);
    try {
      await this.welcome(socket, accepted, before.fingerprint, sshCaPublicKey, graph);
    } finally {
      for (const read of reads) read();
    }
  }

  /** The CA that the SSH server of a machine trusts. */
  private caOf(placeId: CardId): Promise<string | null> {
    return this.sessions.sshCaPublicKey(placeId).catch((caError: unknown) => {
      console.error("v3 SSH CA not read; exec.ssh stays off for this connection", caError);
      return null;
    });
  }

  private async welcome(
    socket: WebSocket,
    accepted: Attachment,
    fingerprint: string,
    sshCaPublicKey: string | null,
    graph: () => Graph,
  ): Promise<void> {
    const attachment = accepted;
    const handshake = { type: "accepted", fingerprint, protocol: V3_PROTOCOL } as const;
    if (accepted.phase !== "v3" || this.withheld(accepted)) {
      send(socket, handshake);
      this.publishConnection(accepted);
      // A v3 daemon counts once it reported itself (`usable`).
      if (accepted.phase !== "v3") this.cameOnline(attachment.placeId, true);
      return;
    }
    const current = graph();
    const place = current.cards.get(attachment.placeId);
    const zone = this.config.zone ?? "";
    send(socket, {
      ...handshake,
      ...(place === undefined ? {} : { machineName: cardTitle(place) }),
      ...(zone === "" ? {} : { zone }),
      ...(sshCaPublicKey === null ? {} : { sshCaPublicKey }),
    });
    this.publishConnection(accepted);
    await this.pushTo(socket, current, Date.now());
    // The daemon can go during the push. `message` never throws, so a closed socket ends the answer here.
    if (socket.readyState !== WebSocket.OPEN) return;
    if (this.withheld(accepted)) return;
    try {
      for (const state of this.statesOf(attachment.placeId)) send(socket, { type: "state", ...state });
    } catch (sendError) {
      console.warn(`v3 plugin states not sent to ${attachment.placeId}`, sendError);
      return;
    }
    // A Wire that went away, or a lockdown that began, while this daemon was away still closes its Sessions.
    this.closeSessions(graph(), Date.now(), attachment.placeId);
  }

  private publishConnection(attachment: Attachment) {
    this.publish([
      {
        event: { type: "place.connection", placeId: attachment.placeId, connection: evidence(attachment) },
        to: { card: attachment.placeId },
      },
    ]);
  }

  /**
   * K-724: kitshn reads only the version of a daemon from before protocol 4.8, or of one with no key, and the result of
   * its update. It sends the update to the first one only (K-1708).
   */
  private legacy(socket: WebSocket, attachment: Attachment, json: unknown) {
    const message = Option.getOrNull(decodeUpgradeMessage(json));
    if (message === null) return;
    if (message.type === "jobResult") {
      const attempt = readUpdateAttempt(this.ctx.storage.sql, attachment.placeId);
      if (attachment.phase === "legacy" && attempt?.id === message.id)
        this.updateResult(socket, attachment, attempt.release, message.result);
      return;
    }
    const version = "status" in message ? message.status.version : message.version;
    socket.serializeAttachment({ ...attachment, version });
    this.sendUpdate(socket);
  }

  private heardBy = () => (this.config.kernel === undefined ? {} : { kernel: this.config.kernel });

  private withheld(attachment: Attachment) {
    return machineProjectionMode(this.ctx.storage.sql, attachment.protocol ?? "", Date.now()) === "withhold";
  }

  private async v3(socket: WebSocket, attachment: Attachment, message: DaemonV3Message, graph: () => Graph) {
    if (
      // session-health checks the same projection in socketOf below.
      ![
        "status",
        "ping",
        "jobResult",
        "jobProgress",
        "result",
        "job-report",
        "policy-refresh",
        "session-health",
      ].includes(message.type) &&
      this.withheld(attachment)
    )
      return;
    switch (message.type) {
      case "answer":
        return refuse(socket, "A second answer.");
      case "session-health": {
        if (this.socketOf(attachment.placeId)?.socket !== socket || !attachment.generation) return;
        const now = Date.now();
        const { updateTold: _told, ...known } = attachment;
        // The accepted socket orders frames even when the daemon clock steps back.
        const next = keep(socket, {
          ...known,
          lastSeen: now,
          ...this.heardBy(),
          tunnel: {
            state: message.sample.state,
            observedAt: now,
            ...(message.singleMs === undefined ? {} : { singleSince: now - message.singleMs }),
            ...(message.large === undefined ? {} : { large: largeSince(message.large, now) }),
          },
          ...(message.update === undefined
            ? {}
            : {
                update: message.update && {
                  ...waitingSince(message.update, now),
                  ends: endsByItself(this.ctx.storage.sql, attachment.placeId, message.update),
                },
              }),
          ...(message.copies === undefined ? {} : { copies: message.copies }),
        });
        this.publishConnection(next);
        // What waited in line for its update can start here again.
        if (updatesFirst(attachment) && !updatesFirst(next)) this.wakeDeliveries(attachment.placeId);
        this.lookForSilent();
        // The daemon says it each minute, so only something new reads a row.
        const { copies: said } = attachment;
        if (
          message.copies &&
          (message.copies.newest !== said?.newest || message.copies.folder !== said?.folder)
        )
          this.copies.said(attachment.placeId, message.copies);
        return;
      }
      case "status": {
        const sshReady = message.sshProblem === undefined ? null : message.sshProblem === null;
        // The daemon (ssh.ts) says "changed" only on a machine that trusted kitshn before.
        const sshAgain = sshAgainOf(message.sshProblem);
        const sshFirst = sshFirstOf(message.sshProblem);
        const nextBase = {
          ...attachment,
          lastSeen: Date.now(),
          ...this.heardBy(),
          ...(message.generation && !attachment.generation ? { generation: message.generation } : {}),
          version: message.version,
          os: message.os,
          user: message.user ?? null,
          sshReady,
          sshAgain,
          sshFirst,
          ...(message.mesh === undefined ? {} : { mesh: message.mesh }),
          ...(message.uidCheck === undefined ? {} : { uidCheck: message.uidCheck }),
          ...(message.composeGuard === undefined ? {} : { composeGuard: message.composeGuard }),
          ...(message.buildCache === undefined ? {} : { buildCache: message.buildCache }),
        };
        keep(socket, { ...nextBase, plugins: fitAttachment(message.plugins) });
        const moved = this.booted(attachment.placeId, message.bootId, message.installation);
        if (message.jobs !== undefined && attachment.acceptedAt !== undefined)
          this.endForgotten(attachment.placeId, new Set(message.jobs.map(String)), attachment.acceptedAt);
        if (attachment.version === null)
          this.ctx.waitUntil(
            this.usable(socket, attachment, moved).catch((error: unknown) => {
              console.error(`v3 what waited for ${attachment.placeId} did not start`, error);
            }),
          );
        if (attachment.version === null && speaksCopies(attachment.protocol ?? ""))
          this.copies.connected(attachment.placeId, message.installation);
        // The `place` sets follow the report; a change is a change of the map, so every tab reloads its Members.
        const facts = { os: message.os, ...message.facts };
        if (
          this.ctx.storage.transactionSync(() =>
            syncPlaceSets(this.ctx.storage.sql, attachment.placeId, facts),
          )
        )
          this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
        this.publish([
          {
            event: {
              type: "place.status",
              placeId: attachment.placeId,
              status: {
                connection: evidence(nextBase),
                version: message.version,
                os: message.os,
                plugins: message.plugins.map((plugin) => plugin.plugin),
                sshReady,
                ...sshAgainView(sshAgain),
                ...(sshFirst === null ? {} : { sshFirst }),
                // The effective containment states, as the daemon reports them (never the desired ones).
                ...(attachment.protocol === undefined ? {} : { protocol: attachment.protocol }),
                ...(message.mesh === undefined ? {} : { mesh: message.mesh }),
                ...(message.uidCheck === undefined ? {} : { uidCheck: message.uidCheck }),
                ...(message.composeGuard === undefined ? {} : { composeGuard: message.composeGuard }),
                ...(message.buildCache === undefined ? {} : { buildCache: message.buildCache }),
              },
            },
            to: { card: attachment.placeId },
          },
        ]);
        return this.sendUpdate(socket);
      }
      case "local-network":
        return void keep(socket, { ...attachment, local: message.at });
      case "result": {
        const pending = this.calls.get(message.id);
        if (pending?.socket !== socket) return;
        this.calls.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.data);
        else pending.reject(new PluginError("internal", `${attachment.placeId}: ${message.error}`));
        return;
      }
      case "state-set":
        return this.setState(socket, attachment.placeId, message);
      case "jobProgress":
        return this.jobProgress(socket, attachment, message);
      case "jobResult": {
        const attempt = readUpdateAttempt(this.ctx.storage.sql, attachment.placeId);
        if (message.updateVersion !== undefined) {
          // Failed installs replay before status. A delayed receipt never clears a newer installation guard.
          if (!message.result.ok && attempt?.id === message.id && attempt.release === message.updateVersion)
            this.updateResult(socket, attachment, attempt.release, message.result);
          await this.ctx.storage.sync();
          if (socket.readyState === WebSocket.OPEN) send(socket, { type: "result-ack", id: message.id });
          return;
        }
        if (attempt !== null && message.id === attempt.id)
          return this.updateResult(socket, attachment, attempt.release, message.result);
        this.jobResult(attachment, message);
        return this.acknowledge(socket, attachment, message.id);
      }
      case "exposures":
        return this.exposures(socket, attachment, message.exposures, graph(), message.plugin);
      case "card-health":
      case "card-health-sync": {
        const sql = this.ctx.storage.sql;
        const changed =
          message.type === "card-health"
            ? applyCardHealth(sql, graph(), attachment.placeId, message.cardId, message.health)
            : applyCardHealthSync(sql, graph(), attachment.placeId, message.cards);
        // Only the tabs whose viewer sees the card get its badge.
        this.publish(
          changed.map(({ cardId, health }) => ({
            event: { type: "card.health", cardId, health },
            to: { card: cardId },
          })),
        );
        return;
      }
      case "card-issue": {
        const result = recordCardIssue(
          this.ctx.storage.sql,
          graph(),
          attachment.placeId,
          message.cardId,
          message.issues,
          Date.now(),
        );
        if (result.changed) {
          this.publish([
            {
              event: { type: "card.issue", cardId: message.cardId, issues: result.issues },
              to: { card: message.cardId },
            },
          ]);
        }
        if (result.added.length > 0) this.onCardIssues([{ cardId: message.cardId, added: result.added }]);
        return;
      }
      case "card-icon":
        // A machine speaks only for what runs on it, and the bytes are checked again.
        if (reportedCard(graph(), attachment.placeId, message.cardId))
          recordMachineIcon(this.ctx.storage.sql, message.cardId, message.icon);
        return;
      case "card-issue-sync": {
        const synced = syncCardIssues(
          this.ctx.storage.sql,
          graph(),
          attachment.placeId,
          message.cards,
          Date.now(),
        );
        if (synced.changedCards.length > 0) {
          this.publish(
            synced.changedCards.map(({ cardId, issues }) => ({
              event: { type: "card.issue", cardId, issues },
              to: { card: cardId },
            })),
          );
          const withAdded = synced.changedCards.filter(({ added }) => added.length > 0);
          if (withAdded.length > 0) this.onCardIssues(withAdded);
        }
        return;
      }
      case "card-status":
      case "link-audit":
        // Known limit: machine state has no table yet (K-1108). Revisit with WP3 machine state.
        return;
      case "policy-refresh": {
        const now = Date.now();
        const facts = () => currentProjection(this.ctx.storage.sql)?.facts ?? graph();
        if (!message.checkAccess && (await this.extend(socket, attachment, message.revision, now))) return;
        if (this.withheld(attachment)) return;
        // A cold heartbeat or a new login can wait for the observation. Revocations still push immediately.
        if (this.machineAccess && this.config.teamDomain && (message.checkAccess || !this.accessGraph)) {
          if (message.checkAccess) this.machineAccess.recheck(now);
          this.policyCards(facts(), attachment.placeId, now, currentProjection(this.ctx.storage.sql));
          if (this.machineAccess.pending) {
            if (await this.machineAccess.pending) return; // The observation publishes grants to all machines.
            return this.pushTo(socket, externalFacts(this.ctx.storage.sql), Date.now());
          }
        }
        return this.pushTo(socket, facts(), now);
      }
      case "policy-applied": {
        const pending = this.pending.get(socket);
        if (
          attachment.revision !== message.revision ||
          (attachment.expiresAt ?? 0) <= Date.now() ||
          this.socketOf(attachment.placeId)?.socket !== socket
        )
          return;
        if (pending?.revision === message.revision) {
          const sql = this.ctx.storage.sql;
          // A trust or graph change can alter the lease without changing a capability version.
          const projection =
            machineProjectionMode(sql, attachment.protocol ?? "", Date.now()) === "identity"
              ? currentProjection(sql, true)
              : undefined;
          if (pending.projectionRevision !== projection?.revision) return;
          settleCapabilitySync(sql, pending.dispatch);
          if (pending.revoked.length > 0) {
            const drop = (index: Graph) =>
              dropRevokedGates(sql, index, Date.now(), pending.revoked, this.holds);
            if (projection) projection.compileOffline(drop);
            else drop(graph());
          }
          this.pending.delete(socket);
        }
        socket.serializeAttachment({
          ...attachment,
          applied: message.revision,
          supportsLeaseExtend: message.supportsLeaseExtend === true,
        });
        return;
      }
      case "ping":
        // The auto response answers the exact `CONNECT_PING` text; this answers any other spelling of it.
        return send(socket, { type: "pong" });
      case "session-redeem":
        return this.redeem(socket, attachment.placeId, message);
      case "job-report":
        this.jobReport(attachment.placeId, message);
        if (message.event.kind !== "start") return this.acknowledge(socket, attachment, message.jobId);
        return;
    }
  }

  /** `session-redeem`: answers the spec of the Pass, or why it does not open. Never throws. */
  private async redeem(
    socket: WebSocket,
    placeId: CardId,
    message: Extract<DaemonV3Message, { type: "session-redeem" }>,
  ) {
    const before = attachmentOf(socket);
    const facts = () => externalFacts(this.ctx.storage.sql);
    // The policy that the machine has lets a new Session start. Without one, or while a change waits, it can refuse it.
    const has =
      this.listing === undefined &&
      before?.revision !== undefined &&
      before.applied === before.revision &&
      (before.expiresAt ?? 0) > Date.now();
    let listing: Promise<void> | null = null;
    let result: RedeemResult;
    try {
      listing = this.firstListing(placeId, facts(), Date.now());
      // Before the Pass is spent, so a connection that ends meanwhile costs none.
      if (listing && !has) await Promise.race([listing, scheduler.wait(SESSION_LISTING_MS)]);
      result = await this.sessions.redeem(placeId, message, attachmentOf(socket)?.protocol ?? "");
    } catch (redeemError) {
      if (dailyLimit(redeemError)) throw redeemError;
      console.error(`v3 redeem of a Pass on ${placeId} failed`, redeemError);
      result = { ok: false, error: "kitshn could not check the Pass." };
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    const attached = attachmentOf(socket);
    if (!attached || this.withheld(attached)) return;
    // An attach joins a Job that this policy can name as ended.
    const later = has && this.listing && result.ok && result.job.spec.kind !== "attach";
    if (result.ok && !later) {
      // Include the new gate before the daemon starts the Session. A timed Wire can end while offline.
      const current = attachmentOf(socket)!;
      this.sendPolicy(socket, current, facts(), Date.now());
    }
    send(
      socket,
      result.ok
        ? { type: "session-redeemed", requestId: message.requestId, ok: true, job: result.job }
        : { type: "session-redeemed", requestId: message.requestId, ok: false, error: result.error },
    );
    // The new gate follows with the proof.
    if (later) await this.pushTo(socket, facts(), Date.now());
  }

  /**
   * A5: a new `bootId` of a place means that its daemon restarted, so the running Jobs that lived in its process are
   * `lost`. A daemon that sends none, or the first id that kitshn hears, ends nothing. On another computer
   * (`installation`) no Job of the place runs, and its apps wait for a deploy. A daemon that names no installation says
   * nothing about it: it can be an older one on the same computer.
   */
  private booted(placeId: CardId, bootId: string | undefined, installation: string | undefined): boolean {
    if (bootId === undefined) return false;
    const sql = this.ctx.storage.sql;
    const before = store.getMeta(sql, bootKey(placeId));
    if (before === bootId) return false;
    store.putMeta(sql, bootKey(placeId), bootId);
    this.startedDaemon(placeId);
    const moved =
      installation !== undefined &&
      (store.getMeta(sql, installationKey(placeId)) ?? FIRST_INSTALLATION) !== installation;
    if (moved) store.putMeta(sql, installationKey(placeId), installation);
    if (before === null && !moved) return false;
    const now = Date.now();
    const lost = sql
      .exec<{ id: string; kind: string }>(
        "SELECT id, kind FROM jobs WHERE place_id = ? AND state = 'running'",
        placeId,
      )
      .toArray()
      .filter(({ kind }) => moved || (IN_DAEMON_JOB_KINDS as readonly string[]).includes(kind))
      .flatMap(({ id }) => endJob(sql, id, "lost", now) ?? []);
    for (const job of lost)
      if (job.kind === "session" && job.summary === SERVICE_PUBLISH_OP) this.jobDone(job);
    if (lost.length > 0) this.publish(lost.map(jobEvent));
    if (moved && markMissing(sql, placeId, now)) this.mapChanged();
    return moved;
  }

  /** When this kernel started. A start from before it has nobody who waits for its answer. */
  private readonly since = Date.now();

  /**
   * The machine reported itself on a new connection, so what waited for it starts now. First it says what became of the
   * starts that nobody confirmed, or a run would wait for one of them. `moved`: it is another computer, which cannot
   * know what the one before did.
   */
  private async usable(socket: WebSocket, { placeId, protocol, acceptedAt }: Attachment, moved: boolean) {
    const { sql } = this.ctx.storage;
    const open = this.openStarts(placeId, acceptedAt ?? 0);
    // Later connections of this computer do not say that it is another one, so these end now.
    let missed: readonly JobId[] = [];
    if (moved) {
      const ended = open.flatMap((id) => endUnheard(sql, id, OTHER_COMPUTER, Date.now()) ?? []);
      this.publish(ended.map(jobEvent));
      missed = ended.map(({ id }) => id as JobId);
    } else if (open.length > 0 && speaksKnownJobs(protocol ?? ""))
      missed = await this.settleStarts(placeId, open);
    if (socket.readyState === WebSocket.OPEN || missed.length > 0) this.cameOnline(placeId, true, missed);
  }

  /** The Jobs of a machine whose start has no answer, and gets none by itself. A Pass brings its own answer. */
  private openStarts(placeId: CardId, acceptedAt: number): JobId[] {
    const { sql } = this.ctx.storage;
    return sql
      .exec<{ id: string }>(
        `SELECT id FROM jobs WHERE place_id = ? AND state = 'queued' AND kind IN ('exec.run','action')
         AND NOT EXISTS (SELECT 1 FROM passes WHERE job_id = jobs.id)`,
        placeId,
      )
      .toArray()
      .flatMap(({ id }) => {
        const job = store.getJob(sql, id);
        const progress = isRecord(job?.progress) ? job.progress : {};
        const lost = progress["unconfirmed"] === true || (job?.createdAt ?? Infinity) < this.since;
        return job !== null && lost && job.createdAt < acceptedAt && progress["sessions"] === undefined
          ? [id as JobId]
          : [];
      });
  }

  /** A machine that knows a Job started it, and reports its end by itself. One that it does not know never ran. */
  private async settleStarts(placeId: CardId, jobIds: readonly JobId[]): Promise<readonly JobId[]> {
    const { sql } = this.ctx.storage;
    try {
      const said = await this.request(placeId, (id) => ({ type: "jobs-known", id, jobIds }), {
        timeoutMs: SETTLE_MS,
      });
      if (!Array.isArray(said)) return [];
      const known = new Set(said);
      const now = Date.now();
      const settled = jobIds.flatMap(
        (id) => (known.has(id) ? startedJob(sql, id) : endUnheard(sql, id, NEVER_CAME, now)) ?? [],
      );
      this.publish(settled.map(jobEvent));
      return settled.flatMap(({ id, state }) => (state === "lost" ? [id as JobId] : []));
    } catch (error) {
      // They stay open, and the next connection asks again.
      console.warn(`v3 open starts of ${placeId} not settled`, error);
      return [];
    }
  }

  private mapChanged() {
    this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  }

  /** Duplicate completions acknowledge the durable winner without replaying its effects. */
  private async acknowledge(socket: WebSocket, attachment: Attachment, id: number | JobId) {
    const row = store.getJob(this.ctx.storage.sql, String(id));
    if (
      !row ||
      row.placeId !== attachment.placeId ||
      (ACTIVE_JOB_STATES as readonly string[]).includes(row.state)
    )
      return;
    await this.ctx.storage.sync();
    if (socket.readyState === WebSocket.OPEN)
      send(socket, typeof id === "number" ? { type: "result-ack", id } : { type: "job-ack", jobId: id });
  }

  /** `job-report`: the life of a Job of this machine. A Job of another machine stays as it is. */
  private jobReport(placeId: CardId, message: Extract<DaemonV3Message, { type: "job-report" }>) {
    const sql = this.ctx.storage.sql;
    const job = store.getJob(sql, message.jobId);
    if (job === null || job.placeId !== placeId) return;
    if (!(ACTIVE_JOB_STATES as readonly string[]).includes(job.state)) return;
    const { event } = message;
    if (event.kind !== "start" && this.events !== null) {
      const how = event.kind === "exit" ? { code: event.code, signal: event.signal } : {};
      const run = this.events.exited(job.id, how, Date.now());
      if (run === "leased") return;
      if (run === "ended") {
        this.publish(
          this.events
            .takeJobs()
            .flatMap((id) => store.getJob(sql, id) ?? [])
            .map(jobEvent),
        );
        // The next run of its tag waited for this end.
        for (const place of this.events.wakePlaces(Date.now(), () => unattendedGraph(sql)))
          this.wakeDeliveries(place);
        return;
      }
    }
    // A deploy Session (`deploy.start`) ends with its release, which the card keeps (`jobDone`).
    if (event.kind === "exit" && event.deploy !== undefined && job.kind === "deploy")
      store.putJob(sql, {
        ...job,
        progress: {
          ...(isRecord(job.progress) ? job.progress : {}),
          deploy: event.deploy as unknown as store.Json,
        },
      });
    const next =
      event.kind === "start"
        ? startedJob(sql, job.id)
        : endJob(
            sql,
            job.id,
            // An older daemon reports exit 0 when the client leaves, while the deploy goes on. A Site release names
            // no release at its exit: `release.activate` asks the machine for it.
            event.kind === "lost" ||
              (job.kind === "deploy" &&
                job.summary === COMPOSE_BUNDLE_OP &&
                event.code === 0 &&
                event.deploy === undefined)
              ? "lost"
              : { code: event.code, signal: event.signal },
            Date.now(),
          );
    if (next !== null) this.publish([jobEvent(next)]);
    if (
      next !== null &&
      event.kind !== "start" &&
      (next.kind === "deploy" || (next.kind === "session" && next.summary === SERVICE_PUBLISH_OP))
    )
      this.jobDone(next);
  }

  /** What an address of a machine must not be, for `acceptExposures`. */
  private exposureRules(placeId: CardId, plugin: string, graph: Graph): ExposureRules {
    const { sql } = this.ctx.storage;
    const heldNow = claimedHostnames(sql, graph);
    return {
      zone: this.config.zone || null,
      extraZones: this.config.extraZones ?? [],
      reserved: this.reservedHosts(),
      claimed: claimedHostnames(sql, graph, placeId, plugin),
      // Against every claim, this report's own earlier one included: a hostname that the card held stays free.
      zoneRefusal: (cardId, hostname) =>
        machineZoneRefusal(
          graph,
          heldNow,
          placeId,
          { cardId, hostnames: [hostname] },
          "zone.expose" satisfies RouteOpName,
          Date.now(),
        ),
    };
  }

  /**
   * Capability 3: keeps the tunnel exposures that the Worker takes from one plugin's bucket, and runs the reconciler
   * when stored exposures changed. The daemon gets `exposure-result` for each bucket, also for a list that changed
   * nothing, so its plugin learns of each dropped hostname and of one that is free again. Known limit: the Worker
   * checks a list only when it gets it.
   */
  private exposures(
    socket: WebSocket,
    attachment: Attachment,
    reported: readonly ReportedExposure[],
    graph: Graph,
    plugin: string,
  ) {
    const { placeId } = attachment;
    const sql = this.ctx.storage.sql;
    const rules = this.exposureRules(placeId, plugin, graph);
    const { accepted, dropped } = acceptExposures(graph, placeId, reported, rules, plugin);
    for (const { reason } of dropped) console.warn(`v3 dropped a tunnel exposure of ${placeId}: ${reason}`);
    const key = exposureScopeKey(placeId, plugin);
    const stored = store.getPluginKv(sql, DAEMON_EXPOSURES_KIND, key);
    const next = JSON.stringify(accepted);
    const changed = (stored === null ? "[]" : new TextDecoder().decode(stored)) !== next;
    if (changed) {
      if (accepted.length === 0) store.deletePluginKv(sql, DAEMON_EXPOSURES_KIND, key);
      else
        store.putPluginKv(
          sql,
          DAEMON_EXPOSURES_KIND,
          key,
          new TextEncoder().encode(next).buffer as ArrayBuffer,
        );
    }
    send(socket, {
      type: "exposure-result",
      plugin,
      accepted: accepted.map(({ cardId, hostname }) => ({ cardId, hostname })),
      dropped,
    });
    if (
      foundApps(
        sql,
        accepted.map(({ cardId }) => cardId),
        attachment.placeId,
      )
    )
      this.mapChanged();
    if (!changed) return;
    this.exposuresChanged();
  }

  /**
   * Ends the backups and restores that the machine does not know: the command went into a dead connection, or the daemon
   * restarted in the middle. It sends the results that wait before its `status`. One that went out on this connection can
   * still be on its way.
   */
  private endForgotten(placeId: CardId, known: ReadonlySet<string>, acceptedAt: number) {
    const sql = this.ctx.storage.sql;
    const gone = sql
      .exec<{ id: string }>(
        "SELECT id FROM jobs WHERE place_id = ? AND state = 'running' AND kind IN ('backup','restore')",
        placeId,
      )
      .toArray()
      .flatMap(({ id }) => {
        const job = known.has(id) ? null : store.getJob(sql, id);
        const sentAt = isRecord(job?.progress) ? job.progress["sentAt"] : undefined;
        if (job === null || (typeof sentAt === "number" ? sentAt : job.createdAt) >= acceptedAt) return [];
        const ended: store.Job = {
          ...job,
          state: "lost",
          endedAt: Date.now(),
          summary: `The machine does not know this ${job.kind} any more. It never got it, or it restarted in the middle. ${
            job.kind === "restore"
              ? "Look at the data of the app before you restore it again."
              : "Start a new backup if you need one now."
          }`,
        };
        store.putJob(sql, ended);
        return [ended];
      });
    if (gone.length > 0) this.publish(gone.map(jobEvent));
  }

  private jobProgress(
    socket: WebSocket,
    attachment: Attachment,
    message: Extract<DaemonV3Message, { type: "jobProgress" }>,
  ) {
    if (message.updateVersion === undefined) return;
    this.updateReceived(attachment.placeId, message.updateVersion, message.id);
    // Else one more run could start before its next report.
    if (!attachment.update && message.updateVersion === this.config.release)
      keep(socket, { ...attachment, updateTold: true });
  }

  /**
   * K-627: sends the `update` job to each daemon on another release. A hibernated socket can outlive a Worker
   * deploy with no new `status`, so the Durable Object calls this once per wake.
   */
  updateDaemons(): void {
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) this.sendUpdate(socket);
  }

  /**
   * K-627: one `update` job per release to a signed daemon of any protocol that reports another release. Pause does not
   * stop it, because the update changes no map state. A daemon from source (`dev`) cannot swap its binary, and a
   * Worker with no release (`local`, a test) names nothing to download, so neither starts a job.
   */
  private sendUpdate(socket: WebSocket): void {
    const attachment = attachmentOf(socket);
    if (attachment === null || socket.readyState !== WebSocket.OPEN) return;
    const { phase, version, placeId } = attachment;
    if (phase !== "v3" && phase !== "legacy") return;
    const { release, sums = {} } = this.config;
    if (this.config.upgradeLegacy === false || !isRelease(release)) return;
    if (version === null || version === "dev" || version === release) return;
    if (attachment.updateSent === release) return;
    const sql = this.ctx.storage.sql;
    // The machine has the update of this release (in progress, or installed and rolled back): wait for an explicit
    // failure or the next release rather than looping on reconnect.
    if (readUpdateAttempt(sql, placeId)?.release === release) return;
    const id = Date.now();
    // kitshn reads no receipt from another major either.
    if (phase === "legacy" || !speaksUpdateReceipt(attachment.protocol ?? ""))
      this.updateReceived(placeId, release, id);
    const { updateFailed: _failed, ...rest } = attachment;
    keep(socket, { ...rest, updateSent: release });
    // A daemon of another major decodes only the old shape, and checks the file as it always did.
    const named = phase === "v3" && Object.keys(sums).length > 0 ? { sums } : {};
    send(socket, { type: "job", id, command: { kind: "update", version: release, ...named } });
  }

  /** From here on the machine ends the update by itself, so no new connection gets it again. */
  private updateReceived(placeId: CardId, release: string, id: number) {
    const sql = this.ctx.storage.sql;
    if (release === this.config.release && readUpdateAttempt(sql, placeId)?.id !== id)
      store.putMeta(sql, installedKey(placeId), JSON.stringify({ release, id }));
  }

  /**
   * The end of the `update` job of `sendUpdate`. A failure clears the guard, so the next connection gets the update again.
   * That is this one when the job went out on an earlier one.
   */
  private updateResult(
    socket: WebSocket,
    attachment: Attachment,
    release: string,
    result: { readonly ok: boolean; readonly output: string },
  ) {
    console.log(
      `v3 update of ${attachment.placeId} to ${release}: ${result.ok ? "installed" : "failed"} ${result.output.slice(0, 200)}`,
    );
    if (result.ok) return;
    store.deleteMeta(this.ctx.storage.sql, installedKey(attachment.placeId));
    // Nothing waits any more, so from here on nobody closes their work for it.
    const { update: _ended, updateTold: _told, ...rest } = attachment;
    this.publishConnection(keep(socket, { ...rest, updateFailed: release }));
    this.sendUpdate(socket);
    this.wakeDeliveries(attachment.placeId);
  }

  /**
   * The end of a job that `sendJob` sent: the `jobs` row of the same id and place gets its state, the daemon output
   * as its summary, and the backup report in its progress.
   */
  private jobResult(attachment: Attachment, message: Extract<DaemonV3Message, { type: "jobResult" }>) {
    const sql = this.ctx.storage.sql;
    const job = store.getJob(sql, String(message.id));
    if (job === null || job.placeId !== attachment.placeId || job.state !== "running") return;
    const { ok, output, backup } = message.result;
    const progress = backup ? { ...(isRecord(job.progress) ? job.progress : {}), ...backup } : job.progress;
    const next: store.Job = {
      ...job,
      state: ok ? "succeeded" : "failed",
      endedAt: Date.now(),
      summary: output.slice(-JOB_SUMMARY_MAX_CHARS),
      progress,
    };
    store.putJob(sql, next);
    this.jobDone(next);
    const { id: jobId, state, cardId, kind } = next;
    this.publish([
      { event: { type: "job.updated", jobId, state, cardId, kind, progress: null }, to: { job: next } },
    ]);
  }

  /** Sends a job of the `jobs` table to the v3 daemon of a place. False when that machine is not connected. */
  sendJob(placeId: CardId, id: number, command: JobCommand): boolean {
    const connected = this.speaking(placeId);
    if (connected === null) return false;
    send(connected.socket, { type: "job", id, command });
    return true;
  }

  /**
   * A new connection takes the place of the others: their calls end now, and the reads move to it. Returns what sends
   * those, once the machine is ready for them.
   */
  private leaveOld(placeId: CardId, socket: WebSocket): (() => void)[] {
    const reads: (() => void)[] = [];
    for (const [id, pending] of this.calls) {
      if (pending.placeId !== placeId || pending.socket === socket) continue;
      if (pending.again === null)
        this.endCall(id, pending, `The machine ${placeId} connected again before it answered.`);
      else {
        const { again } = pending;
        pending.socket = socket;
        reads.push(() => again(socket));
      }
    }
    return reads;
  }

  private endCall(id: string, pending: PendingCall, reason: string) {
    this.calls.delete(id);
    clearTimeout(pending.timer);
    pending.unanswered(reason);
  }

  /** The socket closed: every call on it fails. */
  closed(socket: WebSocket) {
    const attachment = attachmentOf(socket);
    if (attachment === null) return;
    for (const [id, pending] of this.calls)
      if (pending.socket === socket)
        this.endCall(id, pending, `The machine ${attachment.placeId} disconnected before it answered.`);
    // A replaced socket closes after its successor is accepted; only sockets past the challenge keep the place online.
    const others = this.ctx.getWebSockets(placeTag(attachment.placeId)).filter((other) => {
      if (other === socket || other.readyState !== WebSocket.OPEN) return false;
      const otherAttachment = attachmentOf(other);
      return otherAttachment !== null && otherAttachment.phase !== "challenged";
    });
    if (others.length > 0) return;
    // A socket that never passed the challenge was never online, so its close starts no offline episode.
    if (attachment.phase !== "challenged") {
      // Never infer a timestamp: a daemon that sent no report leaves the last one in place.
      if (attachment.lastSeen && store.getCard(this.ctx.storage.sql, attachment.placeId) !== null) {
        // Read again: a deleted machine took its entry out of the row.
        this.seen = {
          ...this.readReports(),
          [attachment.placeId]: {
            at: attachment.lastSeen,
            version: attachment.version,
            ...(attachment.kernel === undefined ? {} : { kernel: attachment.kernel }),
            ...(attachment.sshAgain ? { sshAgain: true } : {}),
          },
        };
        store.putMeta(this.ctx.storage.sql, store.LAST_REPORTS_KEY, JSON.stringify(this.seen));
      }
      this.wentOffline(attachment.placeId);
      this.publishGone(attachment.placeId);
    }
  }

  /**
   * K-706: pushes the grant table, the Access settings and the reach list of each v3 daemon whose copy changed. Then
   * the Sessions that lost their Wire close (plan section 9), and every Session in a lockdown.
   */
  async pushGrants(graph: Graph, now: number, reconciled = false): Promise<void> {
    this.closeSessions(graph, now);
    // Reconciliation often observes no change. Never extend a deadline here: the
    // machine still has to request its lease and prove which revision it applied.
    const epoch = reconciled ? policyEpoch(this.ctx.storage.sql) : null;
    await Promise.all(
      this.ctx.getWebSockets(DAEMON_TAG).map(async (socket) => {
        try {
          const a = epoch && attachmentOf(socket);
          if (
            a &&
            a.phase === "v3" &&
            a.policyEpoch === epoch &&
            a.revision !== undefined &&
            a.applied === a.revision &&
            !this.pending.has(socket) &&
            (a.expiresAt ?? 0) > now &&
            a.nextTransitionAt === null &&
            a.policyConfig === this.policyConfig() &&
            !a.accessEvidence
          ) {
            // A plain audience can acquire new path rules even without a database change.
            // Refresh as on a lease renewal. A changed observation publishes a full policy.
            if (a.observeAccess) this.machineAccess?.refresh(now);
            return;
          }
          await this.pushTo(socket, graph, now);
        } catch (pushError) {
          // A socket that closed meanwhile keeps the others from nothing; its daemon gets every table on its reconnect.
          console.warn("v3 grant push to a daemon failed", pushError);
        }
      }),
    );
  }

  /**
   * `sessions-close` for the Jobs whose Session the rule refuses now; in a lockdown, for every Session. With `placeId`,
   * only for the daemon of that place, which just connected. A Job drops its revoked gates once its daemon got the
   * close, so a daemon that was away gets it on its reconnect, and a connected one gets it once.
   */
  closeSessions(graph: Graph, now: number, placeId?: CardId): void {
    const sql = this.ctx.storage.sql;
    const lockdown = pauseModeOf(sql) === "lockdown";
    const projection = currentProjection(sql);
    const revoked = lockdown
      ? new Map<CardId, JobId[]>()
      : projection
        ? projection.compileOffline((index) => revokedJobs(sql, index, now, this.holds))
        : revokedJobs(sql, graph, now, this.holds);
    for (const socket of this.ctx.getWebSockets(placeId === undefined ? DAEMON_TAG : placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment?.phase !== "v3" || socket.readyState !== WebSocket.OPEN) continue;
      const jobIds = revoked.get(attachment.placeId) ?? [];
      try {
        if (lockdown) send(socket, { type: "sessions-close", jobIds: null, reason: LOCKDOWN_REASON });
        else if (jobIds.length > 0) {
          send(socket, { type: "sessions-close", jobIds, reason: REVOKED_REASON });
        }
      } catch (sendError) {
        console.warn(
          `v3 sessions-close not sent to ${attachment.placeId}; it goes on its reconnect`,
          sendError,
        );
      }
    }
  }

  private async pushTo(socket: WebSocket, graph: Graph, now: number): Promise<void> {
    const attachment = attachmentOf(socket);
    if (attachment?.phase !== "v3" || socket.readyState !== WebSocket.OPEN) return;
    if (this.withheld(attachment)) return;
    const listing = this.firstListing(attachment.placeId, graph, now);
    if (listing) {
      await listing;
      return this.pushTo(socket, externalFacts(this.ctx.storage.sql), Date.now());
    }
    const projection = this.sendPolicy(socket, attachment, graph, now);
    return this.pushEvents(socket, graph, now, attachment, projection);
  }

  /**
   * A kernel that just started cannot prove a passkey login before its first listing of Cloudflare. A policy without the
   * proof would end those logins, and the next one would let them in again. So the first policy waits for the listing, at
   * most `FIRST_LISTING_MS`. The machine keeps the one that it has. Only a lockdown does not wait.
   */
  private firstListing(placeId: CardId, graph: Graph, now: number): Promise<void> | null {
    const { sql } = this.ctx.storage;
    const access = this.machineAccess;
    if (this.listing === null || !access?.expected || pauseModeOf(sql) === "lockdown") return null;
    if (this.listing !== undefined) return this.listing;
    this.policyCards(graph, placeId, now, currentProjection(sql));
    const read = access.current(now) ? undefined : access.pending;
    return (this.listing = read
      ? Promise.race([read, scheduler.wait(FIRST_LISTING_MS)]).then(() => void (this.listing = null))
      : null);
  }

  private policyCards(
    graph: Graph,
    placeId: CardId,
    now: number,
    projection?: Projection,
    sql = this.ctx.storage.sql,
  ) {
    if (!this.config.teamDomain) return [];
    if (this.accessGraph !== (projection?.facts ?? graph)) {
      this.machineAccess?.graphChanged();
      this.accessGraph = projection?.facts ?? graph;
    }
    const cards = cardAccess(sql, graph, placeId, now, this.machineAccess, projection);
    const hooks = this.config.hookClientIds;
    const clients =
      hooks && (projection ? projection.compileOffline((index) => hooks(index, now)) : hooks(graph, now));
    if (clients === undefined || clients.size === 0) return cards;
    return cards.map((card) => {
      const hookClientId = clients.get(card.cardId);
      return hookClientId === undefined ? card : { ...card, hookClientId };
    });
  }

  private policyConfig() {
    const { release, hosts, zone, extraZones, reservedHosts, teamDomain, listAccessApps, hookClientIds } =
      this.config;
    return JSON.stringify([
      this.config.workerVersion ?? release,
      hosts,
      zone,
      extraZones,
      reservedHosts,
      teamDomain,
      !!listAccessApps,
      !!hookClientIds,
    ]);
  }

  private async extend(socket: WebSocket, a: Attachment, revision: number | undefined, now: number) {
    const expiresAt = now + LEASE_MS;
    if (
      !a.supportsLeaseExtend ||
      revision === undefined ||
      a.applied !== revision ||
      a.revision !== revision ||
      !a.expiresAt ||
      a.expiresAt <= now ||
      expiresAt <= a.expiresAt ||
      a.nextTransitionAt === undefined ||
      (a.nextTransitionAt !== null && a.nextTransitionAt <= expiresAt) ||
      !a.policyEpoch ||
      this.pending.has(socket) ||
      this.socketOf(a.placeId)?.socket !== socket ||
      a.policyConfig !== this.policyConfig()
    )
      return false;
    if (a.observeAccess) this.machineAccess?.refresh(now);
    let leaseEnd = expiresAt;
    if (a.accessEvidence) {
      // Never renew a path or passkey interval from a saved digest. A fresh observation
      // must cover this lease, while concurrent renewals within five seconds share one read.
      const access = this.machineAccess;
      if (!access) return false;
      const freshFloor = expiresAt - 5_000;
      const refresh = () => {
        access.refresh(now, true);
        return access.pending;
      };
      const pending = access.pending ?? (access.expiresAt < freshFloor ? refresh() : undefined);
      if (pending && (await pending)) return true; // Changed evidence pushes a new policy.
      // An in-flight read may have started too early to cover this lease.
      if (!access.pending && access.expiresAt < freshFloor && (await refresh())) return true;
      const current = attachmentOf(socket);
      if (!current || current.revision !== revision || this.socketOf(a.placeId)?.socket !== socket)
        return true;
      leaseEnd = Math.min(expiresAt, access.expiresAt);
      if (
        !current.expiresAt ||
        current.expiresAt <= Date.now() ||
        current.expiresAt >= leaseEnd ||
        leaseEnd < freshFloor ||
        access.evidence !== a.accessEvidence ||
        current.policyEpoch !== a.policyEpoch ||
        current.policyConfig !== this.policyConfig()
      )
        return false;
      a = current;
    }
    if (policyEpoch(this.ctx.storage.sql) !== a.policyEpoch) return false;
    socket.serializeAttachment({ ...a, expiresAt: leaseEnd });
    send(socket, { type: "policy-lease", revision, expiresAt: leaseEnd });
    return true;
  }

  private sendPolicy(socket: WebSocket, attachment: Attachment, graph: Graph, now: number) {
    return sampleSql(this.ctx.storage.sql, "policy.push", (sql) =>
      this.buildPolicy(sql, socket, attachment, graph, now),
    );
  }

  /** Reserve revisions once per connection. Hibernation preserves the cursor without a write per heartbeat. */
  private buildPolicy(sql: SqlStorage, socket: WebSocket, attachment: Attachment, graph: Graph, now: number) {
    const { placeId } = attachment;
    const delivery = machineProjectionMode(sql, attachment.protocol ?? "", now);
    if (delivery === "withhold") return;
    const projection = delivery === "identity" ? currentProjection(sql, true) : undefined;
    const revokedAt = (at: number) =>
      projection
        ? projection.compileOffline((index) => revokedJobs(sql, index, at, this.holds))
        : revokedJobs(sql, graph, at, this.holds);
    if (projection) graph = projection.facts;
    const block = 1_000_000;
    let revision = (attachment.revision ?? 0) + 1;
    if (attachment.revision === undefined || revision % block === 0) {
      const key = `machine-policy:${placeId}` as const;
      revision = Number(store.getMeta(sql, key) ?? 0) + block;
      if (!Number.isSafeInteger(revision)) throw new Error("Invalid machine policy revision");
      store.putMeta(sql, key, String(revision));
    }
    const mode = pauseModeOf(sql);
    const adminHost = this.config.hosts[0]?.toLowerCase() ?? null;
    const teamDomain = this.config.teamDomain || null;
    const cards = this.policyCards(graph, placeId, now, projection, sql).map((card) =>
      mode === "lockdown" ? { cardId: card.cardId, audiences: card.audiences } : card,
    );
    const exposures = daemonTunnels(sql, graph);
    const tunnels = new Map(exposures.map((t) => [t.cardId, t.hostname]));
    const rules = {
      zone: this.config.zone?.toLowerCase() || null,
      extraZones: this.config.extraZones ?? [],
      reserved: this.reservedHosts(),
      claimed: claimsOf(graph, exposures),
      adminHost,
      leadsHere: this.leadsHere(sql),
    };
    const hosts = new Map<CardId, string[]>();
    // A `lan` card gets no tunnel host: the shared machine's tunnel gate never serves it.
    const lanCards = lanCardsOf(graph);
    for (const [hostname, id] of rules.claimed) {
      const card = graph.cards.get(id);
      if (
        // Its card names the address of a local port, and only an open port answers there.
        (card && workloadDriver(card) === "local-port" && !tunnels.has(id)) ||
        (lanCards.has(id) && id !== placeId) ||
        !runsOn(graph, id, placeId) ||
        tunnelHostProblem(hostname, rules.zone, rules.reserved, rules.extraZones) !== null
      )
        continue;
      const list = hosts.get(id) ?? [];
      list.push(hostname);
      hosts.set(id, list);
    }
    // A heartbeat may reuse evidence while the provider refresh runs. It cannot renew that evidence.
    let deadline = now + LEASE_MS;
    if (this.machineAccess && cards.some((card) => card.paths?.length))
      deadline = Math.min(deadline, this.machineAccess.expiresAt);
    for (const card of cards)
      for (const audience of card.audiences) {
        if (audience.passkeyBefore !== undefined)
          deadline = Math.min(deadline, audience.passkeyBefore * 1000 + LEASE_MS);
        if (this.machineAccess?.needsObservation(audience.aud))
          deadline = Math.min(deadline, this.machineAccess.expiresAt);
      }
    const placeCard = graph.cards.get(placeId);
    // What the card of the machine says; its local KITSHN_MESH_PORT=off still wins.
    const mesh =
      placeCard !== undefined
        ? {
            mesh: placeMesh(placeCard),
            localNetwork: localNetworkOf(placeCard),
            buildCache: buildCacheOf(placeCard) ?? ("default" as const),
          }
        : {};
    const bindings = readRoutes(sql, placeId);
    /** The cards with a local port that several people approved, and its end. */
    const approvedPorts = new Map<CardId, number>();
    if (exposures.some(({ approved }) => approved !== undefined)) {
      const looks = new Map(openLooks(sql, now).map(({ id, until }) => [id, until]));
      for (const { cardId, approved } of exposures)
        if (approved !== undefined) approvedPorts.set(cardId, looks.get(approved) ?? now);
    }
    const doors = speaksDoors(attachment.protocol ?? "") ? openLooks(sql, now).filter(isDoor) : [];
    /** The addresses that this port is open for on approvals. The machine closes each one by its own clock too. */
    const approvedDoors = (cardId: CardId, at: number) => {
      const { port, protocol } = capabilityConfig(graph.cards.get(cardId)!, "workload") ?? {};
      // The page named no other port, and a card without one asks nobody.
      if (typeof port !== "number" || typeof protocol !== "string") return [];
      return doors.flatMap(({ id, caller, cardId: of, from, until }) => {
        const leaf = graph.members.get(caller);
        return of === cardId && leaf?.kind === "leaf" && at < until && this.holds(allOf(id), at)
          ? [
              {
                memberId: caller,
                entryPlaceId: placeId,
                connectionId: id,
                cardId,
                placeId,
                level: "use" as const,
                op: doorOp({ port, protocol }, from),
                endsAt: until,
                source: "wire" as const,
                externalId: leaf.externalId,
              },
            ]
          : [];
      });
    };
    const view = (at: number): PolicyView => {
      if (!graph.cards.has(placeId)) return { tables: [], places: [], peers: [], revoked: null, ...mesh };
      const clients = mode === "lockdown" ? null : clientGrants(sql, graph, placeId, at, projection);
      const tables = withMeshProxies(
        graph,
        placeId,
        [
          ...(projection?.tables(placeId, at, mode) ?? placeGrantTable(graph, placeId, at, mode)).values(),
        ].map((table) => ({
          ...table,
          ...(table.activeSite && {
            activeSite: {
              ...table.activeSite,
              logins: siteLoginApps(graph, projection, table.cardId, at, mode),
            },
          }),
          ...(table.cardId === placeId && bindings.length
            ? {
                gatewayRoutes: projection
                  ? projection.compileOffline((index) => gatewayRoutes(index, bindings, at, mode))
                  : gatewayRoutes(graph, bindings, at, mode),
              }
            : {}),
          ...(table.capabilities?.some((key) => externalPluginOf(key) !== null) ||
          (mode === "off" && doors.some(({ cardId }) => cardId === table.cardId))
            ? {
                clientGrants: {
                  paused: mode !== "off",
                  grants: [...(clients?.get(table.cardId) ?? []), ...approvedDoors(table.cardId, at)],
                },
              }
            : {}),
          ...(table.capabilities?.includes("external:t3")
            ? {
                rows: table.rows.map((row) => {
                  const name =
                    row.verifier === "place"
                      ? graph.cards.get(row.externalId as CardId)?.name
                      : row.verifier === "token"
                        ? graph.members.get(row.leafId)?.name
                        : undefined;
                  return name && name !== row.externalId ? { ...row, displayName: name } : row;
                }),
              }
            : {}),
          ...(workloadDriver(graph.cards.get(table.cardId)!) === "site" ? { siteRoute: true } : {}),
          tunnelHosts:
            at < (approvedPorts.get(table.cardId) ?? Infinity) ? (hosts.get(table.cardId) ?? []) : [],
        })),
        at,
        adminHost,
        mode,
        projection,
      );
      return {
        tables,
        places: placeClients(graph, tables),
        peers: mode === "off" ? reachOf(graph, placeId, at, tunnels, rules, projection) : [],
        revoked: mode === "lockdown" ? null : (revokedAt(at).get(placeId) ?? []),
        ...mesh,
      };
    };
    const ends = [
      ...lookEndsAt(sql, placeId, now),
      ...doors.map(({ until }) => until),
      ...approvedPorts.values(),
    ];
    const { current, transitions, expiresAt } = projection
      ? projection.schedule(now, deadline, view, ends)
      : machinePolicy(graph, now, deadline, view);
    const dispatch = captureCapabilitySync(sql, "daemon", placeId);
    this.pending.set(socket, {
      revision,
      projectionRevision: projection?.revision,
      dispatch,
      revoked: current.revoked ?? [],
    });
    // Retain the first boundary even if it lies beyond this lease. Pending dispatch and
    // revocation work cannot be acknowledged from RAM after hibernation. Gateway routes
    // have their own kernel deadlines and require a full application on every renewal.
    let next = projection
      ? projection.nextEnd(now)
      : (permissionChanges(graph, now, Infinity)[0] ?? Infinity);
    for (const table of current.tables)
      for (const grant of table.clientGrants?.grants ?? [])
        if (grant.endsAt !== null) next = Math.min(next, grant.endsAt);
    const requiresObservation = cards.some(
      (c) =>
        c.paths?.length ||
        c.audiences.some((a) => a.passkeyBefore !== undefined || this.machineAccess?.needsObservation(a.aud)),
    );
    const access = this.machineAccess;
    const accessEvidence = requiresObservation ? access?.evidence : null;
    // The daemon asks again one keepalive before the deadline, on 30 s ticks. Top up a
    // snapshot whose Access observation clipped it below the safe margin, without
    // re-triggering on Wire or client-grant deadlines (which machinePolicy applies after).
    const clipped = requiresObservation && deadline < now + LEASE_MS - KEEPALIVE_MS / 2;
    if (clipped && access && !access.pending) access.refresh(now, true);
    const awaitingEvidence = access?.pending && (clipped || !access.current(now));
    // What several people approved can end by itself: an approver loses the right, the login that asked ends, or somebody
    // takes it back. No fingerprint shows that, so a machine with such a thing open gets the whole policy each time.
    const onApprovals =
      projection !== undefined &&
      (doors.some(({ cardId }) => {
        const card = graph.cards.get(cardId);
        return card !== undefined && ownerPlace(card) === placeId;
      }) ||
        exposures.some((exposure) => exposure.approved !== undefined && exposure.placeId === placeId) ||
        sessionOnApprovals(sql, placeId) ||
        awaitsResume(sql) !== null);
    if (
      onApprovals ||
      (!projection && graph !== loadGraph(sql)) ||
      dispatch.length ||
      current.revoked === null ||
      current.revoked.length ||
      bindings.length ||
      awaitingEvidence ||
      (requiresObservation && !accessEvidence) ||
      (!requiresObservation && expiresAt < now + LEASE_MS)
    )
      next = Math.min(next, expiresAt);
    const base = { ...attachment, revision, expiresAt };
    const extended = {
      ...base,
      // The triggers of the drain, the switch and the schema renew it, so no lease outlives the kind of its policy.
      policyEpoch:
        projection && !speaksProjectionLease(attachment.protocol ?? "") ? undefined : policyEpoch(sql),
      policyConfig: this.policyConfig(),
      observeAccess: !!this.machineAccess?.observing && !!teamDomain,
      accessEvidence,
      nextTransitionAt: Number.isFinite(next) ? next : null,
    };
    // Reserve space for future status and acknowledgement fields. Never reuse old evidence on overflow.
    socket.serializeAttachment(
      extended.policyConfig.length <= 512 && JSON.stringify(extended).length * 2 <= 15 * 1024
        ? extended
        : { ...base, policyEpoch: undefined, policyConfig: undefined },
    );
    // A cold or expired push can precede the provider response. If its digest was
    // unchanged there is no global broadcast, but this socket still needs its proof.
    if (access?.pending && awaitingEvidence)
      this.ctx.waitUntil(
        access.pending.then((changed) => {
          if (
            !changed &&
            access.evidence &&
            attachmentOf(socket)?.revision === revision &&
            this.socketOf(placeId)?.socket === socket
          )
            return this.pushTo(socket, externalFacts(this.ctx.storage.sql), Date.now());
        }),
      );
    const { tables, places, peers, revoked } = current;
    send(socket, {
      type: "grants",
      tables,
      places,
      hash: String(revision),
      policy: {
        ...(projection ? { identityProjection: true as const } : {}),
        revision,
        issuedAt: now,
        expiresAt,
        teamDomain,
        cards,
        peers,
        revoked,
        ...mesh,
        transitions,
      },
    });
    return projection;
  }

  async pushSubscriptions(graph: Graph, now: number) {
    await Promise.all(
      this.ctx.getWebSockets(DAEMON_TAG).map(async (socket) => {
        const attachment = attachmentOf(socket);
        if (attachment?.phase !== "v3" || socket.readyState !== WebSocket.OPEN) return;
        if (!this.withheld(attachment))
          await this.pushEvents(socket, graph, now, attachment, currentProjection(this.ctx.storage.sql));
      }),
    );
  }

  private async pushEvents(
    socket: WebSocket,
    graph: Graph,
    now: number,
    attachment: Attachment,
    projection?: Projection,
  ) {
    const { placeId } = attachment;
    const pauseMode = pauseModeOf(this.ctx.storage.sql);
    if (this.events !== null) {
      const events = this.events;
      const subscribed = events.subscribedEvents(projection?.facts ?? graph, placeId);
      // K-1504: a Pause halts every delivery, so a machine runs no offline trigger during one either.
      const compile = (index: Graph) => events.offlineTriggers(index, placeId, now);
      // Offline triggers persist independently of the policy cursor, including across restarts.
      const deadline = attachmentOf(socket)?.expiresAt ?? now;
      const triggers =
        pauseMode !== "off"
          ? []
          : projection
            ? projection
                .compileOffline(compile)
                .map((trigger) => ({ ...trigger, until: Math.min(trigger.until ?? deadline, deadline) }))
            : compile(graph);
      // These end with the lease, so a machine that has some gets them again with its whole policy.
      const a = projection && triggers.length > 0 ? attachmentOf(socket) : null;
      if (a)
        socket.serializeAttachment({
          ...a,
          nextTransitionAt: Math.min(a.nextTransitionAt ?? deadline, deadline),
        });
      await this.pushOnce(
        socket,
        { subscribed, triggers },
        (hash) => ({
          type: "events",
          subscribed,
          triggers,
          hash,
        }),
        projection,
      );
    }
  }

  /** Sends `message` unless the socket got the same content last time. */
  private async pushOnce(
    socket: WebSocket,
    content: unknown,
    message: (hash: string) => WorkerMessage,
    projection?: Projection,
  ) {
    const revision = attachmentOf(socket)?.revision;
    const hash = await sha256Hex(JSON.stringify(content));
    // Read again after the await: another push may have sent this content meanwhile.
    const current = attachmentOf(socket);
    if (current === null || current.eventsHash === hash || socket.readyState !== WebSocket.OPEN) return;
    const sql = this.ctx.storage.sql;
    if (
      machineProjectionMode(sql, current.protocol ?? "", Date.now()) !== (projection ? "identity" : "legacy")
    )
      return;
    const frame = message(hash);
    if (
      projection &&
      (current.revision !== revision ||
        store.getMeta(sql, "graph_revision") !== projection.revision ||
        (frame.type === "events" && frame.triggers.length && pauseModeOf(sql) !== "off"))
    )
      return;
    socket.serializeAttachment({ ...current, eventsHash: hash });
    send(socket, frame);
  }

  /** Capability 5: the stored plugin states of a place, then the shared ones, each with its revision. */
  private statesOf(
    placeId: CardId,
  ): Array<{ plugin: string; blob: unknown; rev: string; scope: StateScope }> {
    const sql = this.ctx.storage.sql;
    const own = sql
      .exec<{ scope_key: string; blob: ArrayBuffer }>(
        "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? AND scope_key >= ? AND scope_key < ? ORDER BY scope_key",
        PLUGIN_STATE_KIND,
        `${placeId}/`,
        `${placeId}0`,
      )
      .toArray()
      .map((row) => ({
        plugin: row.scope_key.slice(placeId.length + 1),
        ...decodeState(row.blob),
        scope: "machine" as const,
      }));
    const shared = sql
      .exec<{ scope_key: string; blob: ArrayBuffer }>(
        "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? ORDER BY scope_key",
        PLUGIN_SHARED_STATE_KIND,
      )
      .toArray()
      .map((row) => ({ plugin: row.scope_key, ...decodeState(row.blob), scope: "shared" as const }));
    return [...own, ...shared];
  }

  /**
   * Capability 5: stores a plugin state with the next revision. A `machine` state goes to the daemon of its place
   * only, so no other machine sees it; a `shared` state goes to every v3 daemon (docs/v3/architecture.md section 1.4),
   * and only a machine that runs a card of the plugin writes it.
   */
  private setState(
    socket: WebSocket,
    placeId: CardId,
    message: Extract<DaemonV3Message, { type: "state-set" }>,
  ) {
    const answer = (error: string | null) =>
      send(socket, { type: "request-answer", requestId: message.requestId, error });
    // K-1504: a plugin state can carry desired access (such as a placement), so it waits for Resume like an op.
    if (pauseModeOf(this.ctx.storage.sql) !== "off")
      return answer("kitshn is paused, so it keeps no new plugin state.");
    const scope = message.scope ?? "machine";
    const [kind, key, tag] =
      scope === "shared"
        ? ([PLUGIN_SHARED_STATE_KIND, message.plugin, DAEMON_TAG] as const)
        : ([PLUGIN_STATE_KIND, `${placeId}/${message.plugin}`, placeTag(placeId)] as const);
    const sql = this.ctx.storage.sql;
    const own = externalCapability(message.plugin);
    if (
      scope === "shared" &&
      ![...loadGraph(sql).cards.values()].some((card) => card.placeId === placeId && hasCapability(card, own))
    )
      return answer(
        `Every machine gets the shared state of ${message.plugin}, so only a machine with a card of ${message.plugin} (${own}) writes it. ${placeId} has none.`,
      );
    const stored = store.getPluginKv(sql, kind, key);
    const rev = stored === null ? null : decodeState(stored).rev;
    if (message.expectedRev !== undefined && message.expectedRev !== rev)
      return answer(
        `The state of ${message.plugin} is at revision ${rev ?? "none"}, not ${message.expectedRev ?? "none"}.`,
      );
    const next = String(rev === null ? 1 : Number(rev) + 1);
    const bytes = new TextEncoder().encode(JSON.stringify({ rev: next, blob: message.blob ?? null }));
    if (bytes.byteLength > PLUGIN_STATE_MAX_BYTES)
      return answer(`A plugin state holds at most ${PLUGIN_STATE_MAX_BYTES} bytes of JSON.`);
    store.putPluginKv(sql, kind, key, bytes.buffer as ArrayBuffer);
    answer(null);
    for (const each of this.ctx.getWebSockets(tag)) {
      const target = attachmentOf(each);
      if (target?.phase !== "v3" || each.readyState !== WebSocket.OPEN || this.withheld(target)) continue;
      try {
        send(each, { type: "state", plugin: message.plugin, blob: message.blob ?? null, rev: next, scope });
      } catch (sendError) {
        // A socket that closed meanwhile gets every state again when its daemon connects.
        console.warn(`v3 plugin state of ${message.plugin} not sent to a daemon`, sendError);
      }
    }
  }

  /** The accepted v3 socket of a place, or null when its machine is not connected that way. */
  policyRevision(placeId: CardId) {
    return this.socketOf(placeId)?.attachment.revision;
  }

  private socketOf(placeId: CardId): { socket: WebSocket; attachment: Attachment } | null {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment?.phase === "v3" && socket.readyState === WebSocket.OPEN && !this.withheld(attachment))
        return { socket, attachment };
    }
    return null;
  }

  /** The services that a machine starts right now with their Actions. */
  private readonly applying = new Set<CardId>();

  /**
   * The machine op `name` as a one-op plugin, for the registry of one call, or null when no connected machine of the
   * target card reports it. The registry decodes the target and the one rule checks the level that the daemon
   * declared, before `run` sends the op. An op reaches only the cards that its plugin serves (`pluginServesCard`): a
   * built-in plugin the workload drivers or the `place` card that its `PluginReport` declares (so `exec.*` runs only on
   * a place card, at the level of that place), an external plugin the cards with its own `external:<plugin>`
   * capability. The same null for a missing card, a card that the plugin does not serve and an offline machine, so a
   * refusal cannot tell whether a card exists. A deploy that names an address which its card does not hold yet also
   * needs what `caller` needs for it on the zone card (`claimRequirements`).
   */
  machinePlugin(
    graph: Graph,
    name: string,
    given: unknown,
    caller: Claimer,
    builtInOnly = false,
  ): Plugin | null {
    // kitshn gives them to the card when the service is live. The machine has no use for them.
    const {
      actions: brought,
      subscriptions: sentEvents,
      ...sentOn
    } = SERVICE_STARTS.includes(name) && isRecord(given)
      ? given
      : { actions: undefined, subscriptions: undefined };
    const rawInput = brought === undefined && sentEvents === undefined ? given : sentOn;
    if (isOpName(name) || retiredOp(name) !== null) return null;
    const dot = name.indexOf(".");
    const kind = name.slice(0, dot);
    const short = name.slice(dot + 1);
    // A Session Pass keeps its spec. Service env values belong only in the direct stream.
    if (name === "service.publish" && Option.isNone(decodePublish(rawInput))) return null;
    const target = decodeTarget(rawInput);
    if (dot < 1 || Option.isNone(target)) return null;
    const card = graph.cards.get(target.value.cardId);
    if (card === undefined) return null;
    // `exec.run` targets the place card itself; every other machine op targets a card that runs on a place.
    const placeId = machinePlace(card);
    if (placeId === null) return null;
    const plugin = this.speaking(placeId)?.attachment.plugins.find((each) => each.plugin === kind);
    const spec = plugin?.ops.find((op: OpSpec) => op.name === name);
    if (plugin === undefined || spec === undefined) return null;
    if (builtInOnly && plugin.external) return null;
    if (!pluginServesCard(plugin, card)) return null;
    const cardId = card.id;
    const message = (memberId: MemberId) => {
      return {
        op: name,
        cardId,
        caller: daemonCaller(graph, memberId),
        // The daemon decodes its own input, so it gets every field that the caller sent.
        input: rawInput,
      };
    };
    const addresses = plugin.external ? null : namedAddresses(name, rawInput);
    const validateAddresses = (viewer: MemberId) => {
      if (addresses === "invalid")
        throw new PluginError(
          "invalid",
          "Name the addresses of a service in hostnames: up to 5, such as app.example.com.",
        );
      if (addresses) this.config.validateHostnames?.(cardId, addresses, viewer);
    };
    /** The card takes exactly these addresses as the call goes to the machine, checked again in the same turn. */
    const takeAddresses = (viewer: MemberId) => {
      validateAddresses(viewer);
      // The machine can disconnect while kitshn gathers the values of the app. Then nothing goes out, and nothing changes.
      if (addresses && addresses !== "invalid" && this.socketOf(placeId))
        this.nameAddresses(cardId, addresses);
    };
    const zoneNeeds =
      !addresses || addresses === "invalid"
        ? []
        : claimRequirements(
            graph,
            claimedHostnames(this.ctx.storage.sql, graph),
            caller,
            { cardId, hostnames: addresses, previewOf: previewOf(card) as CardId | null },
            name,
            Date.now(),
          );
    // A service apply is a deploy Job, so the card stays busy until its outcome is known.
    const job = name === SERVICE_APPLY_OP ? "deploy" : jobOf(short);
    /** A removal must run where the app was started. */
    const checkPlace = () => {
      const { sql } = this.ctx.storage;
      const problem =
        name === "compose.remove"
          ? teardownProblem(sql, cardId, placeId)
          : ["service.publish", "service.apply", "service.remove"].includes(name)
            ? serviceProblem(sql, cardId, placeId)
            : null;
      if (problem) throw new PluginError("refused", problem);
    };
    // #384: a rollback with no env starts with the values that the caller may read from the app's stores.
    const takesEnv =
      !plugin.external && name === COMPOSE_ROLLBACK_OP && isRecord(rawInput) && rawInput["env"] === undefined;
    const storedEnv = ({ memberId, passkey = false }: PluginCaller) =>
      this.appEnv(cardId, { memberId, passkey });
    const service = plugin.external ? null : serviceCall(name, rawInput);
    /** "Once" gives no buttons, so they stay out and nothing checks them. */
    const leftOut =
      brought !== undefined && !plugin.external && withoutButtons(graph, caller.memberId, cardId, Date.now());
    const actions =
      brought === undefined || plugin.external || leftOut ? null : Option.getOrNull(decodeActions(brought));
    const recipeEvents =
      sentEvents === undefined || plugin.external ? null : Option.getOrNull(decodeEvents(sentEvents));
    const eventsOf = (memberId: MemberId) =>
      recipeEvents ? (this.config.brings?.events(memberId, recipeEvents) ?? null) : null;
    const reserved = () => this.config.reservedTargets?.() ?? { hosts: [], zones: [] };
    /**
     * Notes what this start brings: its Actions, and the subscriptions that its people approved. An ordinary approval
     * of the start does not cover them. `actions`: whether it brings those.
     */
    const bring = ({ memberId, passkey = false, basis }: PluginCaller, job: string) => {
      if ((!actions && !recipeEvents) || !this.config.brings) return null;
      const need = { ...cardTarget(cardId), level: "control", op: CONFIGURE_OP } as const;
      const alone = evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, Date.now());
      const approval = basis?.kind === "request" ? basis.id : null;
      const events = (approval !== null && eventsOf(memberId)?.on(approval)) || [];
      const sets = approval !== null || alone.verdict === "run" ? actions : null;
      if (sets === null && events.length === 0) return null;
      if (this.applying.has(cardId)) throw new PluginError("refused", SERVICE_WORKS);
      this.config.brings.begin({ card_id: cardId, job, op: name, caller: memberId, approval }, sets, events);
      return { actions: sets !== null, functions: events.length > 0 };
    };
    /** Whether this start rests on a yes for one deploy. Then it throws while another one works. */
    const startsOnce = (memberId: MemberId): boolean => {
      const { sql } = this.ctx.storage;
      const now = Date.now();
      if (plugin.external || !withoutButtons(loadGraph(sql), memberId, cardId, now)) return false;
      if (this.applying.has(cardId)) throw new PluginError("refused", SERVICE_WORKS);
      startOnce(sql, cardId, memberId, now);
      return true;
    };
    /** Tells the caller that `actions.configure` has nothing left to do. */
    const says = (answer: unknown, brings: ReturnType<typeof bring>) => {
      if (!isRecord(answer)) return answer;
      if (!brings?.actions)
        // "Once" gives no buttons, so nobody has to set them up afterwards.
        return leftOut ? { ...answer, leftOut: "once" } : answer;
      const stopped = stoppedActions(this.ctx.storage.sql, card, actions!);
      return { ...answer, bringsActions: true, ...(stopped.length > 0 ? { stopped } : {}) };
    };
    // Somebody can have given this app its machine again just now (`askForComputer`).
    const startsHere = (memberId: MemberId) =>
      startNeed(loadGraph(this.ctx.storage.sql), memberId, placeId, cardId, Date.now());
    /**
     * A1: what the call needs on the machine for what it does there itself, as its contract says. `control` on the card
     * is not enough for a command of the caller's choice, as for a host Action (`actionGrants`), nor for a new port.
     */
    const onHost = onHostOf(name, rawInput);
    const hostNeeds = (memberId: MemberId): Requirement[] => {
      if (onHost === null) return [];
      const all = onHost === "anything";
      const now = loadGraph(this.ctx.storage.sql);
      const open = daemonTunnels(this.ctx.storage.sql, now).find(
        (each) => each.cardId === cardId && each.approved === undefined,
      )?.service;
      return [
        ...(all || onHost.command ? [startsHere(memberId)] : []),
        ...(all
          ? [{ ...cardTarget(placeId), level: "control", op: "exec.forward" } as const]
          : portRequires(placeId, onHost.port ?? null, [
              cardPort(now.cards.get(cardId)),
              open?.kind === "port" ? { port: open.port, protocol: "tcp" } : null,
            ])),
      ];
    };
    const sent = passesOn(name, plugin.external === true, spec.mode === "session", rawInput);
    const who = publicName(graph, caller.memberId);
    /** Why the machine would refuse it, or why nobody could give it. */
    const ready = (memberId: MemberId, asks: boolean) => {
      if (sentEvents !== undefined && recipeEvents === null)
        throw new PluginError("invalid", "The subscriptions of this service do not fit their schema.");
      if (brought !== undefined && actions === null && !leftOut)
        throw new PluginError("invalid", "The Actions of this service do not fit their schema.");
      if (configIssues.length > 0)
        throw new PluginError("invalid", `The config of ${kind} does not fit its schema: ${issuesText}.`);
      // No approval gives an address that the card may not hold, so such a call never asks.
      if (addresses !== null) validateAddresses(memberId);
      if (actions) checkSize(card, actions, memberId);
      // The page could not say what it does, and the machine would refuse it.
      if (asks && sent.wrong) throw new PluginError("invalid", sent.wrong);
      if (asks) checkPlace();
      // Before the passkey: the machine would refuse the call after it too.
      if (!asks && name === DOOR_OP && !plugin.external && !this.opensDoor(cardId, memberId))
        throw new PluginError("refused", DOOR_REFUSAL);
      if (asks && name === COMPOSE_ROLLBACK_OP && !plugin.external) {
        const { releaseTag } = rawInput as { readonly releaseTag?: string };
        const problem = noSuchRelease(this.ctx.storage.sql, graph, cardId, releaseTag);
        if (problem) throw new PluginError("invalid", problem);
      }
      if (asks && name === SERVICE_PUBLISH_OP) this.requireFiles(placeId, rawInput);
    };
    const base = {
      input: MachineTarget,
      level: spec.level,
      requires: (): Need[] => [
        { ...cardTarget(cardId), level: spec.level },
        ...hostNeeds(caller.memberId),
        ...zoneNeeds.map((need) => {
          const { op: _, ...target } = need;
          return target;
        }),
      ],
      beforeAsk: (_input: unknown, memberId: MemberId, asks: boolean) => {
        ready(memberId, asks);
        // Else the service would go live without them. `actions.configure` knows the passkey of the caller.
        if (actions)
          checkActions(
            loadGraph(this.ctx.storage.sql),
            { memberId, passkey: true },
            card,
            actions,
            Date.now(),
            reserved(),
          );
      },
      ...(onHost === null ? {} : { requirementOps: ["exec.run", "app.run", "exec.forward"] }),
      description: `The op ${short} of the ${kind} plugin on the machine ${placeId}.`,
      ...(job === undefined ? {} : { job }),
      // K-1504: only a built-in plugin may run during a Pause, so an external plugin cannot opt out of it.
      ...(spec.lowersAccess === true && !plugin.external ? { lowersAccess: true } : {}),
      ...(spec.ask === undefined ? {} : { ask: spec.ask }),
      ...(service
        ? {
            several: withActions(
              servicePage(this.ctx.storage.sql, graph, service, {
                card,
                placeId,
                user: this.osUser(placeId),
                who,
              }),
              actions === null && recipeEvents === null
                ? null
                : {
                    events: () => eventsOf(caller.memberId),
                    sql: this.ctx.storage.sql,
                    card,
                    placeId,
                    who,
                    actions,
                    find: () =>
                      actions &&
                      actionsOfDeploy(
                        loadGraph(this.ctx.storage.sql),
                        card,
                        actions,
                        { memberId: caller.memberId, passkey: false },
                        reserved(),
                      ),
                    ready: () => ready(caller.memberId, true),
                  },
            ),
          }
        : {}),
      ...(!plugin.external && Object.hasOwn(FOUND, name)
        ? {
            several: {
              find: async () => {
                if (name === DOOR_OP)
                  this.checkDoor(placeId, card, graph.members.get(caller.memberId), rawInput);
                const open = daemonTunnels(this.ctx.storage.sql, graph).find(
                  (each) => each.cardId === cardId,
                );
                if (name === LOCAL_PORT_OP) this.checkLocalPort(placeId, card, open, rawInput, graph);
                return FOUND[name as keyof typeof FOUND](
                  rawInput,
                  open && ingressOf(open.service),
                  card ? cardHostnames(card) : [],
                );
              },
            },
          }
        : {}),
      passesOn: sent,
      // What a plugin of kitshn does is known here. An outside plugin cannot make its own op look harmless.
      after: () =>
        !plugin.external && Object.hasOwn(machineOps, name)
          ? afterOf<never>(machineOps[name as keyof typeof machineOps].after, rawInput as never)
          : UNSTATED,
    };
    const { job: _job, lowersAccess: _lowersAccess, ...sessionBase } = base;
    // Capability 6: an external plugin that declares a recipe schema gets only a `config` that fits it on deploy.
    const schema = plugin.external && short === "deploy" ? plugin.recipe?.schema : undefined;
    // A schema that kitshn cannot read checks nothing, so the deploy fails closed instead of passing any config.
    const schemaProblem = schema === undefined ? null : jsonSchemaProblem(schema);
    const configIssues =
      schema === undefined
        ? []
        : schemaProblem !== null
          ? [
              {
                path: "",
                message: `cannot be checked: the plugin declares a schema that kitshn does not read (${schemaProblem})`,
              },
            ]
          : validateJsonSchema(schema as JsonSchema, isRecord(rawInput) ? rawInput["config"] : undefined);
    const issuesText = configIssues
      .map((issue) => `${issue.path || "config"} ${issue.message}`)
      .join("; ")
      .slice(0, MAX_CONFIG_ISSUES_CHARS);
    const op =
      spec.mode === "call"
        ? callOp({
            ...base,
            ...(takesEnv ? { ready: (_input, caller) => storedEnv(caller) } : {}),
            output: Schema.Unknown,
            run: async (context) => {
              // The running Job already holds the card, so a check in this turn fences a move that came first.
              checkPlace();
              if (RELEASE_CALLS.has(name))
                throw new PluginError("refused", "Only a Site release dispatches this operation.");
              const { memberId } = context.caller;
              validateAddresses(memberId);
              // The approval said which release starts, so the machine does not choose another one.
              const chosen = plugin.external ? {} : (context.chosenRelease ?? {});
              if (takesEnv) {
                const env = await storedEnv(context.caller);
                stillAllowed(context);
                return this.call(placeId, {
                  ...message(context.caller.memberId),
                  input: { ...rawInput, ...chosen, env: env.values, secretKeys: env.secretKeys },
                });
              }
              takeAddresses(memberId);
              if (["service.stop", "service.remove"].includes(name)) {
                serviceStops(this.ctx.storage.sql, cardId);
                // Files that still come in on approvals from before start nothing any more.
                this.closeSessions(loadGraph(this.ctx.storage.sql), Date.now(), placeId);
              }
              const { basis } = context.caller;
              if (name === DOOR_OP && !plugin.external && basis?.kind === "request")
                return await this.openDoor(placeId, basis.id, rawInput, message(memberId));
              if (
                name === LOCAL_PORT_OP &&
                !plugin.external &&
                basis?.kind === "request" &&
                isRecord(rawInput)
              ) {
                const until = this.sessions.opens!(basis.id, String(rawInput["port"]));
                const approved = { request: basis.id, until };
                const opened = await this.untilEnd(approved.until, () =>
                  this.call(placeId, { ...message(memberId), input: { ...rawInput, approved } }),
                );
                return { ...(opened as object), endsAt: approved.until };
              }
              const start = crypto.randomUUID();
              const once = name === SERVICE_APPLY_OP && startsOnce(memberId);
              const brings = bring(context.caller, start);
              if (brings || once) this.applying.add(cardId);
              const done = await this.call(placeId, {
                ...message(memberId),
                // An ordinary share opens a local port with no end.
                ...(isRecord(rawInput)
                  ? {
                      input: {
                        ...rawInput,
                        ...chosen,
                        ...(name === LOCAL_PORT_OP && !plugin.external ? { approved: undefined } : {}),
                      },
                    }
                  : {}),
              })
                .catch((error: unknown) => {
                  if (!brings) throw error;
                  this.config.brings!.end(start);
                  // Also when only the answer got lost and the service runs.
                  if (error instanceof Error)
                    error.message += ` Its ${[...(brings.actions ? ["Actions"] : []), ...(brings.functions ? ["functions"] : [])].join(" and ")} are not set up. Deploy it again for that.`;
                  throw error;
                })
                .finally(() => void ((brings || once) && this.applying.delete(cardId)));
              if (brings) {
                this.config.brings!.land(start);
                return says(done, brings);
              }
              if (name === "ports.set" && !plugin.external) this.namePort(cardId, rawInput);
              if (name === DOOR_OP && !plugin.external && isRecord(done) && isRecord(rawInput))
                this.noteDoor(context.caller, cardId, String(rawInput["ip"]), done["seconds"]);
              if (name === LOCAL_PORT_OP && !plugin.external)
                noteOutside(this.ctx.storage.sql, context.caller, { share: cardId }, NO_END, Date.now());
              if (name === "localhost.stop" && !plugin.external) forgetShare(this.ctx.storage.sql, cardId);
              const goesOn =
                !plugin.external && ["service.stop", "service.remove"].includes(name)
                  ? stillStarts(this.ctx.storage.sql, loadGraph(this.ctx.storage.sql), card)
                  : [];
              return goesOn.length > 0 && isRecord(done) ? { ...done, goesOn } : done;
            },
          })
        : callOp({
            // A `session` op answers a Pass and is never sent: the daemon gets it in the spec of the redeem. It writes
            // a Job and a Pass, so it waits for Resume like any op that is no read. Each call sends its own key.
            ...sessionBase,
            opens: true,
            ...(name === SERVICE_PUBLISH_OP && !plugin.external ? { runsAgain: true as const } : {}),
            unbound: ["key"],
            output: Schema.Unknown,
            run: async (context) => {
              let brings: ReturnType<typeof bring> = null;
              const answer = await (short === DEPLOY_BUNDLE_OP
                ? Promise.reject(
                    new PluginError(
                      "refused",
                      `${name} runs only through ${name === "site.deploy_bundle" ? "release.bundle" : "deploy.start"}.`,
                    ),
                  )
                : this.sessionOp(placeId, cardId, name, rawInput, {
                    memberId: context.caller.memberId,
                    machineClient: context.caller.machineClient,
                    opener: openerOf(context.caller),
                    ...(context.caller.basis ? { basis: context.caller.basis } : {}),
                    preview: context.caller.preview,
                    passkey: context.caller.passkey ?? false,
                    requirements: [
                      { ...cardTarget(cardId), level: spec.level, op: name },
                      ...hostNeeds(context.caller.memberId),
                      ...zoneNeeds,
                    ],
                    spec: { kind: "op", ...message(context.caller.memberId) },
                    ...(context.caller.commandId === undefined
                      ? {}
                      : { commandId: context.caller.commandId }),
                    ...(context.caller.cause === undefined ? {} : { cause: context.caller.cause }),
                    // As `deploy.start` does: the bundle carries no addresses, so the card takes them with the Pass.
                    withPass: (job) => {
                      if (name === SERVICE_PUBLISH_OP) startsOnce(context.caller.memberId);
                      takeAddresses(context.caller.memberId);
                      brings = bring(context.caller, job);
                    },
                  }));
              return says(answer, brings);
            },
          });
    return { kind, ops: { [short]: op } };
  }

  /**
   * A `session` op of a machine plugin: a Job of kind `session` and the Pass of its one Session. The input names the
   * Session key in `key`, as every exec op that answers a Pass does.
   */
  async sessionOp(
    placeId: CardId,
    cardId: CardId,
    name: string,
    rawInput: unknown,
    call: {
      readonly memberId: MemberId;
      /** `Caller.machineClient` of the request, undefined when no machine signed it in. */
      readonly machineClient: string | undefined;
      readonly opener: Opener;
      readonly preview: boolean;
      readonly passkey: boolean;
      readonly requirements: readonly Requirement[];
      readonly spec: JobSpec;
      /** The kind of its Job: `session` for a plugin op, `deploy` for `deploy.start`. */
      readonly jobKind?: Extract<JobKind, "session" | "deploy">;
      readonly basis?: Basis;
      /** A deploy that started: whether it goes on with the approval that it used up. */
      readonly approved?: boolean;
      readonly commandId?: string;
      /** The delivery of an `op` handler that makes the call: its Job keeps it for `job.ended` (K-2106). */
      readonly cause?: store.JobCause;
      /** Runs in the write that stores the Pass. A refusal here leaves no Job and no Pass. */
      readonly withPass?: (jobId: JobId) => void;
    },
  ): Promise<import("@kitshn/core").SessionGrant> {
    const key =
      typeof rawInput === "object" && rawInput !== null
        ? (rawInput as Record<string, unknown>)["key"]
        : undefined;
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key))
      throw new PluginError(
        "invalid",
        `${name} opens a Session: send key, the thumbprint of the Session key.`,
      );
    const hosts = { zone: this.config.zone || null, host: this.config.hosts[0] ?? null };
    const pass = await preparePass(call.spec);
    const urls = sessionUrls(placeId, pass.passId, hosts);
    if (typeof urls === "string") throw new PluginError("invalid", urls);
    if (!this.connected(placeId)) throw new PluginError("offline", `The machine ${placeId} is offline.`);
    const now = Date.now();
    const job: store.Job = {
      id: crypto.randomUUID(),
      placeId,
      cardId,
      kind: call.jobKind ?? "session",
      caller: call.memberId,
      state: "queued",
      progress: {
        ...executionContext(this.ctx.storage.sql, call),
        requirements: call.requirements as unknown as store.Json,
      },
      summary: name,
      createdAt: now,
    };
    const sql = this.ctx.storage.sql;
    const { grant, ended } = this.ctx.storage.transactionSync(() => {
      // Preparing the Pass yielded. A first placement could have changed before the Job pinned it.
      if (name === COMPOSE_BUNDLE_OP && store.getCard(sql, cardId)?.placeId !== placeId)
        throw new PluginError("refused", "The configured place changed. Retry the deploy.");
      const serviceRefusal = name === SERVICE_PUBLISH_OP ? serviceProblem(sql, cardId, placeId) : null;
      if (serviceRefusal) throw new PluginError("refused", serviceRefusal);
      call.withPass?.(job.id as JobId);
      store.putJob(sql, job);
      if (call.cause !== undefined) store.putJobCause(sql, job.id, call.cause);
      return storePass(
        sql,
        pass,
        {
          jobId: job.id as JobId,
          placeId,
          op: name,
          keyThumbprint: key,
          machineClient: call.machineClient,
          opener: call.opener,
          basis: call.basis ?? OWN_SHARES,
          context: {
            caller: call.memberId,
            requirements: call.requirements,
            passkey: call.passkey,
            stores: [],
            preview: call.preview,
            ...(call.approved === undefined ? {} : { start: call.approved }),
          },
        },
        urls,
        now,
      );
    });
    this.publish([...ended.map(jobEvent), jobEvent(job)]);
    return grant;
  }

  /** The workload names exactly these addresses, so one that a deploy left out is free for another card. */
  private nameAddresses(cardId: CardId, hostnames: readonly string[]): void {
    const sql = this.ctx.storage.sql;
    const workload = store.getCard(sql, cardId)?.capabilities.workload;
    if (workload === undefined) return;
    const config = withHostnames(workload.config, hostnames);
    if (!writeDeployedCapability(sql, cardId, "workload", { config, grantedBy: workload.grantedBy })) return;
    this.mapChanged();
    this.exposuresChanged();
  }

  /** The machine opens this port now, so the card names it too: `kitshn deploy` tells only the machine. */
  private namePort(cardId: CardId, input: unknown): void {
    const port = decodePort(input);
    const { sql } = this.ctx.storage;
    const workload = store.getCard(sql, cardId)?.capabilities.workload;
    if (workload === undefined || Option.isNone(port)) return;
    const config = { ...workload.config, port: port.value.port, protocol: port.value.protocol };
    if (writeDeployedCapability(sql, cardId, "workload", { config, grantedBy: workload.grantedBy }))
      this.mapChanged();
  }

  /**
   * An approval covers the files and variables of a bundle only if the request names them and the machine compares them with what
   * arrives. Else nobody is asked. An offline machine cannot say, and the call checks again once it starts.
   */
  requireFiles(placeId: CardId, input: unknown): void {
    if (Option.isNone(Schema.decodeUnknownOption(NamedBundle)(input)))
      throw new PluginError(
        "invalid",
        "This deploy needs an approval, and it does not say which files and variables it sends. Update the kitshn CLI on this computer, then deploy again.",
      );
    const socket = this.socketOf(placeId);
    if (socket !== null && !speaksBundleFiles(socket.attachment.protocol ?? ""))
      throw new PluginError(
        "invalid",
        `This deploy needs an approval, and the machine ${placeId} cannot check yet that the approved files and variables arrive. Update kitshn on it, then deploy again.`,
      );
  }

  /**
   * `job-start`: starts a Job with no Session. Whoever calls it checked the Job, Pause and the rule in the same turn
   * (exec.ts). Resolves with the `result` data: `{}`, or `WaitResult` with `wait`.
   */
  startJob(
    placeId: CardId,
    jobId: JobId,
    spec: JobSpec,
    wait: { readonly timeoutMs: number; readonly maxBytes: number } | null,
    startTimeoutMs?: number,
  ): Promise<unknown> {
    // `wait` ends before the Worker stops waiting: the daemon answers by `timeoutMs`, and a minute more covers the trip.
    const timeout = wait === null ? (startTimeoutMs ?? MACHINE_CALL_TIMEOUT_MS) : wait.timeoutMs + 60_000;
    return this.request(placeId, (id) => ({ type: "job-start", id, jobId, spec, wait }), {
      what: `the start of Job ${jobId}`,
      advice: LOOK_AT_JOB,
      timeoutMs: timeout,
    });
  }

  /** `job-stop`: TERM to the process group of the Job. */
  stopJob(placeId: CardId, jobId: JobId): Promise<unknown> {
    return this.request(placeId, (id) => ({ type: "job-stop", id, jobId, signal: "TERM" }), {
      what: `the stop of Job ${jobId}`,
      advice: LOOK_AT_JOB,
    });
  }

  /**
   * Tells the daemon of a place that offline drops wait for it. False when it is not connected.
   */
  wakeDrops(placeId: CardId): boolean {
    const connected = this.socketOf(placeId);
    if (connected === null) return false;
    send(connected.socket, { type: "drops.ready" });
    return true;
  }

  /** Protocol 4.11: tells the chosen machine that there are copies of kitshn for it. What it said before is old then. */
  wakeCopies(placeId: CardId): void {
    const connected = this.socketOf(placeId);
    if (connected === null || !speaksCopies(connected.attachment.protocol ?? "")) return;
    const { copies: _, ...rest } = connected.attachment;
    connected.socket.serializeAttachment(rest);
    send(connected.socket, { type: "copies.ready" });
  }

  /** What the connection of a machine says about the copies of kitshn, or null for an offline one. */
  copiesLive(placeId: CardId): MachineLive | null {
    const attachment = this.present(placeId);
    return attachment && { protocol: attachment.protocol ?? "", problem: attachment.copies?.problem };
  }

  /**
   * Tells the daemon of a place that a delivery that it may run is due, so it claims now. False when it is not connected.
   */
  wakeDeliveries(placeId: CardId): boolean {
    const connected = this.socketOf(placeId);
    if (connected === null) return false;
    send(connected.socket, { type: "deliveries.wake" });
    return true;
  }

  /** Every machine updates itself, so this only covers a call that comes before that. */
  requireSiteCalls(placeId: CardId, active: ActiveConfig, moves = false): void {
    const socket = this.socketOf(placeId);
    const asks = moves || KITSHN_FEATURES.some((feature) => active[feature] !== undefined);
    const speaks = moves ? speaksSiteMoves : speaksSiteCalls;
    if (asks && socket !== null && !speaks(socket.attachment.protocol ?? ""))
      throw new PluginError(
        "offline",
        `The machine ${placeId} gets its update of kitshn first. Try again in a few minutes.`,
      );
  }

  /** Whether events may start something on this machine now: its daemon runs a command as a Job, and no update comes first. */
  takesRuns(placeId: CardId): boolean {
    const attachment = this.socketOf(placeId)?.attachment;
    return speaksEventJobs(attachment?.protocol ?? "") && !updatesFirst(attachment);
  }

  /** Whether this machine gets its update before the next run (`machines/update-turn`). */
  updatesFirst(placeId: CardId): boolean {
    return updatesFirst(this.socketOf(placeId)?.attachment);
  }

  /** Whether a connected daemon explicitly declined pinned recipe deliveries (`pinnedRecipes: false`). */
  declinedRecipes(placeId: CardId): boolean {
    return this.socketOf(placeId)?.attachment.pinnedRecipes === false;
  }

  /** Records a connected daemon's recipe-runtime claim capability; returns true when it just turned false. */
  setPinnedRecipes(placeId: CardId, pinnedRecipes: boolean): boolean {
    const connected = this.socketOf(placeId);
    if (connected === null || connected.attachment.pinnedRecipes === pinnedRecipes) return false;
    const turnedOff = connected.attachment.pinnedRecipes !== false && !pinnedRecipes;
    connected.socket.serializeAttachment({ ...connected.attachment, pinnedRecipes });
    return turnedOff;
  }

  /** `stats`: a window of the metrics that the daemon keeps in memory. */
  stats: StatsRuntime["stats"] = (placeId, target, windowMs, maxPoints) =>
    this.request(placeId, (id) => ({ type: "stats", id, target, windowMs, maxPoints }), {
      timeoutMs: STATS_TIMEOUT_MS,
    });

  /**
   * `job-output`: reads the spool of the Job from byte offsets. An answer shows only once all of it is here, so kitshn asks
   * for small pieces, and each one has its own time: a slow connection takes long, and a machine that says nothing does not.
   */
  async jobOutput(
    placeId: CardId,
    jobId: JobId,
    from: { readonly out: number; readonly err: number },
    maxBytes: number,
  ): Promise<JobOutput> {
    const begun = Date.now();
    let read: JobOutput = { out: "", err: "", next: from, done: false };
    for (let left = maxBytes; ;) {
      const size = Math.min(left, OUTPUT_PIECE_BYTES);
      const at = read.next;
      let piece: JobOutput;
      try {
        piece = (await this.request(
          placeId,
          (id) => ({ type: "job-output", id, jobId, from: at, maxBytes: size }),
          { timeoutMs: OUTPUT_PIECE_MS },
        )) as JobOutput;
      } catch (error) {
        // The reader gets what is here, and its next read says what is wrong.
        if (left < maxBytes) return read;
        throw error;
      }
      read = { ...piece, out: read.out + piece.out, err: read.err + piece.err };
      const got = piece.next.out + piece.next.err - at.out - at.err;
      left -= got;
      // A full piece can lack the start of a character at the end of each stream.
      const more = got >= size - 6 && left > 6 && !piece.done;
      if (!more || Date.now() - begun > OUTPUT_MOST_MS) return read;
    }
  }

  /**
   * Calls an op of a built-in plugin on the machine of a card for a Member, after the caller passed the rule of the op
   * that calls it (`deploy.redeploy`). Throws `offline` when the machine does not run that op.
   */
  machineCall(
    placeId: CardId,
    cardId: CardId,
    op: string,
    memberId: MemberId,
    input: unknown,
  ): Promise<unknown> {
    const plugin = this.speaking(placeId)?.attachment.plugins.find(
      (each) => each.plugin === op.split(".")[0],
    );
    if (plugin === undefined || plugin.external || !plugin.ops.some((each: OpSpec) => each.name === op))
      return Promise.reject(new PluginError("offline", `The machine ${placeId} does not run ${op}.`));
    return this.call(placeId, {
      op,
      cardId,
      caller: daemonCaller(loadGraph(this.ctx.storage.sql), memberId),
      input,
    });
  }

  /** Why nobody can open this port on approvals. It asks nobody then. */
  private checkDoor(placeId: CardId, card: Card, member: Member | undefined, input: unknown) {
    if (!isRecord(input) || typeof input["ip"] !== "string" || isIP(input["ip"]) === 0)
      throw new PluginError("invalid", "Name the IP address in ip.");
    if (member?.kind !== "leaf" || member.verifier !== "person")
      throw new PluginError("refused", "Only a person opens a port for an address.");
    const { port, protocol } = capabilityConfig(card, "workload") ?? {};
    if (typeof port !== "number" || typeof protocol !== "string")
      throw new PluginError("refused", `${cardTitle(card)} names no port yet. Deploy it once more.`);
    if (!speaksDoors(this.socketOf(placeId)?.attachment.protocol ?? ""))
      throw new PluginError(
        "refused",
        `The machine of ${cardTitle(card)} cannot close a port by itself yet. Update that machine first.`,
      );
  }

  /** Whether a share of this person opens a port, also when the machine cannot ask for a proof any more. */
  private opensDoor(cardId: CardId, memberId: MemberId) {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    const table =
      currentProjection(sql)?.daemon(cardId, now, "off") ?? daemonGrants(loadGraph(sql), cardId, now);
    return (
      table.public ||
      table.rows.some((row) => row.leafId === memberId && !row.needsPasskey && atLeast(row.level, "use"))
    );
  }

  /** Opens a port on approvals: the machine first hears for which address and until when. */
  private async openDoor(
    placeId: CardId,
    request: string,
    input: unknown,
    message: Parameters<ConnectBridge["call"]>[1],
  ) {
    const from = isRecord(input) && typeof input["ip"] === "string" ? input["ip"] : "";
    return await this.untilEnd(this.sessions.opens!(request, from), async () => {
      const connected = this.speaking(placeId);
      if (!connected) throw new PluginError("offline", `The machine ${placeId} is not connected.`);
      await this.pushTo(connected.socket, externalFacts(this.ctx.storage.sql), Date.now());
      return await this.call(placeId, message);
    });
  }

  /** A door on an own share. Nothing closes it before its time, so the person who signs its login out reads of it. */
  private noteDoor(caller: PluginCaller, cardId: CardId, ip: string, seconds: unknown) {
    const now = Date.now();
    if (typeof seconds === "number")
      noteOutside(this.ctx.storage.sql, caller, { door: { cardId, ip } }, now + seconds * 1000, now);
  }

  /** Why nobody can open this local port on approvals. It asks nobody then. */
  private checkLocalPort(
    placeId: CardId,
    card: Card,
    open: DaemonTunnel | undefined,
    input: unknown,
    graph: Graph,
  ) {
    if (!speaksApprovedPorts(this.socketOf(placeId)?.attachment.protocol ?? ""))
      throw new PluginError(
        "refused",
        `The machine of ${cardTitle(card)} cannot close a local port by itself yet. Update that machine first.`,
      );
    if (open && open.approved === undefined)
      throw new PluginError(
        "refused",
        `${cardTitle(card)} has a port at ${open.hostname} already, for as long as nobody stops it. Stop that one first.`,
      );
    const share = decodeShare(input);
    if (Option.isNone(share)) throw new PluginError("invalid", "Name the hostname and the port.");
    const { hostname, port } = share.value;
    // Its door on the network knows no approvals, so they could not close it.
    if (lanCardsOf(graph).has(card.id))
      throw new PluginError(
        "refused",
        `${cardTitle(card)} answers only on the local network, so nothing would open at ${hostname}.`,
      );
    const exposure = { kind: "tunnel", cardId: card.id, hostname, service: { kind: "port", port } } as const;
    const rules = this.exposureRules(placeId, "localhost", graph);
    const [problem] = acceptExposures(graph, placeId, [exposure], rules, "localhost").dropped;
    if (problem) throw new PluginError("refused", `${hostname} cannot be the address: ${problem.reason}.`);
  }

  /** The approvals of a call are used, also where the machine fails. Whoever reads why can try again until their end. */
  private async untilEnd<T>(until: number, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const text = `${error.message.replace(/\.?$/, ".")} The approvals count until ${utcTime(until)}, so try the same call again.`;
      if (error instanceof UnconfirmedCall) throw new UnconfirmedCall(text);
      throw new PluginError(error instanceof PluginError ? error.code : "internal", text);
    }
  }

  /** Sends a machine op to the connected daemon of `placeId` and waits for its JSON result. */
  call(placeId: CardId, message: Omit<Extract<WorkerMessage, { type: "op" }>, "type" | "id">) {
    if (message.op === DOOR_OP) {
      const sql = this.ctx.storage.sql;
      const projection = currentProjection(sql);
      if (projection) {
        const { cardId, caller } = message;
        const leaf = projection.facts.members.get(caller.leafId);
        const card = cardId && projection.facts.cards.get(cardId);
        const mode = pauseModeOf(sql);
        const doors = card && projection.doors(card.id, Date.now(), mode);
        const from = isRecord(message.input) ? message.input["ip"] : undefined;
        const approved = openLooks(sql, Date.now()).some(
          (look) =>
            isDoor(look) &&
            look.caller === caller.leafId &&
            look.cardId === cardId &&
            look.from === from &&
            this.holds(allOf(look.id), Date.now()),
        );
        if (
          !card ||
          machinePlace(card) !== placeId ||
          mode !== "off" ||
          !doors ||
          caller.verifier !== "person" ||
          leaf?.kind !== "leaf" ||
          leaf.verifier !== "person" ||
          leaf.externalId !== caller.externalId ||
          (!approved && !doors.openToAll && !doors.people.some((person) => person.leafId === leaf.id))
        )
          return Promise.reject(new PluginError("refused", DOOR_REFUSAL));
      }
    }
    return this.request(
      placeId,
      (id) => ({ type: "op", id, ...message }),
      READ_CALLS.has(message.op)
        ? {}
        : {
            what: message.op,
            advice: RELEASE_STEPS.has(message.op)
              ? "Run the same command again: it continues the release."
              : `Look at ${message.cardId ?? placeId} before you try again.`,
            ...(message.op === SERVICE_APPLY_OP && message.cardId
              ? { onUnanswered: () => holdServicePlace(this.ctx.storage.sql, message.cardId!, placeId) }
              : {}),
          },
    );
  }

  /**
   * Sends a message that the daemon answers with `result` of the same id, and waits for that answer. A call without `what`
   * is a read. It goes out again when the machine connects again meanwhile, in the time that is left. Any other one never
   * goes out twice: its error says that nobody confirmed `what`, and the `advice` for a person.
   */
  private request(
    placeId: CardId,
    build: (id: string) => WorkerMessage,
    {
      what,
      advice,
      timeoutMs = MACHINE_CALL_TIMEOUT_MS,
      onUnanswered,
    }: { readonly timeoutMs?: number } & (
      | { readonly what: string; readonly advice: string; readonly onUnanswered?: () => void }
      | { readonly what?: undefined; readonly advice?: undefined; readonly onUnanswered?: undefined }
    ),
  ): Promise<unknown> {
    const connected = this.speaking(placeId);
    if (connected === null)
      return Promise.reject(new PluginError("offline", `The machine ${placeId} is not connected.`));
    const id = crypto.randomUUID();
    const message = build(id);
    return new Promise<unknown>((resolve, reject) => {
      const unanswered = (reason: string) => {
        if (what === undefined) return reject(new PluginError("internal", `${reason} ${READ_AGAIN}`));
        onUnanswered?.();
        const text = `${reason} Nobody knows whether ${what} happened. ${advice}`;
        reject(message.type === "op" ? new UnconfirmedCall(text) : new UnconfirmedJobRequest(text));
      };
      const long =
        timeoutMs < 60_000 ? `${timeoutMs / 1000} seconds` : `${Math.ceil(timeoutMs / 60_000)} minutes`;
      const timer = setTimeout(
        () => this.endCall(id, pending, `The machine ${placeId} did not answer within ${long}.`),
        timeoutMs,
      );
      /** No answer comes, so nothing waits for one. */
      const away = (why: string) => {
        clearTimeout(timer);
        this.calls.delete(id);
        reject(new PluginError("offline", `The machine ${placeId} is not connected${why || "."}`));
      };
      const sendOn = (socket: WebSocket) => {
        // It can be over, or wait for a still newer connection.
        if (this.calls.get(id) !== pending || pending.socket !== socket) return;
        try {
          if (this.socketOf(placeId)?.socket !== socket) return away("");
          send(socket, message);
        } catch (sendError) {
          away(`: ${String(sendError)}`);
        }
      };
      const pending: PendingCall = {
        socket: connected.socket,
        placeId,
        resolve,
        reject,
        timer,
        unanswered,
        again: what === undefined ? sendOn : null,
      };
      this.calls.set(id, pending);
      sendOn(connected.socket);
    });
  }
}

/** The daemon output that a job row keeps; the rest stays in the daemon log. */
const JOB_SUMMARY_MAX_CHARS = 2000;

const decodeState = (blob: ArrayBuffer): { blob: unknown; rev: string } => {
  const value = JSON.parse(new TextDecoder().decode(blob)) as { rev?: unknown; blob?: unknown };
  if (typeof value.rev !== "string") throw new Error("a stored plugin state has no revision");
  return { blob: value.blob ?? null, rev: value.rev };
};

/**
 * The Access service token of each machine that a `place` row of the tables names, so the daemon knows a machine
 * visitor. A client id that a `token` leaf also holds stays out: the Worker resolves that token to the token leaf.
 */
function placeClients(
  graph: Graph,
  tables: readonly { rows: readonly { verifier: string; externalId: string }[] }[],
) {
  const machines = placeMachines(graph);
  const clients = new Map<CardId, string>();
  for (const row of tables.flatMap((table) => table.rows)) {
    if (row.verifier !== "place") continue;
    const clientId = machines.get(row.externalId as CardId)?.clientId;
    if (clientId !== undefined && findLeaf(graph, "token", clientId) === null)
      clients.set(row.externalId as CardId, clientId);
  }
  return [...clients]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([placeId, clientId]): PlaceClient => ({ placeId, clientId }));
}

const textField = (body: unknown, key: string) => {
  const value =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
};

// A cold refresh and a push to several machines can each need these rows more than once.
function readAccessRows(sql: SqlStorage) {
  return sql
    .exec<{
      kind: string;
      key: string;
      aud: string;
      id: string | null;
      domain: string | null;
      current: number;
      policies: string | null;
      keys: string | null;
    }>(
      `SELECT kind, key, json_extract(applied, '$.aud') AS aud, json_extract(applied,'$.id') AS id,
          json_extract(applied,'$.body.domain') AS domain,
          (error IS NULL AND retry_at IS NULL AND json_extract(desired,'$.domain')=json_extract(applied,'$.body.domain')
            AND json_extract(applied,'$.revoke')=0) AS current,
          json_extract(applied,'$.body.policies') AS policies,
          json_extract(desired,'$.policyKeys') AS keys
       FROM cf_objects
       WHERE kind IN (?, 'access_app') AND json_type(applied, '$.aud') = 'text' AND json_extract(applied, '$.aud') != ''`,
      ACCESS_KIND,
    )
    .toArray();
}

// Only reuse the local rows. Re-evaluate the graph, provider evidence and deadlines on every build.
// All cf_objects writes, including a change to an unrelated app with a duplicate AUD, rotate policy_epoch.
function perPolicyEpoch<T>(read: (sql: SqlStorage) => T) {
  const kept = new WeakMap<SqlStorage, { epoch: string; value: T }>();
  return (sql: SqlStorage): T => {
    const key = storageKey(sql);
    const epoch = store.getMeta(sql, "policy_epoch");
    const cached = kept.get(key);
    if (cached && epoch === cached.epoch) return cached.value;
    const value = read(sql);
    if (epoch !== null) kept.set(key, { epoch, value });
    return value;
  };
}

const accessRows = perPolicyEpoch(readAccessRows);

/**
 * The Worker that Cloudflare confirmed to answer at each address. A machine sends its token to a Site only where that is
 * kitshn, so neither a name in a card nor a DNS record of somebody else can point the token at another server. The
 * reconciler writes a route before its record, and only a record with the proxy on, in the zone of the route, leads to
 * it. An object that Cloudflare does not have any more (`gone`) proves nothing. A page Worker needs no record.
 */
const scriptsKnown = perPolicyEpoch(() => new Map<string, string | null>());
function routedScript(sql: SqlStorage, host: string): string | null {
  const known = scriptsKnown(sql);
  const before = known.get(host);
  if (before !== undefined) return before;
  const rows = sql
    .exec<{ kind: string; script: string | null; zone: string | null; proxied: number | null }>(
      `SELECT kind,
         json_extract(applied, CASE kind WHEN 'page_worker' THEN '$.body.service' ELSE '$.body.script' END) AS script,
         json_extract(applied, '$.body.zoneId') AS zone, json_extract(applied, '$.body.proxied') AS proxied
       FROM cf_objects WHERE kind IN ('worker_route', 'page_worker', 'dns') AND key=? AND applied IS NOT NULL
         AND CASE WHEN json_valid(error) THEN json_extract(error, '$.gone') END IS NOT 1`,
      host,
    )
    .toArray();
  const record = rows.find(({ kind, proxied }) => kind === "dns" && proxied === 1);
  const script =
    rows.findLast(
      (row) =>
        row.script !== null &&
        (row.kind === "page_worker" || (row.kind === "worker_route" && record?.zone === row.zone)),
    )?.script ?? null;
  known.set(host, script);
  return script;
}

/** Only a reconciled binding can grant card access. A stale row can still conflict with a path. */
export function cardAccess(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  now: number,
  proofs?: MachineAccess,
  projection = currentProjection(sql),
): CardAccess[] {
  const rows = accessRows(sql);
  const cards: CardAccess[] = [];
  let cutoff: number | undefined;
  for (const card of graph.cards.values()) {
    if (ownerPlace(card) !== placeId) continue;
    const matches = rows.filter(
      (row): row is typeof row & { id: string; domain: string } =>
        !!row.current &&
        row.kind === "access_app" &&
        !!row.id &&
        !!row.domain &&
        row.key === appKey(card.id, row.domain) &&
        (!proofs || proofs.allowsAudience(row.id, row.aud, row.domain, now)),
    );
    if (!matches.length) continue;
    const audiences = [...new Set(matches.map((row) => row.aud))].sort().map((aud) => {
      const signedOut = (cutoff ??= Math.floor(signedOutAt(sql) / 1000));
      const plain = { aud, passkey: false, ...(signedOut > 0 && { signedOutAt: signedOut }) };
      const row = matches.find((r) => r.aud === aud)!;
      // K-415: the passkey login of a Site is an application of its own. A shared AUD proves nothing.
      const login = row.domain.endsWith(LOGIN_PASSKEY_PATH);
      if (login && !store.identityEnabled(sql) && !rows.some((other) => other !== row && other.aud === aud))
        return { ...plain, passkey: true };
      if (!proofs || !row.policies || !row.keys || rows.some((other) => other !== row && other.aud === aud))
        return plain;
      const interval = proofs.interval(
        { cardId: card.id, domain: row.domain, id: row.id, aud, policies: row.policies, keys: row.keys },
        now,
        !!projection,
      );
      if (!interval) return plain;
      if (login) return { ...plain, passkeyAfter: interval.after, passkeyBefore: interval.before };
      const access = projection?.access(card.id, now, pauseModeOf(sql)) ?? compileAccess(graph, card.id, now);
      if (access.bypass || !access.allow.length) return plain;
      const after = Math.max(interval.after, signedOut);
      const passkeyBefore = interval.before;
      if (interval.emails === null)
        return access.allow.every((entry) => entry.verifier === "person" && entry.needsPasskey)
          ? { ...plain, passkeyAfter: after, passkeyBefore }
          : plain;
      const protectedPeople = new Set<string>();
      const ordinaryPeople = new Set<string>();
      for (const entry of access.allow) {
        if (entry.verifier !== "person") continue;
        (entry.needsPasskey ? protectedPeople : ordinaryPeople).add(entry.externalId.toLowerCase());
      }
      const emails = interval.emails.filter(
        (email) => protectedPeople.has(email) && !ordinaryPeople.has(email),
      );
      // Old daemons ignore passkeyFor. Never send the audience-wide cutoff here.
      return emails.length ? { ...plain, passkeyBefore, passkeyFor: { after, emails } } : plain;
    });
    const t3Site = textField(capabilityConfig(card, "external:t3"), "address");
    const paths = matches.flatMap((row) => proofs?.pathsFor(row.id, row.aud, row.domain, now, t3Site) ?? []);
    const conflict = paths.some((path) => rows.some((row) => row.aud === path.aud));
    cards.push({ cardId: card.id, audiences, ...(paths.length && !conflict ? { paths } : {}) });
  }
  return cards.sort((a, b) => (a.cardId < b.cardId ? -1 : 1));
}

/**
 * The `machineId` of a Site at Cloudflare in the reach list. No card and no session host can have this name. A daemon
 * asks the session host of a silent peer whether its machine answers at all, and here nothing could.
 */
export const EDGE_SITE = "@edge";

/**
 * The direct path (K-1609): the cards on other machines, and the Sites at Cloudflare, that the place leaf reaches with a full, no-ask
 * grant, the address of each, its kind, and the highest such level. The address is the hostname of the card's accepted daemon exposure (`tunnels`),
 * else the `address` or `hostname` of its body when that is a bare hostname inside the zone, no host of kitshn, and
 * held by this card (`claimed`). The link proxy sends the machine's credentials to the address, so a card body can
 * never point it elsewhere. A Site at Cloudflare needs an address that `leadsHere`. A card with no such address has nothing to
 * link to.
 */
function reachOf(
  graph: Graph,
  placeId: CardId,
  now: number,
  tunnels: ReadonlyMap<CardId, string>,
  rules: ExposureRules & { readonly adminHost: string | null; readonly leadsHere: (host: string) => boolean },
  projection?: Projection,
): Peer[] {
  const leaf = findLeaf(graph, "place", placeId);
  if (leaf === null) return [];
  const bodyAddress = (card: Card) => {
    const config = runtimeConfig(card);
    const text = (textField(config, "address") ?? textField(config, "hostname"))?.toLowerCase();
    return text !== undefined &&
      tunnelHostProblem(text, rules.zone, rules.reserved, rules.extraZones) === null &&
      rules.claimed.get(text) === card.id
      ? text
      : null;
  };
  const levelOn = (card: Card) =>
    (projection?.daemon(card.id, now, "off") ?? daemonGrants(graph, card.id, now)).rows
      .filter((row) => row.leafId === leaf && (!projection || !row.needsPasskey))
      .reduce<Level | null>((best, row) => (best === null ? row.level : higherLevel(best, row.level)), null);
  const peers: Peer[] = [];
  const visibleMachines = new Set([placeId]);
  for (const card of graph.cards.values()) {
    if (hasCapability(card, "proxy")) {
      const peer =
        rules.adminHost === null ? null : proxyPeer(graph, card, leaf, rules.adminHost, now, projection);
      if (peer !== null) peers.push(peer);
      continue;
    }
    const machineId = machinePlace(card);
    if (machineId === null) {
      if (workloadDriver(card) !== "site") continue;
      // The address costs reads, so only a Site that the machine reaches asks for it.
      const level = levelOn(card);
      const address =
        level === null
          ? undefined
          : cardHostnames(card).find((host) => rules.claimed.get(host) === card.id && rules.leadsHere(host));
      if (address !== undefined && level !== null)
        peers.push({
          cardId: card.id,
          machineId: EDGE_SITE,
          address,
          capabilities: capabilityKeys(card),
          level,
        });
      continue;
    }
    const level = levelOn(card);
    if (machineId === placeId) {
      // A card of this same machine: the mesh reaches its loopback port or socket directly (`local`), so it needs no
      // address of its own; a card on a lan place has none.
      if (!isPlaceCard(card) && level !== null)
        peers.push({
          cardId: card.id,
          machineId,
          address: tunnels.get(card.id) ?? bodyAddress(card) ?? card.id,
          capabilities: capabilityKeys(card),
          level,
          local: true,
        });
      continue;
    }
    if (isPlaceCard(card)) {
      if (level !== null) visibleMachines.add(machineId);
      // Plan #401: an agent opens a Session of another machine through its own daemon (`/<placeId>/session?pass=…` on
      // the link socket). The Pass decides and Access admits every machine, so each machine with a session host is a
      // peer at that host, with the level that this machine holds on it, if any.
      const address = rules.zone === null ? null : sessionHostname(card.id, rules.zone);
      if (address !== null)
        peers.push({
          cardId: card.id,
          machineId,
          address,
          capabilities: capabilityKeys(card),
          ...(level === null ? {} : { level }),
        });
      continue;
    }
    const address = tunnels.get(card.id) ?? bodyAddress(card);
    if (address !== null && level !== null)
      peers.push({ cardId: card.id, machineId, address, capabilities: capabilityKeys(card), level });
  }
  return peers
    .map((peer) => {
      const id = peer.machineId as CardId;
      const machineName = visibleMachines.has(id) ? graph.cards.get(id)?.name : undefined;
      return machineName && machineName !== id ? { ...peer, machineName } : peer;
    })
    .sort((a, b) => (a.cardId < b.cardId ? -1 : 1));
}

/**
 * A configured `proxy` card that the place leaf calls with no passkey and no Ask, as the proxy route checks it. Its
 * address is `<admin host>/proxy/<cardId>`: a daemon that knows no path in an address refuses it (no hostname), so
 * it never sends the machine token to another route of the admin host.
 */
function proxyPeer(
  graph: Graph,
  card: Card,
  leaf: MemberId,
  adminHost: string,
  now: number,
  projection?: Projection,
): Peer | null {
  if (proxyConfigOf(card) === null) return null;
  if (!callsProxy(graph, leaf, card.id, now, projection)) return null;
  const slug = proxySlug(card.id, card.name);
  const held = (projection?.daemon(card.id, now, "off") ?? daemonGrants(graph, card.id, now)).rows.filter(
    (row) => row.leafId === leaf && (!projection || !row.needsPasskey),
  );
  return {
    cardId: card.id,
    // A proxy runs on the edge, on no machine.
    machineId: "edge",
    address: `${adminHost}${proxyPath(card.id)}`,
    capabilities: capabilityKeys(card),
    level: held.reduce<Level>((best, row) => higherLevel(best, row.level), "use"),
    ...(slug === null ? {} : { slug }),
  };
}

/** Whether `caller` calls the proxy now with no Ask and no passkey, as a streamed proxy call needs. */
const callsProxy = (graph: Graph, caller: MemberId, proxyId: CardId, now: number, projection?: Projection) =>
  projection
    ? projection.permits(caller, [{ ...cardTarget(proxyId), level: "use", op: PROXY_CALL_OP }], now)
    : graph.members.get(caller)?.kind === "leaf" &&
      evaluateRule(
        graph,
        {
          caller,
          passkey: false,
          requirements: [{ ...cardTarget(proxyId), level: "use", op: PROXY_CALL_OP }],
        },
        now,
      ).verdict === "run";

/**
 * Signed card delegation: whether the Compose `card` on `placeId` calls the proxy `proxyId` through its
 * own `uses` link, with no Wire of the machine on the proxy. The link must name the Member who granted it
 * (`grantedBy`, which a deploy records), and that Member must still call the proxy with no Ask or passkey. That Member
 * must also control the machine, or the machine itself must call the proxy, so the operator of a machine that someone
 * else joined never spends an owner's proxy without that owner's consent. A preview card never calls one.
 */
export function linkedProxyCalls(
  graph: Graph,
  card: Card,
  proxyId: CardId,
  placeId: CardId,
  placeLeaf: MemberId | null,
  now: number,
  projection?: Projection,
): boolean {
  if (machinePlace(card) !== placeId || previewOf(card) !== null) return false;
  const proxy = graph.cards.get(proxyId);
  if (proxy === undefined || !hasCapability(proxy, "proxy") || proxyConfigOf(proxy) === null) return false;
  const grantedBy = linksOf(card, "uses").find((link) => link.toCardId === proxyId)?.config["grantedBy"];
  if (typeof grantedBy !== "string" || !callsProxy(graph, grantedBy as MemberId, proxyId, now, projection))
    return false;
  const controlsMachine = projection
    ? projection.permits(grantedBy as MemberId, [{ ...cardTarget(placeId), level: "control", op: null }], now)
    : evaluateRule(
        graph,
        {
          caller: grantedBy as MemberId,
          passkey: true,
          requirements: [{ ...cardTarget(placeId), level: "control", op: null }],
        },
        now,
      ).verdict === "run";
  return controlsMachine || (placeLeaf !== null && callsProxy(graph, placeLeaf, proxyId, now, projection));
}

/**
 * The proxies of each Compose card of the place (`meshProxies`), and its approved host access (`hostAccess`, K-818). The
 * daemon gets `{ cardId, slug, address }` for each proxy that the card calls by signed delegation (`linkedProxyCalls`),
 * so the machine needs no Wire on the proxy. A Pause or a Lockdown leaves every list empty.
 */
export function withMeshProxies(
  graph: Graph,
  placeId: CardId,
  tables: readonly DaemonGrants[],
  now: number,
  adminHost: string | null,
  pauseMode: PauseMode,
  projection?: Projection,
): DaemonGrants[] {
  const leaf = findLeaf(graph, "place", placeId);
  return tables.map((table) => {
    const card = graph.cards.get(table.cardId);
    if (card === undefined || machinePlace(card) !== placeId || workloadDriver(card) !== "compose")
      return table;
    const proxyIds = [
      ...new Set(
        linksOf(card, "uses")
          // A link names a card id as text; only a proxy card of the graph counts.
          .filter((link) => {
            const proxy = graph.cards.get(link.toCardId as CardId);
            return proxy !== undefined && hasCapability(proxy, "proxy");
          })
          .map((link) => link.toCardId as CardId),
      ),
    ].sort();
    const off = leaf === null || adminHost === null || pauseMode !== "off";
    const meshProxies: MeshProxyTarget[] = off
      ? []
      : proxyIds
          .filter((proxyId) => linkedProxyCalls(graph, card, proxyId, placeId, leaf, now, projection))
          .map((proxyId) => {
            const proxy = graph.cards.get(proxyId)!;
            const link = linksOf(card, "uses").find((each) => each.toCardId === proxyId);
            const alias = typeof link?.config["alias"] === "string" ? link.config["alias"] : undefined;
            return {
              cardId: proxyId,
              slug: proxySlug(proxy.id, proxy.name),
              address: `${adminHost}${proxyPath(proxyId)}`,
              ...(alias === undefined ? {} : { alias }),
            };
          });
    return { ...table, meshProxies, hostAccess: previewOf(card) === null ? hostAccessOf(card) : [] };
  });
}

export const placeKey = (graph: Graph, placeId: CardId): MachineKey | null => {
  const key = placeMachines(graph).get(placeId)?.key;
  return key?.kind === "public" ? key : null;
};

function refuse(socket: WebSocket, reason: string) {
  console.warn(`v3 refused a daemon connection: ${reason}`);
  socket.close(PROTOCOL_ERROR, reason.slice(0, 120));
}
