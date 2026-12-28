import type { CardId, Level, WorkloadDriver } from "@kitshn/core/client";
import { isCapabilityKey, jsonSchemaProblem, KERNEL_NAMESPACES } from "@kitshn/core";
import {
  pluginNameProblem,
  MACHINE_BUILT_IN_PLUGINS,
  DRIVERS,
  PLACE_PROVIDERS,
} from "@kitshn/core/plugin-names";
import { acceptProblem } from "@kitshn/core/attest";
import { validMachineOp } from "./driver-contracts.ts";
import { Schema } from "effect";
import type { BackupHook } from "./backup.ts";
import {
  type Caller,
  type DeployReport,
  type Exposure,
  type OpSpec,
  type Service,
  ExternalManifest,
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
  | {
      readonly mode: "session";
      /** It only shows something: its Job ends when the viewer leaves, and the machine keeps none of its output. */
      readonly live?: true;
      open(context: OpContext, io: SessionIo): Promise<ExitStatus>;
    }
);

export interface MachinePlugin {
  readonly name: string;
  readonly version: string;
  /** The cards that its ops reach: a `workload` driver, or the `place` card of this machine (`PluginReport`). */
  readonly capability:
    | { readonly targets: readonly ["place"]; readonly workload?: never }
    | { readonly workload: readonly [WorkloadDriver]; readonly targets?: never };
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
export interface ExternalPlugin extends Omit<ExternalManifest, "plugin"> {
  readonly name: string;
  call(op: string, context: OpContext): Promise<unknown>;
  openSession(op: string, context: OpContext, peer: ExternalSessionPeer): ExternalSession;
}

/** Where the Session of a `session` op goes: a built-in handler, or an external plugin. */
export type SessionRoute =
  | {
      readonly kind: "builtIn";
      readonly live: boolean;
      open(context: OpContext, io: SessionIo): Promise<ExitStatus>;
    }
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

/** Decode at the host boundary as well as on the socket. The host keeps a snapshot of the declared scope. */
function validateManifest(external: ExternalPlugin): ExternalManifest {
  // oxlint-disable-next-line typescript/unbound-method -- Discard the handlers before decoding manifest data.
  const { name: plugin, call: _call, openSession: _open, ...fields } = external;
  const manifest = Schema.decodeUnknownSync(ExternalManifest, { onExcessProperty: "error" })({
    ...fields,
    plugin,
  });
  const problem = pluginNameProblem(plugin, KERNEL_NAMESPACES);
  if (problem !== null) throw new Error(`the plugin name ${problem}; pick another name.`);
  const { ops, recipe, accepts, capability } = manifest;
  const names = new Set<string>();
  for (const { name } of ops) {
    if (pluginOf(name) !== plugin) throw new Error(`${plugin} cannot register ${name}`);
    if (names.has(name)) throw new Error(`duplicate operation ${name}`);
    names.add(name);
  }
  const schemaProblem = recipe?.schema === undefined ? null : jsonSchemaProblem(recipe.schema);
  if (schemaProblem !== null)
    throw new Error(`the recipe schema of ${plugin} is not valid: ${schemaProblem}.`);
  for (const accept of accepts ?? []) {
    const problem = acceptProblem(plugin, ops, accept);
    if (problem !== null) throw new Error(`the drop accept ${accept.label} is not valid: ${problem}.`);
  }
  if (
    capability?.requires?.some((key) => !isCapabilityKey(key)) ||
    capability?.conflictsWith?.some((key) => key !== "placeId" && !isCapabilityKey(key))
  )
    throw new Error(`the plugin ${plugin} names an unknown capability`);
  return manifest;
}

export class PluginHost {
  readonly #builtIns: ReadonlyMap<string, MachinePlugin>;
  readonly #externals = new Map<
    string,
    {
      plugin: ExternalPlugin;
      manifest: ExternalManifest;
      exposures: readonly Exposure[];
      hasExposures: boolean;
    }
  >();
  readonly #listeners = new Set<(change: HostChange) => void>();
  #lastExposures = "[]";

  constructor(builtIns: readonly MachinePlugin[]) {
    for (const plugin of builtIns) {
      const driver = plugin.capability.workload?.[0];
      if (
        MACHINE_BUILT_IN_PLUGINS.includes(plugin.name) &&
        !(driver === undefined
          ? PLACE_PROVIDERS.some((name) => name === plugin.name)
          : DRIVERS[driver].machine === plugin.name)
      )
        throw new Error(`The adapter ${plugin.name} declares the wrong target.`);
      for (const [name, handler] of Object.entries(plugin.ops)) {
        if (pluginOf(name) !== plugin.name)
          throw new Error(`${plugin.name} declares ${name} of another plugin`);
        if (MACHINE_BUILT_IN_PLUGINS.includes(plugin.name) && !validMachineOp({ name, ...handler }))
          throw new Error(`The handler for ${name} does not match its machine contract.`);
      }
    }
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
    const manifest = validateManifest(plugin);
    this.#externals.set(plugin.name, { plugin, manifest, exposures: [], hasExposures: false });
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

  /** The first of these cards whose program listens on this port of the machine, as far as kitshn knows, or null. */
  portHolder(port: number, among: (cardId: CardId) => boolean): CardId | null {
    const has = (each: { readonly cardId: CardId; readonly service: Service }) =>
      among(each.cardId) && each.service.kind === "port" && each.service.port === port;
    const services = [...this.#builtIns.values()].flatMap((plugin) => plugin.services?.() ?? []);
    const tunnels = this.exposureBuckets().flatMap(({ exposures }) =>
      exposures.flatMap((each) => (each.kind === "tunnel" ? [each] : [])),
    );
    return [...services, ...tunnels].find(has)?.cardId ?? null;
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
    const externals = [...this.#externals.values()].map(({ manifest }) => ({ ...manifest, external: true }));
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
    const external = this.#externals.get(name);
    if (external === undefined) throw new Error(`no plugin ${name} runs on this machine`);
    const spec = external.manifest.ops.find((candidate) => candidate.name === op);
    if (spec === undefined) throw new Error(`${name} has no op ${op}`);
    if (spec.mode !== mode) throw new Error(`${op} is a ${spec.mode} op, not a ${mode} op`);
    return { kind: "external", plugin: external.plugin };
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
      return {
        kind: "builtIn",
        live: route.handler.live === true,
        open: (context, io) => route.handler.open(context, io),
      };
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
