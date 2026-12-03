// The local plugin socket (docs/v3/architecture.md section 1.4): external plugin processes such as `t3`,
// `claude-proxy` or a custom `nix` deployer speak the plugin contract with the daemon over newline-delimited JSON on
// a Unix socket (macOS, Linux) or a named pipe (Windows).
// - The first message is `register`, for a plugin name of the allowlist. The daemon then routes the plugin's ops from
//   the Worker to it, and pushes `reach-changed` with each new peer list.
// - `check` verifies a visitor's Access token and answers from the grant table; `grants-changed` says when to ask again.
// - `link` names the link proxy for a peer card (Path A). `state-set` and `state` carry the opaque desired state, of
//   this machine or shared by the plugin on every machine.
// - `attest` signs a token for one subject of the plugin; `call-op` calls `/op` as that subject, or, with no subject,
//   only the plugin's own card lifecycle ops as the machine. `ask-status` reads an Ask that a `call-op` of a subject made.
// - `expose` names loopback ports of the plugin's own cards, which a bare `call-op` proved.
// - `status` needs no `register`: `kitshn status` asks it and closes.
import type { CardId } from "@kitshn/core/client";
import {
  ATTEST_HEADER,
  BARE_PLUGIN_OPS,
  PLUGIN_HEADER,
  attestedExternalId,
  pluginOwnsKind,
  signAttestation,
} from "@kitshn/edge/attest";
import { Schema } from "effect";
import type { JWTVerifyGetKey } from "jose";
import { chmodSync, chownSync, rmSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import type { Connection, MachineIdentity, PluginStates } from "./connect.ts";
import { type AccessTable, type GrantTable, accessKeys, verifyVisitor } from "./grants.ts";
import type { ReachTable } from "./link.ts";
import type { ExternalPlugin, OpContext, PluginHost, StreamSink } from "./plugin.ts";
import {
  type AskStatus,
  type Attested,
  type Checked,
  type DaemonToPlugin,
  type LocalStatus,
  type Registered,
  type PluginMessage,
  V3_PROTOCOL,
  decodePluginMessage,
} from "./protocol.ts";
import { errorText } from "./run.ts";

/** A plugin that sends a line longer than this is cut off: no message of the contract needs more. */
export const MAX_LINE_BYTES = 1024 * 1024;

/** The external plugins that may register when the machine names none (`KITSHN_ALLOWED_PLUGINS`, `allowedPlugins`). */
export const DEFAULT_ALLOWED_PLUGINS: readonly string[] = ["t3", "claude-proxy"];

/** The attestation of one `call-op` lives this long: it proves one call, not a session. */
export const CALL_ATTEST_TTL_MS = 5 * 60 * 1000;

/** The Ask reason header of `/op` (kernel/do.ts). */
const ASK_REASON_HEADER = "x-kitshn-ask-reason";

export interface SocketDeps {
  readonly host: PluginHost;
  readonly grants: GrantTable;
  readonly access: AccessTable;
  readonly reach: ReachTable;
  readonly states: PluginStates;
  /** The current `/connect` connection, or null while the daemon is offline. */
  readonly worker: () => Connection | null;
  /** The socket or pipe of the link proxy (link.ts). */
  readonly linkSocket: string;
  readonly log: (text: string) => void;
  /** The answer to a `status` message (`kitshn status`). */
  readonly status: () => LocalStatus;
  readonly keys?: (teamDomain: string) => JWTVerifyGetKey;
  /** The machine: its server, its place id, its Access service token and its attestation key. */
  readonly identity: Pick<
    MachineIdentity,
    "server" | "machineId" | "clientId" | "clientSecret" | "attestKey"
  >;
  /** The external plugin names that may register. */
  readonly allowedPlugins: ReadonlySet<string>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Why a `call-op` with no subject may not run, or null. Such a call acts as the whole machine, so it reaches only the
 * plugin's own card lifecycle. The Worker checks the kind of an existing card again (`PLUGIN_HEADER`).
 */
export function bareCallProblem(plugin: string, op: string, input: unknown): string | null {
  if (!(BARE_PLUGIN_OPS as readonly string[]).includes(op))
    return `${op} needs a subject: without one, a plugin calls only ${BARE_PLUGIN_OPS.join(", ")}.`;
  if (op !== "card.create") return null;
  const kind = isRecord(input) ? input["kind"] : undefined;
  return typeof kind === "string" && pluginOwnsKind(plugin, kind)
    ? null
    : `the plugin ${plugin} creates only cards of the kind ${plugin} or ${plugin}-<name>.`;
}

class AskedError extends Error {
  constructor(
    message: string,
    readonly askId: string,
  ) {
    super(message);
  }
}

/** kitshn refused a request; `code` is its error code, such as `not-found`, or null when it named none. */
class KitshnError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** The fields of `GET /api/asks/<askId>` (`askView` of the Worker) that `ask-status` answers with. */
const AskView = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  answeredBy: Schema.NullOr(Schema.String),
  chosenDuration: Schema.NullOr(Schema.String),
  expiresAt: Schema.Number,
});
const decodeAskView = Schema.decodeUnknownOption(AskView);

