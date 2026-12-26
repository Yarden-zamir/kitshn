// The local plugin socket (docs/v3/architecture.md section 1.4): external plugin processes such as `t3`,
// `claude-proxy` or a custom `nix` deployer speak the plugin contract with the daemon over newline-delimited JSON on
// a Unix socket (macOS, Linux) or a named pipe (Windows).
// - The first message is `register`, for a plugin name of the allowlist. The daemon then routes the plugin's ops from
//   the Worker to it, and pushes `reach-changed` with each new peer list.
// - `check` verifies a visitor's Access token and answers from the grant table; `grants-changed` says when to ask again.
// - `client-grants` reads the plugin's scoped client permissions. Recheck them on `grants-changed` too.
// - `link` names the link proxy for a peer card (K-1609). `state-set` and `state` carry the opaque desired state, of
//   this machine or shared by the plugin on every machine.
// - `attest` signs a token for one subject of the plugin; `call-op` calls `/op` as that subject, or, with no subject,
//   only the plugin's allowed operations as the machine. `ask-status` reads an Ask that a `call-op` of a subject made.
// - `expose` names loopback ports of cards of the plugin's own kinds, as the grant table names them.
// - `session-open` hands the plugin a Session of its `session` op; `session-frame` carries each whole Session frame
//   both ways (base64), until either side sends `session-close`.
// - `status` needs no `register`: `kitshn status` asks it and closes.
// - `forward` needs no `register` either: the CLI of a user that cannot read machine.json sends one request to kitshn
//   with an attestation of this machine, and the daemon adds the machine's Access service token (`kitshn logs`, `op`).
//   An attestation with an audience (`aud`) never goes on: it proves one local use, such as `accounts:<cardId>`.
// - `check` with `attest` and `op` (`accounts.use.<slotId>`) answers whether an attested subject may spend one
//   account slot of an `accounts` card, from the lease alone (`checkAttestedOp`), with no call to the Worker.
// - `card-issue` reports the active issues of a card of the plugin (`accounts.*` or `<plugin>.<kind>`).
import {
  INTENT_HEADER,
  LOCAL_ROUTE_HEADER,
  NO_ASK_HEADER,
  REPEAT_HEADER,
  REQUEST_HEADER,
  atLeast,
  externalCapability,
  type CardId,
  type CardIssue,
  type DaemonGrants,
  isRecord,
} from "@kitshn/core/client";
import {
  ATTEST_HEADER,
  BARE_PLUGIN_OPS,
  PLUGIN_HEADER,
  attestedExternalId,
  signAttestation,
  signPluginCall,
  verifyAttestation,
} from "@kitshn/core/attest";
import { decodeFrame } from "@kitshn/core/client";
import { Schema } from "effect";
import type { JWTVerifyGetKey } from "jose";
import { chmodSync, chownSync, rmSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import { type Work, listen } from "../kept.ts";
import {
  type Connection,
  type ExposureOutcomes,
  type MachineIdentity,
  type MachineInfo,
  type PluginStates,
  STATE_WAIT_MS,
  setStateOverLink,
} from "./connect.ts";
import { ACCOUNT_USE_OP, type AccessTable, type GrantTable, accessKeys, verifyVisitor } from "./grants.ts";
import type { ReachTable } from "./link.ts";
import type { Until } from "./opening.ts";
import type {
  ExternalPlugin,
  ExternalSession,
  ExternalSessionPeer,
  OpContext,
  PluginHost,
} from "./plugin.ts";
import {
  type AskStatus,
  type Attested,
  type Checked,
  type DaemonToPlugin,
  type LocalStatus,
  type Registered,
  type PluginMessage,
  OP_NAME,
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

/**
 * The headers of the CLI that a `forward` passes on: the type, what `/mcp` may answer with, the request id,
 * `INPUT_HEADER` of the Worker, and the Ask headers of an `/op` call (why it asks, its window, and `NO_ASK_HEADER`
 * of Tab completion).
 */
const FORWARD_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "content-type",
  "x-kitshn-input",
  REQUEST_HEADER,
  INTENT_HEADER,
  "x-kitshn-ask-duration",
  NO_ASK_HEADER,
  REPEAT_HEADER,
  LOCAL_ROUTE_HEADER,
]);

