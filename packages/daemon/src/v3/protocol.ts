// The wire contract of daemon v3 (docs/v3/architecture.md sections 1.2, 3 and 4). Two links use it:
// 1. `/connect`: one WebSocket from the daemon to the Worker, with JSON text messages only. Bytes never cross it:
//    they flow in Sessions, which clients open on the session endpoint of the daemon (`session.ts` of `@kitshn/core`).
// 2. The local plugin socket: newline-delimited JSON between the daemon and external plugin processes.
// Both sides decode with these schemas.
import {
  CARD_ISSUE_MAX_PER_CARD,
  TUNNEL_STATES,
  COMMIT_SHA,
  COMPOSE_HOST_ACCESS_MAX,
  COPY_NAME,
  DAEMON_VERIFIERS,
  DEPLOY_SLOTS,
  DEPLOY_STRATEGIES,
  IMAGE_DIGEST,
  ISSUE_KIND_PATTERN,
  ISSUE_SEVERITIES,
  LEVELS,
  BUILD_CACHE_GB,
  LOCAL_NETWORK_MODES,
  MACHINE_DOCKERS,
  PLACE_MESH_MODES,
  RELEASE_TAG,
  STANDARD_VERIFIERS,
  UID_CHECK_MODES,
  type DaemonGrants,
  type DeployMeta,
  type MeshProxyTarget,
  type PlaceMeshMode,
  type UidCheckMode,
  isRecord,
} from "@kitshn/core/client";
import {
  CardHealthSchema,
  CardIssueSchema,
  HealthcheckSchema,
  OfflineTriggerSchema,
  ScriptText,
  STATS_MAX_POINTS,
  STATS_MIN_POINTS,
  STATS_WINDOWS,
  WORKLOAD_DRIVERS,
} from "@kitshn/core";
import { PLUGIN_NAME } from "@kitshn/core/attest";
import { Schema } from "effect";

/**
 * The protocol that the daemon names in its `answer`. A Worker that sees another major, or a version before 4.8, uses the
 * upgrade subset only (`UpgradeDaemonMessage`). Major 4 (the exec redesign, #401) drops the stream messages and the
 * binary frames and adds Sessions, Jobs and the keepalive.
 *
 * Version skew: a daemon of protocol 3, or of 4.0 to 4.7, still upgrades. The Worker accepts it, reads only the
 * `version` of its `status` and the result of its update (`UpgradeDaemonMessage`), and sends it one `update` job per
 * release. Over HTTP the old daemon can still fetch files and events that wait for it: kitshn checks each call.
 * The `challenge`, `accepted` and `job` `update` shapes stay as protocol 2 and 3 read them (`LegacyWorkerMessage`),
 * so the old daemon decodes them and swaps its binary. Until then it gets no grants, ops or Sessions, and the machine's
 * own sshd stays as it is. A new daemon on an old Worker is the other way round: the old Worker sends it an `update`
 * to the old release, so release the Worker first (CI does).
 *
 * Minor 4.10 adds the receipt of an update: the daemon says at once that it has the `update` job (`jobProgress` with
 * `updateVersion`), and the Worker counts it as sent only then (`speaksUpdateReceipt`).
 *
 * Minor 4.11 adds the copies of kitshn on a machine: the Worker sends `copies.ready` only to the chosen machine, and
 * nobody can choose one with an older daemon (`speaksCopies`).
 *
 * Minor 4.12 compares the files of a bundle with the number and digest in its request (`files` of a deploy, core/src/bundle.ts).
 * The Worker asks nobody to approve a deploy for an older daemon, which would build whatever arrives
 *
 * Minor 4.13 compares the names of the variables too (`envNames`), so an approval covers them (`speaksBundleFiles`).
 *
 * Minor 4.14 runs the command of an event as a Job, for a GitHub event in a checkout of its commit. An older daemon gets
 * no run of an event until it has its update (`speaksEventJobs`): it would run the command in the home folder.
 *
 * Minor 4.15 puts the `files` of a run into the GitHub release of its tag. A run waits for a daemon that can do this too.
 *
 * Minor 4.16 takes the commit of an annotated tag as the `sha` of its event. Daemon 4.15 compares that with the object of
 * the tag, so it would publish none. It also sends the end of the log for the check of the commit (`printed`).
 *
 * Minor 4.17 passes the calls of hooks, op buttons and notifications of its Sites on to kitshn. A Site with such a
 * feature waits for a daemon that can do this (`speaksSiteCalls`).
 *
 * Minor 4.18 builds a commit with a function of the recipe as it does with a command. A run waits for a daemon that can
 * do this too (`speaksEventJobs`).
 *
 * Minor 4.19 takes the data of a live Site from kitshn (`site.take`). No Site moves to an older daemon (`speaksSiteMoves`).
 *
 * Minor 4.20 adds the direct route of a Session on the local network. A daemon tells its local addresses only after a
 * policy with `localNetwork: "direct"`, so it says nothing to an older Worker.
 *
 * Minor 4.21 checks the size and digest of an input before it starts the command (`input` of a job spec). An older daemon
 * would start it with whatever arrives, so it gets no such command (`speaksExactInput`).
 *
 * Minor 4.22 opens a port for one IP address on approvals, and closes it at their end (`doorOp`).
 *
 * Minor 4.23 keeps the approvals of a local port with it (`Exposure.approved`), so kitshn knows a port that comes back.
 *
 * Minor 4.24 takes a whole script with a command (`script` of a job spec). An older daemon would start its program without
 * it, so it gets no script (`speaksScripts`).
 *
 * Minor 4.25 makes a release normal once all its files are there (`prerelease` of a run). An older daemon would leave a
 * pre-release without a word, so a run waits for a daemon that can do this too (`speaksEventJobs`).
 *
 * Minor 4.26 renews an identity projection with `policy-lease`, as it does any other policy. An older daemon refuses that
 * and asks for the whole policy, so it gets the whole one each time (`speaksProjectionLease`).
 *
 * Minor 4.27 says which Jobs it knows (`jobs-known`), so a start that never arrived ends. An older daemon would close the
 * connection at the question, so nobody asks it (`speaksKnownJobs`).
 *
 * Minor 4.28 sends the icon of an app (`card-icon`). An older Worker would close the connection at it, so the daemon sends
 * none there (`takesIcons`).
 */
export const V3_PROTOCOL = "4.28.0";

/** What a machine answers to a stop of a Job that it does not know. kitshn reads it, so the words stay as they are. */
export const noSuchJob = (jobId: string) => `no Job ${jobId} runs on this machine`;
/** The `installation` of a machine that joined before its daemon named one. */
export const FIRST_INSTALLATION = "first";
/**
 * 4.8 validates the identity projection across the entire lease, including future views. It came on 21 December 2026. A
 * daemon that names less gets no rights, ops, Sessions or settings until it has its update.
 */
export const speaksIdentityProjection = (protocol: string) =>
  /^4\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(protocol) && atLeast(protocol, 4, 8);

/** A release is the first 12 hex digits of its commit (`scripts/build.ts`). */
export const isRelease = (version: string) =>
  version.length === 12 && [...version].every((char) => "0123456789abcdef".includes(char));

/** Whether `protocol` (`<major>.<minor>.<patch>`) is `major.minor` or later. */
function atLeast(protocol: string, major: number, minor: number): boolean {
  const [majorText, minorText] = protocol.split(".");
  const have = Number(majorText);
  const haveMinor = Number(minorText);
  return (
    Number.isInteger(have) &&
    Number.isInteger(haveMinor) &&
    (have > major || (have === major && haveMinor >= minor))
  );
}

/** Whether a daemon that named `protocol` runs a command or a build as a Job, and publishes its files. */
export const speaksEventJobs = (protocol: string) => atLeast(protocol, 4, 25);

/** Whether a daemon that named `protocol` takes a lease for an identity projection that did not change. */
export const speaksProjectionLease = (protocol: string) => atLeast(protocol, 4, 26);

/** Whether a daemon that named `protocol` can take a Session on its local network. */
export const speaksLocalNetwork = (protocol: string) => atLeast(protocol, 4, 20);

/** Whether a daemon that named `protocol` serves a Site with hooks, op buttons, webhooks, notifications or crons (4.17). */
export const speaksSiteCalls = (protocol: string) => atLeast(protocol, 4, 17);

/** Whether a daemon that named `protocol` takes a live Site with its data (4.19). */
export const speaksSiteMoves = (protocol: string) => atLeast(protocol, 4, 19);

/** Whether a daemon that named `protocol` says that it has an `update` job (4.10 or later). */
export const speaksUpdateReceipt = (protocol: string) => atLeast(protocol, 4, 10);

/** Whether a daemon that named `protocol` keeps the copies of kitshn when an owner chose it (4.11 or later). */
export const speaksCopies = (protocol: string) => atLeast(protocol, 4, 11);

/** Whether a daemon compares the files and the variable names of a bundle with its request (4.13 or later). */
export const speaksBundleFiles = (protocol: string) => atLeast(protocol, 4, 13);

/** Whether a daemon checks an input with its size and digest before it starts the command (4.21 or later). */
export const speaksExactInput = (protocol: string) => atLeast(protocol, 4, 21);

/** Whether a daemon runs a script that comes with its Job (4.24 or later). */
export const speaksScripts = (protocol: string) => atLeast(protocol, 4, 24);

