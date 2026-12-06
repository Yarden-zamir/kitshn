// The wire contract of daemon v3 (docs/v3/architecture.md sections 1.2, 3 and 4). Two links use it:
// 1. `/connect`: one WebSocket from the daemon to the Worker. JSON text frames carry control messages. Binary frames
//    carry the bytes of streams (`<plugin>.logs_live`, `exec.run`): a 4-byte big-endian stream id, then the bytes.
// 2. The local plugin socket: newline-delimited JSON between the daemon and external plugin processes.
// Both sides decode with these schemas, so the Worker side of `/connect` can import them when it lands.
import { DAEMON_VERIFIERS, LEVELS, VERIFIERS, type DaemonGrants } from "@kitshn/core/client";
import { PLUGIN_NAME } from "@kitshn/edge/attest";
import type { DaemonMessage, ServerToDaemon } from "@kitshn/edge/machine";
import { Schema } from "effect";

/**
 * The protocol that the daemon names in its `answer`. A Worker that sees another major uses the legacy subset. Minor 1
 * adds `exposure-result`: the Worker sends it only to a daemon that names minor 1 or later (`speaksExposureResult`).
 */
export const V3_PROTOCOL = "3.1.0";

/** A release is the first 12 hex digits of its commit (`scripts/build.ts`). */
export const isRelease = (version: string) =>
  version.length === 12 && [...version].every((char) => "0123456789abcdef".includes(char));

/** Whether a daemon that named `protocol` in its `answer` reads `exposure-result` (protocol 3.1 or later). */
export function speaksExposureResult(protocol: string): boolean {
  const [majorText, minorText] = protocol.split(".");
  const major = Number(majorText);
  const minor = Number(minorText);
  return Number.isInteger(major) && Number.isInteger(minor) && (major > 3 || (major === 3 && minor >= 1));
}

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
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
const StreamId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const Hash = Schema.String.check(Schema.isMaxLength(128));

export { PLUGIN_NAME };
const PluginName = Schema.String.check(Schema.isPattern(PLUGIN_NAME));
/** A namespaced op name, as `@kitshn/core` checks it: `<plugin>.<op>`. */
/** An op name: `<plugin>.<op>`, such as `compose.logs_live`. */
export const OP_NAME = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
const OpName = Schema.String.check(Schema.isPattern(OP_NAME));

/** The plugin of an op name: the part before the first dot. */
export const pluginOf = (op: string) => op.slice(0, op.indexOf("."));

/** Capability 2: one op of a plugin, with the level that the `/op` rule requires on its target card. */
export const OpSpec = Schema.Struct({
  name: OpName,
  mode: Schema.Literals(["call", "stream"]),
  level: Level,
  /** K-1504: the op only takes access away (a teardown or a delete), so the Worker runs it during a Pause too. */
  lowersAccess: Schema.optionalKey(Schema.Boolean),
});
export type OpSpec = typeof OpSpec.Type;

/** The verified Member that called an op. The Worker ran the one rule before it sent the op. */
export const Caller = Schema.Struct({
  leafId: MemberId,
  verifier: Schema.Literals(VERIFIERS),
  externalId: Text,
});
export type Caller = typeof Caller.Type;

/** K-706: the grant table of one card, as `daemonGrants` in `@kitshn/core` computes it. */
export const CardGrants = Schema.Struct({
  cardId: CardId,
  kind: Schema.optionalKey(Text),
  public: Schema.Boolean,
  rows: Schema.Array(
    Schema.Struct({
      leafId: MemberId,
      verifier: Schema.Literals(DAEMON_VERIFIERS),
      externalId: Text,
      level: Level,
      needsPasskey: Schema.Boolean,
    }),
  ),
});
// The decoded table is the core type, so `placeGrantTable` output and this schema cannot drift apart.
const _grantsMatchCore: DaemonGrants = {} as typeof CardGrants.Type;
void _grantsMatchCore;

/** K-1723: the Access applications of one card. A passkey application proves a passkey login. */
export const CardAccess = Schema.Struct({
  cardId: CardId,
  audiences: Schema.Array(Schema.Struct({ aud: Text, passkey: Schema.Boolean })),
});
export type CardAccess = typeof CardAccess.Type;

/** The Access service token client id of a machine and its place. A client id is no secret. */
export const PlaceClient = Schema.Struct({ placeId: CardId, clientId: Text });
export type PlaceClient = typeof PlaceClient.Type;

/** Capability 5: the revision of a plugin state. Opaque to the daemon; the Worker counts it up by one on each write. */
const Rev = Text;

/** The kind of a card, including dotted kinds carried over from imported v2 cards (e.g. `site.static`). */
const CardKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]{0,63}$/));

/**
 * Path A: a card on another machine that this machine reaches, the address of its exposure, its kind, and the highest
 * level that this machine holds on it with no Ask. `kind` and `level` are optional on the wire, so a daemon still
 * reads the `reach` of a Worker from before them.
 */
export const Peer = Schema.Struct({
  cardId: CardId,
  machineId: Text,
  address: Text,
  kind: Schema.optionalKey(CardKind),
  level: Schema.optionalKey(Level),
});
export type Peer = typeof Peer.Type;