/** The refusal of a kitshn answer that is not `ok`, with its error code. */
function refusal(what: string, body: unknown, status: number): KitshnError {
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  const message = typeof error["message"] === "string" ? error["message"] : `kitshn answered HTTP ${status}`;
  return new KitshnError(`${what}: ${message}`, typeof error["code"] === "string" ? error["code"] : null);
}

type Pending = { resolve: (data: unknown) => void; reject: (error: Error) => void };
type OpenStream = { sink: StreamSink; resolve: () => void; reject: (error: Error) => void };

/** One connected plugin process. */
class PluginSession {
  #name: string | null = null;
  #buffer = "";
  #nextId = 1;
  readonly #pending = new Map<string, Pending>();
  readonly #streams = new Map<number, OpenStream>();
  readonly #cleanups: Array<() => void> = [];

  constructor(
    private readonly socket: Socket,
    private readonly deps: SocketDeps,
    /** The cards of each plugin name that kitshn let it change as its own (`#learnOwned`). */
    private readonly owners: Map<string, Set<CardId>>,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#data(chunk));
    socket.on("close", () => this.#closed());
    socket.on("error", () => socket.destroy());
  }

  /** The cards that this plugin owns, as far as this daemon learned since it started. */
  get owned(): ReadonlySet<CardId> {
    return (this.#name === null ? undefined : this.owners.get(this.#name)) ?? new Set();
  }

  /**
   * A bare `card.create`, `card.set_data` or `card.delete` that kitshn ran proves that the card is the plugin's own: the
   * Worker checked its kind and place (`PLUGIN_HEADER`). Only such a card may carry an exposure of the plugin.
   * Known limit: the daemon keeps it in memory, so after a restart a plugin calls `card.set_data` once before it
   * exposes a card again; revisit if a plugin must expose a card that it never changes.
   */
  #learnOwned(plugin: string, op: string, input: unknown, data: unknown) {
    const own = this.owners.get(plugin) ?? new Set<CardId>();
    this.owners.set(plugin, own);
    const created = op === "card.create" && isRecord(data) ? data["cardId"] : undefined;
    const named = op !== "card.create" && isRecord(input) ? input["cardId"] : undefined;
    if (typeof created === "string") own.add(created as CardId);
    if (typeof named === "string") {
      if (op === "card.delete") own.delete(named as CardId);
      else own.add(named as CardId);
    }
  }

  #send(message: DaemonToPlugin) {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  #reply(
    id: string,
    result:
      | { ok: true; data: unknown }
      | { ok: false; error: string; code?: string }
      | { ok: false; error: string; askId: string },
  ) {
    this.#send({ type: "reply", id, ...result });
  }

  #data(chunk: string) {
    this.#buffer += chunk;
    let newline: number;
    while ((newline = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.trim() !== "") void this.#line(line);
    }
    if (Buffer.byteLength(this.#buffer) > MAX_LINE_BYTES) this.#drop("sent a line longer than 1 MiB");
  }

  #drop(reason: string) {
    this.deps.log(`plugin ${this.#name ?? "(not registered)"} ${reason}; the daemon closed its socket`);
    this.socket.destroy();
  }