/** Whether a Worker takes the icon of an app (4.28 or later). */
export const takesIcons = (protocol: string) => atLeast(protocol, 4, 28);
/** Whether a daemon says which Jobs it knows (4.27 or later). */
export const speaksKnownJobs = (protocol: string) => atLeast(protocol, 4, 27);

/** Whether a daemon opens a port for one IP address until its approvals end (4.22 or later). */
export const speaksDoors = (protocol: string) => atLeast(protocol, 4, 22);
/** Whether a daemon keeps the approvals of a local port, and drops it at their end (4.23 or later). */
export const speaksApprovedPorts = (protocol: string) => atLeast(protocol, 4, 23);
/** The `op` of a client grant that opens exactly this port of its card for this IP address. */
export const doorOp = (
  { port, protocol }: { readonly port: number; readonly protocol: string },
  ip: string,
) => `ports.open_door:${protocol}/${port}:${ip}`;

/** How a machine refuses an op of an app while another one works on it. An older daemon says the same words. */
export const CARD_BUSY = "is in progress; try again when it ends.";

export const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
/**
 * An id that the Worker stores. The core op schemas give new ids a short pattern, but the v2 import keeps the ids of
 * kitshn 2, such as `repo:owner/name` or `a-<hash>/login/<email>`. So the wire takes any text of 1 to 512 characters
 * with no whitespace and no control character. 512 holds the longest email (254) with its actor prefix.
 */
const StoredId = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,512}$/u));
/** The daemon makes folder names and link paths from card ids, so a card id cannot be a path. */
const CardId = StoredId.check(
  Schema.makeFilter(
    (id: string) =>
      (!id.includes("/") && !id.includes("\\") && id !== "." && id !== "..") ||
      "a card id with no / or \\ that is not . or ..",
  ),
).pipe(Schema.brand("CardId"));
const MemberId = StoredId.pipe(Schema.brand("MemberId"));
const Level = Schema.Literals(LEVELS);
/** A Session of an external plugin on the plugin socket, which the daemon numbers. */
const SessionId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const Hash = Schema.String.check(Schema.isMaxLength(128));
/** A Job of the kernel `jobs` table: the Worker makes its id. */
const JobId = StoredId.pipe(Schema.brand("JobId"));
export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

export { PLUGIN_NAME };
const PluginName = Schema.String.check(Schema.isPattern(PLUGIN_NAME));
/** A namespaced op name, as `@kitshn/core` checks it: `<plugin>.<op>`. */
/** An op name: `<plugin>.<op>`, such as `compose.logs_live`. */
export const OP_NAME = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
const OpName = Schema.String.check(Schema.isPattern(OP_NAME));

/** The plugin of an op name: the part before the first dot. */
export const pluginOf = (op: string) => op.slice(0, op.indexOf("."));

/** A top-level input field of an op, as an Ask template names it. */
const FieldName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));

/**
 * Capability 2: one op of a plugin, with the level that the `/op` rule requires on its target card.
 * - `call`: the daemon answers `result` with JSON.
 * - `session`: the op moves bytes. The Worker answers the caller a Pass (`SessionGrant` of `@kitshn/core`) and never
 *   sends the op; the client opens a Session, and the daemon gets the op in the job spec of the redeem (`op` kind).
 * - `ask`: the text that an approver reads (`renderAsk` of `@kitshn/core`), with the input fields that it hides. An op
 *   without it shows its targets, and the approval still binds its whole input.
 */
export const OpSpec = Schema.Struct({
  name: OpName,
  mode: Schema.Literals(["call", "session"]),
  level: Level,
  /** K-1504: the op only takes access away (a teardown or a delete), so the Worker runs it during a Pause too. */
  lowersAccess: Schema.optionalKey(Schema.Boolean),
  ask: Schema.optionalKey(
    Schema.Struct({
      text: Text,
      secret: Schema.optionalKey(Schema.Array(FieldName).check(Schema.isMaxLength(32))),
    }),
  ),
});
export type OpSpec = typeof OpSpec.Type;

/** The verified Member that called an op. The Worker ran the one rule before it sent the op. */
export const Caller = Schema.Struct({
  leafId: MemberId,
  verifier: Schema.Literals(STANDARD_VERIFIERS),
  externalId: Text,
});
export type Caller = typeof Caller.Type;

export const MeshProxyTargetSchema = Schema.Struct({
  cardId: CardId,
  slug: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/))),
  address: Text,
  alias: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,39}$/))),
});
const _meshProxyMatchesCore: MeshProxyTarget = {} as typeof MeshProxyTargetSchema.Type;
void _meshProxyMatchesCore;

/** K-706: the grant table of one card, as `daemonGrants` in `@kitshn/core` computes it. */
export const CardGrants = Schema.Struct({
  cardId: CardId,
  capabilities: Schema.optionalKey(Schema.Array(Text)),
  public: Schema.Boolean,
  lanPort: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  rows: Schema.Array(
    Schema.Struct({
      leafId: MemberId,
      verifier: Schema.Literals(DAEMON_VERIFIERS),
      externalId: Text,
      displayName: Schema.optionalKey(Text),
      level: Level,
      needsPasskey: Schema.Boolean,
    }),
  ),
  clientGrants: Schema.optionalKey(
    Schema.Struct({
      paused: Schema.Boolean,
      grants: Schema.Array(
        Schema.Struct({
          memberId: StoredId,
          entryPlaceId: StoredId,
          connectionId: StoredId,
          cardId: StoredId,
          placeId: StoredId,
          level: Level,
          op: Text,
          endsAt: Schema.NullOr(Schema.Int),
          source: Schema.optionalKey(Schema.Literals(["oauth", "wire"])),
          externalId: Schema.optionalKey(Text),
        }),
      ),
    }),
  ),
  /**
   * A `compose` card only: the `proxy` cards that its own mesh socket or proxy bridge reaches, with no Wire of the
   * machine. Absent: the card gets no proxy access.
   */
  meshProxies: Schema.optionalKey(Schema.Array(MeshProxyTargetSchema)),
  /** A `compose` card only (`K-818`): exact owner-approved host-access risk strings. */
  hostAccess: Schema.optionalKey(Schema.Array(Text).check(Schema.isMaxLength(COMPOSE_HOST_ACCESS_MAX))),
  siteRoute: Schema.optionalKey(Schema.Boolean),
  tunnelHosts: Schema.optionalKey(Schema.Array(Text)),
  gatewayRoutes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        cardId: CardId,
        placeId: CardId,
        routes: Schema.Array(
          Schema.Union([
            Schema.Struct({
              kind: Schema.Literal("http"),
              hostname: Text,
              protocols: Schema.Array(Schema.Literals(["http", "https"])),
              pathPrefix: Schema.optionalKey(Text),
              stripPrefix: Schema.optionalKey(Schema.Boolean),
              streaming: Schema.optionalKey(Schema.Boolean),
            }),
            Schema.Struct({ kind: Schema.Literal("tcp"), port: Schema.Int }),
          ]),
        ),
        offlineUntil: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      }),
    ),
  ),
  /** A `site` card with `data`: the daemon serves its Active Site (`plugins/site.ts`). */
  activeSite: Schema.optionalKey(
    Schema.Struct({
      config: Schema.JsonObject,
      everyoneLevel: Schema.NullOr(Level),
      paused: Schema.Boolean,
      logins: Schema.optionalKey(Schema.Struct({ plain: Schema.Boolean, passkey: Schema.Boolean })),
      /** By leaf. A machine of an older kitshn knows a visitor as the login alone. */
      people: Schema.optionalKey(
        Schema.Record(
          StoredId,
          Schema.Struct({
            principalId: MemberId,
            name: Schema.String,
            kind: Text,
            sets: Schema.Array(MemberId),
          }),
        ),
      ),
    }),
  ),
});
// The decoded table is the core type, so `placeGrantTable` output and this schema cannot drift apart.
const _grantsMatchCore: DaemonGrants = {} as typeof CardGrants.Type;
void _grantsMatchCore;

export const T3_MCP_POST_PATHS: readonly string[] = ["/oauth/mcp/register", "/oauth/mcp/token", "/mcp"];

/** K-1723: the Access applications of one card. A passkey application proves a passkey login. */
export const CardAccess = Schema.Struct({
  cardId: CardId,
  /** K-1623. Path applications are never card-wide audiences. Longest path first. */
  paths: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        hostname: Text,
        path: Text,
        aud: Schema.NullOr(Text),
        /** Primary address of the T3 card whose dedicated MCP application covers this path. */
        t3McpSite: Schema.optionalKey(Text),
      }),
    ),
  ),
  audiences: Schema.Array(
    Schema.Struct({
      aud: Text,
      passkey: Schema.Boolean,
      /** K-110: the UTC epoch second of the last "Sign out everywhere". No login of a person from before it counts. */
      signedOutAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Only tokens issued after this UTC epoch second prove the application's exclusive MFA policy. */
      passkeyAfter: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Shared hosts prove a passkey only for these signed person identities. */
      passkeyFor: Schema.optionalKey(
        Schema.Struct({
          after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          emails: Schema.Array(Text).check(Schema.isMinLength(1)),
        }),
      ),
      passkeyBefore: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
  /** K-414: the client id of the hook token of the card while a hook may call it (`KITSHN_HOOK_CLIENT_ID`). */
  hookClientId: Schema.optionalKey(Text),
});
export type CardAccess = typeof CardAccess.Type;

/** The Access service token client id of a machine and its place. A client id is no secret. */
export const PlaceClient = Schema.Struct({ placeId: CardId, clientId: Text });
export type PlaceClient = typeof PlaceClient.Type;

/** Capability 5: the revision of a plugin state. Opaque to the daemon; the Worker counts it up by one on each write. */
const Rev = Text;

/**
 * The direct path (K-1609): a card on another machine that this machine reaches, the address of its exposure, its
 * capability keys, and the highest level that this machine holds on it with no Ask. A `proxy` card has the address
 * `<admin host>/proxy/<cardId>` (`peerAddress` of link.ts), and `slug` names it on the loopback mesh in place of the
 * first label of the address.
 */
export const Peer = Schema.Struct({
  cardId: CardId,
  machineId: Text,
  machineName: Schema.optionalKey(Text),
  address: Text,
  capabilities: Schema.optionalKey(Schema.Array(Text).check(Schema.isMaxLength(20))),
  level: Schema.optionalKey(Level),
  slug: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/))),
  /**
   * The card runs on this same machine: the mesh reaches its loopback port or Unix socket directly (`LocalTargets`), never
   * through Cloudflare, and sends it no machine token.
   */
  local: Schema.optionalKey(Schema.Literal(true)),
});
export type Peer = typeof Peer.Type;