/** A hostname of an exposure: lowercase labels, as Cloudflare DNS takes them. */
export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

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

const DnsRecord = Schema.Union([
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
    /** K-1105: a dev server gets the Host header `localhost`. */
    httpHostHeader: Schema.optionalKey(Schema.Literal("localhost")),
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
  /** K-1818: the size of the bucket that the last daily run measured. */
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
const UpdateCommand = Schema.Struct({ kind: Schema.Literal("update"), version: Text });
/** A Compose app deploy from a source bundle in R2, run asynchronously so long builds never hit proxy timeouts. */
const ComposeDeployCommand = Schema.Struct({
  kind: Schema.Literal("compose-deploy"),
  cardId: CardId,
  bundleId: Text,
  file: Text,
  hostnames: Schema.Array(Text).check(Schema.isMinLength(1)),
  port: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  environment: Text,
  recipeKey: Text,
  env: Schema.Record(Schema.String, Schema.String),
  dump: Schema.NullOr(
    Schema.Struct({ service: Text, command: Schema.Array(Text).check(Schema.isMinLength(1)) }),
  ),
});
export type ComposeDeployCommand = typeof ComposeDeployCommand.Type;
export const JobCommand = Schema.Union([UpdateCommand, BackupCommand, RestoreCommand, ComposeDeployCommand]);
export type JobCommand = typeof JobCommand.Type;

const Unknown = Schema.Unknown;

/** Messages from the Worker to the daemon. */
export const WorkerMessage = Schema.Union([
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
  }),
  /**
   * K-706: every card of this place, from `placeGrantTable`, on connect and on each change. `places` maps the Access
   * service token of each machine that a `place` row names to that place, so `check` knows a machine visitor.
   */
  Schema.Struct({
    type: Schema.Literal("grants"),
    tables: Schema.Array(CardGrants),
    places: Schema.optionalKey(Schema.Array(PlaceClient)),
    hash: Hash,
  }),
  Schema.Struct({
    type: Schema.Literal("access"),
    teamDomain: Text,
    cards: Schema.Array(CardAccess),
    hash: Hash,
  }),
  Schema.Struct({ type: Schema.Literal("reach"), peers: Schema.Array(Peer), hash: Hash }),
  /** Capability 2, `call`: the daemon answers with `result` and the same id. */
  Schema.Struct({
    type: Schema.Literal("op"),
    id: Text,
    op: OpName,
    cardId: Schema.NullOr(CardId),
    caller: Caller,
    input: Unknown,
  }),
  /** Capability 2, `stream`: the daemon sends binary frames with this stream id, then `stream-end`. */
  Schema.Struct({
    type: Schema.Literal("stream-open"),
    stream: StreamId,
    op: OpName,
    cardId: Schema.NullOr(CardId),
    caller: Caller,
    input: Unknown,
  }),
  /** The viewer left: the daemon stops the stream and sends no `stream-end`. */
  Schema.Struct({ type: Schema.Literal("stream-close"), stream: StreamId }),
  Schema.Struct({ type: Schema.Literal("job"), id: Schema.Int, command: JobCommand }),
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
   * Capability 3, protocol 3.1: the answer to each `exposures` report that names a plugin. `accepted` holds the tunnel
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

export const PluginReport = Schema.Struct({
  plugin: PluginName,
  version: Text,
  external: Schema.Boolean,
  ops: Schema.Array(OpSpec),
});
export type PluginReport = typeof PluginReport.Type;

/** Messages from the daemon to the Worker. */
export const DaemonV3Message = Schema.Union([
  Schema.Struct({ type: Schema.Literal("answer"), signature: Text, protocol: Text }),
  Schema.Struct({
    type: Schema.Literal("status"),
    version: Text,
    os: Text,
    plugins: Schema.Array(PluginReport),
  }),
  Schema.Struct({
    type: Schema.Literal("exposures"),
    /**
     * The plugin that owns these exposures. Present on every report from this daemon
     * so the Worker replaces only that plugin's bucket; omitted only by older daemons sending a flat list.
     */
    plugin: Schema.optionalKey(PluginName),
    exposures: Schema.Array(Exposure),
  }),
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(true), data: Unknown }),
  Schema.Struct({ type: Schema.Literal("result"), id: Text, ok: Schema.Literal(false), error: Text }),
  Schema.Struct({ type: Schema.Literal("stream-end"), stream: StreamId, error: Schema.NullOr(Text) }),
  Schema.Struct({
    type: Schema.Literal("jobProgress"),
    id: Schema.Int,
    chunk: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("jobResult"),
    id: Schema.Int,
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
  /** K-1610: a Path A call with an audit name, and the status of its answer. Never its body. */
  Schema.Struct({ type: Schema.Literal("link-audit"), cardId: CardId, name: Text, status: Schema.Int }),
]);
export type DaemonV3Message = typeof DaemonV3Message.Type;

/**
 * Cutover (section 7, step 4): the messages that the new Worker keeps for a daemon of protocol 2, so it can update
 * itself. They are the v2 types, so this subset changes when the v2 protocol changes: `challenge`, `accepted`,
 * the `update` job from the Worker, and `answer`, `status` and `jobResult` from the daemon.
 */
export type LegacyWorkerMessage =
  | Extract<ServerToDaemon, { type: "challenge" | "accepted" }>
  | (Extract<ServerToDaemon, { type: "job" }> & { readonly command: { readonly kind: "update" } });
export type LegacyDaemonMessage = Extract<DaemonMessage, { type: "answer" | "status" | "jobResult" }>;

// The v3 handshake and update job keep the legacy shapes, so one Worker path serves both protocols.
const _challengeIsLegacy: LegacyWorkerMessage = {} as Extract<
  WorkerMessage,
  { type: "challenge" | "accepted" }
>;
void _challengeIsLegacy;

export const decodeWorkerMessage = Schema.decodeUnknownSync(WorkerMessage);
export const decodeDaemonMessage = Schema.decodeUnknownSync(DaemonV3Message);

/** Binary frames of `/connect`: a 4-byte big-endian stream id, then the bytes. */
export function encodeFrame(stream: number, bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + bytes.byteLength);
  new DataView(frame.buffer).setUint32(0, stream);
  frame.set(bytes, 4);
  return frame;
}

export function decodeFrame(frame: Uint8Array): { stream: number; bytes: Uint8Array } {
  if (frame.byteLength < 4) throw new Error(`a stream frame of ${frame.byteLength} bytes has no stream id`);
  const stream = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0);
  return { stream, bytes: frame.subarray(4) };
}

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
    plugin: PluginName,
    version: Text,
    ops: Schema.Array(OpSpec),
  }),
  /** Capability 4: may the visitor with these identity headers reach the card at this level? */
  Schema.Struct({
    type: Schema.Literal("check"),
    id: Text,
    cardId: CardId,
    level: Level,
    headers: Schema.Record(Schema.String, Schema.String),
  }),
  /** Path A: where the link proxy reaches a peer card. The plugin holds no credential. */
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
    ttlMs: Schema.optionalKey(TtlMs),
  }),
  /**
   * `POST /op/<op>` with the machine's Access service token. With `subject`, the call carries an attestation of that
   * subject. Without it, only `card.create`, `card.set_data` and `card.delete` of the plugin's own card kinds pass.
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
  Schema.Struct({ type: Schema.Literal("stream-data"), stream: StreamId, data: Base64 }),
  Schema.Struct({ type: Schema.Literal("stream-end"), stream: StreamId, error: Schema.NullOr(Text) }),
  /** `kitshn status`: a read-only question that needs no `register`. The daemon answers with `LocalStatus`. */
  Schema.Struct({ type: Schema.Literal("status"), id: Text }),
  /**
   * The head of one `POST` to kitshn (`/op/<op>` or `/mcp`) from the CLI of a user that cannot read machine.json, as the
   * subject of `attest`. Needs no `register`, and takes one request per connection: the body follows in `forward-data`,
   * and `forward-end` sends it. The daemon answers with `forward-head`, `forward-data` and `forward-end`. With no
   * `attest`, the daemon forwards only the read ops of `kitshn logs` (logs-bridge.ts).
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
  readonly protocol: typeof V3_PROTOCOL;
  /** Whether kitshn accepted the current `/connect` connection. */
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
    readonly verifier: (typeof DAEMON_VERIFIERS)[number];
    readonly externalId: string;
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
  /** Path A: the new list of peer cards, each time the Worker pushes `reach`. */
  | { readonly type: "reach-changed"; readonly peers: readonly Peer[] }
  /**
   * A new `machineName` or `zone` of `Registered`, when an `accepted` of the Worker changes one. A plugin that
   * registers before the first `accepted` gets its zone this way.
   */
  | { readonly type: "machine-changed"; readonly machineName: string; readonly zone: string | null }
  /**
   * What kitshn did with the last `expose` list of this plugin: the hostnames that it keeps, and each one that it
   * dropped with the reason (such as a hostname that another card holds). It comes after `register` when the daemon
   * knows an outcome, and each time the outcome changes. A Worker older than protocol 3.1 sends none.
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
  | {
      readonly type: "stream-open";
      readonly stream: number;
      readonly op: string;
      readonly cardId: string | null;
      readonly caller: Caller;
      readonly input: unknown;
    }
  | { readonly type: "stream-close"; readonly stream: number }
  /** Capability 4: these cards have new grants; the plugin checks open sessions again. */
  | { readonly type: "grants-changed"; readonly cardIds: readonly string[] }
  /** The answer of kitshn to a `forward`: its HTTP status and content type. Its body follows in `forward-data`. */
  | { readonly type: "forward-head"; readonly status: number; readonly contentType: string | null }
  | { readonly type: "forward-data"; readonly data: string }
  /** The end of a `forward`. An `error` with no `forward-head` before it: the daemon refused or could not send it. */
  | { readonly type: "forward-end"; readonly error: string | null }
  | {
      readonly type: "state";
      readonly blob: unknown;
      readonly rev: string | null;
      readonly scope: StateScope;
    };

export const decodePluginMessage = Schema.decodeUnknownSync(PluginMessage);