/** The largest body of a `forward`: the request body limit of Cloudflare on the Free and Pro plans. */
export const MAX_FORWARD_BYTES = 100 * 1024 * 1024;

/** One `forward-data` line carries at most this many bytes, so each line stays well below `MAX_LINE_BYTES`. */
export const FORWARD_CHUNK_BYTES = 256 * 1024;

export interface SocketDeps {
  readonly host: PluginHost;
  readonly grants: GrantTable;
  readonly access: AccessTable;
  readonly reach: ReachTable;
  /** Lets a plugin that registers wait for the first policy after a start (opening.ts). */
  readonly until?: Until;
  readonly states: PluginStates;
  /** What the Worker did with the exposures of each plugin (`exposures-changed`). */
  readonly exposures: ExposureOutcomes;
  /** The machine name and the zone that `register` answers with. */
  readonly machine: MachineInfo;
  /** The current `/connect` connection, or null while the daemon is offline. */
  readonly worker: () => Connection | null;
  /** The socket or pipe of the link proxy (link.ts). */
  readonly linkSocket: string;
  readonly log: (text: string) => void;
  /** The answer to a `status` message (`kitshn status`), with a ping to kitshn at the moment of the call. */
  readonly status: () => Promise<LocalStatus>;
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
  /**
   * A plugin reported the active issues of one of its cards (`card-issue`, already checked): the daemon merges per
   * plugin and sends them to kitshn. Absent: the daemon takes the report and sends nothing.
   */
  readonly onCardIssue?: (plugin: string, cardId: CardId, issues: readonly CardIssue[]) => void;
  /** A registered plugin disconnected: the daemon clears its reported issues. */
  readonly onPluginClosed?: (plugin: string) => void;
}

/** The audience of an attestation that may spend the account slots of one `accounts` card, and nothing else. */
export const accountsAudience = (cardId: string) => `accounts:${cardId}`;

/**
 * Why a plugin may not report these issues for a card, or null. The card must be on this machine and hold the plugin's
 * own `external:<plugin>` capability; each kind is a standard `accounts.*` kind on a card with `accounts`, or a kind
 * of the plugin itself (`<plugin>.<kind>`).
 */
export function cardIssueProblem(
  plugin: string,
  table: DaemonGrants | null,
  cardId: CardId,
  issues: readonly Pick<CardIssue, "kind">[],
  declaredKinds?: ReadonlySet<string>,
): string | null {
  const problem = exposureProblem(plugin, table, cardId);
  if (problem !== null) return problem.replace("exposes only", "reports issues only of");
  const accounts = (table?.capabilities ?? []).includes("accounts");
  for (const { kind } of issues) {
    if (kind.startsWith("accounts.")) {
      if (!accounts) return `the card ${cardId} keeps no accounts, so it has no ${kind} issue`;
    } else if (!kind.startsWith(`${plugin}.`)) {
      return `the plugin ${plugin} reports only accounts.* kinds or its own ${plugin}.<kind> kinds, not ${kind}`;
    } else if (declaredKinds !== undefined && !declaredKinds.has(kind)) {
      return `the plugin ${plugin} did not declare issue kind ${kind} in its manifest`;
    }
  }
  return null;
}

/**
 * Why a `call-op` with no subject may not run, or null. Such a call acts as the whole machine, so it reaches only the
 * allowed card and client operations. A new card holds exactly its `external:<plugin>` capability, and `card.set_capability`
 * names only that capability. The Worker checks an existing card again (`PLUGIN_HEADER`).
 */
export function bareCallProblem(plugin: string, op: string, input: unknown): string | null {
  if (!(BARE_PLUGIN_OPS as readonly string[]).includes(op))
    return `${op} needs a subject: without one, a plugin calls only ${BARE_PLUGIN_OPS.join(", ")}.`;
  const own = externalCapability(plugin);
  if (op === "card.create") {
    const capabilities = isRecord(input) ? input["capabilities"] : undefined;
    const keys = isRecord(capabilities) ? Object.keys(capabilities) : [];
    return keys.length === 1 && keys[0] === own
      ? null
      : `the plugin ${plugin} creates only cards with exactly its own capability ${own}.`;
  }
  if (op === "card.set_capability" && !(isRecord(input) && input["capability"] === own))
    return `the plugin ${plugin} sets only its own capability ${own}.`;
  return null;
}