export { HOSTNAME } from "@kitshn/core/client";

/**
 * Capability 5: `machine` state belongs to one machine; `shared` state belongs to the plugin on every machine of this
 * kitshn. A message without `scope` means `machine`.
 */
export const StateScope = Schema.Literals(["machine", "shared"]);
export type StateScope = typeof StateScope.Type;

/** A Unix socket path, or a loopback port. */
export const Service = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unix"), path: Text }),
  Schema.Struct({
    kind: Schema.Literal("port"),
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  }),
]);
export type Service = typeof Service.Type;

export const DnsRecord = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["A", "AAAA"]), name: Text, content: Text }),
  Schema.Struct({
    type: Schema.Literal("SRV"),
    name: Text,
    target: Text,
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  }),
]);
export type DnsRecord = typeof DnsRecord.Type;

/** Capability 3: what the Cloudflare reconciler makes for a card of this machine. */
export const Exposure = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tunnel"),
    cardId: CardId,
    hostname: Text,
    service: Service,
    siteSocket: Schema.optionalKey(Text),
    /** K-1105: a dev server gets the Host header `localhost`. */
    httpHostHeader: Schema.optionalKey(Schema.Literal("localhost")),
    /** The request whose approvals opened it. kitshn takes the address away when they end. */
    approved: Schema.optionalKey(Text),
  }),
  Schema.Struct({ kind: Schema.Literal("dns"), cardId: CardId, records: Schema.Array(DnsRecord) }),
]);
export type Exposure = typeof Exposure.Type;

/** A backup or restore job of the kernel `jobs` table (section 4). */
const BackupCommand = Schema.Struct({
  kind: Schema.Literal("backup"),
  cardId: CardId,
  runId: CardId,
  /** K-1815: the repository password. It comes only with the job and is never written to disk. */
  password: Text,
  /** K-1818: the size of the bucket that the last daily measure found. */
  bucketBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  prune: Schema.Boolean,
});
const RestoreCommand = Schema.Struct({
  kind: Schema.Literal("restore"),
  cardId: CardId,
  runId: CardId,
  /** K-1820: the run that keeps the state from before the restore. */
  beforeRunId: CardId,
  password: Text,
  paths: Schema.Array(Text).check(Schema.isMinLength(1)),
});
/** Legacy subset: the one job that a daemon of any protocol still gets (K-724), so it can update itself. */
const UpdateCommand = Schema.Struct({
  kind: Schema.Literal("update"),
  version: Text,
  /** The SHA-256 of each daemon file. An older kitshn leaves it out, and an older daemon does not read it. */
  sums: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type UpdateCommand = typeof UpdateCommand.Type;
/**
 * K-906: the shared cap of the previews of one app, normalized by the Worker from `previews.limits`. It comes with
 * `previewGroup` (the app card) and only for a preview card.
 */
export const PreviewLimitsWire = Schema.Struct({
  cpus: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0.01, maximum: 64 }))),
  memoryBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 16 * 1024 * 1024, maximum: 512 * 1024 ** 3 })),
  ),
});
/** How a Compose app checks that a new slot serves. */
export const Healthcheck = HealthcheckSchema;
export type Healthcheck = typeof Healthcheck.Type;
export const DeployStrategy = Schema.Literals(DEPLOY_STRATEGIES);
export const CommitSha = Schema.String.check(Schema.isPattern(COMMIT_SHA));
const ReleaseTag = Schema.String.check(Schema.isPattern(RELEASE_TAG));

/** What a Compose deploy, rollback or restart left running (`DeployMeta` of `@kitshn/core`). */
export const DeployReport = Schema.Struct({
  releaseTag: ReleaseTag,
  previousReleaseTag: Schema.NullOr(ReleaseTag),
  commit: Schema.NullOr(CommitSha),
  imageDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(IMAGE_DIGEST))),
  strategy: DeployStrategy,
  slot: Schema.NullOr(Schema.Literals(DEPLOY_SLOTS)),
  retainedReleases: Schema.Array(ReleaseTag).check(Schema.isMaxLength(20)),
});
export type DeployReport = typeof DeployReport.Type;
// The report is the core type, so the daemon and the Worker cannot drift apart.
const _reportMatchesCore: DeployMeta = {} as DeployReport;
void _reportMatchesCore;

/**
 * The input of `compose.deploy_bundle`, the Session op of a Compose deploy from a source bundle: the client sends the
 * bundle on stdin (one JSON line `{ "env": {...} }`, then the tar.gz bytes), so the bundle and the env of the app never
 * rest in kitshn.
 */
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** `BundleFiles` of core/src/bundle.ts. */
export const BundleFiles = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  digest: Sha256Hex,
});
/** The names of the variables that the header of a bundle brings. Their values reach only the machine. */
export const EnvNames = Schema.Array(Text).check(Schema.isUnique());
export const ComposeBundleInput = Schema.Struct({
  file: Text,
  /** What the client is about to send. Missing: a CLI from before it. */
  files: Schema.optionalKey(BundleFiles),
  envNames: Schema.optionalKey(EnvNames),
  /** false: the images exist already. */
  build: Schema.optionalKey(Schema.Boolean),
  hostnames: Schema.Array(Text).check(Schema.isMinLength(1)),
  port: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  environment: Text,
  recipeKey: Text,
  dump: Schema.NullOr(
    Schema.Struct({ service: Text, command: Schema.Array(Text).check(Schema.isMinLength(1)) }),
  ),
  previewGroup: Schema.optionalKey(CardId),
  previewLimits: Schema.optionalKey(PreviewLimitsWire),
  /** Missing: `recreate`. */
  strategy: Schema.optionalKey(DeployStrategy),
  healthcheck: Schema.optionalKey(Healthcheck),
  /** The commit that the bundle holds, for the release record. */
  commit: Schema.optionalKey(CommitSha),
});
export type ComposeBundleInput = typeof ComposeBundleInput.Type;
/**
 * The header line of the stdin of `compose.deploy_bundle`. `secretKeys`: the keys of `env` whose values the Session
 * output masks (K-1834); missing: none.
 */
export const BundleHeader = Schema.Struct({
  env: Schema.Record(Schema.String, Schema.String),
  secretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const JobCommand = Schema.Union([UpdateCommand, BackupCommand, RestoreCommand]);
export type JobCommand = typeof JobCommand.Type;

// ---- Jobs and Sessions (section 3) ----

/** An environment for a process. Store values that `secrets` named arrive here, never on disk. */
const Env = Schema.Record(Schema.String, Schema.String);
/**
 * A process that a Job runs, from the Worker only: the daemon never takes an argv from a client. `tty` is always
 * false: an interactive shell goes through sshd (`ssh` kind). `stdin`: the Session carries stdin, else the process
 * gets none. `service`: an Action of a Compose app runs inside that service of the card's project.
 */
const ProcessSpec = {
  argv: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  cwd: Schema.NullOr(Text),
  env: Env,
  /**
   * The keys of `env` whose values are secrets of a store (encrypted rows), which the Worker adds with the store values.
   * The job-shim masks only their values in the output (K-1834). Missing: none.
   */
  secretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
  tty: Schema.Literal(false),
  stdin: Schema.Boolean,
  /** With `stdin`: the whole input. Nothing starts before exactly these bytes arrived. */
  input: Schema.optionalKey(Schema.Struct({ bytes: Schema.Int, sha256: Schema.String })),
};
/**
 * What a Job does, as the Worker stored it with its Pass (`jobSpecHash` of `session.ts` of `@kitshn/core` names it):
 * - `run`: `exec.run`. `action`: an Action of `cardId`, in its Compose `service` or on the host (null).
 * - `ssh`, `forward`, `connect`: the Session carries TCP streams, each opened by a `dial` frame, to these loopback
 *   `ports` only (sshd, the forwarded port, the port of the port card).
 * - `attach`: a Session to a running Job; no new process.
 * - `op`: a Session of a plugin op of `mode: "session"`, which the daemon hands to its plugin.
 */
export const JobSpec = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("run"),
    ...ProcessSpec,
    /** The word `at` of `argv` is the name of this script. The machine puts it into a file and gives its path instead. */
    script: Schema.optionalKey(
      Schema.Struct({ at: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })), text: ScriptText }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("action"),
    supervised: Schema.optionalKey(Schema.Boolean),
    cardId: CardId,
    service: Schema.NullOr(Text),
    /** The `timeoutMs` of the Action: the job-shim stops the program after it. */
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 86_400_000 }))),
    ...ProcessSpec,
  }),
  Schema.Struct({
    kind: Schema.Literals(["ssh", "forward", "connect"]),
    ports: Schema.Array(Port).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  }),
  Schema.Struct({ kind: Schema.Literal("attach"), jobId: JobId }),
  Schema.Struct({
    kind: Schema.Literal("op"),
    op: OpName,
    cardId: Schema.NullOr(CardId),
    caller: Caller,
    input: Schema.Unknown,
  }),
]);
export type JobSpec = typeof JobSpec.Type;

