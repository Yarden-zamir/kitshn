// The machine side of the plugin contract (docs/v3/architecture.md section 1.2). Built-in plugins are objects in this
// process; external plugins speak the same contract over the local socket (socket.ts). The host routes each op by the
// plugin part of its name.
import type { CardId, Level } from "@kitshn/core/client";
import type { BackupHook } from "./backup.ts";
import {
  type Caller,
  type DeployReport,
  type Exposure,
  type OpSpec,
  type Service,
  type PluginRecipe,
  type DropAccept,
  type PluginCapability,
  type PluginReport,
  pluginOf,
} from "./protocol.ts";

export interface OpContext {
  /** The target card of the op; null for an op on the machine itself. */
  readonly cardId: CardId | null;
  readonly caller: Caller;
  /** Undecoded: each handler decodes its own input. */
  readonly input: unknown;
  /** Aborts when nobody waits for the answer any more (the Worker link closed). Missing: the op is never cancelled. */
  readonly signal?: AbortSignal;
}

/** How a process or the Session of an op ended: an exit code, or the signal that ended it (`code` null). */
export interface ExitStatus {
  readonly code: number | null;
  readonly signal: string | null;
  /** The release that a deploy Session made; it reaches kitshn with the end of its Job. */
  readonly deploy?: DeployReport;
}

/** Stream 0 of the Session of a built-in `session` op (sessions.ts). */
export interface SessionIo {
  /** Sends bytes to the client. Resolves when the Session may send more, so a slow client slows the op down. */
  write(bytes: Uint8Array, output: "stdout" | "stderr"): Promise<void>;
  /**
   * The bytes that the client sends on stream 0, in order, for one reader. It ends at the client's `close` and throws
   * when the Session closes first. The client gets the credit of a chunk back when the op asks for the next one, so at
   * most one credit window (64 KiB) waits here and a slow op slows the client.
   */
  readonly stdin: AsyncIterable<Uint8Array>;
  /** Aborts when the Session closes. */
  readonly signal: AbortSignal;
}

/** The client side of the Session of an external plugin: the daemon passes whole Session frames both ways. */
export interface ExternalSessionPeer {
  /** A frame of the plugin for the client (`encodeFrame` of `session.ts` of `@kitshn/core`). */
  send(frame: Uint8Array): void;
  /** The plugin ended the Session; `error` says why it failed. */
  end(error: string | null): void;
}

/** The plugin side of that Session. */
export interface ExternalSession {
  /** A frame of the client. */
  frame(frame: Uint8Array): void;
  /** The client left, or the daemon closed the Session. */
  close(): void;
}

/**
 * `lowersAccess`: the op only takes access away, so it also runs during a Pause (K-1504). A `session` op moves bytes:
 * the client opens a Session with the Pass that the Worker answered, and `open` runs until the op ends.
 */
export type OpHandler = {
  readonly level: Level;
  readonly lowersAccess?: boolean;
  /** What the approver reads when a call makes an Ask (`OpSpec.ask`). */
  readonly ask?: OpSpec["ask"];
} & (
  | { readonly mode: "call"; run(context: OpContext): Promise<unknown> }
  | { readonly mode: "session"; open(context: OpContext, io: SessionIo): Promise<ExitStatus> }
);

export interface MachinePlugin {
  readonly name: string;
  readonly version: string;
  /** The cards that its ops reach: a `workload` driver, or the `place` card of this machine (`PluginReport`). */
  readonly capability: PluginCapability;
  /** Keyed by the full op name, `<plugin>.<op>`. */
  readonly ops: Readonly<Record<string, OpHandler>>;
  /** Capability 3: the current exposures. The host reads them again after each op of the plugin. */
  exposures?(): readonly Exposure[];
  /**
   * Where each card of the plugin listens on this machine, with or without a hostname: the loopback mesh and the LAN
   * door of a `lan` place reach it there.
   */
  services?(): readonly LocalService[];
  /** Capability 7: the backup hook of a card of this plugin, or null when the card is not one of its own. */
  backup?(cardId: CardId): Promise<BackupHook | null>;
}

