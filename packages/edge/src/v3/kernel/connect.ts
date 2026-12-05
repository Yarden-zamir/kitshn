// `/connect`: the Worker side of the one WebSocket of each daemon (docs/v3/architecture.md sections 1.2, 3 and 7).
// 1. The Durable Object sends `challenge`; the daemon signs `connectText` with its machine key (K-1704).
// 2. A daemon of protocol 3 gets `accepted`, then `grants`, `access` and `reach` on accept and after each graph or
//    reconciler change (K-706), its stored plugin `state`, and the machine plugin ops that passed the one rule. A daemon of another protocol gets the legacy subset only: `accepted`
//    and one `update` job to the release of this Worker, so no machine is stranded at the cutover (K-627, K-724).
// 3. A daemon of protocol 3 on another release than this Worker gets one `update` job per release too (K-627).
// The schemas are the daemon's own, so both sides of the wire decode the same shapes.
import {
  PLACE_KIND,
  cardTarget,
  daemonGrants,
  getLeaf,
  higherLevel,
  isOpName,
  placeGrantTable,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import {
  HOSTNAME,
  V3_PROTOCOL,
  isRelease,
  speaksExposureResult,
  decodeDaemonMessage,
  decodeFrame,
  type CardAccess,
  type DaemonV3Message,
  type Exposure as ReportedExposure,
  type JobCommand,
  type LegacyWorkerMessage,
  type OpSpec,
  type Peer,
  type PlaceClient,
  type PluginReport,
  type StateScope,
  type WorkerMessage,
} from "../../../../daemon/src/v3/protocol.ts";
import { logAnswerOf, type LogAnswer, type LogSearch } from "../../core/logs.ts";
import { pluginOwnsKind } from "../../core/attest.ts";
import { connectText, newChallenge, verifyForHosts, type ServerToDaemon } from "../../core/machine.ts";
import { JOB_KINDS } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { ACCESS_KIND } from "../migrate/import.ts";
import { appKey } from "../reconcile/plan.ts";
import { CardIdSchema, PluginError, callOp, streamOp, type Plugin } from "../plugins/contract.ts";
import { legacyAsk } from "./agent-compat.ts";
import { appendJobOutput, deleteBundleRecord, readJobOutputState } from "./deploy.ts";
import { argsHash } from "./asks.ts";
import { pauseModeOf } from "./op.ts";
import type { Broadcast } from "./events.ts";
import { cardTitle, findLeaf } from "./graph.ts";
import {
  DAEMON_EXPOSURES_KIND,
  claimedHostnames,
  daemonTunnels,
  decodeTunnels,
  exposureScopeKey,
  type DaemonTunnel,
} from "./hosts.ts";
import { MACHINE_PLUGIN_KINDS, isReservedPluginName } from "../../core/kinds.ts";

export { DAEMON_EXPOSURES_KIND, daemonTunnels, type DaemonTunnel };

/** Every daemon socket has this tag. A colon cannot be part of a Member id, so no tab tag equals it. */
export const DAEMON_TAG = "kitshn:connect";
export const placeTag = (placeId: string) => `kitshn:place:${placeId}`;

/** Closed by the Worker: the daemon sent what the protocol does not allow. The daemon uses the same code. */
export const PROTOCOL_ERROR = 4400;
/** A newer connection of the same machine replaced this one. */
export const REPLACED = 4001;
/** K-1706: the key of the machine changed, so its daemon connects again (the v2 code of Reset key). */
export const KEY_CHANGED = 4005;

/**
 * A machine op that gets no `result` in this time fails. Known limit: one fixed bound for every op; a long
 * `compose.deploy` that pulls big images can need more. Revisit when the daemon reports progress for an op.
 */
export const MACHINE_CALL_TIMEOUT_MS = 10 * 60 * 1000;

/** K-1804: a legacy daemon answers a Compose log search in this time, as in v2. */
export const LEGACY_LOGS_TIMEOUT_MS = 20_000;

export interface ConnectConfig {
  /** K-1209: the hosts that a daemon may sign: the admin host, then the old one during a host move. */
  readonly hosts: readonly string[];
  /** K-627: the release that a daemon on another release updates to. */
  readonly release: string;
  /** K-627: false keeps every daemon on its release: none gets an `update` job. Missing counts as true. */
  readonly upgradeLegacy?: boolean;
  /** The Access team of the `access` push (K-1723). Missing or empty: daemons get no `access` push. */
  readonly teamDomain?: string;
  /** The DNS zone of tunnel exposures that daemons report. Missing or empty: the Worker takes none (fails closed). */
  readonly zone?: string;
  /** K-1111, K-817: further DNS zones from `KITSHN_ZONES` whose apex and subdomains cards may expose. */
  readonly extraZones?: readonly string[];
  /** Hostnames that the Worker serves itself besides `hosts`, so no daemon exposure can claim them. */
  readonly reservedHosts?: readonly string[];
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
}

/**
 * Why a card may not hold `hostname` on a tunnel, or null when it may: a DNS name inside the primary zone
 * (`*.<zone>`) or a further zone of `KITSHN_ZONES` (`<extra>` or `*.<extra>`, K-817) that is no host of kitshn.
 * `zone` null takes no hostname. `reserved` holds lowercase hosts.
 */
export function tunnelHostProblem(
  hostname: string,
  zone: string | null,
  reserved: ReadonlySet<string>,
  extraZones: readonly string[] = [],
): string | null {
  const host = hostname.toLowerCase();
  const inZone = zone?.toLowerCase() ?? null;
  if (inZone === null) return "this kitshn names no zone, so it takes no tunnel exposure";
  if (!HOSTNAME.test(host)) return `${host} is no DNS name`;
  const inPrimary = host.endsWith(`.${inZone}`);
  const inExtra = extraZones.some((extra) => {
    const z = extra.toLowerCase();
    return host === z || host.endsWith(`.${z}`);
  });
  if (!inPrimary && !inExtra) return `${host} is not inside ${inZone}`;
  if (reserved.has(host)) return `${host} is a host of kitshn itself`;
  return null;
}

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
): { readonly accepted: DaemonTunnel[]; readonly dropped: DroppedExposure[] } {
  const claimed = new Map([...rules.claimed].map(([host, cardId]) => [host.toLowerCase(), cardId]));
  const reserved = new Set([...rules.reserved].map((host) => host.toLowerCase()));
  const taken = new Set<string>();
  const accepted: DaemonTunnel[] = [];
  const dropped: DroppedExposure[] = [];
  for (const exposure of reported) {
    if (exposure.kind !== "tunnel") continue;
    const { cardId, service, httpHostHeader } = exposure;
    const hostname = exposure.hostname.toLowerCase();
    const owner = claimed.get(hostname);
    const problem =
      graph.cards.get(cardId)?.placeId !== placeId
        ? `the card ${cardId} does not run on ${placeId}`
        : (tunnelHostProblem(hostname, rules.zone, reserved, rules.extraZones) ??
          (owner !== undefined && owner !== cardId
            ? `${hostname} belongs to the card ${owner}`
            : taken.has(hostname)
              ? `${hostname} is in the report twice`
              : null));
    if (problem !== null) {
      dropped.push({ cardId, hostname, reason: problem });
      continue;
    }
    taken.add(hostname);
    accepted.push({ cardId, hostname, service, ...(httpHostHeader === undefined ? {} : { httpHostHeader }) });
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
    clientId: Schema.String,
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
    if (card.kind !== PLACE_KIND) continue;
    const place = decodePlaceMachine(card.body);
    if (Option.isSome(place)) machines.set(card.id, place.value.machine);
  }
  return machines;
}