/** Variables that change how a host program such as `docker` or a shell runs, so no Action may set one. */
const HOST_ENV = {
  names: ["PATH", "HOME", "IFS", "ENV", "BASH_ENV", "SHELLOPTS", "ZDOTDIR", "TMPDIR"],
  prefixes: [
    "LD_",
    "DYLD_",
    "DOCKER_",
    "COMPOSE_",
    "SSL_",
    "SSH_",
    "NODE_",
    "BUN_",
    "XDG_",
    "GIT_",
    "PYTHON",
  ],
  suffixes: ["_PROXY"],
} as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Why an Action may not set the variable `name` (K-1781), or null when it may. An Action gets its
 * variables only from its `--secrets` stores, and the Worker checks them at redeem time; the daemon checks them again
 * before it starts anything. `exec.run` has no such check: its caller already has full power on the machine. The
 * check ignores case, because Windows reads `Path` as `PATH` and many programs read `http_proxy` as `HTTP_PROXY`.
 */
export function actionEnvProblem(name: string): string | null {
  if (!ENV_NAME.test(name)) return `the variable name ${JSON.stringify(name)} is not a plain name`;
  const upper = name.toUpperCase();
  const host =
    (HOST_ENV.names as readonly string[]).includes(upper) ||
    HOST_ENV.prefixes.some((prefix) => upper.startsWith(prefix)) ||
    HOST_ENV.suffixes.some((suffix) => upper.endsWith(suffix));
  return host ? `an Action may not set ${name}, which changes how the machine runs programs` : null;
}

/**
 * Host-execution and Docker CLI variables that a Compose deploy may not set in its top-level `env`, because the daemon
 * passes those variables into `docker compose` on the host. Ordinary app runtime variables (`NODE_ENV`,
 * `NODE_EXTRA_CA_CERTS`, `PYTHONUNBUFFERED`, `GIT_SHA`, `HTTP_PROXY`, `NO_PROXY`, `TMPDIR`, `SSL_CERT_FILE`) stay
 * allowed so apps do not break.
 */
const COMPOSE_HOST_ENV = {
  names: new Set([
    "PATH",
    "HOME",
    "SHELL",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "IFS",
    "FPATH",
    "CDPATH",
    "GCONV_PATH",
    "LOCPATH",
    "HOSTALIASES",
    "NODE_OPTIONS",
    "SHELLOPTS",
    "PS4",
    "PATHEXT",
    "COMSPEC",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "WINDIR",
  ]),
  prefixes: ["LD_", "DYLD_", "DOCKER_", "COMPOSE_", "BUILDX_", "BUILDKIT_", "XDG_", "SSH_", "GIT_"] as const,
  /** Harmless CI/build metadata variables that `git` itself does not read as config or execution hooks. */
  allowedGit: new Set([
    "GIT_SHA",
    "GIT_COMMIT",
    "GIT_COMMIT_SHA",
    "GIT_BRANCH",
    "GIT_TAG",
    "GIT_REF",
    "GIT_REV",
    "GIT_VERSION",
  ]),
} as const;

/**
 * Why a Compose deploy may not set the variable `name` (K-818), or null when it may. Refuses variables that change how
 * the host runs `docker compose` or `git` (`PATH`, `HOME`, `SHELLOPTS`, `PS4`, `DOCKER_*`, `COMPOSE_*`, `BUILDX_*`,
 * `BUILDKIT_*`, `LD_*`, `DYLD_*`, `XDG_*`, `SSH_*`, `GIT_*` other than harmless metadata, `NODE_OPTIONS`, and Windows
 * execution vars) while allowing normal app variables.
 */
export function composeEnvProblem(name: string): string | null {
  if (!ENV_NAME.test(name)) return `the variable name ${JSON.stringify(name)} is not a plain name`;
  const upper = name.toUpperCase();
  const blocked =
    COMPOSE_HOST_ENV.names.has(upper) ||
    (COMPOSE_HOST_ENV.prefixes.some((prefix) => upper.startsWith(prefix)) &&
      !COMPOSE_HOST_ENV.allowedGit.has(upper));
  return blocked
    ? `a Compose deploy may not set ${name}, which changes how the machine runs Docker or programs`
    : null;
}

/** How the end of a process reads: an exit code, or the signal that ended it (`code` null). */
const ExitStatus = Schema.Struct({ code: Schema.NullOr(Schema.Int), signal: Schema.NullOr(Text) });