/**
 * Why an external plugin may not expose a card, or null. The card must be on this machine and hold the plugin's own
 * `external:<plugin>` capability. A grant table without capabilities gets no exposure.
 */
export function exposureProblem(plugin: string, table: DaemonGrants | null, cardId: CardId): string | null {
  if (table === null) return `the card ${cardId} is not placed on this machine`;
  const own = externalCapability(plugin);
  if (!(table.capabilities ?? []).includes(own))
    return `the plugin ${plugin} exposes only cards with its capability ${own}`;
  return null;
}

/**
 * The URL of a `forward` on `server`, or why the daemon refuses it. After URL normalization, only `/mcp` and
 * `/op/<op>` with one op name (`OP_NAME`) pass, with no query or fragment. The passkey route needs the passkey session
 * of a person, which an attested subject never has.
 */
export function forwardTarget(server: string, path: string): URL | string {
  let url: URL;
  try {
    url = new URL(path, server);
  } catch {
    return `${path} is not a path.`;
  }
  if (url.origin !== new URL(server).origin) return `${path} leaves the kitshn server.`;
  if (url.search !== "" || url.hash !== "") return `the daemon forwards no query or fragment (${path}).`;
  if (url.pathname === "/mcp") return url;
  if (/^\/op\/+passkey(\/|$)/i.test(url.pathname))
    return "the daemon forwards no passkey op: it needs the passkey session of a person.";
  const op = url.pathname.startsWith("/op/") ? url.pathname.slice("/op/".length) : "";
  if (!OP_NAME.test(op)) return `the daemon forwards only /op/<op> and /mcp, not ${url.pathname}.`;
  return url;
}

/** A `forward` of this connection: its head, the body so far, and the check of its attestation. */
interface Forward {
  readonly checked: Promise<{ readonly url: URL; readonly headers: Record<string, string> } | string>;
  readonly chunks: Buffer[];
  size: number;
  /** `forward-end` came: the request is on its way, or the daemon refused it. */
  ended: boolean;
  /** The daemon sent its own `forward-end`, so it ignores the rest of the connection. */
  done: boolean;
  readonly abort: AbortController;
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

/** One connected plugin process. */
class PluginSession {
  #name: string | null = null;
  #registering = false;
  #heard = false;
  #answering = 0;
  #states: Promise<void> = Promise.resolve();
  #declaredIssues: ReadonlySet<string> = new Set();
  #buffer = "";
  #nextId = 1;
  readonly #pending = new Map<string, Pending>();
  /** The open Sessions of this plugin's `session` ops, by the number that the daemon gave each. */
  readonly #sessions = new Map<number, ExternalSessionPeer>();
  #nextSession = 1;
  readonly #cleanups: Array<() => void> = [];
  #forward: Forward | null = null;