interface MachineKey {
  readonly publicKey: string;
  readonly fingerprint: string;
}

/**
 * K-1714: the place leaf of the machine that holds this Access service token, or null. A machine with no key (a reset
 * key that waits for `kitshn rekey`, K-1708) acts as no one, so a revoked key also stops its service token.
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
  readonly protocol: "v3" | "legacy" | "offline";
  readonly version: string | null;
  readonly plugins: readonly PluginReport[];
}

export const OFFLINE: MachineReport = { protocol: "offline", version: null, plugins: [] };

/** What a daemon socket keeps across hibernation. */
interface Attachment {
  readonly placeId: CardId;
  readonly challenge: string;
  /**
   * `keyless`: the machine has no key, so the socket reports status only (K-1708). `v3` and `legacy`: the answer
   * passed, and its protocol chose the path.
   */
  readonly phase: "challenged" | "keyless" | "v3" | "legacy";
  /** The protocol of the `answer`. Missing on a socket that hibernated before it was kept; it reads as 3.0. */
  readonly protocol?: string;
  readonly version: string | null;
  readonly os?: string | null;
  readonly plugins: readonly PluginReport[];
  readonly grantsHash: string | null;
  /** The hashes of the last `access` and `reach` pushes. Missing on a socket that hibernated before they came. */
  readonly accessHash?: string | null;
  readonly reachHash?: string | null;
  /**
   * K-627: the release of the last `update` job on this socket. `true` is the shape of a socket that hibernated before
   * the release was kept; it is not equal to any release, so the next Worker release sends its `update` job again.
   */
  readonly updateSent: boolean | string;
}

/**
 * K-627: the `meta` key of the last `update` job sent to a place's v3 daemon (`{ release, id }`). Written on send so
 * a lost `jobResult` after a roll-back (K-629) stops instead of looping, and matched by place so a result arriving
 * after a reconnect still clears the row on failure.
 * Known limit: a lost `jobResult` after a real install failure waits for the next release, and the row stays when its
 * place goes. Revisit if a manual daemon-update op or per-place meta cleanup is added.
 */
const installedKey = (placeId: CardId) => `daemon-update:${placeId}`;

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

const attachmentOf = (socket: WebSocket) => socket.deserializeAttachment() as Attachment | null;

const AnswerMessage = Schema.Struct({
  type: Schema.Literal("answer"),
  signature: Schema.String,
  /** A daemon before K-724 names no protocol; it reads as protocol 2. */
  protocol: Schema.optionalKey(Schema.String),
});
/**
 * The only legacy messages that the Worker reads (K-724): the version in `status`, the `jobResult` of the update, an
 * `ask` of a local agent, and the answer to a Compose log search (K-1804), which the cutover bridge serves
 * (agent-compat.ts).
 */
const LegacyMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status"), status: Schema.Struct({ version: Schema.String }) }),
  Schema.Struct({
    type: Schema.Literal("ask"),
    requestId: Schema.String,
    ask: Schema.Struct({ action: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("jobResult"),
    id: Schema.Number,
    result: Schema.Struct({ ok: Schema.Boolean, output: Schema.String }),
  }),
  // `logAnswerOf` reads the answer, as v2 did.
  Schema.Struct({ type: Schema.Literal("logs"), id: Schema.String, answer: Schema.Unknown }),
]);
const decodeAnswer = Schema.decodeUnknownOption(AnswerMessage);
const decodeLegacy = Schema.decodeUnknownOption(LegacyMessage);