/** `wait`: the daemon answers the end of the process in `result`, cut to `maxBytes` of stdout and stderr together. */
const Wait = Schema.Struct({
  timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  maxBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
/** The `result` data of a `job-start` with `wait`. */
export const WaitResult = Schema.Struct({
  ...ExitStatus.fields,
  stdout: Schema.String,
  stderr: Schema.String,
  truncated: Schema.Boolean,
});
export type WaitResult = typeof WaitResult.Type;
/** The `result` data of `job-output`: text from the spool from byte offsets, and where the next read starts. */
export const JobOutput = Schema.Struct({
  out: Schema.String,
  err: Schema.String,
  next: Schema.Struct({ out: Schema.Int, err: Schema.Int }),
  done: Schema.Boolean,
});
export type JobOutput = typeof JobOutput.Type;
/** The `result` data of `session-redeem`. The daemon then runs `spec` on the Session, or closes it. */
export const Redeemed = Schema.Struct({ jobId: JobId, spec: JobSpec });
export type Redeemed = typeof Redeemed.Type;

/**
 * The text of a `/connect` keepalive. The daemon sends `CONNECT_PING` every `KEEPALIVE_MS`. The Durable Object answers
 * `CONNECT_PONG` with a WebSocket auto-response (`setWebSocketAutoResponse`), so a ping never wakes it. When the daemon
 * hears nothing for `LEASE_MS`, the link is dead: it closes its interactive Sessions and connects again.
 */
export const CONNECT_PING = '{"type":"ping"}';
export const CONNECT_PONG = '{"type":"pong"}';

/**
 * The bucket of the session endpoint in `exposures`. The daemon reports one tunnel exposure for its own place card:
 * `sessionHostname(placeId, zone)` of `session.ts` of `@kitshn/core`, to its session endpoint.
 */
export const SESSION_EXPOSURE_PLUGIN = "exec";

const Unknown = Schema.Unknown;

const LocalDoorAt = Schema.Struct({
  addresses: Schema.Array(Schema.String.check(Schema.isPattern(/^\d{1,3}(\.\d{1,3}){3}$/))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3),
  ),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  certificate: Schema.String.check(Schema.isMaxLength(1024)),
});
export type LocalDoorAt = typeof LocalDoorAt.Type;

const Whole = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** How many GB of build cache the machine keeps (`place.set_build_cache`). `default`: nobody set it. */
const BuildCacheSetting = Schema.Union([
  Schema.Literals(["off", "default"]),
  Schema.Int.check(Schema.isBetween({ minimum: BUILD_CACHE_GB.min, maximum: BUILD_CACHE_GB.max })),
]);

/** Messages from the Worker to the daemon. */
const PolicyView = Schema.Struct({
  tables: Schema.Array(CardGrants),
  places: Schema.Array(PlaceClient),
  peers: Schema.Array(Peer),
  revoked: Schema.NullOr(Schema.Array(JobId)),
  mesh: Schema.optionalKey(Schema.Literals(PLACE_MESH_MODES)),
  localNetwork: Schema.optionalKey(Schema.Literals(LOCAL_NETWORK_MODES)),
  buildCache: Schema.optionalKey(BuildCacheSetting),
});
export type PolicyView = typeof PolicyView.Type;

const Policy = Schema.Struct({
  identityProjection: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.Int,
  issuedAt: Schema.Int,
  expiresAt: Schema.Int,
  teamDomain: Schema.NullOr(Text),
  cards: Schema.Array(CardAccess),
  peers: Schema.Array(Peer),
  revoked: Schema.NullOr(Schema.Array(JobId)),
  mesh: Schema.optionalKey(Schema.Literals(PLACE_MESH_MODES)),
  localNetwork: Schema.optionalKey(Schema.Literals(LOCAL_NETWORK_MODES)),
  buildCache: Schema.optionalKey(BuildCacheSetting),
  transitions: Schema.Array(Schema.Struct({ at: Schema.Int, value: PolicyView })),
});
export type Policy = typeof Policy.Type;

export const WorkerMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("policy-lease"), revision: Schema.Int, expiresAt: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("job-ack"), jobId: JobId }),
  /** Somebody on the network of this machine got a Pass for it and comes with this server name, within `PASS_TTL_MS`. */
  Schema.Struct({ type: Schema.Literal("local-expect"), name: Text }),
  Schema.Struct({ type: Schema.Literal("result-ack"), id: Schema.Int }),
  /** K-1704: the first message. The legacy subset keeps its shape. */
  Schema.Struct({ type: Schema.Literal("challenge"), challenge: Text, fingerprint: Schema.NullOr(Text) }),
  /**
   * `machineName` is the title of the place card, and `zone` is the DNS zone of tunnel exposures. Both come only to a
   * daemon of protocol 3. Known limit: a renamed place reaches the daemon at its next connection.
   */
  Schema.Struct({
    type: Schema.Literal("accepted"),
    fingerprint: Text,
    protocol: Text,
    machineName: Schema.optionalKey(Text),
    zone: Schema.optionalKey(Text),
    /**
     * The OpenSSH public key line of kitshn's SSH user CA (`exec.ssh`). The daemon writes it to the file that sshd
     * reads as `TrustedUserCAKeys`. Absent: kitshn has no SSH CA yet, so `exec.ssh` is off.
     */
    sshCaPublicKey: Schema.optionalKey(Text),
  }),
  /**
   * K-706: every card of this place, from `placeGrantTable`, on connect and on each change. `places` maps the Access
   * service token of each machine that a `place` row names to that place, so `check` knows a machine visitor.
   */
  Schema.Struct({
    type: Schema.Literal("grants"),
    policy: Policy,
    tables: Schema.Array(CardGrants),
    places: Schema.Array(PlaceClient),
    hash: Hash,
  }),
  /**
   * On connect and on each change: the event types that this machine publishes and some subscription
   * takes (`subscribed`; any other local event costs no call), and its offline triggers (`OfflineTriggerSchema`), which
   * the daemon keeps in `triggers.json` to run while kitshn is unreachable.
   */
  Schema.Struct({
    type: Schema.Literal("events"),
    /** Text, because another version of kitshn can name a type that this daemon does not know and never publishes. */
    subscribed: Schema.Array(Text),
    triggers: Schema.Array(OfflineTriggerSchema),
    hash: Hash,
  }),
  /** A delivery that this machine may run is due, so the daemon calls `deliveries.claim` now. */
  Schema.Struct({ type: Schema.Literal("deliveries.wake") }),
  /** Capability 2, `call`: the daemon answers with `result` and the same id. */
  Schema.Struct({
    type: Schema.Literal("op"),
    id: Text,
    op: OpName,
    cardId: Schema.NullOr(CardId),
    caller: Caller,
    input: Unknown,
  }),
  Schema.Struct({ type: Schema.Literal("job"), id: Schema.Int, command: JobCommand }),
  /**
   * Starts a Job with no Session: `exec.run` with `detach` or `wait`, and a detached Job whose Ask was approved. The
   * daemon answers `result` with the same id: `{}` once the process runs, or `WaitResult` with `wait`.
   */
  Schema.Struct({
    type: Schema.Literal("job-start"),
    id: Text,
    jobId: JobId,
    spec: JobSpec,
    wait: Schema.NullOr(Wait),
  }),
  /**
   * Protocol 4.27: which of these Jobs came to this machine. The daemon answers `result` with those that it knows. Any
   * other one never started here, and never will, because its start went out on an earlier connection.
   */
  Schema.Struct({ type: Schema.Literal("jobs-known"), id: Text, jobIds: Schema.Array(JobId) }),
  /** `jobs.stop`: the daemon signals the process group of the Job and answers `result` `{}`. */
  Schema.Struct({
    type: Schema.Literal("job-stop"),
    id: Text,
    jobId: JobId,
    signal: Schema.Literals(["TERM", "KILL", "INT"]),
  }),
  /**
   * `compose.stats` and `place.stats`: a window of the samples that the daemon keeps in memory. The
   * daemon answers `result` with `PlaceStatsData` or `ComposeStatsData` of `@kitshn/core`.
   */
  Schema.Struct({
    type: Schema.Literal("stats"),
    id: Text,
    target: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("place") }),
      Schema.Struct({ kind: Schema.Literal("compose"), cardId: CardId }),
    ]),
    windowMs: Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: STATS_WINDOWS["24h"] })),
    maxPoints: Schema.Int.check(Schema.isBetween({ minimum: STATS_MIN_POINTS, maximum: STATS_MAX_POINTS })),
  }),
  /** `jobs.output`: the daemon reads the spool of the Job and answers `result` with `JobOutput`. */
  Schema.Struct({
    type: Schema.Literal("job-output"),
    id: Text,
    jobId: JobId,
    from: Schema.Struct({ out: Schema.Int, err: Schema.Int }),
    maxBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  /**
   * The answer to `session-redeem`. `ok: false` closes the Session with `SESSION_CLOSE.pass` and the error: an
   * expired, used or unknown Pass, a bad proof, another machine, or a rule that no longer runs.
   */
  Schema.Struct({
    type: Schema.Literal("session-redeemed"),
    requestId: Text,
    ok: Schema.Literal(true),
    job: Redeemed,
  }),
  Schema.Struct({
    type: Schema.Literal("session-redeemed"),
    requestId: Text,
    ok: Schema.Literal(false),
    error: Text,
  }),
  /**
   * After a revoke or a lockdown: the daemon closes the Sessions of these Jobs with `SESSION_CLOSE.revoked`, or every
   * Session for `jobIds: null`. Their detached processes keep running; only their owner or `control` stops them.
   */
  Schema.Struct({
    type: Schema.Literal("sessions-close"),
    jobIds: Schema.NullOr(Schema.Array(JobId)),
    reason: Text,
  }),
  /** The answer to `CONNECT_PING`. */
  Schema.Struct({ type: Schema.Literal("pong") }),
  /** Offline drops wait in `/connect/drops` for this machine, so the daemon pulls them now. */
  Schema.Struct({ type: Schema.Literal("drops.ready") }),
  /** Protocol 4.11: `/connect/copies` has copies of kitshn for this machine, so the daemon looks what it lacks. */
  Schema.Struct({ type: Schema.Literal("copies.ready") }),
  /** Capability 5: the opaque desired state of one plugin on this machine, or of the plugin on every machine. */
  Schema.Struct({
    type: Schema.Literal("state"),
    plugin: PluginName,
    blob: Unknown,
    rev: Schema.NullOr(Rev),
    scope: Schema.optionalKey(StateScope),
  }),
  Schema.Struct({ type: Schema.Literal("request-answer"), requestId: Text, error: Schema.NullOr(Text) }),
  /**
   * The answer to each `exposures` report. `accepted` holds the tunnel
   * hostnames that the Worker keeps for the reconciler. `dropped` holds each one that it refused, and why. Hostnames
   * are lowercase.
   */
  Schema.Struct({
    type: Schema.Literal("exposure-result"),
    plugin: PluginName,
    accepted: Schema.Array(Schema.Struct({ cardId: CardId, hostname: Text })),
    dropped: Schema.Array(Schema.Struct({ cardId: CardId, hostname: Text, reason: Text })),
  }),
]);
export type WorkerMessage = typeof WorkerMessage.Type;

/** What the Worker did with the last exposure list of one plugin (`exposure-result`). */
export type ExposureOutcome = Pick<
  Extract<WorkerMessage, { type: "exposure-result" }>,
  "accepted" | "dropped"
>;

export const BackupReport = Schema.Struct({
  snapshotId: Text,
  sizeBytes: Schema.Number,
  addedBytes: Schema.Number,
  /** How the paths stayed consistent: a `dump`, a quiesced second pass, or one pass of a running workload. */
  mode: Schema.Literals(["dump", "two-pass", "live"]),
  pauseMs: Schema.Number,
  paths: Schema.Array(Text),
  /** K-1817: the runs that the repository holds after the retention. */
  kept: Schema.Array(Text),
});
export type BackupReport = typeof BackupReport.Type;

/**
 * Capability 6 of an external plugin: the JSON Schema of the `config` of `plugin("<name>", config)`, in the subset of
 * `jsonSchemaProblem` (@kitshn/core), and whether its `<name>.deploy` takes the `env` and the `backup` of the app.
 * The Worker checks a deploy config against the schema, and `kitshn types` turns it into TypeScript.
 */
export const PluginRecipe = Schema.Struct({
  schema: Schema.optionalKey(Unknown),
  env: Schema.optionalKey(Schema.Boolean),
  backup: Schema.optionalKey(Schema.Boolean),
});
export type PluginRecipe = typeof PluginRecipe.Type;

/** A list of short strings. The caps keep every accept of a machine inside the 16 KiB socket attachment (connect.ts). */
const acceptList = (count: number, length: number) =>
  Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(length))).check(
    Schema.isMaxLength(count),
  );

/**
 * What an external plugin takes when a person drops it on the map: files by extension or name, or URLs by prefix. The
 * map offers `label` next to the built-in choices and, on a pick, creates a card with the `external:<plugin>` capability
 * (its config names `cardType` as `type`) on the machine and calls `op` with `{ cardId, urls, text, files }`
 * (packages/ui/src/rooms/drop). Optional: not every plugin sends one.
 */
export const DropAccept = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  /** The `type` in the config of the new card, when the plugin makes cards of several types. */
  cardType: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))),
  /** Lower-case extensions with their dot, such as `.blend`. */
  extensions: Schema.optionalKey(acceptList(10, 24)),
  /** Exact file names, such as `Procfile`. */
  filenames: Schema.optionalKey(acceptList(10, 64)),
  /** URL prefixes, such as `https://www.figma.com/file/`. Prefixes, not patterns, so no plugin can make the map slow. */
  urlPatterns: Schema.optionalKey(acceptList(5, 128)),
  /** A `call` op of the same plugin. */
  op: OpName,
});
export type DropAccept = typeof DropAccept.Type;
/** At most 5 accepts per plugin: about 2 KB of JSON at most each. */
const DropAccepts = Schema.Array(DropAccept).check(Schema.isMaxLength(5));