/** An external plugin process, as the socket server presents it to the host. */
export interface ExternalPlugin {
  readonly name: string;
  readonly version: string;
  readonly ops: readonly OpSpec[];
  readonly recipe?: PluginRecipe;
  readonly accepts?: readonly DropAccept[];
  /** What its `external:<plugin>` capability needs and excludes on a card. */
  readonly capability?: PluginCapability;
  call(op: string, context: OpContext): Promise<unknown>;
  openSession(op: string, context: OpContext, peer: ExternalSessionPeer): ExternalSession;
}

/** Where the Session of a `session` op goes: a built-in handler, or an external plugin. */
export type SessionRoute =
  | { readonly kind: "builtIn"; open(context: OpContext, io: SessionIo): Promise<ExitStatus> }
  | { readonly kind: "external"; open(context: OpContext, peer: ExternalSessionPeer): ExternalSession };

export type HostChange = "plugins" | "exposures";

/** The loopback port or Unix socket of one card of this machine. */
export interface LocalService {
  readonly cardId: CardId;
  readonly service: Service;
}

export interface ExposureBucket {
  readonly plugin: string;
  readonly exposures: readonly Exposure[];
}

export class PluginHost {
  readonly #builtIns: ReadonlyMap<string, MachinePlugin>;
  readonly #externals = new Map<
    string,
    { plugin: ExternalPlugin; exposures: readonly Exposure[]; hasExposures: boolean }
  >();
  readonly #listeners = new Set<(change: HostChange) => void>();
  #lastExposures = "[]";