const majorOf = (protocol: string) => protocol.split(".")[0];
const V3_MAJOR = majorOf(V3_PROTOCOL);

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const send = (
  socket: WebSocket,
  message:
    WorkerMessage | LegacyWorkerMessage | Extract<ServerToDaemon, { type: "askAnswer" } | { type: "logs" }>,
) => socket.send(JSON.stringify(message));

/** The input part that picks the target card of a machine op; the daemon decodes the rest itself. */
const MachineTarget = Schema.Struct({ cardId: CardIdSchema });
const decodeTarget = Schema.decodeUnknownOption(MachineTarget);

/**
 * The job kind of a machine op. The daemon reports no job kind, so the rule is the name: an op named like a job kind
 * (`exec.run`), or whose short name is one (`compose.deploy` → `deploy`). Every other op of the `exec` plugin (such as
 * `exec.call`) records an `exec.run` job too, so each command on a machine leaves a row. Known limit:
 * `<plugin>.remove` records no `teardown` job; revisit when `OpSpec` names its job kind.
 */
const jobOf = (name: string, short: string) =>
  JOB_KINDS.find((kind) => kind === name) ??
  JOB_KINDS.find((kind) => kind === short) ??
  JOB_KINDS.find((kind) => name.startsWith("exec.") && kind === "exec.run");

interface PendingCall {
  readonly placeId: CardId;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The daemon sockets of one Durable Object. Socket state lives in attachments, so it survives hibernation. Waiting
 * calls and open streams live in memory: a request that waits on them keeps the object awake.
 */
export class ConnectBridge {
  private readonly calls = new Map<string, PendingCall>();
  private readonly streams = new Map<
    number,
    { placeId: CardId; controller: ReadableStreamDefaultController<Uint8Array> }
  >();
  private nextStream = 1;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly config: ConnectConfig,
    /** Pushes `job.updated` when a daemon reports the end of a job. */
    private readonly publish: (events: readonly Broadcast[]) => void,
    /** The stored daemon exposures changed: the reconciler runs, then daemons get their new `access` push. */
    private readonly exposuresChanged: () => void = () => {},
    /** Called when a job referencing an R2 deploy bundle finishes so the temporary archive is deleted. */
    private readonly bundleDone: (bundleId: string) => void = () => {},
    /** The last socket of a place that was online closed, so its machine is offline now. */
    private readonly wentOffline: (placeId: CardId) => void = () => {},
  ) {}

  /** The hosts of kitshn itself, in lowercase: no daemon exposure and no Path A address may name one. */
  private reservedHosts(): ReadonlySet<string> {
    return new Set(
      [...this.config.hosts, ...(this.config.reservedHosts ?? [])].map((host) => host.toLowerCase()),
    );
  }