/**
 * The capability that a plugin serves. A built-in plugin of the daemon drives `workload` drivers (`compose`) or extends
 * the `place` card of its machine (`targets: ["place"]`). An external plugin serves only its own `external:<plugin>`
 * capability, with the capabilities that it needs on the same card (`requires`) and those it excludes
 * (`conflictsWith`); the Worker ignores `workload` and `targets` of an external plugin.
 */
export const PluginCapability = Schema.Struct({
  workload: Schema.optionalKey(Schema.Array(Schema.Literals(WORKLOAD_DRIVERS)).check(Schema.isUnique())),
  targets: Schema.optionalKey(Schema.Array(Schema.Literal("place")).check(Schema.isMaxLength(1))),
  requires: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(10)),
  ),
  conflictsWith: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(10)),
  ),
});
export type PluginCapability = typeof PluginCapability.Type;

/** Labels are display-only. An icon is a glyph name, never a URL or markup. */
export const IntegrationPresentation = Schema.Struct({
  label: Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]{1,60}$/u)),
  icon: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
});

/** One custom Health issue kind declared by an external plugin in its manifest. */
export const PluginIssueDecl = Schema.Struct({
  kind: Schema.String.check(Schema.isPattern(ISSUE_KIND_PATTERN)),
  label: Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]{1,80}$/u)),
  defaultSeverity: Schema.Literals(ISSUE_SEVERITIES),
});
export type PluginIssueDecl = typeof PluginIssueDecl.Type;

export const ExternalManifest = Schema.Struct({
  plugin: PluginName,
  version: Text,
  ops: Schema.Array(
    Schema.Struct({
      name: OpSpec.fields.name,
      mode: OpSpec.fields.mode,
      level: OpSpec.fields.level,
      ask: OpSpec.fields.ask,
    }),
  ),
  recipe: Schema.optionalKey(PluginRecipe),
  accepts: Schema.optionalKey(DropAccepts),
  presentation: Schema.optionalKey(IntegrationPresentation),
  capability: Schema.optionalKey(
    Schema.Struct({
      requires: PluginCapability.fields.requires,
      conflictsWith: PluginCapability.fields.conflictsWith,
    }),
  ),
  issues: Schema.optionalKey(
    Schema.Array(PluginIssueDecl).check(Schema.isMaxLength(CARD_ISSUE_MAX_PER_CARD)),
  ),
});
export type ExternalManifest = typeof ExternalManifest.Type;

export const PluginReport = Schema.Struct({
  presentation: ExternalManifest.fields.presentation,
  plugin: PluginName,
  version: Text,
  external: Schema.Boolean,
  ops: Schema.Array(OpSpec),
  recipe: Schema.optionalKey(PluginRecipe),
  accepts: Schema.optionalKey(DropAccepts),
  capability: Schema.optionalKey(PluginCapability),
  issues: Schema.optionalKey(
    Schema.Array(PluginIssueDecl).check(Schema.isMaxLength(CARD_ISSUE_MAX_PER_CARD)),
  ),
});
export type PluginReport = typeof PluginReport.Type;

export const TunnelSample = Schema.Struct({
  state: Schema.Literals(TUNNEL_STATES),
  observedAt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8640000000000000 })),
});
/** The `reason` of a `sessions-close` for "Update now". Whoever has the Session open reads it. */
export const UPDATE_REASON = "Somebody updates the machine now.";
/** The open Jobs that a daemon names one by one. The Worker keeps them with the socket, which has little room. */
export const OPEN_MAX = 20;
const Elapsed = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** An update that waits, and what is open meanwhile. `count` also has the Sessions that are not in `open`. */
export const WaitingUpdate = Schema.Struct({
  waitedMs: Elapsed,
  count: Elapsed,
  /** `follows`: the Session only watches the Job, which goes on without it. */
  open: Schema.Array(
    Schema.Struct({ jobId: JobId, follows: Schema.optionalKey(Schema.Literal(true)) }),
  ).check(Schema.isMaxLength(OPEN_MAX)),
});
export type WaitingUpdate = typeof WaitingUpdate.Type;
/** The Worker keeps the folder with the connection, where space is short. A daemon leaves out a longer one. */
export const MAX_COPIES_FOLDER = 512;
/** Messages from the daemon to the Worker. */
export const DaemonV3Message = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session-health"),
    sample: TunnelSample,
    /** How long the tunnel has had one connection to Cloudflare instead of four. */
    singleMs: Schema.optionalKey(Elapsed),
    /** Large answers get lost in the tunnel: for how long, and how long ago the daemon changed its protocol for it. */
    large: Schema.optionalKey(
      Schema.Struct({ lostMs: Schema.optionalKey(Elapsed), changedMs: Schema.optionalKey(Elapsed) }),
    ),
    /** null: no update waits. An older daemon leaves it out. */
    update: Schema.optionalKey(Schema.NullOr(WaitingUpdate)),
    /**
     * Protocol 4.11: what the last look for copies of kitshn found (copies.ts). `newest` and `folder` stand here only when
     * the daemon could read its folder. `problem`: why the newest copy of kitshn is not there.
     */
    copies: Schema.optionalKey(
      Schema.Struct({
        newest: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(COPY_NAME)))),
        folder: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_COPIES_FOLDER))),
        problem: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z-]{1,40}$/))),
      }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("answer"), signature: Text, protocol: Text }),
  Schema.Struct({
    type: Schema.Literal("status"),
    version: Text,
    os: Text,
    plugins: Schema.Array(PluginReport),
    /** Per-connection correlation only. A tunnel check returns no identifier or authority. */
    generation: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/))),
    /** K-638: why `exec.ssh` does not work yet (sshd does not trust the CA of kitshn); null when it is ready. */
    sshProblem: Schema.optionalKey(Schema.NullOr(Text)),
    /** K-638: the OS user that the daemon runs as. `exec.ssh` signs certificates for this user only; without it, none. */
    user: Schema.optionalKey(Text),
    /**
     * What the machine has besides its `os`, for the `place` sets (`place:docker`, `place:gpu`). A fact that the daemon
     * leaves out keeps the machine's membership as it is.
     */
    facts: Schema.optionalKey(
      Schema.Struct({ docker: Schema.optionalKey(Schema.Boolean), gpu: Schema.optionalKey(Schema.Boolean) }),
    ),
    /**
     * A random id that this daemon process makes when it starts. A new id after a reconnect means the daemon restarted,
     * so the Worker marks the running Jobs of this place that have no job-shim (dial and op Sessions) `lost`.
     */
    bootId: Schema.optionalKey(Text),
    /**
     * Names the state folder of this card on this computer. Another name means another computer, or a deleted folder: the
     * apps and Jobs of the card are not there. The Worker then ends its running Jobs and marks its apps (`missing`).
     */
    installation: Schema.optionalKey(Text),
    /**
     * The numbers of the `job` messages that this daemon still works on, or whose result nobody confirmed. A backup or a
     * restore that kitshn sent on an earlier connection and that is not here never comes to an end, so kitshn ends it.
     */
    jobs: Schema.optionalKey(Schema.Array(Schema.Int)),
    /** Effective loopback mesh state after local `KITSHN_MESH_PORT=off` override. */
    mesh: Schema.optionalKey(Schema.Literals(PLACE_MESH_MODES)),
    /** Whether Linux `/proc/net/tcp[6]` peer-UID checking is enforced on loopback mesh. */
    uidCheck: Schema.optionalKey(Schema.Literals(UID_CHECK_MODES)),
    /** Whether this daemon enforces the Compose containment guard (`K-818`). */
    composeGuard: Schema.optionalKey(Schema.Boolean),
    /** The build cache of its Docker (build-cache.ts). */
    buildCache: Schema.optionalKey(
      Schema.Struct({
        docker: Schema.Literals(MACHINE_DOCKERS),
        old: Schema.optionalKey(Schema.Boolean),
        last: Schema.optionalKey(Schema.Struct({ at: Whole, freed: Schema.NullOr(Whole) })),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("exposures"),
    /** The plugin that owns these exposures, so the Worker replaces only that plugin's bucket. */
    plugin: PluginName,
    exposures: Schema.Array(Exposure),
  }),
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(true), data: Unknown }),
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(false), error: Text }),
  Schema.Struct({
    type: Schema.Literal("jobProgress"),
    id: Schema.Int,
    chunk: Schema.String,
    /** The daemon has the `update` job to this release, and ends it by itself, also without a connection. */
    updateVersion: Schema.optionalKey(Text),
  }),
  Schema.Struct({
    type: Schema.Literal("jobResult"),
    id: Schema.Int,
    /** A failed self-update needs a receipt even after the Worker clears or replaces its guard. */
    updateVersion: Schema.optionalKey(Text),
    result: Schema.Struct({
      ok: Schema.Boolean,
      output: Schema.String,
      backup: Schema.optionalKey(BackupReport),
    }),
  }),
  /** Capability 5. With `expectedRev`, the Worker refuses the write when the stored revision is another one. */
  Schema.Struct({
    type: Schema.Literal("state-set"),
    requestId: Text,
    plugin: PluginName,
    blob: Unknown,
    expectedRev: Schema.optionalKey(Schema.NullOr(Rev)),
    scope: Schema.optionalKey(StateScope),
  }),
  Schema.Struct({
    type: Schema.Literal("card-status"),
    cardId: CardId,
    status: Schema.Literals(["online", "offline"]),
  }),
  /** The health of a Compose card changed; null when it is healthy again. Sent only on a change. */
  Schema.Struct({
    type: Schema.Literal("card-health"),
    cardId: CardId,
    health: Schema.NullOr(CardHealthSchema),
  }),
  /** After `accepted`: every card of this machine with a problem. A card that it leaves out is healthy. */
  Schema.Struct({
    type: Schema.Literal("card-health-sync"),
    cards: Schema.Record(CardId, CardHealthSchema),
  }),
  /** Active issues of one card changed (empty list clears). Stored in `plugin_kv` (`card-issue`). */
  Schema.Struct({
    type: Schema.Literal("card-issue"),
    cardId: CardId,
    issues: Schema.Array(CardIssueSchema).check(Schema.isMaxLength(CARD_ISSUE_MAX_PER_CARD)),
  }),
  /** After `accepted`: every card of this machine with active issues. Reconnects diff to 0 writes. */
  Schema.Struct({
    type: Schema.Literal("card-issue-sync"),
    cards: Schema.Record(
      CardId,
      Schema.Array(CardIssueSchema).check(Schema.isMaxLength(CARD_ISSUE_MAX_PER_CARD)),
    ),
  }),
  /** The icon of an app that runs here, as a `data:` address, or null when it has none. Sent after a start and on a change. */
  Schema.Struct({
    type: Schema.Literal("card-icon"),
    cardId: CardId,
    icon: Schema.NullOr(Text.check(Schema.isMaxLength(200_000))),
  }),
  /** K-1610: a call of the link proxy with an audit name, and the status of its answer. Never its body. */
  Schema.Struct({ type: Schema.Literal("link-audit"), cardId: CardId, name: Text, status: Schema.Int }),
  /**
   * A client opened a Session with this Pass and answered `nonce` with `proof` (`SessionProof` of
   * `session.ts` of `@kitshn/core`). The Worker checks the Pass, the proof, this machine and the rule again, marks the Pass
   * used, and answers `session-redeemed`. During a Worker deploy the daemon retries for about 30 s.
   */
  Schema.Struct({
    type: Schema.Literal("session-redeem"),
    requestId: Text,
    passId: Text,
    nonce: Text,
    proof: Schema.Struct({ signature: Text, jwk: Schema.Unknown }),
  }),
  /**
   * The life of a Job on this machine: `start` when its process runs, `exit` with its status, and `lost` when a
   * restarted daemon finds the job-shim of a running Job gone. The Worker updates the `jobs` row and pushes.
   */
  Schema.Struct({
    type: Schema.Literal("job-report"),
    jobId: JobId,
    event: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("start") }),
      Schema.Struct({
        kind: Schema.Literal("exit"),
        ...ExitStatus.fields,
        /** The release that a deploy Session made (`compose.deploy_bundle`), which kitshn keeps on the card. */
        deploy: Schema.optionalKey(DeployReport),
      }),
      Schema.Struct({ kind: Schema.Literal("lost") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("policy-refresh"),
    revision: Schema.optionalKey(Schema.Int),
    checkAccess: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("policy-applied"),
    revision: Schema.Int,
    supportsLeaseExtend: Schema.optionalKey(Schema.Boolean),
  }),
  /** Where this machine takes direct Sessions (`LocalRoute`); null: nowhere. */
  Schema.Struct({ type: Schema.Literal("local-network"), at: Schema.NullOr(LocalDoorAt) }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type DaemonV3Message = typeof DaemonV3Message.Type;

/**
 * Cutover (section 7, step 4): the messages that the Worker keeps for a daemon from before protocol 4.8, so
 * it can update itself. Keep these shapes as they are, because a daemon that is already installed decodes them.
 */
export type LegacyWorkerMessage =
  /**
   * K-1704: the challenge names the expected key, so a daemon can select the right file during rotation. With a null
   * fingerprint the daemon sends neither an answer nor status (K-1708).
   */
  | { readonly type: "challenge"; readonly challenge: string; readonly fingerprint: string | null }
  /** K-1704: the answer passed. `protocol` is the protocol of the Worker (K-724). */
  | { readonly type: "accepted"; readonly fingerprint: string; readonly protocol: string }
  | {
      readonly type: "job";
      readonly id: number;
      readonly command: { readonly kind: "update"; readonly version: string };
    };

/**
 * What the Worker reads from a daemon from before protocol 4.8, after its `answer`: the version in its `status` (the
 * protocol 2 shape `status.version`, or the later shape `version`) and the `jobResult` of its update.
 */
export const UpgradeDaemonMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status"), status: Schema.Struct({ version: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal("status"), version: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("jobResult"),
    id: Schema.Number,
    result: Schema.Struct({ ok: Schema.Boolean, output: Schema.String }),
  }),
]);
export type UpgradeDaemonMessage = typeof UpgradeDaemonMessage.Type;