  constructor(builtIns: readonly MachinePlugin[]) {
    for (const plugin of builtIns)
      for (const op of Object.keys(plugin.ops))
        if (pluginOf(op) !== plugin.name) throw new Error(`${plugin.name} declares ${op} of another plugin`);
    this.#builtIns = new Map(builtIns.map((plugin) => [plugin.name, plugin]));
    if (this.#builtIns.size !== builtIns.length) throw new Error("two built-in plugins share a name");
    this.#lastExposures = JSON.stringify(this.exposureBuckets());
  }

  onChange(listener: (change: HostChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(change: HostChange) {
    for (const listener of this.#listeners) listener(change);
  }

  /** Tells the listeners when any plugin's exposure bucket differs from the last snapshot they heard. */
  #exposuresMaybeChanged() {
    const now = JSON.stringify(this.exposureBuckets());
    if (now === this.#lastExposures) return;
    this.#lastExposures = now;
    this.#emit("exposures");
  }

  registerExternal(plugin: ExternalPlugin) {
    if (this.#builtIns.has(plugin.name) || this.#externals.has(plugin.name))
      throw new Error(`a plugin named ${plugin.name} is already registered`);
    for (const op of plugin.ops)
      if (pluginOf(op.name) !== plugin.name) throw new Error(`${plugin.name} cannot register ${op.name}`);
    this.#externals.set(plugin.name, { plugin, exposures: [], hasExposures: false });
    this.#emit("plugins");
  }

  /**
   * Drops the disconnected plugin from the live registry without clearing its Worker exposure bucket, so a crash or
   * restart does not tear down routes until the plugin explicitly sends `expose: []` or its card is deleted.
   */
  unregisterExternal(name: string) {
    if (!this.#externals.delete(name)) return;
    // Keep `#lastExposures` in sync without emitting `"exposures"`, so if the plugin later reconnects and reports the
    // same list after a daemon reconnect, `#exposuresMaybeChanged()` still emits it.
    this.#lastExposures = JSON.stringify(this.exposureBuckets());
    this.#emit("plugins");
  }

  /**
   * Where a card of this machine listens: what a built-in plugin reports (`services`), else the service of a tunnel
   * exposure of any plugin. null: the card serves nothing here.
   */
  localService(cardId: string): Service | null {
    for (const plugin of this.#builtIns.values())
      for (const each of plugin.services?.() ?? []) if (each.cardId === cardId) return each.service;
    for (const bucket of this.exposureBuckets())
      for (const exposure of bucket.exposures)
        if (exposure.kind === "tunnel" && exposure.cardId === cardId) return exposure.service;
    return null;
  }

  /** Reads the exposures again, for a source that changes outside an op (a Compose bundle deploy). */
  refreshExposures() {
    this.#exposuresMaybeChanged();
  }

  /**
   * Tells the listeners with no change, so the connection sends again each bucket whose last answer of the Worker
   * dropped a hostname (connect.ts). A hostname that was taken can be free now.
   */
  recheckExposures() {
    this.#emit("exposures");
  }

  setExternalExposures(name: string, exposures: readonly Exposure[]) {
    const entry = this.#externals.get(name);
    if (entry === undefined) throw new Error(`${name} is not registered`);
    entry.exposures = exposures;
    entry.hasExposures = true;
    this.#exposuresMaybeChanged();
  }

  report(): PluginReport[] {
    const builtIns = [...this.#builtIns.values()].map((plugin) => ({
      plugin: plugin.name,
      version: plugin.version,
      external: false,
      capability: plugin.capability,
      ops: Object.entries(plugin.ops).map(([name, handler]) => ({
        name,
        mode: handler.mode,
        level: handler.level,
        ...(handler.lowersAccess === true ? { lowersAccess: true } : {}),
        ...(handler.ask === undefined ? {} : { ask: handler.ask }),
      })),
    }));
    const externals = [...this.#externals.values()].map(({ plugin }) => ({
      plugin: plugin.name,
      version: plugin.version,
      external: true,
      ops: [...plugin.ops],
      ...(plugin.recipe === undefined ? {} : { recipe: plugin.recipe }),
      ...(plugin.accepts === undefined ? {} : { accepts: plugin.accepts }),
      ...(plugin.capability === undefined ? {} : { capability: plugin.capability }),
    }));
    return [...builtIns, ...externals];
  }

  /**
   * The current exposures grouped by owning plugin: built-in plugins that expose, and external plugins that have
   * called `expose`.
   */
  exposureBuckets(): ExposureBucket[] {
    const buckets: ExposureBucket[] = [];
    for (const plugin of this.#builtIns.values()) {
      if (plugin.exposures === undefined) continue;
      const list = plugin.exposures();
      buckets.push({ plugin: plugin.name, exposures: list });
    }
    for (const [name, entry] of this.#externals) {
      if (!entry.hasExposures) continue;
      buckets.push({ plugin: name, exposures: entry.exposures });
    }
    return buckets;
  }

  exposures(): Exposure[] {
    return this.exposureBuckets().flatMap((bucket) => bucket.exposures);
  }

  #route<M extends OpSpec["mode"]>(
    op: string,
    mode: M,
  ):
    | { kind: "builtIn"; handler: Extract<OpHandler, { readonly mode: M }> }
    | { kind: "external"; plugin: ExternalPlugin } {
    const name = pluginOf(op);
    const builtIn = this.#builtIns.get(name);
    if (builtIn !== undefined) {
      const handler = builtIn.ops[op];
      if (handler === undefined) throw new Error(`${name} has no op ${op}`);
      if (handler.mode !== mode) throw new Error(`${op} is a ${handler.mode} op, not a ${mode} op`);
      return { kind: "builtIn", handler: handler as Extract<OpHandler, { readonly mode: M }> };
    }
    const external = this.#externals.get(name)?.plugin;
    if (external === undefined) throw new Error(`no plugin ${name} runs on this machine`);
    const spec = external.ops.find((candidate) => candidate.name === op);
    if (spec === undefined) throw new Error(`${name} has no op ${op}`);
    if (spec.mode !== mode) throw new Error(`${op} is a ${spec.mode} op, not a ${mode} op`);
    return { kind: "external", plugin: external };
  }

  async call(op: string, context: OpContext): Promise<unknown> {
    const route = this.#route(op, "call");
    try {
      if (route.kind === "external") return await route.plugin.call(op, context);
      return await route.handler.run(context);
    } finally {
      this.#exposuresMaybeChanged();
    }
  }

  /** Where the Session of a `session` op goes. Throws for an op that no plugin of this machine offers as a Session. */
  session(op: string): SessionRoute {
    const route = this.#route(op, "session");
    if (route.kind === "builtIn")
      return { kind: "builtIn", open: (context, io) => route.handler.open(context, io) };
    const { plugin } = route;
    return { kind: "external", open: (context, peer) => plugin.openSession(op, context, peer) };
  }

  /** The backup hook of a card, from the first built-in plugin that owns it. */
  async backupHook(cardId: CardId): Promise<BackupHook> {
    for (const plugin of this.#builtIns.values()) {
      const hook = await plugin.backup?.(cardId);
      if (hook) return hook;
    }
    throw new Error(`no plugin of this machine backs up the card ${cardId}`);
  }
}