  /** Whether a daemon of the place is connected now (past the challenge), and the version that it reported. */
  status(placeId: CardId): {
    readonly online: boolean;
    readonly version: string | null;
    readonly os: string | null;
  } {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment !== null && attachment.phase !== "challenged")
        return { online: true, version: attachment.version, os: attachment.os ?? null };
    }
    return { online: false, version: null, os: null };
  }

  /**
   * How the daemon of a place is connected now, its version and the plugins that it reported. A daemon with no key
   * reports status only (K-1708), as a legacy one does.
   */
  report(placeId: CardId): MachineReport {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment === null || attachment.phase === "challenged") continue;
      return attachment.phase === "v3"
        ? { protocol: "v3", version: attachment.version, plugins: attachment.plugins }
        : { protocol: "legacy", version: attachment.version, plugins: [] };
    }
    return OFFLINE;
  }

  /** K-1708: closes every socket of the place, so its daemon connects again and gets a challenge for its new key. */
  reconnect(placeId: CardId): void {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId)))
      socket.close(KEY_CHANGED, "The key of this machine changed; connect again.");
  }

  /** Upgrades a daemon request. `clientId` is the Access service token that the Worker verified. */
  open(request: Request, graph: Graph, clientId: string): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return Response.json(
        { ok: false, error: { code: "invalid", message: "Expected a WebSocket." } },
        { status: 426 },
      );
    const place = placeOfClient(graph, clientId);
    if (place === null)
      return Response.json(
        { ok: false, error: { code: "refused", message: "This service token belongs to no place." } },
        { status: 403 },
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
      grantsHash: null,
      updateSent: false,
    };
    server.serializeAttachment(attachment);
    send(server, { type: "challenge", challenge, fingerprint: place.key?.fingerprint ?? null });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Handles one message of a daemon socket. Never throws: a message that breaks the protocol closes the socket. */
  async message(socket: WebSocket, data: string | ArrayBuffer, graph: () => Graph): Promise<void> {
    const attachment = attachmentOf(socket);
    if (attachment === null) return;
    if (typeof data !== "string") {
      if (attachment.phase !== "v3") return refuse(socket, "A binary frame came before a v3 accept.");
      return this.frame(socket, new Uint8Array(data));
    }
    const json = parse(data);
    switch (attachment.phase) {
      case "challenged": {
        const answer = decodeAnswer(json);
        // K-1704: until the check passes, kitshn reads nothing else from the socket.
        if (Option.isNone(answer)) return refuse(socket, "The daemon sent a message before its answer.");
        return this.answer(socket, attachment, answer.value, graph);
      }
      case "keyless":
      case "legacy":
        return this.legacy(socket, attachment, json, graph);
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
    const valid = await verifyForHosts(
      before.publicKey,
      this.config.hosts,
      (host) => connectText(host, attachment.placeId, attachment.challenge),
      answer.signature,
    );
    // The socket can close, and the key can change, during the check.
    if (socket.readyState !== WebSocket.OPEN) return;
    const now = placeKey(graph(), attachment.placeId);
    if (now === null || now.publicKey !== before.publicKey)
      return refuse(socket, "The key of this machine changed during the check.");
    if (!valid) return refuse(socket, `The answer does not carry a signature of ${before.fingerprint}.`);
    for (const old of this.ctx.getWebSockets(placeTag(attachment.placeId)))
      if (old !== socket) old.close(REPLACED, "A newer connection of this machine replaced it.");
    const protocol = answer.protocol ?? "2.0.0";
    const accepted: Attachment = {
      ...attachment,
      phase: majorOf(protocol) === V3_MAJOR ? "v3" : "legacy",
      protocol,
    };
    socket.serializeAttachment(accepted);
    const handshake = { type: "accepted", fingerprint: before.fingerprint, protocol: V3_PROTOCOL } as const;
    if (accepted.phase !== "v3") return send(socket, handshake);
    const current = graph();
    const place = current.cards.get(attachment.placeId);
    const zone = this.config.zone ?? "";
    send(socket, {
      ...handshake,
      ...(place === undefined ? {} : { machineName: cardTitle(place) }),
      ...(zone === "" ? {} : { zone }),
    });
    await this.pushTo(socket, current, Date.now());
    for (const state of this.statesOf(attachment.placeId)) send(socket, { type: "state", ...state });
  }

  /** K-724: a daemon of another protocol, or one with no key, only reports its version and takes its update. */
  private legacy(socket: WebSocket, attachment: Attachment, json: unknown, graph: () => Graph) {
    const message = decodeLegacy(json);
    if (Option.isNone(message)) return;
    if (message.value.type === "ask") {
      // K-1708: a machine with no key cannot ask; its daemon sends no ask either.
      if (attachment.phase !== "legacy") return;
      const current = graph();
      const outcome = legacyAsk(
        this.ctx.storage.sql,
        current,
        findLeaf(current, "place", attachment.placeId),
        message.value.ask.action,
        Date.now(),
        (placeId) => this.status(placeId),
      );
      send(socket, { type: "askAnswer", requestId: message.value.requestId, ...outcome });
      return;
    }
    if (message.value.type === "logs") {
      const pending = this.calls.get(message.value.id);
      if (pending === undefined || pending.placeId !== attachment.placeId) return;
      this.calls.delete(message.value.id);
      clearTimeout(pending.timer);
      pending.resolve(logAnswerOf(message.value.answer));
      return;
    }
    if (message.value.type === "jobResult") {
      const { ok, output } = message.value.result;
      console.log(
        `v3 legacy update of ${attachment.placeId}: ${ok ? "ok" : "failed"} ${output.slice(0, 200)}`,
      );
      return;
    }
    const version = message.value.status.version;
    // K-1708: a machine with no key reports status only and gets no job. One `update` job per release and socket.
    const update =
      this.config.upgradeLegacy !== false &&
      attachment.phase === "legacy" &&
      attachment.updateSent !== this.config.release &&
      version !== this.config.release;
    socket.serializeAttachment({
      ...attachment,
      version,
      updateSent: update ? this.config.release : attachment.updateSent,
    });
    if (update)
      send(socket, {
        type: "job",
        id: Date.now(),
        command: { kind: "update", version: this.config.release },
      });
  }

  private v3(socket: WebSocket, attachment: Attachment, message: DaemonV3Message, graph: () => Graph) {
    switch (message.type) {
      case "answer":
        return refuse(socket, "A second answer.");
      case "status":
        socket.serializeAttachment({
          ...attachment,
          version: message.version,
          os: message.os,
          plugins: message.plugins,
        });
        return this.updateV3(socket);
      case "result": {
        const pending = this.calls.get(message.id);
        if (pending === undefined || pending.placeId !== attachment.placeId) return;
        this.calls.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.data);
        else pending.reject(new PluginError("internal", `${attachment.placeId}: ${message.error}`));
        return;
      }
      case "stream-end": {
        const stream = this.streams.get(message.stream);
        if (stream === undefined || stream.placeId !== attachment.placeId) return;
        this.streams.delete(message.stream);
        if (message.error === null) stream.controller.close();
        else stream.controller.error(new PluginError("internal", `${attachment.placeId}: ${message.error}`));
        return;
      }
      case "state-set":
        return this.setState(socket, attachment.placeId, message);
      case "jobProgress":
        return this.jobProgress(attachment, message);
      case "jobResult": {
        const attempt = readUpdateAttempt(this.ctx.storage.sql, attachment.placeId);
        return attempt !== null && message.id === attempt.id
          ? this.updateResult(attachment.placeId, attempt.release, message.result)
          : this.jobResult(attachment, message);
      }
      case "exposures":
        return this.exposures(socket, attachment, message.exposures, graph(), message.plugin);
      case "card-status":
      case "link-audit":
        // Known limit: machine state has no table yet (K-1108). Revisit with WP3 machine state.
        return;
    }
  }

  /**
   * Capability 3: keeps the tunnel exposures that the Worker takes from one plugin's bucket (or from a legacy flat
   * report when `plugin` is omitted), and runs the reconciler when stored exposures changed. When a per-plugin bucket
   * writes, any matching or dead entries in a pre-bucket flat row for `placeId` are pruned cleanly. A daemon of
   * protocol 3.1 gets `exposure-result` for each bucket, also for a list that changed nothing, so its plugin learns of
   * each dropped hostname and of one that is free again. Known limit: the Worker checks a list only when it gets it.
   */
  private exposures(
    socket: WebSocket,
    attachment: Attachment,
    reported: readonly ReportedExposure[],
    graph: Graph,
    plugin?: string,
  ) {
    const { placeId } = attachment;
    const sql = this.ctx.storage.sql;
    const { accepted, dropped } = acceptExposures(graph, placeId, reported, {
      zone: this.config.zone || null,
      extraZones: this.config.extraZones ?? [],
      reserved: this.reservedHosts(),
      claimed: claimedHostnames(sql, graph, placeId, plugin),
    });
    for (const { reason } of dropped) console.warn(`v3 dropped a tunnel exposure of ${placeId}: ${reason}`);
    const key = exposureScopeKey(placeId, plugin);
    const stored = store.getPluginKv(sql, DAEMON_EXPOSURES_KIND, key);
    const next = JSON.stringify(accepted);
    let changed = (stored === null ? "[]" : new TextDecoder().decode(stored)) !== next;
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
    if (plugin !== undefined) {
      const legacy = store.getPluginKv(sql, DAEMON_EXPOSURES_KIND, placeId);
      if (legacy !== null) {
        const coveredCards = new Set(accepted.map((each) => each.cardId));
        const coveredHosts = new Set(accepted.map((each) => each.hostname));
        const oldList = decodeTunnels(JSON.parse(new TextDecoder().decode(legacy)));
        const kept = oldList.filter((each) => {
          const card = graph.cards.get(each.cardId);
          if (card?.placeId !== placeId) return false;
          if (coveredCards.has(each.cardId) || coveredHosts.has(each.hostname.toLowerCase())) return false;
          // An immediate `expose([])` from a named plugin clears pre-migration flat-row entries of its own card kinds.
          if (plugin !== "legacy" && pluginOwnsKind(plugin, card.kind)) return false;
          return true;
        });
        if (kept.length !== oldList.length) {
          changed = true;
          if (kept.length === 0) store.deletePluginKv(sql, DAEMON_EXPOSURES_KIND, placeId);
          else
            store.putPluginKv(
              sql,
              DAEMON_EXPOSURES_KIND,
              placeId,
              new TextEncoder().encode(JSON.stringify(kept)).buffer as ArrayBuffer,
            );
        }
      }
    }
    if (plugin !== undefined && speaksExposureResult(attachment.protocol ?? "3.0.0"))
      send(socket, {
        type: "exposure-result",
        plugin,
        accepted: accepted.map(({ cardId, hostname }) => ({ cardId, hostname })),
        dropped,
      });
    if (!changed) return;
    this.exposuresChanged();
  }

  private jobProgress(attachment: Attachment, message: Extract<DaemonV3Message, { type: "jobProgress" }>) {
    const sql = this.ctx.storage.sql;
    const job = store.getJob(sql, String(message.id));
    if (job === null || job.placeId !== attachment.placeId || job.state !== "running") return;
    appendJobOutput(sql, job.id, message.chunk);
  }

  /**
   * K-627: sends the `update` job to each v3 daemon on another release. A hibernated socket can outlive a Worker
   * deploy with no new `status`, so the Durable Object calls this once per wake.
   */
  updateDaemons(): void {
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) this.updateV3(socket);
  }

  /**
   * K-627: one `update` job per release to a signed v3 daemon that reports another release. Pause does not stop it, as
   * for a legacy daemon: the update changes no map state. A daemon from source (`dev`) cannot swap its binary, and a
   * Worker with no release (`local`, a test) names nothing to download, so neither starts a job.
   */
  private updateV3(socket: WebSocket): void {
    const attachment = attachmentOf(socket);
    if (attachment?.phase !== "v3" || socket.readyState !== WebSocket.OPEN) return;
    const { release } = this.config;
    const { version, placeId } = attachment;
    if (this.config.upgradeLegacy === false || !isRelease(release)) return;
    if (version === null || version === "dev" || version === release) return;
    if (attachment.updateSent === release) return;
    const sql = this.ctx.storage.sql;
    // Already sent for this release (in progress, or installed and rolled back): wait for an explicit failure or the
    // next release rather than looping on reconnect.
    if (readUpdateAttempt(sql, placeId)?.release === release) return;
    const id = Date.now();
    store.putMeta(sql, installedKey(placeId), JSON.stringify({ release, id }));
    socket.serializeAttachment({ ...attachment, updateSent: release });
    send(socket, { type: "job", id, command: { kind: "update", version: release } });
  }

  /** The end of the `update` job of `updateV3`. On failure, clears the guard so the next status or reconnect retries. */
  private updateResult(
    placeId: CardId,
    release: string,
    result: { readonly ok: boolean; readonly output: string },
  ) {
    console.log(
      `v3 daemon update of ${placeId} to ${release}: ${result.ok ? "installed" : "failed"} ${result.output.slice(0, 200)}`,
    );
    if (!result.ok) store.deleteMeta(this.ctx.storage.sql, installedKey(placeId));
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
    const bundleId =
      isObject(job.progress) && typeof job.progress["bundleId"] === "string"
        ? job.progress["bundleId"]
        : null;
    const progress =
      backup === undefined ? job.progress : { ...(isObject(job.progress) ? job.progress : {}), ...backup };
    const next: store.Job = {
      ...job,
      state: ok ? "succeeded" : "failed",
      summary: output.slice(-JOB_SUMMARY_MAX_CHARS),
      progress,
    };
    store.putJob(sql, next);
    if (!ok && output !== "" && readJobOutputState(sql, job.id).offset === 0) {
      appendJobOutput(sql, job.id, output.slice(-JOB_SUMMARY_MAX_CHARS));
    }
    if (bundleId !== null) {
      deleteBundleRecord(sql, bundleId);
      this.bundleDone(bundleId);
    }
    const { id: jobId, state, cardId, kind } = next;
    this.publish([{ event: { type: "job.updated", jobId, state, cardId, kind, progress: null }, to: "all" }]);
  }

  /** Sends a job of the `jobs` table to the v3 daemon of a place. False when that machine is not connected. */
  sendJob(placeId: CardId, id: number, command: JobCommand): boolean {
    const connected = this.socketOf(placeId);
    if (connected === null) return false;
    send(connected.socket, { type: "job", id, command });
    return true;
  }

  private frame(socket: WebSocket, frame: Uint8Array) {
    const attachment = attachmentOf(socket);
    let decoded;
    try {
      decoded = decodeFrame(frame);
    } catch (error) {
      return refuse(socket, String(error));
    }
    const stream = this.streams.get(decoded.stream);
    // A frame of a stream that the viewer closed meanwhile goes nowhere.
    if (stream === undefined || stream.placeId !== attachment?.placeId) return;
    stream.controller.enqueue(decoded.bytes.slice());
  }

  /** The socket closed: every call and stream of its place fails. */
  closed(socket: WebSocket) {
    const attachment = attachmentOf(socket);
    if (attachment === null) return;
    // A replaced socket closes after its successor is accepted; only sockets past the challenge keep the place online.
    const others = this.ctx.getWebSockets(placeTag(attachment.placeId)).filter((other) => {
      if (other === socket || other.readyState !== WebSocket.OPEN) return false;
      const otherAttachment = attachmentOf(other);
      return otherAttachment !== null && otherAttachment.phase !== "challenged";
    });
    if (others.length > 0) return;
    // A socket that never passed the challenge was never online, so its close starts no offline episode.
    if (attachment.phase !== "challenged") this.wentOffline(attachment.placeId);
    const gone = new Error(`The machine ${attachment.placeId} disconnected.`);
    for (const [id, pending] of this.calls)
      if (pending.placeId === attachment.placeId) {
        this.calls.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new PluginError("internal", gone.message));
      }
    for (const [id, stream] of this.streams)
      if (stream.placeId === attachment.placeId) {
        this.streams.delete(id);
        stream.controller.error(new PluginError("internal", gone.message));
      }
  }

  /** K-706: pushes the grant table, the Access settings and the reach list of each v3 daemon whose copy changed. */
  async pushGrants(graph: Graph, now: number): Promise<void> {
    for (const socket of this.ctx.getWebSockets(DAEMON_TAG)) await this.pushTo(socket, graph, now);
  }

  private async pushTo(socket: WebSocket, graph: Graph, now: number) {
    const attachment = attachmentOf(socket);
    if (attachment?.phase !== "v3" || socket.readyState !== WebSocket.OPEN) return;
    const { placeId } = attachment;
    // A place card that went away leaves an empty table, so the daemon closes every card of it.
    const tables = graph.cards.has(placeId) ? [...placeGrantTable(graph, placeId, now).values()] : [];
    const places = placeClients(graph, tables);
    await this.pushOnce(socket, "grantsHash", { tables, places }, (hash) => ({
      type: "grants",
      tables,
      places,
      hash,
    }));
    const teamDomain = this.config.teamDomain ?? "";
    if (teamDomain !== "") {
      const cards = cardAccess(this.ctx.storage.sql, graph, placeId);
      await this.pushOnce(socket, "accessHash", { teamDomain, cards }, (hash) => ({
        type: "access",
        teamDomain,
        cards,
        hash,
      }));
    }
    const sql = this.ctx.storage.sql;
    const tunnels = new Map(daemonTunnels(sql, graph).map((tunnel) => [tunnel.cardId, tunnel.hostname]));
    const peers = reachOf(graph, placeId, now, tunnels, {
      zone: this.config.zone?.toLowerCase() || null,
      extraZones: this.config.extraZones ?? [],
      reserved: this.reservedHosts(),
      claimed: claimedHostnames(sql, graph),
    });
    await this.pushOnce(socket, "reachHash", peers, (hash) => ({ type: "reach", peers, hash }));
  }

  /** Sends `message` unless the socket got the same content last time. */
  private async pushOnce(
    socket: WebSocket,
    field: "grantsHash" | "accessHash" | "reachHash",
    content: unknown,
    message: (hash: string) => WorkerMessage,
  ) {
    const hash = await argsHash(JSON.stringify(content));
    // Read again after the await: another push may have sent this content meanwhile.
    const current = attachmentOf(socket);
    if (current === null || current[field] === hash || socket.readyState !== WebSocket.OPEN) return;
    socket.serializeAttachment({ ...current, [field]: hash });
    send(socket, message(hash));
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
   * only, so no other machine sees it; a `shared` state goes to every v3 daemon (docs/v3/architecture.md section 1.4).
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
        ? [PLUGIN_SHARED_STATE_KIND, message.plugin, DAEMON_TAG]
        : [PLUGIN_STATE_KIND, `${placeId}/${message.plugin}`, placeTag(placeId)];
    const sql = this.ctx.storage.sql;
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
      if (attachmentOf(each)?.phase !== "v3" || each.readyState !== WebSocket.OPEN) continue;
      try {
        send(each, { type: "state", plugin: message.plugin, blob: message.blob ?? null, rev: next, scope });
      } catch (sendError) {
        // A socket that closed meanwhile gets every state again when its daemon connects.
        console.warn(`v3 plugin state of ${message.plugin} not sent to a daemon`, sendError);
      }
    }
  }

  /** The accepted socket of a place in `phase`, or null when its machine is not connected that way. */
  private socketOf(
    placeId: CardId,
    phase: "v3" | "legacy" = "v3",
  ): { socket: WebSocket; attachment: Attachment } | null {
    for (const socket of this.ctx.getWebSockets(placeTag(placeId))) {
      const attachment = attachmentOf(socket);
      if (attachment?.phase === phase && socket.readyState === WebSocket.OPEN) return { socket, attachment };
    }
    return null;
  }

  /**
   * K-1804: searches the logs of the Compose project `project` through the legacy daemon of a place, as v2 did.
   * Never rejects: an offline machine, a disconnect and a timeout are error answers. Known limit: a daemon without
   * the v2 `logs` capability ignores the request, so the search ends at the timeout.
   */
  legacyLogs(placeId: CardId, project: string, search: LogSearch): Promise<LogAnswer> {
    const connected = this.socketOf(placeId, "legacy");
    if (connected === null) {
      const error =
        this.socketOf(placeId) === null
          ? `The machine ${placeId} is offline, so kitshn cannot read the logs of its apps.`
          : `The machine ${placeId} runs a v3 daemon: call compose.logs through /op.`;
      return Promise.resolve({ state: "error", error });
    }
    const id = crypto.randomUUID();
    return new Promise<LogAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        resolve({
          state: "error",
          error: `The daemon of ${placeId} did not answer in ${LEGACY_LOGS_TIMEOUT_MS / 1000} seconds (K-1804).`,
        });
      }, LEGACY_LOGS_TIMEOUT_MS);
      this.calls.set(id, {
        placeId,
        resolve: (answer) => resolve(answer as LogAnswer),
        reject: (error) => resolve({ state: "error", error: error.message }),
        timer,
      });
      send(connected.socket, { type: "logs", id, project, search });
    });
  }

  /**
   * The machine op `name` as a one-op plugin, for the registry of one call, or null when no connected machine of the
   * target card reports it. The registry decodes the target and the one rule checks the level that the daemon
   * declared, before `run` sends the op. An op reaches only the card kinds of its own plugin: a built-in plugin its
   * `MACHINE_PLUGIN_KINDS` (so `exec.*` runs only on a place card, at the level of that place), an external plugin
   * the kinds that it owns (`pluginOwnsKind`). The same null for a missing card, a card of another kind and an
   * offline machine, so a refusal cannot tell whether a card exists.
   */
  machinePlugin(graph: Graph, name: string, rawInput: unknown): Plugin | null {
    if (isOpName(name)) return null;
    const dot = name.indexOf(".");
    const kind = name.slice(0, dot);
    const short = name.slice(dot + 1);
    const target = decodeTarget(rawInput);
    if (dot < 1 || Option.isNone(target)) return null;
    const card = graph.cards.get(target.value.cardId);
    if (card === undefined) return null;
    // `exec.run` targets the place card itself; every other machine op targets a card that runs on a place.
    const placeId = card.kind === PLACE_KIND ? card.id : card.placeId;
    if (placeId === null) return null;
    const plugin = this.socketOf(placeId)?.attachment.plugins.find((each) => each.plugin === kind);
    const spec = plugin?.ops.find((op: OpSpec) => op.name === name);
    if (plugin === undefined || spec === undefined) return null;
    const ownsCard = plugin.external
      ? !isReservedPluginName(kind) && pluginOwnsKind(kind, card.kind)
      : (MACHINE_PLUGIN_KINDS[kind] ?? []).includes(card.kind);
    if (!ownsCard) return null;
    const cardId = card.id;
    const message = (memberId: MemberId) => {
      const leaf = getLeaf(graph, memberId);
      return {
        op: name,
        cardId,
        caller: { leafId: memberId, verifier: leaf.verifier, externalId: leaf.externalId },
        // The daemon decodes its own input, so it gets every field that the caller sent.
        input: rawInput,
      };
    };
    const job = jobOf(name, short);
    const base = {
      input: MachineTarget,
      level: spec.level,
      requires: () => [{ ...cardTarget(cardId), level: spec.level }],
      description: `The op ${short} of the ${kind} plugin on the machine ${placeId}.`,
      ...(job === undefined ? {} : { job }),
      // K-1504: only a built-in plugin may run during a Pause, so an external plugin cannot opt out of it.
      ...(spec.lowersAccess === true && !plugin.external ? { lowersAccess: true } : {}),
    };
    const op =
      spec.mode === "call"
        ? callOp({
            ...base,
            output: Schema.Unknown,
            run: (context) => this.call(placeId, message(context.caller.memberId)),
          })
        : streamOp({
            ...base,
            run: async (context) => this.stream(placeId, message(context.caller.memberId)),
          });
    return { kind, ops: { [short]: op } };
  }

  private call(placeId: CardId, message: Omit<Extract<WorkerMessage, { type: "op" }>, "type" | "id">) {
    const connected = this.socketOf(placeId);
    if (connected === null) throw new PluginError("not-found", `The machine ${placeId} is not connected.`);
    const id = crypto.randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new PluginError("internal", `${placeId} did not answer ${message.op} in time.`));
      }, MACHINE_CALL_TIMEOUT_MS);
      this.calls.set(id, { placeId, resolve, reject, timer });
      send(connected.socket, { type: "op", id, ...message });
    });
  }

  /**
   * The bytes of a stream op. Known limit: frames queue without backpressure, as on the daemon side; revisit when a
   * stream op carries bulk data.
   */
  private stream(
    placeId: CardId,
    message: Omit<Extract<WorkerMessage, { type: "stream-open" }>, "type" | "stream">,
  ): ReadableStream<Uint8Array> {
    const connected = this.socketOf(placeId);
    if (connected === null) throw new PluginError("not-found", `The machine ${placeId} is not connected.`);
    const stream = this.nextStream;
    this.nextStream = stream >= 0xffff_ffff ? 1 : stream + 1;
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.streams.set(stream, { placeId, controller });
        send(connected.socket, { type: "stream-open", stream, ...message });
      },
      cancel: () => {
        // The viewer left: the daemon stops the stream and sends no `stream-end`.
        if (!this.streams.delete(stream)) return;
        if (connected.socket.readyState === WebSocket.OPEN)
          send(connected.socket, { type: "stream-close", stream });
      },
    });
  }
}