// The v3 handshake and update job keep the legacy shapes, so one Worker path serves both protocols.
const _challengeIsLegacy: LegacyWorkerMessage = {} as Extract<
  WorkerMessage,
  { type: "challenge" | "accepted" }
>;
void _challengeIsLegacy;

export const decodeWorkerMessage = Schema.decodeUnknownSync(WorkerMessage);
export const decodeDaemonMessage = Schema.decodeUnknownSync(DaemonV3Message);
export const decodeUpgradeMessage = Schema.decodeUnknownOption(UpgradeDaemonMessage);

// ---- The local plugin socket (newline-delimited JSON) ----

const Base64 = Schema.String;
/** The attest helper checks the limits of labels (`@kitshn/edge/attest`). */
const Labels = Schema.Record(Schema.String, Schema.String);
const TtlMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** Messages from an external plugin process to the daemon. Requests carry an `id`; the daemon answers with `reply`. */
export const PluginMessage = Schema.Union([
  /** The first message: the plugin's name and ops. A name of a built-in plugin is refused. */
  Schema.Struct({
    type: Schema.Literal("register"),
    id: Text,
    ...ExternalManifest.fields,
  }),
  /** Capability 4: may the visitor with these identity headers reach the card? */
  Schema.Struct({
    type: Schema.Literal("check"),
    id: Text,
    cardId: CardId,
    level: Level,
    headers: Schema.Record(Schema.String, Schema.String),
    /** An older plugin asked with these for an account (#909). The daemon must see them to refuse. */
    op: Schema.optionalKey(Unknown),
    attest: Schema.optionalKey(Unknown),
  }),
  /** Report active issues for a card owned by this external plugin (empty list clears). */
  Schema.Struct({
    type: Schema.Literal("card-issue"),
    id: Text,
    cardId: CardId,
    issues: Schema.Array(CardIssueSchema).check(Schema.isMaxLength(CARD_ISSUE_MAX_PER_CARD)),
  }),
  /** Read the current leased client permissions of one local card that this plugin serves. */
  Schema.Struct({ type: Schema.Literal("client-grants"), id: Text, cardId: CardId }),
  /** K-1609: where the link proxy reaches a peer card. The plugin holds no credential. */
  Schema.Struct({ type: Schema.Literal("link"), id: Text, cardId: CardId }),
  /** Capability 5: store the plugin's opaque desired state. `expectedRev` and `scope` as in the `/connect` message. */
  Schema.Struct({
    type: Schema.Literal("state-set"),
    id: Text,
    blob: Unknown,
    expectedRev: Schema.optionalKey(Schema.NullOr(Rev)),
    scope: Schema.optionalKey(StateScope),
  }),
  /**
   * A token that proves one subject of this plugin, signed with the machine key. The Worker treats a call with it as
   * the leaf `(place, "<placeId>/<plugin>:<subject>")`, which gets only its own grants. The daemon answers `Attested`.
   */
  Schema.Struct({
    type: Schema.Literal("attest"),
    id: Text,
    subject: Text,
    labels: Schema.optionalKey(Labels),
    /** The first call of a new subject puts its leaf in the Member set `<placeId>/<plugin>:<group>`. */
    group: Schema.optionalKey(PluginName),
    /** The daemon must see an audience to refuse it. A token without the one asked for would open more. */
    aud: Schema.optionalKey(Unknown),
    ttlMs: Schema.optionalKey(TtlMs),
  }),
  /**
   * `POST /op/<op>` with the machine's Access service token. With `subject`, the call carries an attestation of that
   * subject. Without it, the machine signs the plugin name and only operations in `BARE_PLUGIN_OPS` pass.
   */
  Schema.Struct({
    type: Schema.Literal("call-op"),
    id: Text,
    op: OpName,
    input: Unknown,
    subject: Schema.optionalKey(Text),
    labels: Schema.optionalKey(Labels),
    group: Schema.optionalKey(PluginName),
    /** Why the plugin asks, if the call makes an Ask (`INTENT_HEADER`). */
    intent: Schema.optionalKey(Text),
  }),
  /**
   * `GET /api/asks/<askId>` with the machine's Access service token, as `subject` when it is set. The daemon answers
   * `AskStatus`, so a plugin knows when to send the same `call-op` again.
   */
  Schema.Struct({
    type: Schema.Literal("ask-status"),
    id: Text,
    askId: Text,
    subject: Schema.optionalKey(Text),
  }),
  /** Capability 3: the plugin's whole list of tunnel exposures. */
  Schema.Struct({
    type: Schema.Literal("expose"),
    id: Text,
    exposures: Schema.Array(
      Schema.Struct({ kind: Schema.Literal("tunnel"), cardId: CardId, hostname: Text, service: Service }),
    ),
  }),
  /** The answer to an `op` of the daemon. */
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(true), data: Unknown }),
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(false), error: Text }),
  /** One Session frame (`encodeFrame` of `session.ts` of `@kitshn/core`) of a Session that the daemon opened with `session-open`. */
  Schema.Struct({ type: Schema.Literal("session-frame"), session: SessionId, frame: Base64 }),
  /** The plugin ends the Session; `error` says why it failed. */
  Schema.Struct({ type: Schema.Literal("session-close"), session: SessionId, error: Schema.NullOr(Text) }),
  /** `kitshn status`: a read-only question that needs no `register`. The daemon answers with `LocalStatus`. */
  Schema.Struct({ type: Schema.Literal("status"), id: Text }),
  /**
   * The head of one `POST` to kitshn (`/op/<op>` or `/mcp`) from the CLI of a user that cannot read machine.json, as the
   * subject of `attest`. Needs no `register`, and takes one request per connection: the body follows in `forward-data`,
   * and `forward-end` sends it. The daemon answers with `forward-head`, `forward-data` and `forward-end`. A
   * `forward` with no `attest` is refused (the logs bridge went with #389).
   */
  Schema.Struct({
    type: Schema.Literal("forward"),
    attest: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384))),
    path: Text,
    headers: Schema.Record(Schema.String, Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("forward-data"), data: Base64 }),
  Schema.Struct({ type: Schema.Literal("forward-end") }),
]);
export type PluginMessage = typeof PluginMessage.Type;