  constructor(
    private readonly socket: Socket,
    private readonly deps: SocketDeps,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#data(chunk));
    socket.on("close", () => this.#closed());
    socket.on("error", () => socket.destroy());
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

  /** A question without its answer, or a connection that did not say yet what it wants. */
  get working() {
    return !this.#heard || this.#answering > 0;
  }

  #data(chunk: string) {
    this.#buffer += chunk;
    let newline: number;
    // What a plugin sends with its registration stays here until that is done.
    while (!this.#registering && (newline = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.trim() === "") continue;
      this.#heard = true;
      this.#answering += 1;
      void this.#line(line).finally(() => (this.#answering -= 1));
    }
    const lastLine = this.#buffer.slice(this.#buffer.lastIndexOf("\n") + 1);
    if (Buffer.byteLength(lastLine) > MAX_LINE_BYTES) this.#drop("sent a line longer than 1 MiB");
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
    if ((message.type === "register" || message.type === "status") && this.#forward !== null)
      return this.#drop(`sent ${message.type} on a forward connection`);
    if (message.type === "register") return this.#register(message);
    if (message.type === "status")
      return this.#reply(message.id, { ok: true, data: await this.deps.status() });
    // Synchronous up to `#forwardSend`, so the body parts keep their order.
    if (message.type === "forward" || message.type === "forward-data" || message.type === "forward-end")
      return this.#forwardPart(message);
    const name = this.#name;
    if (name === null) return this.#drop(`sent ${message.type} before register`);
    try {
      switch (message.type) {
        case "client-grants": {
          const data = this.deps.grants.clientGrants(name, message.cardId);
          if (!data) throw new Error("no current client policy for this integration and card");
          return this.#reply(message.id, { ok: true, data });
        }
        case "check":
          return this.#reply(message.id, {
            ok: true,
            data:
              message.attest !== undefined || message.op !== undefined
                ? await this.#checkOp(name, message)
                : await this.#check(name, message),
          });
        case "card-issue": {
          const problem = cardIssueProblem(
            name,
            this.deps.grants.get(message.cardId),
            message.cardId,
            message.issues,
            this.#declaredIssues,
          );
          if (problem !== null) throw new Error(problem);
          this.deps.onCardIssue?.(name, message.cardId, message.issues);
          return this.#reply(message.id, { ok: true, data: null });
        }
        case "link":
          return this.#reply(message.id, { ok: true, data: this.#link(message.cardId) });
        case "state-set": {
          const { blob, expectedRev, scope = "machine" } = message;
          const end = Date.now() + STATE_WAIT_MS;
          // One after the other, so a write that waits for kitshn never replaces a newer one.
          const write = this.#states.then(() =>
            setStateOverLink(
              this.deps.worker,
              [name, blob, expectedRev, scope],
              end,
              () => this.socket.destroyed,
            ),
          );
          this.#states = write.catch(() => {});
          await write;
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
            const problem = exposureProblem(name, this.deps.grants.get(exposure.cardId), exposure.cardId);
            if (problem !== null) throw new Error(problem);
            // A socket path could name any socket of this machine (Docker, or kitshn's own), so only a port goes on.
            if (exposure.service.kind !== "port")
              throw new Error(`the plugin ${name} exposes a loopback port, not a socket path`);
          }
          this.deps.host.setExternalExposures(name, message.exposures);
          // `ok` means that the daemon took the list. The answer of kitshn comes later, as `exposures-changed`.
          if ((this.deps.exposures.get(name)?.dropped.length ?? 0) > 0) this.deps.host.recheckExposures();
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
        case "session-frame": {
          const peer = this.#sessions.get(message.session);
          // A frame after the client left goes nowhere.
          if (peer === undefined) return;
          const frame = new Uint8Array(Buffer.from(message.frame, "base64"));
          try {
            decodeFrame(frame);
          } catch (error) {
            this.#sessions.delete(message.session);
            this.#send({ type: "session-close", session: message.session });
            return peer.end(`the plugin ${name} sent a broken frame: ${errorText(error)}`);
          }
          return peer.send(frame);
        }
        case "session-close": {
          const peer = this.#sessions.get(message.session);
          if (peer === undefined) return;
          this.#sessions.delete(message.session);
          return peer.end(message.error);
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

  async #register(message: Extract<PluginMessage, { type: "register" }>) {
    if (this.#name !== null) return this.#drop("registered twice");
    // After a refusal it stays so: the socket ends, and nothing more counts.
    this.#registering = true;
    if (!this.deps.allowedPlugins.has(message.plugin)) {
      this.#reply(message.id, {
        ok: false,
        error: `the plugin ${message.plugin} is not allowed on this machine (allowed: ${[...this.deps.allowedPlugins].join(", ") || "none"}). Add it to KITSHN_ALLOWED_PLUGINS or to allowedPlugins in machine.json.`,
      });
      return this.socket.end();
    }
    const { reach, until } = this.deps;
    await until?.(() => this.socket.destroyed || reach.authority());
    if (this.socket.destroyed) return;
    // A plugin takes an empty list for the truth and forgets every machine, so it gets none before kitshn sent one.
    if (!reach.authority()) {
      const error = "kitshn did not say yet which machines this one reaches. Connect again later.";
      this.#reply(message.id, { ok: false, error });
      return this.socket.end();
    }
    const { type: _type, id: _id, plugin, ...manifest } = message;
    const external: ExternalPlugin = {
      ...manifest,
      name: plugin,
      call: (op, context) => this.#callPlugin(op, context),
      openSession: (op, context, peer) => this.#openSession(op, context, peer),
    };
    try {
      this.deps.host.registerExternal(external);
    } catch (error) {
      this.#reply(message.id, { ok: false, error: errorText(error) });
      return this.socket.end();
    }
    const name = message.plugin;
    const visiblePeers = (peers: Registered["peers"]) =>
      name === "t3"
        ? peers
        : peers.map((entry) => {
            const { machineName: _, ...peer } = entry;
            return peer;
          });
    this.#name = name;
    this.#declaredIssues = new Set((message.issues ?? []).map((entry) => entry.kind));
    const scope = externalCapability(name);
    const own = new Set(
      this.deps.grants
        .all()
        .filter((table) => table.capabilities?.includes(scope))
        .map((table) => table.cardId),
    );
    this.#cleanups.push(
      () => this.deps.host.unregisterExternal(name),
      this.deps.access.onChange((changed) => {
        const cardIds = changed.filter((id) => own.has(id));
        if (cardIds.length > 0) this.#send({ type: "grants-changed", cardIds });
      }),
      this.deps.grants.onPluginChange((changed) => {
        // Include removals once, so the integration can terminate access after revocation.
        const cardIds = changed.filter((id) => {
          if (this.deps.grants.get(id)?.capabilities?.includes(scope)) {
            own.add(id);
            return true;
          }
          return own.delete(id);
        });
        if (cardIds.length > 0) this.#send({ type: "grants-changed", cardIds });
      }),
      this.deps.states.onChange((plugin, scope) => {
        const state = this.deps.states.get(plugin, scope);
        if (plugin === name && state) this.#send({ type: "state", ...state, scope });
      }),
      this.deps.reach.onChange((peers) => this.#send({ type: "reach-changed", peers: visiblePeers(peers) })),
      this.deps.machine.onChange((facts) => this.#send({ type: "machine-changed", ...facts })),
      this.deps.exposures.onChange((plugin, outcome) => {
        if (plugin === name) this.#send({ type: "exposures-changed", ...outcome });
      }),
    );
    const registered: Registered = {
      protocol: V3_PROTOCOL,
      linkSocket: this.deps.linkSocket,
      peers: visiblePeers(this.deps.reach.list()),
      machineId: this.deps.identity.machineId,
      ...this.deps.machine.get(),
    };
    this.#reply(message.id, { ok: true, data: registered });
    for (const scope of ["machine", "shared"] as const) {
      const state = this.deps.states.get(name, scope);
      if (state) this.#send({ type: "state", ...state, scope });
    }
    // The exposures of a plugin outlive its socket, so a plugin that connects again hears what kitshn did with them.
    const outcome = this.deps.exposures.get(name);
    if (outcome !== null) this.#send({ type: "exposures-changed", ...outcome });
    this.#registering = false;
    this.#data("");
  }

  async #check(plugin: string, message: Extract<PluginMessage, { type: "check" }>): Promise<Checked> {
    const ownsCard = () =>
      this.deps.grants.get(message.cardId)?.capabilities?.includes(externalCapability(plugin));
    const refused = { allowed: false, visitor: null, reason: "the card is outside this integration's scope" };
    if (!ownsCard()) return refused;
    const verified = await verifyVisitor(
      this.deps.access,
      message.cardId,
      message.headers,
      this.deps.keys ?? accessKeys,
    );
    if (!ownsCard()) return refused;
    const visitor = this.deps.grants.resolve(verified);
    const { grant, ...result } = this.deps.grants.check(message.cardId, visitor, message.level);
    if (!grant || !visitor) return { ...result, visitor };
    return {
      ...result,
      visitor: {
        ...visitor,
        ...(visitor.verifier === "person" ? { leafId: grant.leafId } : {}),
        ...(plugin === "t3" && grant.displayName ? { displayName: grant.displayName } : {}),
      },
    };
  }

  /**
   * `check` of one op, for now only `accounts.use.<slotId>` by an attested subject: the token must carry this machine's
   * signature and the audience `accounts:<cardId>` of this very card, and the lease must hold a current Wire grant of
   * the op for the subject or its group (`checkAttestedOp`). Anything else fails closed, and no call leaves the machine.
   */
  async #checkOp(plugin: string, message: Extract<PluginMessage, { type: "check" }>): Promise<Checked> {
    const refused = (reason: string, visitor: Checked["visitor"] = null): Checked => ({
      allowed: false,
      visitor,
      reason,
    });
    const { cardId, op, attest } = message;
    if (op === undefined || !ACCOUNT_USE_OP.test(op))
      return refused("an op check names one accounts.use.<slotId> op");
    if (attest === undefined)
      return refused(`${op} needs an attestation with the audience ${accountsAudience(cardId)}`);
    const owns = () =>
      this.deps.grants.get(cardId)?.capabilities?.includes(externalCapability(plugin)) === true;
    if (!owns()) return refused("the card is outside this integration's scope");
    const { identity, allowedPlugins } = this.deps;
    const key = identity.attestKey();
    if (key === null) return refused("this machine has no machine.key, so it cannot check an attestation");
    const check = await verifyAttestation(
      attest,
      (placeId) => (placeId === identity.machineId ? key.x : null),
      (this.deps.now ?? Date.now)(),
    );
    if (!check.ok) return refused(`the attestation is not valid: ${check.reason}`);
    const { payload } = check;
    // A token of another card, or one with no audience (as `/op` takes it), never spends an account.
    if (payload.aud !== accountsAudience(cardId))
      return refused(`the attestation is not bound to the audience ${accountsAudience(cardId)}`);
    if (!allowedPlugins.has(payload.plugin))
      return refused(`the attestation names the plugin ${payload.plugin}, which this machine does not allow`);
    if (!owns()) return refused("the card is outside this integration's scope");
    const visitor = {
      verifier: "place" as const,
      externalId: attestedExternalId(payload.placeId, payload.plugin, payload.subject),
      passkey: false,
    };
    const result = this.deps.grants.checkAttestedOp(plugin, cardId, op, payload);
    if (!result.allowed || result.grant === undefined) return refused(result.reason ?? "refused", visitor);
    if (!atLeast(result.grant.level, message.level))
      return refused(`the subject holds less than ${message.level}`, visitor);
    return { allowed: true, visitor, reason: null };
  }

