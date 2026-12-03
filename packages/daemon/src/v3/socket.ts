// The local plugin socket (docs/v3/architecture.md section 1, runtime 2): external plugin processes such as `t3code`,
// `claude-proxy` or a custom `nix` deployer speak the plugin contract with the daemon over newline-delimited JSON on
// a Unix socket (macOS, Linux) or a named pipe (Windows).
// - The first message is `register`. The daemon then routes the plugin's ops from the Worker to it.
// - `check` verifies a visitor's Access token and answers from the grant table; `grants-changed` says when to ask again.
// - `link` names the link proxy for a peer card (Path A). `state-set` and `state` carry the opaque desired state.
// - `status` needs no `register`: `kitshn status` asks it and closes.
import type { CardId } from "@kitshn/core/client";
import type { JWTVerifyGetKey } from "jose";
import { chmodSync, rmSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import type { Connection, PluginStates } from "./connect.ts";
import { type AccessTable, type GrantTable, accessKeys, verifyVisitor } from "./grants.ts";
import type { ReachTable } from "./link.ts";
import type { ExternalPlugin, OpContext, PluginHost, StreamSink } from "./plugin.ts";
import {
  type DaemonToPlugin,
  type LocalStatus,
  type PluginMessage,
  V3_PROTOCOL,
  decodePluginMessage,
} from "./protocol.ts";
import { errorText } from "./run.ts";

/** A plugin that sends a line longer than this is cut off: no message of the contract needs more. */
export const MAX_LINE_BYTES = 1024 * 1024;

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
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#data(chunk));
    socket.on("close", () => this.#closed());
    socket.on("error", () => socket.destroy());
  }

  #send(message: DaemonToPlugin) {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  #reply(id: string, result: { ok: true; data: unknown } | { ok: false; error: string }) {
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
          await worker.setState(name, message.blob);
          return this.#reply(message.id, { ok: true, data: null });
        }
        case "expose":
          for (const exposure of message.exposures)
            if (!this.deps.grants.has(exposure.cardId))
              throw new Error(`the card ${exposure.cardId} is not placed on this machine`);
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
      if ("id" in message) this.#reply(message.id, { ok: false, error: errorText(error) });
    }
  }

  #register(message: Extract<PluginMessage, { type: "register" }>) {
    if (this.#name !== null) return this.#drop("registered twice");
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
      this.deps.states.onChange((plugin) => {
        const state = this.deps.states.get(plugin);
        if (plugin === name && state) this.#send({ type: "state", ...state });
      }),
    );
    this.#reply(message.id, { ok: true, data: { protocol: V3_PROTOCOL, linkSocket: this.deps.linkSocket } });
    const state = this.deps.states.get(name);
    if (state) this.#send({ type: "state", ...state });
  }

  async #check(message: Extract<PluginMessage, { type: "check" }>) {
    const visitor = await verifyVisitor(
      this.deps.access,
      message.cardId,
      message.headers,
      this.deps.keys ?? accessKeys,
    );
    return { allowed: this.deps.grants.check(message.cardId, visitor, message.level), visitor };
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

/**
 * Serves the plugin socket on `path`: a Unix socket of mode 0600 in the daemon's private folder, or a named pipe.
 * Known limit: only processes of the daemon user connect; a check of the peer's user id (K-701) comes back when an
 * external plugin runs as another user.
 */
export function servePlugins(path: string, deps: SocketDeps): Promise<{ readonly stop: () => void }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    new PluginSession(socket, deps);
  });
  if (!isPipe(path)) rmSync(path, { force: true });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      if (!isPipe(path)) chmodSync(path, 0o600);
      resolve({
        stop: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}