/** The answer of the daemon to a `status` message on the plugin socket. */
export interface LocalStatus {
  readonly version: string;
  /** The process of the daemon. `kitshn service restart` tells the new daemon from the old one by it. */
  readonly pid?: number;
  readonly protocol: typeof V3_PROTOCOL;
  /**
   * Whether kitshn accepted the current `/connect` connection and answered the ping of this status: a live check, not
   * the last known state.
   */
  readonly connected: boolean;
  readonly machineId: string;
  /** The title of the place card from the last `accepted`; the machine id before the first one. */
  readonly machineName: string;
  /** The DNS zone of tunnel exposures from the last `accepted`; null before the first one. */
  readonly zone: string | null;
  readonly server: string;
  readonly plugins: readonly PluginReport[];
  /** The cards that the grant table names: the cards that kitshn placed on this machine. */
  readonly grantsCount: number;
  /**
   * The live check of `/connect`: when kitshn last sent anything (ms since the epoch), and the round trip of a ping
   * that this status sent. `pingMs` is null with no answer in time. A daemon before protocol 4 sends none of the fields
   * below.
   */
  readonly link?: { readonly lastHeardAt: number | null; readonly pingMs: number | null };
  /** Why direct Sessions to this machine do not work (`status.sessionProblem`); null when nothing is known wrong. */
  readonly sessionProblem?: string | null;
  /** Why `exec.ssh` does not work on this machine; null when it does. */
  readonly sshProblem?: string | null;
  /** The link proxy: a CLI with no machine token opens Sessions through it (`linkSocket` of the app CLI). */
  readonly linkSocket?: string;
  /** The loopback mesh (mesh.ts): its port, null when it is off, UID-check status, and the peer that each URL reaches. */
  readonly mesh?: {
    readonly port: number | null;
    readonly mode?: PlaceMeshMode;
    readonly uidCheck?: UidCheckMode;
    readonly routes: readonly MeshRoute[];
  };
  /** Another `kitshn` that a terminal of this person starts instead of this one (`CommandPath.other`). */
  readonly otherKitshn?: string | null;
  /** This daemon passes `LOCAL_ROUTE_HEADER` of an attested call on. */
  readonly localRoute?: true;
  /** Whether this daemon enforces the Compose containment guard (`K-818`). */
  readonly composeGuard?: boolean;
  /** The LAN doors of a `lan` place (lan-doors.ts): each card that `everyone` reaches on the LAN, its port and problem. */
  readonly lanDoors?: readonly {
    readonly cardId: string;
    readonly port: number;
    readonly problem: string | null;
  }[];
}

/** One peer on the loopback mesh (mesh.ts), as `kitshn mesh` and the local status show it. */
export interface MeshRoute {
  /** The first DNS label of the address, or the card id when the address has none. */
  readonly slug: string;
  readonly cardId: Peer["cardId"];
  /** Where this machine reaches the peer: its slug, or its card id when the slug is `ambiguous`. */
  readonly url: string;
  readonly address: string;
  readonly capabilities: readonly string[];
  /** Another peer has the same slug, or a card id that equals it, so the slug reaches no one. */
  readonly ambiguous?: true;
}

/** The answer to `register`. */
export interface Registered {
  readonly protocol: typeof V3_PROTOCOL;
  readonly linkSocket: string;
  /** The peer cards that this machine reaches now; `reach-changed` brings each new list. */
  readonly peers: readonly Peer[];
  readonly machineId: string;
  /** As in `LocalStatus`. `machine-changed` brings each new value of `machineName` and `zone`. */
  readonly machineName: string;
  readonly zone: string | null;
}

/** The answer to `check`. `reason` is null when the visitor may reach the card. */
export interface Checked {
  readonly allowed: boolean;
  readonly visitor: {
    /** The signed-in person for a client proposal. A public view alone supplies no Member. */
    readonly leafId?: string;
    readonly verifier: (typeof DAEMON_VERIFIERS)[number];
    readonly externalId: string;
    readonly displayName?: string;
    readonly passkey: boolean;
  } | null;
  readonly reason: string | null;
}

/** The answer to `attest`. */
export interface Attested {
  readonly token: string;
  readonly exp: number;
  readonly externalId: string;
}

/**
 * The answer to `ask-status`. `state` is a state of the Worker's Ask (`pending`, `approved`, `denied`, `expired`).
 * `answer` is null while the Ask is pending; `duration` is null for a denial.
 */
export interface AskStatus {
  readonly id: string;
  readonly state: string;
  readonly answer: { readonly by: string; readonly duration: string | null } | null;
  readonly expiresAt: number;
}

/** Messages from the daemon to an external plugin process. */
export type DaemonToPlugin =
  | { readonly type: "reply"; readonly id: string; readonly ok: true; readonly data: unknown }
  /** `code` is the error code of kitshn for a refused `call-op` or `ask-status`, such as `not-found` or `refused`. */
  | {
      readonly type: "reply";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
    }
  /** A `call-op` that made an Ask: the call runs once an approver allows it and the plugin calls again. */
  | {
      readonly type: "reply";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
      readonly askId: string;
    }
  /** K-1609: the new list of peer cards, each time the Worker pushes `reach`. */
  | { readonly type: "reach-changed"; readonly peers: readonly Peer[] }
  /**
   * A new `machineName` or `zone` of `Registered`, when an `accepted` of the Worker changes one. A plugin that
   * registers before the first `accepted` gets its zone this way.
   */
  | { readonly type: "machine-changed"; readonly machineName: string; readonly zone: string | null }
  /**
   * What kitshn did with the last `expose` list of this plugin: the hostnames that it keeps, and each one that it
   * dropped with the reason (such as a hostname that another card holds). It comes after `register` when the daemon
   * knows an outcome, and each time the outcome changes.
   */
  | ({ readonly type: "exposures-changed" } & ExposureOutcome)
  | {
      readonly type: "op";
      readonly id: string;
      readonly op: string;
      readonly cardId: string | null;
      readonly caller: Caller;
      readonly input: unknown;
    }
  /**
   * A client opened a Session of a `session` op of this plugin. Frames flow both ways in `session-frame` (base64 of a
   * whole Session frame) until either side sends `session-close`.
   */
  | {
      readonly type: "session-open";
      readonly session: number;
      readonly op: string;
      readonly cardId: string | null;
      readonly caller: Caller;
      readonly input: unknown;
    }
  | { readonly type: "session-frame"; readonly session: number; readonly frame: string }
  | { readonly type: "session-close"; readonly session: number }
  /** Capability 4: these cards have new grants; the plugin checks open sessions again. */
  | { readonly type: "grants-changed"; readonly cardIds: readonly string[] }
  /** The answer of kitshn to a `forward`: its HTTP status and content type. Its body follows in `forward-data`. */
  | { readonly type: "forward-head"; readonly status: number; readonly contentType: string | null }
  | { readonly type: "forward-data"; readonly data: string }
  /** The end of a `forward`. An `error` with no `forward-head` before it: the daemon refused or could not send it. */
  | { readonly type: "forward-end"; readonly error: string | null; readonly refused?: boolean }
  | {
      readonly type: "state";
      readonly blob: unknown;
      readonly rev: string | null;
      readonly scope: StateScope;
    };

const decodeSocketMessage = Schema.decodeUnknownSync(PluginMessage);
const decodeRegistration = Schema.decodeUnknownSync(PluginMessage.members[0], { onExcessProperty: "error" });
export function decodePluginMessage(value: unknown): PluginMessage {
  if (!isRecord(value) || value["type"] !== "register") return decodeSocketMessage(value);
  // The sign-in pages of accounts (#909). A plugin that still names them registers without them.
  const { authOrigins: _, ...registration } = value;
  return decodeRegistration(registration);
}