  async #attest(
    plugin: string,
    claim: {
      readonly subject: string;
      readonly labels?: Readonly<Record<string, string>> | undefined;
      readonly group?: string | undefined;
      readonly aud?: string | undefined;
    },
    ttlMs: number | undefined,
  ): Promise<Attested> {
    const { identity } = this.deps;
    const key = identity.attestKey();
    if (key === null)
      throw new Error("this machine has no machine.key, so it cannot attest. Use Connect again on its card.");
    const now = (this.deps.now ?? Date.now)();
    const placeId = identity.machineId;
    const { subject, labels, group, aud } = claim;
    const { token, exp } = await signAttestation(
      key,
      { placeId, plugin, subject, labels, group, aud },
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
    const { subject, labels, group } = claim;
    // Never an audience: a call to kitshn would be refused with one, and a message's other fields stay out.
    if (subject !== undefined)
      headers[ATTEST_HEADER] = (
        await this.#attest(plugin, { subject, labels, group }, CALL_ATTEST_TTL_MS)
      ).token;
    return headers;
  }

  /** `POST /op/<op>` as the attested subject, or as the machine for the plugin's own cards. Returns the op data. */
  async #callOp(plugin: string, message: Extract<PluginMessage, { type: "call-op" }>): Promise<unknown> {
    const headers = await this.#kitshnHeaders(plugin, message);
    headers["content-type"] = "application/json";
    if (message.subject === undefined) {
      const problem = bareCallProblem(plugin, message.op, message.input);
      if (problem !== null) throw new Error(problem);
      const key = this.deps.identity.attestKey();
      if (key === null)
        throw new Error(
          "this machine has no machine.key, so it cannot sign a plugin call. Use Connect again on its card.",
        );
      const now = (this.deps.now ?? Date.now)();
      headers[PLUGIN_HEADER] = await signPluginCall(
        key,
        { placeId: this.deps.identity.machineId, plugin },
        now,
      );
    }
    if (message.intent !== undefined) headers[INTENT_HEADER] = encodeURIComponent(message.intent);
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
    if (body["ok"] === true) return body["data"] ?? null;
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

  #forwardPart(message: Extract<PluginMessage, { type: "forward" | "forward-data" | "forward-end" }>) {
    if (this.#name !== null) return this.#drop(`sent ${message.type} after register; a plugin uses call-op`);
    if (message.type === "forward") {
      if (this.#forward !== null) return this.#drop("sent a second forward; a connection carries one");
      const forward: Forward = {
        checked: this.#forwardCheck(message).catch((error: unknown) => errorText(error)),
        chunks: [],
        size: 0,
        ended: false,
        done: false,
        abort: new AbortController(),
      };
      this.#forward = forward;
      // A refusal answers at once, so the CLI does not send a large body first.
      void forward.checked.then((checked) => {
        if (typeof checked === "string") this.#forwardEnd(forward, checked, true);
      });
      return;
    }
    const forward = this.#forward;
    if (forward === null) return this.#drop(`sent ${message.type} before forward`);
    if (forward.done) return;
    if (forward.ended) return this.#drop(`sent ${message.type} after forward-end`);
    if (message.type === "forward-end") {
      forward.ended = true;
      return void this.#forwardSend(forward);
    }
    const bytes = Buffer.from(message.data, "base64");
    if (bytes.byteLength === 0) return;
    forward.size += bytes.byteLength;
    if (forward.size > MAX_FORWARD_BYTES)
      return this.#forwardEnd(forward, `the body is larger than ${MAX_FORWARD_BYTES} bytes.`, true);
    forward.chunks.push(bytes);
  }

  /**
   * The request of a `forward`, or why the daemon refuses it. The attestation must carry a valid signature of this
   * machine's key, must not be expired, and must name a plugin that this machine allows. The caller sends no
   * credential of its own: the daemon adds the machine's Access service token, and the attestation goes on with it,
   * so kitshn acts as the attested subject alone and never as the machine.
   */
  async #forwardCheck(
    message: Extract<PluginMessage, { type: "forward" }>,
  ): Promise<{ readonly url: URL; readonly headers: Record<string, string> } | string> {
    const { identity, allowedPlugins } = this.deps;
    const url = forwardTarget(identity.server, message.path);
    if (typeof url === "string") return url;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(message.headers)) {
      const lower = name.toLowerCase();
      if (!FORWARD_HEADERS.has(lower))
        return `the daemon forwards no ${name} header: it adds the credentials itself.`;
      headers[lower] = value;
    }
    const machineToken = {
      ...headers,
      "CF-Access-Client-Id": identity.clientId,
      "CF-Access-Client-Secret": identity.clientSecret,
    };
    // The logs bridge of kitshn 2 is gone (#389): a request with no attestation never acts as the machine.
    if (message.attest === undefined)
      return "the daemon forwards only a request with an attestation: set KITSHN_ATTEST or KITSHN_ATTEST_FILE.";
    const key = identity.attestKey();
    if (key === null)
      return "this machine has no machine.key, so it cannot check an attestation. Use Connect again on its card.";
    const now = (this.deps.now ?? Date.now)();
    const check = await verifyAttestation(
      message.attest,
      (placeId) => (placeId === identity.machineId ? key.x : null),
      now,
    );
    if (!check.ok) return `the attestation is not valid: ${check.reason}.`;
    // An audience-bound token proves one local use, such as `accounts:<cardId>`: a local manager that holds it must
    // not replay it to `/op` or `/mcp` as the subject.
    if (check.payload.aud !== undefined)
      return `the attestation is bound to the audience ${check.payload.aud}, so the daemon forwards it nowhere.`;
    if (!allowedPlugins.has(check.payload.plugin))
      return `the attestation names the plugin ${check.payload.plugin}, which this machine does not allow.`;
    return { url, headers: { ...machineToken, [ATTEST_HEADER]: message.attest } };
  }