  async #line(line: string) {
    let message: PluginMessage;
    try {
      message = decodePluginMessage(JSON.parse(line));
    } catch (error) {
      return this.#drop(`sent a message that the contract does not allow: ${errorText(error)}`);
    }
    if (message.type === "register") return this.#register(message);
    if (message.type === "status") return this.#reply(message.id, { ok: true, data: this.deps.status() });
    const name = this.#name;
    if (name === null) return this.#drop(`sent ${message.type} before register`);
    try {
      switch (message.type) {
        case "check":
          return this.#reply(message.id, { ok: true, data: await this.#check(message) });
        case "link":
          return this.#reply(message.id, { ok: true, data: this.#link(message.cardId) });
        case "state-set": {
          const worker = this.deps.worker();
          if (worker === null) throw new Error("the daemon is not connected to kitshn");
          await worker.setState(name, message.blob, message.expectedRev, message.scope ?? "machine");
          return this.#reply(message.id, { ok: true, data: null });
        }
        case "attest":
          return this.#reply(message.id, {
            ok: true,
            data: await this.#attest(name, message, message.ttlMs),
          });
        case "call-op":
          return this.#reply(message.id, { ok: true, data: await this.#callOp(name, message) });
        case "ask-status":
          return this.#reply(message.id, { ok: true, data: await this.#askStatus(name, message) });
        case "expose":
          for (const exposure of message.exposures) {
            if (!this.deps.grants.has(exposure.cardId))
              throw new Error(`the card ${exposure.cardId} is not placed on this machine`);
            if (!this.owned.has(exposure.cardId))
              throw new Error(
                `the plugin ${name} exposes only its own cards: call card.create or card.set_data on ${exposure.cardId} without a subject first`,
              );
            // A socket path could name any socket of this machine (Docker, or kitshn's own), so only a port goes on.
            if (exposure.service.kind !== "port")
              throw new Error(`the plugin ${name} exposes a loopback port, not a socket path`);
          }
          this.deps.host.setExternalExposures(name, message.exposures);
          return this.#reply(message.id, { ok: true, data: null });
        case "result": {
          const pending = this.#pending.get(message.id);
          if (pending === undefined)
            return this.#drop(`answered an op ${message.id} that the daemon never sent`);
          this.#pending.delete(message.id);
          if (message.ok) pending.resolve(message.data);
          else pending.reject(new Error(message.error));
          return;
        }
        case "stream-data":
          this.#streams.get(message.stream)?.sink.write(Buffer.from(message.data, "base64"));
          return;
        case "stream-end": {
          const open = this.#streams.get(message.stream);
          if (open === undefined) return;
          this.#streams.delete(message.stream);
          if (message.error === null) open.resolve();
          else open.reject(new Error(message.error));
          return;
        }
      }
    } catch (error) {
      if (!("id" in message)) return;
      if (error instanceof AskedError)
        this.#reply(message.id, { ok: false, error: error.message, askId: error.askId });
      else if (error instanceof KitshnError && error.code !== null)
        this.#reply(message.id, { ok: false, error: error.message, code: error.code });
      else this.#reply(message.id, { ok: false, error: errorText(error) });
    }
  }

  #register(message: Extract<PluginMessage, { type: "register" }>) {
    if (this.#name !== null) return this.#drop("registered twice");
    if (!this.deps.allowedPlugins.has(message.plugin)) {
      this.#reply(message.id, {
        ok: false,
        error: `the plugin ${message.plugin} is not allowed on this machine (allowed: ${[...this.deps.allowedPlugins].join(", ") || "none"}). Add it to KITSHN_ALLOWED_PLUGINS or to allowedPlugins in machine.json.`,
      });
      return this.socket.end();
    }
    const external: ExternalPlugin = {
      name: message.plugin,
      version: message.version,
      ops: message.ops,
      call: (op, context) => this.#callPlugin(op, context),
      stream: (op, context, sink) => this.#streamPlugin(op, context, sink),
    };
    try {
      this.deps.host.registerExternal(external);
    } catch (error) {
      this.#reply(message.id, { ok: false, error: errorText(error) });
      return this.socket.end();
    }
    const name = message.plugin;
    this.#name = name;
    this.#cleanups.push(
      () => this.deps.host.unregisterExternal(name),
      this.deps.grants.onChange((cardIds) => this.#send({ type: "grants-changed", cardIds })),
      this.deps.states.onChange((plugin, scope) => {
        const state = this.deps.states.get(plugin, scope);
        if (plugin === name && state) this.#send({ type: "state", ...state, scope });
      }),
      this.deps.reach.onChange((peers) => this.#send({ type: "reach-changed", peers })),
    );
    const { machineId, machineName, zone } = this.deps.status();
    const registered: Registered = {
      protocol: V3_PROTOCOL,
      linkSocket: this.deps.linkSocket,
      peers: this.deps.reach.list(),
      machineId,
      machineName,
      zone,
    };
    this.#reply(message.id, { ok: true, data: registered });
    for (const scope of ["machine", "shared"] as const) {
      const state = this.deps.states.get(name, scope);
      if (state) this.#send({ type: "state", ...state, scope });
    }
  }

  async #check(message: Extract<PluginMessage, { type: "check" }>): Promise<Checked> {
    const verified = await verifyVisitor(
      this.deps.access,
      message.cardId,
      message.headers,
      this.deps.keys ?? accessKeys,
    );
    const visitor = this.deps.grants.resolve(verified);
    return { ...this.deps.grants.check(message.cardId, visitor, message.level), visitor };
  }

  async #attest(
    plugin: string,
    claim: {
      readonly subject: string;
      readonly labels?: Readonly<Record<string, string>> | undefined;
      readonly group?: string | undefined;
    },
    ttlMs: number | undefined,
  ): Promise<Attested> {
    const { identity } = this.deps;
    const key = identity.attestKey();
    if (key === null)
      throw new Error("this machine has no machine.key, so it cannot attest. Use kitshn rekey <code> first.");
    const now = (this.deps.now ?? Date.now)();
    const placeId = identity.machineId;
    const { subject, labels, group } = claim;
    const { token, exp } = await signAttestation(
      key,
      { placeId, plugin, subject, labels, group },
      now,
      ttlMs,
    );
    return { token, exp, externalId: attestedExternalId(placeId, plugin, subject) };
  }

  /** The headers of a request to kitshn: the machine's Access service token, and an attestation of `subject`. */
  async #kitshnHeaders(
    plugin: string,
    claim: {
      readonly subject?: string | undefined;
      readonly labels?: Readonly<Record<string, string>> | undefined;
      readonly group?: string | undefined;
    },
  ): Promise<Record<string, string>> {
    const { identity } = this.deps;
    const headers: Record<string, string> = {
      "CF-Access-Client-Id": identity.clientId,
      "CF-Access-Client-Secret": identity.clientSecret,
    };
    const { subject } = claim;
    if (subject !== undefined)
      headers[ATTEST_HEADER] = (await this.#attest(plugin, { ...claim, subject }, CALL_ATTEST_TTL_MS)).token;
    return headers;
  }

  /** `POST /op/<op>` as the attested subject, or as the machine for the plugin's own cards. Returns the op data. */
  async #callOp(plugin: string, message: Extract<PluginMessage, { type: "call-op" }>): Promise<unknown> {
    const headers = await this.#kitshnHeaders(plugin, message);
    headers["content-type"] = "application/json";
    if (message.subject === undefined) {
      const problem = bareCallProblem(plugin, message.op, message.input);
      if (problem !== null) throw new Error(problem);
      headers[PLUGIN_HEADER] = plugin;
    }
    if (message.reason !== undefined) headers[ASK_REASON_HEADER] = encodeURIComponent(message.reason);
    const response = await (this.deps.fetch ?? fetch)(
      new URL(`/op/${message.op}`, this.deps.identity.server),
      {
        method: "POST",
        headers,
        body: JSON.stringify(message.input ?? null),
      },
    );
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body))
      throw new Error(`${message.op}: kitshn answered HTTP ${response.status} with no op result.`);
    if (body["ok"] === true) {
      if (message.subject === undefined) this.#learnOwned(plugin, message.op, message.input, body["data"]);
      return body["data"] ?? null;
    }
    if (typeof body["askId"] === "string")
      throw new AskedError(`${message.op} waits for an approver (Ask ${body["askId"]}).`, body["askId"]);
    throw refusal(message.op, body, response.status);
  }

  /**
   * `GET /api/asks/<askId>` as the attested subject: the state of an Ask that its `call-op` made. A call without a
   * subject never makes an Ask (it runs without the one rule), so a read without one would only see the Asks of the
   * machine or of another plugin, and is refused.
   */
  async #askStatus(
    plugin: string,
    message: Extract<PluginMessage, { type: "ask-status" }>,
  ): Promise<AskStatus> {
    if (message.subject === undefined)
      throw new Error("ask-status needs the subject of the call-op that made the Ask.");
    const headers = await this.#kitshnHeaders(plugin, message);
    const what = `Ask ${message.askId}`;
    const response = await (this.deps.fetch ?? fetch)(
      new URL(`/api/asks/${encodeURIComponent(message.askId)}`, this.deps.identity.server),
      { headers },
    );
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw refusal(what, body, response.status);
    const view = decodeAskView(body);
    if (view._tag === "None")
      throw new Error(`${what}: kitshn answered in a shape that this daemon does not know.`);
    const { id, state, answeredBy, chosenDuration, expiresAt } = view.value;
    return {
      id,
      state,
      answer: answeredBy === null ? null : { by: answeredBy, duration: chosenDuration },
      expiresAt,
    };
  }

  #link(cardId: CardId) {
    if (this.deps.reach.get(cardId) === null) throw new Error(`this machine reaches no card ${cardId}`);
    return { socket: this.deps.linkSocket, path: `/${cardId}/` };
  }

  #callPlugin(op: string, context: OpContext): Promise<unknown> {
    const id = `d${this.#nextId++}`;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({
        type: "op",
        id,
        op,
        cardId: context.cardId,
        caller: context.caller,
        input: context.input,
      });
    });
  }

  #streamPlugin(op: string, context: OpContext, sink: StreamSink): Promise<void> {
    const stream = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#streams.set(stream, { sink, resolve, reject });
      sink.signal.addEventListener("abort", () => {
        if (!this.#streams.delete(stream)) return;
        this.#send({ type: "stream-close", stream });
        resolve();
      });
      this.#send({
        type: "stream-open",
        stream,
        op,
        cardId: context.cardId,
        caller: context.caller,
        input: context.input,
      });
    });
  }

  #closed() {
    for (const cleanup of this.#cleanups) cleanup();
    const gone = new Error(`the plugin ${this.#name ?? ""} closed its socket`);
    for (const pending of this.#pending.values()) pending.reject(gone);
    for (const open of this.#streams.values()) open.reject(gone);
    this.#pending.clear();
    this.#streams.clear();
  }
}

const isPipe = (path: string) => path.startsWith("\\\\.\\pipe\\");

/** Who may open the plugin socket: the daemon user only (0600), or also one group (0660). */
export interface SocketAccess {
  readonly mode: 0o600 | 0o660;
  /** The group of the socket file; null keeps the daemon user's group. */
  readonly group: number | null;
}

export const OWNER_ONLY: SocketAccess = { mode: 0o600, group: null };

const SOCKET_MODES = { "0600": 0o600, "0660": 0o660 } as const;

/**
 * The access of the plugin socket from `KITSHN_PLUGINS_SOCKET_MODE` or `pluginsSocketMode` of machine.json (`0600` or
 * `0660`), and `KITSHN_PLUGINS_SOCKET_GROUP` or `pluginsSocketGroup` (a group name or a numeric gid). The environment
 * wins. A group makes the mode 0660. Any other mode, such as `0666`, throws, so no setting opens the socket to every
 * user (K-006). `groupId` resolves a group name, or returns null for an unknown one.
 */
export function socketAccess(
  settings: { readonly mode: unknown; readonly group: unknown },
  groupId: (name: string) => number | null,
): SocketAccess {
  const { mode, group } = settings;
  if (mode !== undefined && (typeof mode !== "string" || !Object.hasOwn(SOCKET_MODES, mode)))
    throw new Error(`the plugin socket mode is 0600 or 0660, not ${String(mode)}.`);
  if (group !== undefined && typeof group !== "string" && typeof group !== "number")
    throw new Error("the plugin socket group is a group name or a numeric gid.");
  const text = group === undefined ? "" : String(group).trim();
  if (text === "") {
    const chosen = mode === undefined ? OWNER_ONLY.mode : SOCKET_MODES[mode as keyof typeof SOCKET_MODES];
    return { mode: chosen, group: null };
  }
  if (mode === "0600") throw new Error("a plugin socket group needs the mode 0660.");
  const numeric = Number(text);
  const gid =
    Number.isSafeInteger(numeric) && numeric >= 0 && String(numeric) === text ? numeric : groupId(text);
  if (gid === null) throw new Error(`the plugin socket group ${text} does not exist on this machine.`);
  return { mode: 0o660, group: gid };
}

/**
 * Serves the plugin socket on `path`: a Unix socket of mode 0600 in the daemon's private folder, or a named pipe.
 * With `access` of 0660, the processes of one group connect too (startDaemon puts such a socket in its own folder).
 * Known limit: no check of the peer's user id (K-701); the file mode is the only gate.
 */
export function servePlugins(
  path: string,
  deps: SocketDeps,
  access: SocketAccess = OWNER_ONLY,
): Promise<{ readonly stop: () => void }> {
  const sockets = new Set<Socket>();
  const owners = new Map<string, Set<CardId>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    new PluginSession(socket, deps, owners);
  });
  if (!isPipe(path)) rmSync(path, { force: true });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // Bind synchronously under umask 0077 and restore immediately so umask never spans async work.
    const prevUmask = !isPipe(path) && process.platform !== "win32" ? process.umask(0o077) : null;
    try {
      server.listen(path, () => {
        if (!isPipe(path)) {
          try {
            // Lock to 0600 first, assign the group, then open to 0660 when requested.
            chmodSync(path, 0o600);
            if (access.group !== null) chownSync(path, process.getuid?.() ?? -1, access.group);
            if (access.mode !== 0o600) chmodSync(path, access.mode);
          } catch (error) {
            server.close();
            rmSync(path, { force: true });
            reject(error);
            return;
          }
        }
        resolve({
          stop: () => {
            for (const socket of sockets) socket.destroy();
            server.close();
          },
        });
      });
    } finally {
      if (prevUmask !== null) process.umask(prevUmask);
    }
  });
}