/** The daemon output that a job row keeps; the rest stays in the daemon log. */
const JOB_SUMMARY_MAX_CHARS = 2000;

const isObject = (value: unknown): value is Record<string, store.Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/**
 * K-1723: the Access applications of each card of the place, from `cf_objects`: the reconciler's `access_app` rows
 * and the adopted v2 rows (`app:<cardId>:<host>`). Known limit: v3 puts passkey policies in the card's own app, so no
 * app proves a passkey and `passkey` is false. Revisit when the reconciler makes a passkey app per card.
 */
function cardAccess(sql: SqlStorage, graph: Graph, placeId: CardId): CardAccess[] {
  const rows = sql
    .exec<{ kind: string; key: string; aud: string }>(
      `SELECT kind, key, json_extract(applied, '$.aud') AS aud FROM cf_objects
       WHERE kind IN (?, 'access_app') AND json_type(applied, '$.aud') = 'text' AND json_extract(applied, '$.aud') != ''`,
      ACCESS_KIND,
    )
    .toArray();
  const cards: CardAccess[] = [];
  for (const card of graph.cards.values()) {
    if (card.placeId !== placeId) continue;
    const prefix = (kind: string) => (kind === ACCESS_KIND ? `app:${card.id}:` : appKey(card.id, ""));
    const auds = [
      ...new Set(rows.filter((row) => row.key.startsWith(prefix(row.kind))).map((row) => row.aud)),
    ];
    if (auds.length > 0)
      cards.push({ cardId: card.id, audiences: auds.sort().map((aud) => ({ aud, passkey: false })) });
  }
  return cards.sort((a, b) => (a.cardId < b.cardId ? -1 : 1));
}