  /**
   * Sends the request of a `forward` and streams the answer back as it comes, so a live log tail runs until the CLI
   * closes. Known limit: the daemon ignores the backpressure of the socket; revisit when a forwarded answer gets large.
   */
  async #forwardSend(forward: Forward) {
    const checked = await forward.checked;
    if (typeof checked === "string" || forward.done) return;
    try {
      const response = await (this.deps.fetch ?? fetch)(checked.url, {
        method: "POST",
        headers: checked.headers,
        body: new Blob(forward.chunks),
        signal: forward.abort.signal,
      });
      this.#send({
        type: "forward-head",
        status: response.status,
        contentType: response.headers.get("content-type"),
      });
      const reader = response.body?.getReader();
      for (let read = await reader?.read(); read !== undefined && !read.done; read = await reader?.read())
        for (let start = 0; start < read.value.byteLength; start += FORWARD_CHUNK_BYTES) {
          const piece = read.value.subarray(start, start + FORWARD_CHUNK_BYTES);
          this.#send({ type: "forward-data", data: Buffer.from(piece).toString("base64") });
        }
      this.#forwardEnd(forward, null);
    } catch (error) {
      if (!forward.abort.signal.aborted) this.#forwardEnd(forward, errorText(error));
    }
  }

  /** `refused`: the daemon would refuse the same request again, so the CLI does not repeat it. */
  #forwardEnd(forward: Forward, error: string | null, refused = false) {
    if (forward.done) return;
    forward.done = true;
    if (error !== null) this.deps.log(`the daemon refused or lost a forward: ${error}`);
    this.#send({ type: "forward-end", error, ...(refused ? { refused } : {}) });
    this.socket.end();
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

  /** A Session of a `session` op of this plugin: the frames pass both ways until either side closes it. */
  #openSession(op: string, context: OpContext, peer: ExternalSessionPeer): ExternalSession {
    const session = this.#nextSession++;
    this.#sessions.set(session, peer);
    this.#send({
      type: "session-open",
      session,
      op,
      cardId: context.cardId,
      caller: context.caller,
      input: context.input,
    });
    return {
      frame: (frame) => {
        if (this.#sessions.has(session))
          this.#send({ type: "session-frame", session, frame: Buffer.from(frame).toString("base64") });
      },
      close: () => {
        if (this.#sessions.delete(session)) this.#send({ type: "session-close", session });
      },
    };
  }

  #closed() {
    this.#forward?.abort.abort();
    for (const peer of this.#sessions.values()) peer.end(`the plugin ${this.#name ?? ""} closed its socket`);
    this.#sessions.clear();
    for (const cleanup of this.#cleanups) cleanup();
    if (this.#name !== null) this.deps.onPluginClosed?.(this.#name);
    const gone = new Error(`the plugin ${this.#name ?? ""} closed its socket`);
    for (const pending of this.#pending.values()) pending.reject(gone);
    this.#pending.clear();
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
    throw new Error(`the plugin socket mode is 0600 or 0660, not ${JSON.stringify(mode)}.`);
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
  const sockets = new Map<Socket, PluginSession>();
  const server = createServer((socket) => {
    sockets.set(socket, new PluginSession(socket, deps));
    socket.on("close", () => sockets.delete(socket));
  });
  // An update lets the open questions end. They are short, so it does not wait for a better moment.
  const work: Work = {
    working: (ms = 0) => (ms > 0 ? 0 : [...sockets.values()].filter(({ working }) => working).length),
    take: () => [],
  };
  return new Promise((resolve, reject) => {
    // Bind synchronously under umask 0077 and restore immediately so umask never spans async work.
    const prevUmask = !isPipe(path) && process.platform !== "win32" ? process.umask(0o077) : null;
    try {
      listen(server, { path }, { requests: work }).then(() => {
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
            for (const socket of sockets.keys()) socket.destroy();
            server.close();
          },
        });
      }, reject);
    } finally {
      if (prevUmask !== null) process.umask(prevUmask);
    }
  });
}
