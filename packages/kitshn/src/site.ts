// Browser only. Keep this entry independent of the recipe interpreter, Node and both UI peers.
import type { Json, JsonObject } from "./index.js";

export type Scalar = string | number | boolean | null;
export interface SiteContract {
  collections: Record<string, JsonObject>;
  queries: Record<string, { params: Record<string, Scalar>; row: Record<string, Scalar> }>;
  compoundIndexes?: Record<string, readonly { where: readonly string[]; sort: "createdAt" | "updatedAt" }[]>;
  queuedHooks?: string;
  keys: string;
  hooks: Record<string, Json>;
  ops: Record<string, JsonObject>;
}
export type Name<T> = keyof T & string;
export type Key<C extends SiteContract> = C["keys"] | (string & {});
export interface Me {
  recovery?: { version: 1; actions: (Action | "row.create")[]; serverTime: number };
  signedIn: boolean;
  principalId: string | null;
  leafId: string;
  name: string | null;
  level: "view" | "use" | "control" | null;
  canView: boolean;
  canUse: boolean;
  canControl: boolean;
  passkey: boolean;
}
export interface Row<T> {
  collection: string;
  id: string;
  data: T;
  version: number;
  revision?: string;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface Page<T> {
  rows: Row<T>[];
  cursor: string | null;
  total?: number;
}
export interface List<T> {
  where?: Partial<Record<Name<T>, Scalar>>;
  sort?: "createdAt" | "updatedAt" | `data.${Name<T>}`;
  dir?: "asc" | "desc";
  limit?: number;
  cursor?: string | null;
  includeTotal?: boolean;
}
export interface Entry {
  value: Json;
  version: number;
  revision?: string;
  updatedAt: number | null;
  updatedBy: string | null;
}
export interface Presence {
  type: "presence";
  members: { principalId: string; name: string | null; sockets: number }[];
  anonymous: number;
}
export type Change =
  | Presence
  | { type: "connected" | "unavailable" }
  /** The session, the level or the person changed. `samePerson`: only the session or the level did. */
  | { type: "reset"; samePerson?: true }
  | { type: "row"; collection: string; id?: string }
  | { type: "kv"; key: string; scope: string }
  | { type: "hook"; delivery?: { id: string } }
  | { type: "receipt"; id: string }
  | { type: "upload" };
export type Condition =
  { ifVersion?: number; ifRevision?: never } | { ifRevision: string; ifVersion?: never };
export type Patch<T> = { [K in keyof T]?: Exclude<T[K], null> | ({} extends Pick<T, K> ? null : never) };
export type Action = "patch" | "delete" | "upload" | "hook" | "op";
export type QueuedHook<C extends SiteContract> = C extends { queuedHooks: infer N }
  ? N & Name<C["hooks"]>
  : Name<C["hooks"]>;
export type ActionName<C extends SiteContract, A extends Action> = A extends "op"
  ? Name<C["ops"]>
  : A extends "hook"
    ? QueuedHook<C>
    : A extends "upload"
      ? ""
      : Name<C["collections"]>;
export interface Handle<A extends Action = Action, N extends string = string> {
  readonly action: A;
  readonly name: N;
  readonly id: string;
  readonly expires: number;
}
export interface Upload {
  id: string;
  url: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdBy: string | null;
  createdAt: number;
}
export interface Delivery {
  id: string;
  hook: string;
  status: "queued" | "retrying" | "delivered" | "completed" | "failed";
  attempts: number;
  lastStatus: number | null;
  updatedAt: number;
}
export type ButtonProgress = { askId?: string; approved?: boolean } & (
  | { status: "pending"; askId: string; url: string }
  | {
      status:
        | "saved"
        | "checking"
        | "approved"
        | "denied"
        | "expired"
        | "started"
        | "completed"
        | "failed"
        | "unknown";
    }
);
export type Committed = { status: "committed"; id: string };
export type Progress<A extends Action> = A extends "op"
  ? ButtonProgress
  : | { status: "unknown" }
    | (A extends "hook"
        ? { saved: true; deliveryId: string } & (Delivery | { status: "saved" })
        : A extends "upload"
          ? | { status: "removed"; id: string }
            | { status: "committed"; upload: Upload; attachment: "attached" | "unattached" }
          : Committed);
export interface ReleaseOffer {
  from: string;
  to: string;
  update(): Promise<void>;
}
export interface ReleaseWatch {
  check(): Promise<void>;
  stop(): void;
}
export type Preserve = () => boolean | Promise<boolean>;
export type HookResult =
  | { status: "delivered"; upstreamStatus: number; body: string; truncated: boolean }
  | {
      deliveryId: string;
      status: Delivery["status"];
      onStatus: (callback: (event: Delivery) => void) => () => void;
    };
export type OpResult =
  | { status: "ok"; data: Json }
  | { status: "ask"; askId: string; url: string; wait: (everyMs?: number) => Promise<string> };
interface Writer {
  set(value: Json, opts?: Condition): Promise<Entry>;
  patch(value: Json, opts?: Condition): Promise<Entry>;
  delete(opts?: Condition): Promise<null>;
}
interface Sdk {
  onEvent(callback: (event: Change) => void): () => void;
  collection(name: string): {
    submitPatch(
      id: string,
      data: object,
      handle: Handle<"patch">,
      opts: { ifRevision: string },
    ): Promise<Committed>;
    submitDelete(id: string, handle: Handle<"delete">, opts: { ifRevision: string }): Promise<Committed>;
    add(data: JsonObject, opts?: { id?: string }): Promise<Row<JsonObject>>;
    patch(id: string, data: object, opts?: Condition): Promise<Row<JsonObject>>;
    delete(id: string, opts?: Condition): Promise<null>;
  };
  prepare<A extends Action, N extends string>(action: A, name: N): Promise<Handle<A, N>>;
  submitUpload(file: Blob, handle: Handle<"upload">, opts?: { filename?: string }): Promise<Upload>;
  cleanupUpload(id: string): Promise<null>;
  submitHook(
    name: string,
    payload: Json,
    handle: Handle<"hook">,
    opts?: { headers: Record<string, string> },
  ): Promise<Extract<HookResult, { deliveryId: string }> & { saved: true }>;
  submitOp(name: string, input: JsonObject, handle: Handle<"op">): Promise<ButtonProgress>;
  watchRelease(offer: (offer: ReleaseOffer) => void, preserve: Preserve): ReleaseWatch;
  state(): Writer;
  kv(key: string, opts?: { scope: "me" }): Writer;
  hook(name: string, payload: Json, opts?: { headers: Record<string, string> }): Promise<HookResult>;
  op(name: string, input: JsonObject): Promise<OpResult>;
  login(next?: string): void;
  logout(): void;
}

// The deployed host owns the protocol for writes, approval and socket recovery. Resolve it at runtime.
const path = "/_kitshn/sdk.js";
export const loadSdk = async (): Promise<Sdk> => (await import(/* @vite-ignore */ path)).default;

type Failure = { error?: { code: string; message: string }; login?: string };
export class SiteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly login: string | null;
  constructor(status: number, body: Failure) {
    super(body.error?.message ?? "HTTP " + status);
    this.status = status;
    this.code = body.error?.code ?? "http";
    this.login = body.login ?? null;
  }
}