/**
 * Path A: the cards on other machines that the place leaf reaches with a full, no-ask grant, the address of each, its
 * kind, and the highest such level. The address is the hostname of the card's accepted daemon exposure (`tunnels`),
 * else the `address` or `hostname` of its body when that is a bare hostname inside the zone, no host of kitshn, and
 * held by this card (`claimed`). The link proxy sends the machine's credentials to the address, so a card body can
 * never point it elsewhere. A card with no such address has nothing to link to.
 */
function reachOf(
  graph: Graph,
  placeId: CardId,
  now: number,
  tunnels: ReadonlyMap<CardId, string>,
  rules: ExposureRules,
): Peer[] {
  const leaf = findLeaf(graph, "place", placeId);
  if (leaf === null) return [];
  const bodyAddress = (card: Card) => {
    const text = (textField(card.body, "address") ?? textField(card.body, "hostname"))?.toLowerCase();
    return text !== undefined &&
      tunnelHostProblem(text, rules.zone, rules.reserved, rules.extraZones) === null &&
      rules.claimed.get(text) === card.id
      ? text
      : null;
  };
  const peers: Peer[] = [];
  for (const card of graph.cards.values()) {
    if (card.placeId === null || card.placeId === placeId) continue;
    const address = tunnels.get(card.id) ?? bodyAddress(card);
    if (address === null) continue;
    const level = daemonGrants(graph, card.id, now)
      .rows.filter((row) => row.leafId === leaf)
      .reduce<Level | null>((best, row) => (best === null ? row.level : higherLevel(best, row.level)), null);
    if (level !== null)
      peers.push({ cardId: card.id, machineId: card.placeId, address, kind: card.kind, level });
  }
  return peers.sort((a, b) => (a.cardId < b.cardId ? -1 : 1));
}

export const placeKey = (graph: Graph, placeId: CardId): MachineKey | null => {
  const key = placeMachines(graph).get(placeId)?.key;
  return key?.kind === "public" ? key : null;
};

function refuse(socket: WebSocket, reason: string) {
  console.warn(`v3 refused a daemon connection: ${reason}`);
  socket.close(PROTOCOL_ERROR, reason.slice(0, 120));
}
