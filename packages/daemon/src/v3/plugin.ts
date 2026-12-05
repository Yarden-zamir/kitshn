// The machine side of the plugin contract (docs/v3/architecture.md section 1.2). Built-in plugins are objects in this
// process; external plugins speak the same contract over the local socket (socket.ts). The host routes each op by the
// plugin part of its name.
import type { CardId, Level } from "@kitshn/core/client";
import type { BackupHook } from "./backup.ts";
import { type Caller, type Exposure, type OpSpec, type PluginReport, pluginOf } from "./protocol.ts";

export interface OpContext {
  /** The target card of the op; null for an op on the machine itself. */
  readonly cardId: CardId | null;
  readonly caller: Caller;
  /** Undecoded: each handler decodes its own input. */
  readonly input: unknown;
  /** Aborts when nobody waits for the answer any more (the Worker link closed). Missing: the op is never cancelled. */
  readonly signal?: AbortSignal;
}

/** Where a stream op writes its bytes. The bytes go out live and are never stored. */
export interface StreamSink {
  write(bytes: Uint8Array): void;
  /** Aborts when the viewer leaves. */
  readonly signal: AbortSignal;
}

/** `lowersAccess`: the op only takes access away, so it also runs during a Pause (K-1504). */
export type OpHandler = { readonly level: Level; readonly lowersAccess?: boolean } & (
  | { readonly mode: "call"; run(context: OpContext): Promise<unknown> }
  | { readonly mode: "stream"; run(context: OpContext, sink: StreamSink): Promise<void> }
);

export interface MachinePlugin {
  readonly name: string;
  readonly version: string;
  /** Keyed by the full op name, `<plugin>.<op>`. */
  readonly ops: Readonly<Record<string, OpHandler>>;
  /** Capability 3: the current exposures. The host reads them again after each op of the plugin. */
  exposures?(): readonly Exposure[];
  /** Capability 7: the backup hook of a card of this plugin, or null when the card is not one of its own. */
  backup?(cardId: CardId): Promise<BackupHook | null>;
}

/** An external plugin process, as the socket server presents it to the host. */
export interface ExternalPlugin {
  readonly name: string;
  readonly version: string;
  readonly ops: readonly OpSpec[];
  call(op: string, context: OpContext): Promise<unknown>;
  stream(op: string, context: OpContext, sink: StreamSink): Promise<void>;
}

export type HostChange = "plugins" | "exposures";

export const LEGACY_EXPOSURE_PLUGIN = "legacy";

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
  readonly #legacy: (() => readonly Exposure[]) | null;
  #lastExposures = "[]";

  /**
   * `legacy` gives the exposures of kitshn 2 state on this machine (`legacy-sites.ts`). Each one yields to an exposure
   * of a plugin with the same card or hostname, so a v3 deploy takes over its v2 site.
   */
  constructor(builtIns: readonly MachinePlugin[], legacy?: () => readonly Exposure[]) {
    this.#legacy = legacy ?? null;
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

  /** Reads the exposures again, for a source that changes outside an op (`sites.json`). */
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
      ops: Object.entries(plugin.ops).map(([name, handler]) => ({
        name,
        mode: handler.mode,
        level: handler.level,
        ...(handler.lowersAccess === true ? { lowersAccess: true } : {}),
      })),
    }));
    const externals = [...this.#externals.values()].map(({ plugin }) => ({
      plugin: plugin.name,
      version: plugin.version,
      external: true,
      ops: [...plugin.ops],
    }));
    return [...builtIns, ...externals];
  }

  /**
   * The current exposures grouped by owning plugin: built-in plugins that expose, external plugins that have called
   * `expose`, and (when present) `"legacy"` for v2 `sites.json`.
   */
  exposureBuckets(): ExposureBucket[] {
    const buckets: ExposureBucket[] = [];
    const own: Exposure[] = [];
    for (const plugin of this.#builtIns.values()) {
      if (plugin.exposures === undefined) continue;
      const list = plugin.exposures();
      buckets.push({ plugin: plugin.name, exposures: list });
      own.push(...list);
    }
    for (const [name, entry] of this.#externals) {
      if (!entry.hasExposures) continue;
      buckets.push({ plugin: name, exposures: entry.exposures });
      own.push(...entry.exposures);
    }
    if (this.#legacy !== null) {
      const cards = new Set(own.map((exposure) => exposure.cardId));
      const hosts = new Set(
        own.flatMap((exposure) => (exposure.kind === "tunnel" ? [exposure.hostname] : [])),
      );
      buckets.push({
        plugin: LEGACY_EXPOSURE_PLUGIN,
        exposures: this.#legacy().filter(
          (exposure) =>
            !cards.has(exposure.cardId) && !(exposure.kind === "tunnel" && hosts.has(exposure.hostname)),
        ),
      });
    }
    return buckets;
  }

  exposures(): Exposure[] {
    return this.exposureBuckets().flatMap((bucket) => bucket.exposures);
  }

  #route(
    op: string,
    mode: OpHandler["mode"],
  ): { kind: "builtIn"; handler: OpHandler } | { kind: "external"; plugin: ExternalPlugin } {
    const name = pluginOf(op);
    const builtIn = this.#builtIns.get(name);
    if (builtIn !== undefined) {
      const handler = builtIn.ops[op];
      if (handler === undefined) throw new Error(`${name} has no op ${op}`);
      if (handler.mode !== mode) throw new Error(`${op} is a ${handler.mode} op, not a ${mode} op`);
      return { kind: "builtIn", handler };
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
      if (route.handler.mode !== "call") throw new Error(`${op} is not a call op`);
      return await route.handler.run(context);
    } finally {
      this.#exposuresMaybeChanged();
    }
  }

  async stream(op: string, context: OpContext, sink: StreamSink): Promise<void> {
    const route = this.#route(op, "stream");
    if (route.kind === "external") return route.plugin.stream(op, context, sink);
    if (route.handler.mode !== "stream") throw new Error(`${op} is not a stream op`);
    return route.handler.run(context, sink);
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