// The plain SDK's getters do not take AbortSignal. Keep reads cancellable through response decoding.
async function read<T>(path: string, signal?: AbortSignal, body?: object): Promise<T> {
  const result = await fetch("/_kitshn/" + path, {
    signal: signal ?? null,
    credentials: "same-origin",
    cache: "no-store",
    ...(path === "me" ? { redirect: "manual" } : {}),
    ...(body
      ? {
          method: "POST",
          headers: { "x-kitshn-requested": "1", "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  // Access may redirect a lost session across origins or return a login page with HTTP 200.
  if (
    path === "me" &&
    (result.type === "opaqueredirect" ||
      (result.ok && !result.headers.get("content-type")?.toLowerCase().startsWith("application/json")))
  )
    throw visitorLost();
  if (!result.ok)
    throw new SiteError(result.status, ((await result.json().catch(() => null)) ?? {}) as Failure);
  try {
    return (await result.json()) as T;
  } catch (error) {
    if (path === "me") throw visitorLost();
    throw error;
  }
}

function visitorLost() {
  return new SiteError(401, { error: { code: "sign-in", message: "Sign in to check this Site again." } });
}

export interface Read<T> {
  key: readonly unknown[];
  fetch: (signal?: AbortSignal) => Promise<T>;
}
export function affected(key: readonly unknown[], event: Change) {
  const [kind, name, arg] = key;
  if (event.type === "connected" || event.type === "reset") return true;
  if (event.type === "receipt") return kind === "status" && arg === event.id;
  if (event.type === "upload") return kind === "query" || (kind === "status" && name === "upload");
  if (event.type === "hook")
    return (kind === "delivery" && name === event.delivery?.id) || (kind === "status" && name === "hook");
  if (event.type === "row")
    return (
      (kind === "status" && name === "upload") ||
      kind === "query" ||
      (name === event.collection && (kind === "list" || (kind === "row" && arg === event.id)))
    );
  if (event.type === "kv")
    return (
      kind === "query" ||
      ((kind === "kv" || kind === "state") &&
        name === event.key &&
        arg === (event.scope === "shared" ? "shared" : "me"))
    );
  return false;
}
export type Site<C extends SiteContract> = ReturnType<typeof createSite<C>>;
const enc = encodeURIComponent;
export function createSite<C extends SiteContract = SiteContract>({ live = true, sdk = loadSdk } = {}) {
  const listeners = new Set<(event: Change) => void>();
  const events = globalThis as unknown as EventTarget;
  const emit = (event: Change) => {
    // Even if only inactive TanStack entries or mutation results remain, verify the account on return.
    if (event.type === "connected") {
      void checking?.refresh();
      void me().catch(() => {});
    }
    for (const listener of listeners)
      try {
        listener(event);
      } catch (error) {
        // One broken listener must not stall an identity check or the others; report it without blocking.
        queueMicrotask(() => {
          throw error;
        });
      }
  };
  // undefined before the first check, null after an identity loss. A subsequent login needs a new socket.
  let identity: string | null | undefined;
  let generation = 0;
  // The last person who was signed in, also through the time without a session: the same person may go on.
  let person: string | undefined;
  let signedIn = false;
  // Counts how often somebody else took the place of that person.
  let people = 0;
  let verified = false;
  let stop: (() => void) | undefined;
  let connection = 0;
  let opening: Promise<void> | undefined;
  let release: (() => void) | undefined;
  function connect() {
    const current = ++connection;
    stop?.();
    stop = undefined;
    release?.();
    if (!live || !listeners.size) return;
    // Subscribe before taking the first snapshot so no update can fall in the gap.
    // If the socket stalls, allow HTTP reads and refresh when it eventually opens.
    opening = new Promise<void>((resolve) => {
      const timer = setTimeout(() => release?.(), 1000);
      release = () => {
        clearTimeout(timer);
        opening = release = undefined;
        resolve();
      };
    });
    void sdk()
      .then((client) => {
        if (current === connection)
          stop = client.onEvent((event) => {
            if (current !== connection) return;
            if (event.type === "connected" && release) return release();
            emit(event);
          });
      })
      .catch(() => {
        if (current !== connection) return;
        release?.();
        emit({ type: "unavailable" });
      });
  }
  function identify(next: string | null, principal: string | null) {
    if (identity === next) return;
    const changed = identity !== undefined;
    const replaced = principal !== null && person !== undefined && person !== principal;
    if (replaced) people++;
    person = principal ?? person;
    signedIn = principal !== null;
    identity = next;
    if (changed) {
      generation++;
      connect();
      // With no listener, keep the reset for the next watcher: it may hold data cached under the old account.
      if (!listeners.size) missedReset = true;
      emit(signedIn && !replaced ? { type: "reset", samePerson: true } : { type: "reset" });
    }
  }
  let missedReset = false;
  let checking: ReturnType<typeof checkVisitor> | undefined;
  function checkVisitor() {
    // Keep one promise for every consumer, but replace the network request on return.
    // A late reply from the previous account cannot release a pending write.
    const answer = deferred<Me>();
    let request: AbortController | undefined;
    function cancel(reason?: DOMException) {
      request?.abort(reason);
      answer.reject(request?.signal.reason);
    }
    // Each replacement request gets its own window, within an overall cap for the shared check.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = () => {
      verified = false;
      cancel(new DOMException("Checking the Site visitor timed out.", "TimeoutError"));
    };
    async function refresh() {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      clearTimeout(timer);
      timer = setTimeout(timeout, 10_000);
      try {
        const value = await read<Me>("me", signal);
        if (signal.aborted) return;
        if (typeof value?.signedIn !== "boolean") throw visitorLost();
        verified = listeners.size > 0;
        identify(
          JSON.stringify([value.principalId, value.leafId, value.signedIn, value.level, value.passkey]),
          value.signedIn ? value.principalId : null,
        );
        answer.resolve(value);
      } catch (error) {
        if (signal.aborted) return;
        verified = false;
        // Only a refusal or a sign-in answer means the visitor is gone. 408, 429, other 4xx and 5xx are transient.
        if (error instanceof SiteError && (error.status === 401 || error.status === 403))
          identify(null, null);
        answer.reject(error);
      }
    }
    const cap = setTimeout(timeout, 30_000);
    const promise = answer.promise.finally(() => {
      clearTimeout(timer);
      clearTimeout(cap);
      if (checking?.promise === promise) checking = undefined;
    });
    void refresh();
    return { cancel, refresh, promise, users: 0 };
  }
  // A mutation or an imperative read may share this check with a component that unmounts.
  function me(signal?: AbortSignal): Promise<Me> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const check = (checking ??= checkVisitor());
    check.users++;
    if (!signal) return check.promise;
    const cancel = () => {
      if (--check.users === 0 && checking === check) {
        checking = undefined;
        check.cancel();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    return check.promise.finally(() => signal.removeEventListener("abort", cancel));
  }
  let watching: AbortController | undefined;
  const focus = () => emit({ type: "connected" });
  const restore = (event: Event) => {
    if ("persisted" in event && event.persisted) focus();
  };
  function watch(listener: (event: Change) => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      events.addEventListener?.("focus", focus);
      events.addEventListener?.("pageshow", restore);
      connect();
      // Data cached while nothing watched (a loader, a restored cache) may belong to an earlier account.
      if (missedReset) {
        missedReset = false;
        listener({ type: "reset" });
      }
      // Join any check in flight, so a reader that leaves cannot cancel it before the visitor is known.
      watching = new AbortController();
      void me(watching.signal).catch(() => {});
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        events.removeEventListener?.("focus", focus);
        watching?.abort();
        watching = undefined;
        events.removeEventListener?.("pageshow", restore);
        verified = false;
        connect();
      }
    };
  }
  function resource<T>(key: readonly unknown[], get: (signal?: AbortSignal) => Promise<T>): Read<T> {
    return {
      key,
      fetch: async (signal) => {
        // While watched, focus, restoration and reconnect all start a fresh shared visitor check.
        if (!verified || checking) await me(signal);
        if (opening) await opening;
        signal?.throwIfAborted();
        const who = people;
        try {
          for (;;) {
            const before = generation;
            const value = await get(signal);
            signal?.throwIfAborted();
            if (before === generation) return value;
            if (who !== people) throw new DOMException("Account changed", "AbortError");
            // The same person with another session or level: read what they may see now.
          }
        } catch (error) {
          if (error instanceof SiteError && (error.status === 401 || error.status === 403)) await me();
          throw error;
        }
      },
    };
  }
  const reads = {
    status<A extends Action>(handle: Handle<A>) {
      return resource(["status", handle.action, handle.id, handle.name], (signal) =>
        read<Progress<A>>("recovery/check", signal, handle),
      );
    },
    deliveryStatus(id: string) {
      return resource(["delivery", id], (signal) => read<Delivery>("delivery/" + enc(id), signal));
    },
    me: { key: ["me"], fetch: me } as Read<Me>,
    list<N extends Name<C["collections"]>>(name: N, options: List<C["collections"][N]> = {}) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options))
        if (v != null) params.set(k, k === "where" ? JSON.stringify(v) : String(v));
      return resource(["list", name, options], (signal) =>
        read<Page<C["collections"][N]>>("data/" + enc(name) + "?" + params, signal),
      );
    },
    row<N extends Name<C["collections"]>>(name: N, id: string) {
      return resource(["row", name, id], (signal) =>
        read<Row<C["collections"][N]>>("data/" + enc(name) + "/" + enc(id), signal),
      );
    },
    kv(key: Key<C>, scope: "me" | "shared" = "shared") {
      return resource(["kv", key, scope], async (signal) => {
        try {
          return await read<Entry>((scope === "me" ? "kv/me/" : "kv/") + enc(key), signal);
        } catch (error) {
          if (error instanceof SiteError && error.status === 404 && error.code === "not-found")
            return { value: null, version: 0, updatedAt: null, updatedBy: null };
          throw error;
        }
      });
    },
    state: resource(["state", "state", "shared"], (signal) => read<Entry>("state", signal)),
    query<N extends Name<C["queries"]>>(name: N, params: C["queries"][N]["params"]) {
      return resource(["query", name, params], (signal) =>
        read<{ rows: C["queries"][N]["row"][]; truncated: boolean }>("query/" + enc(name), signal, {
          params,
        }),
      );
    },
  };
  async function write<T>(send: (client: Sdk) => Promise<T>, event?: Change) {
    const who = people;
    const author = signedIn;
    // The first load of the SDK can take long, so the check of the person comes last and nothing waits after it.
    const client = await sdk();
    await me();
    if (who !== people) throw new Error("Account changed. Review the action before sending.");
    // The session ended after the start of this write, so it would go out without its author.
    if (author && !signedIn) throw visitorLost();
    const result = await send(client);
    if (who !== people) throw new Error("Account changed. Check the result before retrying.");
    if (event) emit(event);
    return result;
  }
  async function submit<T>(handle: Handle, send: (client: Sdk) => Promise<T>, event?: Change) {
    try {
      return await write(send, event);
    } finally {
      emit({ type: "receipt", id: handle.id });
    }
  }
  function writer(get: (client: Sdk) => Writer, key: string, scope: string) {
    const event = { type: "kv" as const, key, scope };
    return {
      set: (value: Json, opts?: Condition) => write((client) => get(client).set(value, opts), event),
      patch: (value: Json, opts?: Condition) => write((client) => get(client).patch(value, opts), event),
    };
  }
  return {
    // Preserve the recipe type when an adapter infers C from this client. No schema ships to the browser.
    ...({} as { readonly contract?: C }),
    reads,
    watch,
    me,
    live,
    prepare<A extends Action, N extends ActionName<C, A> = ActionName<C, A>>(
      action: A,
      ...args: A extends "upload" ? [] : [name: N]
    ) {
      return write((client) => client.prepare(action, (args[0] ?? "") as N));
    },
    status: <A extends Action>(handle: Handle<A>, signal?: AbortSignal) => reads.status(handle).fetch(signal),
    deliveryStatus: (id: string, signal?: AbortSignal) => reads.deliveryStatus(id).fetch(signal),
    submitUpload: (file: Blob, handle: Handle<"upload">, opts?: { filename?: string }) =>
      submit(handle, (client) => client.submitUpload(file, handle, opts), { type: "upload" }),
    cleanupUpload: (id: string) => write((client) => client.cleanupUpload(id), { type: "upload" }),
    submitHook: <N extends QueuedHook<C>>(
      name: N,
      payload: C["hooks"][N],
      handle: Handle<"hook", NoInfer<N>>,
      opts?: { headers: Record<string, string> },
    ) => submit(handle, (client) => client.submitHook(name, payload, handle, opts)),
    submitOp: <N extends Name<C["ops"]>>(name: N, input: C["ops"][N], handle: Handle<"op", NoInfer<N>>) =>
      submit(handle, (client) => client.submitOp(name, input, handle)),
    watchRelease: async (offer: (next: ReleaseOffer) => void, preserve: Preserve) =>
      (await sdk()).watchRelease(offer, preserve),
    collection<N extends Name<C["collections"]>>(name: N) {
      type Data = C["collections"][N];
      const event = { type: "row" as const, collection: name };
      return {
        list: (options?: List<Data>, signal?: AbortSignal) => reads.list(name, options).fetch(signal),
        get: (id: string, signal?: AbortSignal) => reads.row(name, id).fetch(signal),
        submitPatch: (
          id: string,
          patch: Patch<Data>,
          handle: Handle<"patch", N>,
          opts: { ifRevision: string },
        ) =>
          submit(handle, (client) => client.collection(name).submitPatch(id, patch, handle, opts), {
            ...event,
            id,
          }),
        submitDelete: (id: string, handle: Handle<"delete", N>, opts: { ifRevision: string }) =>
          submit(handle, (client) => client.collection(name).submitDelete(id, handle, opts), {
            ...event,
            id,
          }),
        add: (data: Data, opts?: { id?: string }) =>
          write((client) => client.collection(name).add(data, opts) as Promise<Row<Data>>, event),
        patch: (id: string, data: Patch<Data>, opts?: Condition) =>
          write((client) => client.collection(name).patch(id, data, opts) as Promise<Row<Data>>, {
            ...event,
            id,
          }),
        delete: (id: string, opts?: Condition) =>
          write((client) => client.collection(name).delete(id, opts), { ...event, id }),
      };
    },
    state: () => ({ ...writer((client) => client.state(), "state", "shared"), get: reads.state.fetch }),
    kv(key: Key<C>, scope: "me" | "shared" = "shared") {
      const get = (client: Sdk) => client.kv(key, scope === "me" ? { scope } : undefined);
      return {
        ...writer(get, key, scope),
        get: reads.kv(key, scope).fetch,
        delete: (opts?: Condition) => write((client) => get(client).delete(opts), { type: "kv", key, scope }),
      };
    },
    query<N extends Name<C["queries"]>>(name: N, params: C["queries"][N]["params"], signal?: AbortSignal) {
      return reads.query(name, params).fetch(signal);
    },
    hook: <N extends Name<C["hooks"]>>(
      name: N,
      payload: C["hooks"][N],
      opts?: { headers: Record<string, string> },
    ) => write((client) => client.hook(name, payload, opts)),
    op: <N extends Name<C["ops"]>>(name: N, input: C["ops"][N]) => write((client) => client.op(name, input)),
    login: async (next?: string) => (await sdk()).login(next),
    logout: async () => (await sdk()).logout(),
  };
}

/** `Promise.withResolvers`, for browsers before Safari 17.4. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Both adapters accept a single mutation argument. Never allocate a new handle on a retry.
export function recoveryMutations<C extends SiteContract>(site: Site<C>) {
  return {
    patch:
      <N extends Name<C["collections"]>>(name: N) =>
      ({
        id,
        patch,
        handle,
        ifRevision,
      }: {
        id: string;
        patch: Patch<C["collections"][N]>;
        handle: Handle<"patch", N>;
        ifRevision: string;
      }) =>
        site.collection(name).submitPatch(id, patch, handle, { ifRevision }),
    delete:
      <N extends Name<C["collections"]>>(name: N) =>
      ({ id, handle, ifRevision }: { id: string; handle: Handle<"delete", N>; ifRevision: string }) =>
        site.collection(name).submitDelete(id, handle, { ifRevision }),
    upload: ({ file, handle, filename }: { file: Blob; handle: Handle<"upload">; filename?: string }) =>
      site.submitUpload(file, handle, filename === undefined ? undefined : { filename }),
    hook:
      <N extends QueuedHook<C>>(name: N) =>
      ({
        payload,
        handle,
        headers,
      }: {
        payload: C["hooks"][N];
        handle: Handle<"hook", N>;
        headers?: Record<string, string>;
      }) =>
        site.submitHook(name, payload, handle, headers ? { headers } : undefined),
    op:
      <N extends Name<C["ops"]>>(name: N) =>
      ({ input, handle }: { input: C["ops"][N]; handle: Handle<"op", N> }) =>
        site.submitOp(name, input, handle),
  };
}
