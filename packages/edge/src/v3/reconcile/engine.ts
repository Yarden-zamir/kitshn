// WP2.2: the single Cloudflare reconciler (docs/v3/architecture.md section 1.1). It is the sole writer of DNS, tunnel
// ingress, Worker routes and Access. It diffs the plan against `cf_objects` and makes the fewest calls that close the
// gap, so a run with nothing to do makes no call and no SQLite write.
import { isRecord } from "@kitshn/core";
import {
  PROBLEM_EFFECTS,
  cardTarget,
  inheritanceChain,
  type Graph,
  type PauseMode,
  type ProblemEffect,
} from "@kitshn/core/client";
import { LOGIN_PASSKEY_PATH } from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import type { CfObject, Json, Wire } from "../db/store.ts";
import type { LoginMethods } from "./login-methods.ts";
import type { AccessPolicyListing } from "./plan.ts";
import { ACCESS_KIND as LEGACY_ACCESS_KIND } from "../kernel/kinds.ts";
import {
  ACCESS_NAME_PREFIX,
  CF_KINDS,
  type CfKind,
  type CloudflaredRule,
  type AccessAppListing,
  type DesiredCfObject,
  type IngressBody,
  isSignedInPolicy,
} from "./plan.ts";

/** The Worker that holds the address of a DNS record, and whether kitshn takes the address over by itself. */
const AddressHolder = Schema.Struct({
  worker: Schema.String,
  takeover: Schema.Boolean,
  /** kitshn is ready to serve the address, so an owner may let it take the address over (kernel/takeover.ts). */
  offer: Schema.optionalKey(Schema.Literal(true)),
});
type AddressHolder = typeof AddressHolder.Type;
/** An Access application that kitshn did not make, on an address that kitshn wants to guard. `alone`: it has no other one. */
export const ForeignGuard = Schema.Struct({
  name: Schema.String,
  address: Schema.String,
  alone: Schema.Boolean,
});
type ForeignGuard = typeof ForeignGuard.Type;

/** A refusal or an unclear answer of the Cloudflare API. Status 0 means no answer at all. */
export class CfApiError extends Error {
  override readonly name = "CfApiError";
  constructor(
    readonly status: number,
    message: string,
    readonly retry: "normal" | "soon" | "resume" = "normal",
    readonly holder?: AddressHolder,
    readonly guard?: ForeignGuard,
  ) {
    super(message);
  }
}

export type ResolvedAppBody = Omit<Extract<DesiredCfObject, { kind: "access_app" }>["body"], "policyKeys"> & {
  readonly policies: ReadonlyArray<{ readonly id: string; readonly precedence: number }>;
};
/** The ingress as cloudflared takes it, with the AUD of each check in place of its application key. */
export type ResolvedIngressBody = { readonly tunnelId: string; readonly ingress: readonly CloudflaredRule[] };
/**
 * What the engine sends: the plan's body, with the Cloudflare ids of an app's policies in place of their keys, and
 * ingress checks with the AUDs that Cloudflare holds.
 */
export type CfRequest =
  | Exclude<DesiredCfObject, { kind: "access_app" | "tunnel_ingress" }>
  | { readonly kind: "access_app"; readonly key: string; readonly body: ResolvedAppBody }
  | { readonly kind: "tunnel_ingress"; readonly key: string; readonly body: ResolvedIngressBody };

/** The addresses that owners let kitshn detach from a Worker that it did not make (kernel/takeover.ts). */
export interface ApprovedTakeovers {
  approved(hostname: string, script: string): boolean;
  /** Ends the approval, just before the call that detaches: a lost answer or a later run never detaches again. */
  spend(hostname: string): void;
}

/** The Cloudflare API, injected so the engine runs without real calls. Count nested conflict recovery calls too (K-406). */
export interface CfApiClient {
  /** Read account defaults or live settings through the run budget before an app write. */
  prepareLogin?(id: string | null, read: <T>(run: () => Promise<T>) => Promise<T>): Promise<LoginMethods>;
  /** Creates the object when `id` is null, else replaces it in place. `aud` is "" for anything but an app. */
  put(
    request: CfRequest,
    id: string | null,
    login?: LoginMethods,
    recovery?: {
      call: <T>(run: () => Promise<T>, read?: boolean, required?: number) => Promise<T>;
      served: () => boolean;
      unclaimed: (script: string) => boolean;
      paused: () => boolean;
      takeovers: ApprovedTakeovers;
      reservedHosts: ReadonlySet<string>;
    },
  ): Promise<{ readonly id: string; readonly aud: string }>;
  /** `applied` is the last body that Cloudflare accepted; it names the zone or tunnel of the object. */
  remove(kind: CfKind, id: string, applied: Json | null): Promise<void>;
  /** K-409: ends every session of one Access application. */
  revokeSessions(appId: string): Promise<void>;
  /** K-1623: every Access application of the account, also those that kitshn did not make. */
  listAccessApps(): Promise<readonly AccessAppListing[]>;
  /** #348: the live configuration of a tunnel as Cloudflare answers it. The caller checks its shape. */
  readTunnel(tunnelId: string): Promise<unknown>;
  /** K-1723: every reusable Access policy of the account, also those that kitshn did not make. */
  listAccessPolicies(): Promise<readonly AccessPolicyListing[]>;
  /** The Worker of this name, and whether kitshn made it for a page. null: the name is free. */
  pageWorker(script: string): Promise<{ readonly id: string; readonly ours: boolean } | null>;
}

/** An Access application with a kitshn name as Cloudflare lists it (#348). */
export type KitshnAppListing = {
  readonly id: string;
  readonly aud: string;
  readonly name: string;
  readonly domain: string;
};

/** The `cf_objects` rows, injected so the engine runs without SQLite (`sqlCfObjectStore` is the real one). */
export interface CfObjectStore {
  get(kind: string, key: string): CfObject | null;
  list(kind: string): readonly CfObject[];
  put(object: CfObject): void;
  remove(kind: string, key: string): void;
}

/** K-406: one run makes at most this many calls, under the 50 subrequests of the free plan. */
export const CALLS_PER_RUN = 40;
const MINUTE = 60_000;
/** An unclear answer retries after 1 minute, doubling, at most each hour. A refusal retries each hour. */
export const BACKOFF_BASE_MS = MINUTE;
export const BACKOFF_MAX_MS = 60 * MINUTE;

// Only explicit provider refusals establish that a create did not take effect.
const refusedStatuses = new Set([400, 401, 403, 404, 405, 409, 410, 413, 415, 422, 429]);
const isTransient = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;
/** Cloudflare said no, and the same again would get the same answer. */
export const isRefusal = (status: number) => refusedStatuses.has(status) && !isTransient(status);
export const backoffMs = (status: number, attempts: number) =>
  isTransient(status) ? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempts - 1)) : BACKOFF_MAX_MS;

/** `applied` of a row: the object in Cloudflare. The importer of WP1.4 writes the same shape without `revoke`. */
const Applied = Schema.Struct({
  id: Schema.String,
  aud: Schema.String,
  body: Schema.Unknown,
  /** K-409: the sessions of this application still need to end. */
  revoke: Schema.optionalKey(Schema.Boolean),
});
type Applied = {
  readonly id: string;
  readonly aud: string;
  readonly body: Json | null;
  readonly revoke: boolean;
};

/** The `error` column holds JSON, so the backoff survives a restart. A plain text error (v2) counts as one try. */
const RowError = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.String,
    attempts: Schema.Number,
    refused: Schema.optionalKey(Schema.Literal(true)),
    /** A write got no clear answer since the last one that succeeded: Cloudflare can hold its body, or `applied`. */
    unclear: Schema.optionalKey(Schema.Literal(true)),
    /** When the failure began. An older kitshn stored neither this nor the effect. */
    since: Schema.optionalKey(Schema.Number),
    effect: Schema.optionalKey(Schema.Literals(PROBLEM_EFFECTS)),
    holder: Schema.optionalKey(AddressHolder),
    guard: Schema.optionalKey(ForeignGuard),
    /** Cloudflare says that the object of `applied` is gone. Only for the effect: `applied` still decides each write. */
    gone: Schema.optionalKey(Schema.Literal(true)),
  }),
);
type RowError = typeof RowError.Type;

/** The first retries often repair a failure, so nobody hears of it before this time. */
const QUIET_MS = 5 * MINUTE;
/** Until when kitshn may still repair a failure by itself. null: it needs a person, or it opens access. */
export function quietUntil(error: RowError, retryAt: number | null): number | null {
  if (error.since === undefined || error.effect === "exposed" || retryAt === null) return null;
  // A takeover waits for the route of the address, which can take one more retry.
  if (error.holder?.takeover) return error.since + 2 * BACKOFF_MAX_MS;
  return error.refused ? null : error.since + QUIET_MS;
}

export const decodeError = (text: string | null): RowError | null =>
  text === null
    ? null
    : (Option.getOrNull(Schema.decodeUnknownOption(RowError)(text)) ?? { message: text, attempts: 1 });

interface Row {
  readonly kind: CfKind;
  readonly key: string;
  storedDesired: Json | null;
  desired: DesiredCfObject | null;
  applied: Applied | null;
  error: RowError | null;
  retryAt: number | null;
  /** See `RowError`. */
  gone: boolean;
  /** The row needs a write to the store. */
  dirty: boolean;
  /** The row's `applied` is unreadable; the engine leaves its object alone. */
  broken: boolean;
  /** #348: the plan holds this tunnel or DNS record, so the engine neither writes nor deletes it in this run. */
  held: boolean;
}

const rowId = (kind: string, key: string) => `${kind}\n${key}`;

/** Deep equality of JSON values, regardless of key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => left[key] !== undefined);
  if (keys.length !== Object.keys(right).filter((key) => right[key] !== undefined).length) return false;
  return keys.every((key) => sameJson(left[key], right[key]));
}

const asJson = (value: unknown) => value as Json;
const field = (body: Json | null, name: string): Json | undefined =>
  isRecord(body) ? body[name] : undefined;
const policyIds = (body: Json | null): string[] => {
  const policies = field(body, "policies");
  return Array.isArray(policies)
    ? policies.flatMap((policy) => {
        const id = field(policy, "id");
        return typeof id === "string" ? [id] : [];
      })
    : [];
};
const isAccess = (kind: CfKind) => kind === "access_app" || kind === "access_policy";
const isKitshnName = (body: Json | null) => {
  const name = field(body, "name");
  return typeof name === "string" && name.startsWith(ACCESS_NAME_PREFIX);
};

/**
 * The hostnames that an Access app body guards: its `domain` and each `destinations` URI. The `kitshn sessions` app
 * guards every exposed session host, and names only the first one in `domain`.
 */
export function appHostnames(body: Json | null): string[] {
  const domain = field(body, "domain");
  const destinations = field(body, "destinations");
  const uris = Array.isArray(destinations)
    ? destinations.flatMap((destination) => {
        const uri = field(destination, "uri");
        return typeof uri === "string" ? [uri] : [];
      })
    : [];
  return [...new Set([...(typeof domain === "string" ? [domain] : []), ...uris])];
}

export const ingressHosts = (body: Json | null): string[] => {
  const ingress = field(body, "ingress");
  return Array.isArray(ingress)
    ? ingress.flatMap((rule) => {
        const hostname = field(rule, "hostname");
        return typeof hostname === "string" ? [hostname] : [];
      })
    : [];
};
const worstEffect = (effects: readonly ProblemEffect[]): ProblemEffect =>
  PROBLEM_EFFECTS.find((effect) => effects.includes(effect)) ?? "stale";

/**
 * K-409: a policy write lowers access when it drops an include rule or changes anything but the include list. The
 * policy of a Wire to `Anyone who signs in` only opens and closes with the seats, which takes nothing from who is in.
 */
function lowersPolicy(key: string, before: Json | null, after: Json): boolean {
  if (before === null || isSignedInPolicy(key)) return false;
  const rules = (body: Json | null) => {
    const include = field(body, "include");
    return Array.isArray(include) ? include : [];
  };
  const { include: _a, ...restBefore } = before as Record<string, Json>;
  const { include: _b, ...restAfter } = after as Record<string, Json>;
  if (!sameJson(restBefore, restAfter)) return true;
  return rules(before).some((rule) => !rules(after).some((kept) => sameJson(rule, kept)));
}

export interface ReconcileInput {
  readonly desired: readonly DesiredCfObject[];
  readonly store: CfObjectStore;
  readonly client: CfApiClient;
  readonly now: number;
  readonly scriptOwners?: (script: string) => readonly string[];
  readonly takeovers?: ApprovedTakeovers;
  readonly pauseMode?: () => PauseMode;
  readonly reservedHosts?: ReadonlySet<string>;
  readonly maxCalls?: number;
  /** A single-effect checkpoint may also spend the remaining run budget on prerequisite reads. */
  readonly maxWithReads?: number;
  /** Only for single-call runs. A 404 must trigger replanning before any replacement create. */
  readonly beforeCreate?: (request: CfRequest) => void;
  /** Card ids whose Access applications must end their sessions (K-409 on Wire expiry). */
  readonly revokeCards?: readonly string[];
  /** #348: tunnel ids whose ingress stays as it is in this run (`Plan.heldTunnels`). */
  readonly heldTunnels?: readonly string[];
  /** #348: hostnames whose DNS record stays as it is in this run (`Plan.keptHostnames`). */
  readonly keptHostnames?: readonly string[];
  /**
   * #348: the Access applications with a kitshn name in Cloudflare. A desired app with no row adopts the one of its
   * name and domain, so a create never fails on a domain that Cloudflare holds already.
   */
  readonly kitshnApps?: readonly KitshnAppListing[];
}

export interface ReconcileResult {
  readonly effects: number;
  readonly calls: number;
  /** The earliest time this needs another run, for the single DO alarm. `now` when the call budget ran out. */
  readonly nextRetryAt: number | null;
  /** Every object equals its plan and no revoke waits. */
  readonly settled: boolean;
  /**
   * DNS, Worker routes and an application that Cloudflare refused to make belong to individual hosts. Access revocation
   * and tunnel changes still block all moves.
   */
  readonly routesSettled: (hosts: readonly string[]) => boolean;
  /**
   * The keys of the applications that Cloudflare refused to make, when nothing else waits: every card without one is
   * complete. null: something else waits too.
   */
  readonly unguarded: readonly string[] | null;
}

class OutOfCalls extends Error {}

/** Cloudflare refuses a second application for one address. */
const isTaken = (error: unknown): error is CfApiError =>
  error instanceof CfApiError && /\b11010\b|application_already_exists/.test(error.message);
/** The lowercase addresses that a listed application guards. Cloudflare answers null for an empty list. */
export const listedHosts = ({ domain, self_hosted_domains, destinations }: AccessAppListing): string[] => [
  ...new Set(
    [domain, ...(self_hosted_domains ?? []), ...(destinations ?? []).map(({ uri, type }) => uri ?? type)]
      .filter((host) => host !== "")
      .map((host) => host.toLowerCase()),
  ),
];

/** Brings Cloudflare to the plan. Transient failures go into `error` and `retry_at`; the run itself never throws them. */
export async function reconcile({
  desired,
  store,
  client,
  now,
  reservedHosts = new Set<string>(),
  scriptOwners,
  takeovers = { approved: () => false, spend: () => {} },
  pauseMode,
  maxCalls = CALLS_PER_RUN,
  maxWithReads = maxCalls,
  beforeCreate,
  revokeCards = [],
  heldTunnels = [],
  keptHostnames = [],
  kitshnApps = [],
}: ReconcileInput): Promise<ReconcileResult> {
  if (beforeCreate && maxCalls !== 0 && maxCalls !== 1)
    throw new Error("Create checkpoints require a single-call budget");
  const kept = new Set(keptHostnames.map((hostname) => hostname.toLowerCase()));
  const isHeld = (kind: CfKind, key: string) =>
    (kind === "tunnel_ingress" && heldTunnels.includes(key)) ||
    (kind === "dns" && kept.has(key.toLowerCase()));
  const rows = new Map<string, Row>();
  for (const kind of CF_KINDS)
    for (const object of store.list(kind)) {
      const applied = object.applied === null ? null : Schema.decodeUnknownOption(Applied)(object.applied);
      const broken = applied !== null && applied._tag === "None";
      rows.set(rowId(kind, object.key), {
        kind,
        key: object.key,
        storedDesired: object.desired,
        desired: null,
        applied:
          applied === null || applied._tag === "None"
            ? null
            : {
                ...applied.value,
                body: asJson(applied.value.body ?? null),
                revoke: applied.value.revoke ?? false,
              },
        error: decodeError(object.error),
        retryAt: object.retryAt,
        gone: decodeError(object.error)?.gone === true,
        dirty: false,
        broken,
        held: isHeld(kind, object.key),
      });
    }

  for (const object of desired) {
    const id = rowId(object.kind, object.key);
    let row = rows.get(id);
    if (row?.desired) throw new Error(`The plan has ${object.kind} ${object.key} twice`);
    if (row === undefined) {
      row = {
        kind: object.kind,
        key: object.key,
        storedDesired: null,
        desired: null,
        applied: null,
        error: null,
        retryAt: null,
        gone: false,
        dirty: true,
        broken: false,
        held: false,
      };
      rows.set(id, row);
      if (object.kind === "access_app" && !provesPasskey(object.body.domain)) {
        adopt(store, row);
        if (row.applied === null) adoptListed(row, object.body, kitshnApps, rows);
      }
    }
    if (isHeld(object.kind, object.key))
      throw new Error(`The plan holds ${object.kind} ${object.key} and wants it too`);
    row.desired = object;
  }
  // Another card took the address before the application of the first one went. Cloudflare refuses a second application for
  // it, and the first one would stay as long as the address is there. So the new card gets it, without its old sessions.
  for (const row of rows.values()) {
    if (row.kind !== "access_app" || !row.desired || row.applied || row.broken) continue;
    const domain = field(asJson(row.desired.body), "domain");
    const old = [...rows.values()].find(
      (each) =>
        each.kind === "access_app" && !each.desired && field(each.applied?.body ?? null, "domain") === domain,
    );
    if (!old) continue;
    Object.assign(row, {
      applied: { ...old.applied, revoke: true },
      error: null,
      retryAt: null,
      dirty: true,
    });
    Object.assign(old, { applied: null, error: null, retryAt: null, dirty: true });
  }
  // Self-heal any access_app row whose stored AUD drifted from the live Access app of the same id (for example after
  // a 404 recreation prior to the AUD fix), so the tunnel_ingress phase updates audTag in the same run.
  if (kitshnApps.length > 0) {
    const audById = new Map(kitshnApps.map((app) => [app.id, app.aud]));
    for (const row of rows.values()) {
      if (row.kind !== "access_app" || row.applied === null) continue;
      const liveAud = audById.get(row.applied.id);
      if (liveAud !== undefined && liveAud !== "" && liveAud !== row.applied.aud) {
        row.applied = { ...row.applied, aud: liveAud };
        row.dirty = true;
      }
    }
  }
  // #348: a record that no plan wants and that points at a held tunnel stays too, also when the plan knows no
  // hostname of that tunnel (the plugins of its cards name none in their bodies).
  const heldTargets = new Set(heldTunnels.map((tunnelId) => `${tunnelId}.cfargotunnel.com`));
  for (const row of rows.values()) {
    const content = field(row.applied?.body ?? null, "content");
    if (row.kind === "dns" && row.desired === null && typeof content === "string" && heldTargets.has(content))
      row.held = true;
  }

  for (const row of rows.values()) {
    if (row.held) continue;
    const body = row.desired === null ? null : asJson(row.desired.body);
    // K-407: a change of the plan clears the failure and its backoff, so the new body goes out at once. An unclear
    // answer stays until a write succeeds: the plan can be back at `applied` while Cloudflare holds the body in between.
    if (!sameJson(row.storedDesired, body)) {
      row.storedDesired = body;
      row.error = row.error?.unclear ? { ...row.error, attempts: 0 } : null;
      row.retryAt = null;
      row.dirty = true;
    }
  }
  for (const cardId of revokeCards)
    for (const row of rows.values())
      if (
        row.kind === "access_app" &&
        row.key.startsWith(`${cardId}:`) &&
        row.applied &&
        !row.applied.revoke
      ) {
        row.applied = { ...row.applied, revoke: true };
        row.dirty = true;
      }

  let calls = 0;
  let outOfCalls = false;
  let effects = 0;
  const call = async <T>(run: () => Promise<T>, read = false, required = 1): Promise<T> => {
    if (effects + required > maxCalls || calls + required > Math.min(maxWithReads, CALLS_PER_RUN))
      throw new OutOfCalls();
    if (!read) effects++;
    calls += 1;
    return run();
  };
  /** A retry keeps the time when the failure began, also when nobody knows it. */
  const began = ({ error }: Row) =>
    error === null ? { since: now } : error.since === undefined ? {} : { since: error.since };
  const fail = (row: Row, message: string, retryAt: number | null) => {
    if (row.error?.message === message && row.retryAt === retryAt) return;
    row.error = { message, attempts: (row.error?.attempts ?? 0) + 1, ...began(row) };
    row.retryAt = retryAt;
    row.dirty = true;
  };
  /**
   * One step of one row. A step that waits for its retry time, or for a call budget, does nothing. `writes`: it changes
   * the object in Cloudflare, so nobody knows what is there when the answer gets lost.
   */
  const attempt = async (row: Row, step: () => Promise<void>, writes = true) => {
    if (row.broken || outOfCalls || (row.retryAt !== null && row.retryAt > now)) return;
    // K-408: kitshn never changes, deletes or revokes an Access object that it did not name.
    if (isAccess(row.kind) && row.applied !== null && !isKitshnName(row.applied.body)) {
      fail(
        row,
        `Refused: the Access object ${row.applied.id} has no name that starts with "${ACCESS_NAME_PREFIX}"`,
        null,
      );
      return;
    }
    try {
      await step();
      row.gone = false;
      if (row.error !== null || row.retryAt !== null) {
        row.error = null;
        row.retryAt = null;
      }
      row.dirty = true;
    } catch (error) {
      if (error instanceof OutOfCalls) {
        outOfCalls = true;
        return;
      }
      if (!(error instanceof CfApiError)) throw error;
      const attempts = (row.error?.attempts ?? 0) + 1;
      // No answer says nothing about who holds the address, unless kitshn may have detached it just now.
      const unheard = isTransient(error.status) && error.retry !== "soon";
      const holder = error.holder ?? (unheard ? row.error?.holder : undefined);
      const refused = refusedStatuses.has(error.status);
      row.error = {
        message: error.message,
        attempts,
        ...(refused ? { refused: true as const } : {}),
        // An application of somebody else has the address, so no lost answer made one of kitshn there.
        ...(!error.guard && (row.error?.unclear || (writes && !refused)) ? { unclear: true as const } : {}),
        ...began(row),
        ...(holder ? { holder } : {}),
        ...(error.guard ? { guard: error.guard } : {}),
        ...(row.gone ? { gone: true as const } : {}),
      };
      row.retryAt =
        error.retry === "resume"
          ? null
          : now + (error.retry === "soon" ? BACKOFF_BASE_MS : backoffMs(error.status, attempts));
      row.dirty = true;
    }
  };
  /** The refusal, with the name of the application that has the address, if kitshn did not make it. */
  const namesGuard = async (body: ResolvedAppBody, taken: CfApiError) => {
    const listed = await call(() => client.listAccessApps(), true).catch((error: unknown) => {
      if (error instanceof CfApiError) return [];
      throw error;
    });
    for (const address of appHostnames(asJson(body)))
      for (const app of listed) {
        const hosts = listedHosts(app);
        if (app.name.startsWith(ACCESS_NAME_PREFIX) || !hosts.includes(address.toLowerCase())) continue;
        const text = `The Access application ${JSON.stringify(app.name)} guards ${address}, and kitshn did not make it.`;
        const guard = { name: app.name, address, alone: hosts.length === 1 };
        return new CfApiError(taken.status, text, "normal", undefined, guard);
      }
    return taken;
  };
  /**
   * Whoever has a token of the application on the passkey path has shown a passkey (`accessAudiences`). An application
   * that no row owns may have let people in without one, and its audience stays when its policies change. So kitshn
   * removes it, only by its own name, and the new one gets another audience.
   */
  const removeUnowned = async (body: ResolvedAppBody) => {
    const listed = (await call(() => client.listAccessApps(), true)).flatMap(({ id, ...app }) =>
      id === undefined ? [] : [{ ...app, id }],
    );
    const app = listedApp(body, listed, rows);
    if (app) await call(() => client.remove("access_app", app.id, null));
    return app !== undefined;
  };
  /** Replaces in place; an object that is gone from Cloudflare (404) is made again. */
  const put = async (row: Row, request: CfRequest) => {
    const id = row.applied?.id ?? null;
    const write = async (target: string | null) => {
      const login =
        request.kind === "access_app"
          ? await client.prepareLogin?.(target, (run) => call(run, true))
          : undefined;
      return call(() => {
        if (target === null) beforeCreate?.(request);
        return client.put(request, target, login, {
          call,
          reservedHosts,
          served: () => serves(request),
          unclaimed: (script) => scriptOwners?.(script).length === 0,
          paused: () => pauseMode?.() !== "off",
          takeovers,
        });
      });
    };
    const create = async () => {
      try {
        return await write(null);
      } catch (error) {
        if (request.kind !== "access_app" || beforeCreate || !isTaken(error)) throw error;
        if (provesPasskey(request.body.domain) && (await removeUnowned(request.body))) return write(null);
        throw await namesGuard(request.body, error);
      }
    };
    if (id === null) return create();
    try {
      return await write(id);
    } catch (error) {
      if (!(error instanceof CfApiError) || error.status !== 404) throw error;
      if (beforeCreate) throw new OutOfCalls();
      row.gone = true;
      // Somebody made it again since, for example before an older copy of kitshn came back. Two on one domain fail.
      const again =
        request.kind === "access_app" && !provesPasskey(request.body.domain)
          ? listedApp(request.body, kitshnApps, rows)
          : undefined;
      return again ? write(again.id) : create();
    }
  };
  const remove = async (row: Row, applied: Applied) => {
    try {
      await call(() => client.remove(row.kind, applied.id, applied.body));
    } catch (error) {
      if (!(error instanceof CfApiError) || error.status !== 404) throw error;
    }
    row.applied = null;
  };

  const ofKind = (kind: CfKind) =>
    [...rows.values()]
      .filter((row) => row.kind === kind)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const policyRow = (key: string) => rows.get(rowId("access_policy", key));
  const appsUsing = (policyId: string) =>
    ofKind("access_app").filter((app) => policyIds(app.applied?.body ?? null).includes(policyId));
  /** The app body with policy ids, or null while one of its policies has no id yet (the app waits, fails closed). */
  const resolve = (object: Extract<DesiredCfObject, { kind: "access_app" }>): ResolvedAppBody | null => {
    const ids = object.body.policyKeys.map((key) => policyRow(key)?.applied?.id ?? null);
    if (ids.some((id) => id === null)) return null;
    const { policyKeys: _, ...rest } = object.body;
    return { ...rest, policies: ids.map((id, index) => ({ id: id as string, precedence: index + 1 })) };
  };
  /**
   * K-603: whether the app of this key lets everyone in, as Cloudflare holds it now. null: unknown, because the app or
   * one of its policies is not made yet.
   */
  const appliedBypass = (key: string): boolean | null => {
    const app = rows.get(rowId("access_app", key))?.applied ?? null;
    if (app === null) return null;
    const decisions = policyIds(app.body).map((id) => {
      const policy = ofKind("access_policy").find((row) => row.applied?.id === id);
      return policy?.applied ? field(policy.applied.body, "decision") : undefined;
    });
    if (decisions.some((decision) => decision === undefined)) return null;
    return decisions.includes("bypass");
  };
  /**
   * K-603: the ingress with the check of each rule. A kitshn app gets its check only once Cloudflare holds it with no
   * Bypass, because a check in front of an app that lets everyone in would refuse each visitor. A rule whose check
   * cannot be built yet goes without it, and `pending` says why; the hostname never leaves the tunnel for this.
   */
  const resolveIngress = (body: IngressBody): { body: ResolvedIngressBody; pending: string[] } => {
    const pending: string[] = [];
    const ingress = body.ingress.map(({ check, origin, ...rule }): CloudflaredRule => {
      const { access: held, ...settings } = origin ?? {};
      let aud: string | null = null;
      let missing: string | null = null;
      if (check !== null && "aud" in check) aud = check.aud;
      else if (check !== null) {
        const bypass = appliedBypass(check.app);
        const known = rows.get(rowId("access_app", check.app))?.applied?.aud ?? "";
        if (bypass === false && known !== "") aud = known;
        else if (bypass === null || known === "")
          missing = "its Access application or its audience is not known yet";
      }
      if (aud !== null && body.teamName === null) {
        missing = "the Access team name is unknown";
        aud = null;
      }
      // A kept rule never loses the check that it has now for one that kitshn cannot build yet.
      const keeps = held !== undefined && (missing !== null || (aud !== null && held.audTag.includes(aud)));
      if (missing !== null && !keeps) pending.push(`${rule.hostname}: ${missing}`);
      const originRequest = {
        ...settings,
        ...(keeps
          ? { access: held }
          : aud === null || body.teamName === null
            ? {}
            : { access: { required: true, teamName: body.teamName, audTag: [aud] } }),
      };
      return Object.keys(originRequest).length > 0 ? { ...rule, originRequest } : rule;
    });
    return { body: { tunnelId: body.tunnelId, ingress }, pending };
  };
  /** The body that Cloudflare must hold for a desired object, or null while it cannot be built. */
  const requestOf = (object: DesiredCfObject): CfRequest | null => {
    if (object.kind === "access_app") {
      const body = resolve(object);
      return body === null ? null : { kind: "access_app", key: object.key, body };
    }
    if (object.kind === "tunnel_ingress")
      return { kind: "tunnel_ingress", key: object.key, body: resolveIngress(object.body).body };
    return object;
  };
  /** Whether Cloudflare holds `body` for sure. */
  const holds = (row: Row, body: unknown) => !row.error?.unclear && sameJson(body, row.applied?.body);
  // Only an applied path to this target counts, never one that Cloudflare still has to accept.
  function serves(request: CfRequest) {
    if (request.kind !== "dns") return false;
    const { name, content, zoneId } = request.body;
    const route = rows.get(rowId("worker_route", name));
    if (
      request.body.type === "AAAA" &&
      route?.desired?.kind === "worker_route" &&
      route.desired.body.zoneId === zoneId &&
      route.desired.body.pattern === name + "/*" &&
      holds(route, route.desired.body)
    )
      return true;
    return ofKind("tunnel_ingress").some(
      (row) =>
        row.desired?.kind === "tunnel_ingress" &&
        content === row.desired.body.tunnelId + ".cfargotunnel.com" &&
        row.desired.body.ingress.some((rule) => rule.hostname === name && rule.path === undefined) &&
        holds(row, resolveIngress(row.desired.body).body),
    );
  }
  /** What Cloudflare holds of a row. Nothing, once it said that the object is gone. */
  const heldBody = (row: Row): Json | null => (row.gone ? null : (row.applied?.body ?? null));
  /** Hostnames that a kitshn Access application guards in Cloudflare. */
  const appliedDomains = () =>
    new Set(
      ofKind("access_app").flatMap((app) => {
        const body = heldBody(app);
        return isKitshnName(body) ? appHostnames(body) : [];
      }),
    );
  const reachable = () => {
    const hosts = new Set<string>();
    for (const row of [...ofKind("dns"), ...ofKind("worker_route")]) if (row.applied) hosts.add(row.key);
    for (const row of ofKind("page_worker")) if (row.applied || row.error?.unclear) hosts.add(row.key);
    for (const row of ofKind("tunnel_ingress"))
      for (const host of ingressHosts(row.applied?.body ?? null)) hosts.add(host);
    return hosts;
  };

  // Creates and updates: policies, then apps, then what makes a hostname reachable.
  for (const row of ofKind("access_policy")) {
    const object = row.desired;
    if (object?.kind !== "access_policy" || holds(row, object.body)) continue;
    await attempt(row, async () => {
      const before = row.applied;
      const result = await put(row, object);
      row.applied = {
        id: result.id,
        aud: result.aud,
        body: asJson(object.body),
        revoke: before?.revoke ?? false,
      };
      if (before !== null && lowersPolicy(object.key, before.body, asJson(object.body)))
        for (const app of appsUsing(before.id))
          if (app.applied) {
            app.applied = { ...app.applied, revoke: true };
            app.dirty = true;
          }
    });
  }
  for (const row of ofKind("access_app")) {
    const object = row.desired;
    if (object?.kind !== "access_app") continue;
    const body = resolve(object);
    if (body === null || holds(row, body)) continue;
    await attempt(row, async () => {
      const before = row.applied;
      // Adopted and existing apps change in place, so the id and the audience tag (AUD) stay (section 7).
      const result = await put(row, { kind: "access_app", key: object.key, body });
      const dropped = policyIds(before?.body ?? null).some(
        (id) => !body.policies.some((policy) => policy.id === id),
      );
      row.applied = {
        id: result.id,
        // Keep the previous AUD only when updating the same app id in place; a 404 recreate returns a new id and AUD.
        aud: result.id === before?.id ? before.aud || result.aud : result.aud,
        body: asJson(body),
        revoke: (before?.revoke ?? false) || dropped,
      };
    });
  }
  // The record comes last. Its path is there by then, so one run can also take the address over from another Worker.
  for (const kind of ["tunnel_ingress", "worker_route", "dns", "page_worker"] as const) {
    const guarded = appliedDomains();
    for (const row of ofKind(kind)) {
      const object = row.desired;
      if (object === null || object.kind === "access_app") continue;
      const request = requestOf(object);
      if (request === null || holds(row, request.body)) continue;
      // A hostname becomes reachable only once its Access application exists (fails closed). Ingress alone reaches
      // nothing without its DNS record.
      if (kind !== "tunnel_ingress" && !guarded.has(row.key)) continue;
      if (object.kind === "tunnel_ingress")
        for (const reason of resolveIngress(object.body).pending)
          console.warn(`v3 writes the ingress of tunnel ${object.key} without an Access check for ${reason}`);
      await attempt(row, async () => {
        const result = await put(row, request);
        row.applied = { id: result.id, aud: result.aud, body: asJson(request.body), revoke: false };
      });
    }
  }

  // Deletes in the reverse order (K-410): routes and records, then apps nothing reaches, then unused policies.
  for (const kind of ["worker_route", "tunnel_ingress", "dns"] as const)
    for (const row of ofKind(kind)) {
      const applied = row.applied;
      if (row.desired === null && applied !== null && !row.held)
        await attempt(row, () => remove(row, applied));
    }
  for (const row of ofKind("page_worker")) {
    const { applied } = row;
    if (row.desired !== null || (applied === null && !row.error?.unclear)) continue;
    await attempt(row, async () => {
      if (applied) return remove(row, applied);
      // The answer to its create got lost, so only Cloudflare knows whether it is there.
      const found = await call(() => client.pageWorker(row.key.split(".")[0]!), true);
      if (found?.ours) await remove(row, { id: found.id, aud: "", body: null, revoke: false });
    });
  }
  const stillReached = reachable();
  for (const row of ofKind("access_app")) {
    const applied = row.applied;
    if (row.desired !== null || applied === null) continue;
    if (appHostnames(applied.body).some((hostname) => stillReached.has(hostname))) continue;
    await attempt(row, () => remove(row, applied));
  }
  for (const row of ofKind("access_policy")) {
    const applied = row.applied;
    if (row.desired !== null || applied === null || appsUsing(applied.id).length > 0) continue;
    await attempt(row, () => remove(row, applied));
  }

  // K-409: an app ends its sessions after the write that took the access away, so a revoked visitor cannot log in again.
  for (const row of ofKind("access_app")) {
    const applied = row.applied;
    if (applied === null || !applied.revoke) continue;
    const object = row.desired;
    if (object?.kind === "access_app") {
      const body = resolve(object);
      const policiesDone = object.body.policyKeys.every((key) => {
        const policy = policyRow(key);
        return policy?.desired !== undefined && policy.desired !== null && holds(policy, policy.desired.body);
      });
      if (body === null || !sameJson(body, applied.body) || !policiesDone) continue;
    }
    const revoke = async () => {
      await call(() => client.revokeSessions(applied.id));
      row.applied = { ...applied, revoke: false };
    };
    await attempt(row, revoke, false);
  }

  // What a failure does to people follows from what Cloudflare holds now, not from the step that failed.
  /** The bodies that Cloudflare may hold: two after a write whose answer got lost, for only a refusal proves nothing changed. */
  const mayHold = (row: Row | undefined): readonly (Json | null)[] => {
    if (row === undefined) return [null];
    const held = heldBody(row);
    if (row.error === null || (row.error.refused && !row.error.unclear)) return [held];
    const wanted = row.desired === null ? null : asJson(requestOf(row.desired)?.body ?? null);
    return sameJson(held, wanted) ? [held] : [held, wanted];
  };
  /** The answer that all possible states share. null: they differ, or one is unknown. */
  const agreed = (answers: readonly (boolean | null)[]): boolean | null =>
    answers.every((answer) => answer === answers[0]) ? (answers[0] ?? null) : null;
  /** Whether an application gives visitors the token that a tunnel asks for. A Bypass gives none. */
  const givesToken = (app: Row): boolean | null =>
    agreed(
      mayHold(app).map((body) => {
        if (body === null) return false;
        const bypasses = policyIds(body).map((id) => {
          const policy = ofKind("access_policy").find((row) => row.applied?.id === id);
          return policy ? agreed(mayHold(policy).map((held) => field(held, "decision") === "bypass")) : null;
        });
        if (bypasses.includes(true)) return false;
        return bypasses.includes(null) ? null : true;
      }),
    );
  /** Whether a tunnel with this ingress lets the visitors of `host` through to its target. */
  const letsThrough = (tunnel: Row, body: Json | null, host: string): boolean | null => {
    const ingress = field(body, "ingress");
    const rules = (Array.isArray(ingress) ? ingress : []).filter((rule) => field(rule, "hostname") === host);
    const rule = rules.find((each) => field(each, "path") === undefined) ?? rules[0];
    if (rule === undefined) return false;
    const access = field(field(rule, "originRequest") ?? null, "access") ?? null;
    if (field(access, "required") !== true) return true;
    const tags = field(access, "audTag");
    const takes = (aud: string) => aud !== "" && Array.isArray(tags) && tags.includes(aud);
    const app = ofKind("access_app").find(({ applied }) => applied !== null && takes(applied.aud));
    if (app) return givesToken(app);
    // No application of kitshn has this audience: another one that the map names gives the token, or nobody does.
    const check =
      tunnel.desired?.kind === "tunnel_ingress"
        ? tunnel.desired.body.ingress.find((each) => each.hostname === host && each.path === undefined)?.check
        : undefined;
    if (!check) return null;
    return "aud" in check ? takes(check.aud) || null : false;
  };
  /** Whether a visitor of `host` gets to its target. null: something decides that kitshn does not know. */
  const answers = (host: string): boolean | null => {
    const page = rows.get(rowId("page_worker", host));
    if (page) return agreed(mayHold(page).map((body) => body !== null));
    const dns = rows.get(rowId("dns", host));
    const routed = agreed(mayHold(rows.get(rowId("worker_route", host))).map((body) => body !== null));
    if (dns?.error && heldBody(dns) === null) {
      // A route also serves an address that another Worker holds. An older kitshn did not store who holds it.
      if (dns.error.holder) return routed || null;
      if (dns.error.since === undefined) return null;
    }
    return agreed(
      mayHold(dns).map((record) => {
        if (record === null) return false;
        if (field(record, "type") === "AAAA") return routed;
        const content = field(record, "content");
        const tunnelId =
          typeof content === "string" ? /^(.+)\.cfargotunnel\.com$/.exec(content)?.[1] : undefined;
        if (tunnelId === undefined) return true;
        const tunnel = rows.get(rowId("tunnel_ingress", tunnelId));
        if (!tunnel || tunnel.held || tunnel.broken) return null;
        return agreed(mayHold(tunnel).map((body) => letsThrough(tunnel, body, host)));
      }),
    );
  };
  const pathEffect = (row: Row): ProblemEffect => {
    const hosts =
      row.kind === "tunnel_ingress"
        ? [...ingressHosts(asJson(row.desired?.body ?? null)), ...ingressHosts(row.applied?.body ?? null)]
        : [row.key];
    return worstEffect(
      hosts.map((host) => {
        const dns = rows.get(rowId("dns", host)) ?? rows.get(rowId("page_worker", host));
        const up = answers(host);
        // An address that must go counts as open until it is closed.
        if (!dns?.held && !dns?.desired) return up === false ? "stale" : "exposed";
        return up === null ? "unknown" : up ? "stale" : "down";
      }),
    );
  };
  /** Whether an application lets in more than the map says: old sessions, a dropped policy or a narrower one. */
  const wider = ({ desired: want, applied }: Row): boolean => {
    if (applied === null || want?.kind !== "access_app") return applied?.revoke ?? false;
    // A name and the words of a refusal let nobody in.
    const { policyKeys, name: _name, custom_deny_message: _words, ...body } = want.body;
    const {
      policies: _policies,
      name: _held,
      custom_deny_message: _said,
      ...held
    } = (applied.body ?? {}) as Record<string, Json>;
    if (applied.revoke || !sameJson(body, held)) return true;
    return policyIds(applied.body).some((id) => {
      const policy = ofKind("access_policy").find((each) => each.applied?.id === id);
      return (
        !policy?.desired ||
        !policyKeys.includes(policy.key) ||
        lowersPolicy(policy.key, policy.applied?.body ?? null, asJson(policy.desired.body))
      );
    });
  };
  /** Whether the map lets everyone in here, so no failure of this application can let in more people than it says. */
  const wantsEveryone = ({ desired: want }: Row): boolean =>
    want?.kind === "access_app" &&
    want.body.policyKeys.some((key) => {
      const policy = policyRow(key)?.desired;
      return policy?.kind === "access_policy" && policy.body.decision === "bypass";
    });
  const accessEffect = (row: Row): ProblemEffect => {
    const uses = ({ desired: want, applied }: Row) =>
      (want?.kind === "access_app" && want.body.policyKeys.includes(row.key)) ||
      (row.applied !== null && policyIds(applied?.body ?? null).includes(row.applied.id));
    return worstEffect(
      (row.kind === "access_app" ? [row] : ofKind("access_app").filter(uses)).map((app) => {
        const open = wantsEveryone(app) ? "stale" : "exposed";
        if (heldBody(app) !== null) return wider(app) ? open : "stale";
        if (app.desired?.kind !== "access_app") return "stale";
        const { domain } = app.desired.body;
        // The application of a path guards no page of its own: without it, the one of the host counts there.
        if (domain.includes("/")) return "stale";
        return answers(domain) === false ? "down" : open;
      }),
    );
  };
  for (const row of rows.values()) {
    if (row.error === null || row.held) continue;
    const effect = isAccess(row.kind) ? accessEffect(row) : pathEffect(row);
    if (row.error.effect === effect) continue;
    row.error = { ...row.error, effect };
    row.dirty = true;
  }

  let nextRetryAt: number | null = outOfCalls ? now : null;
  /**
   * An application that Cloudflare refused to make. It guards nothing, so nobody can get in through it, and it only keeps
   * its own addresses closed. After an unclear answer it may be there with rules that the map has changed since.
   */
  const refusedApp = (row: Row) =>
    row.kind === "access_app" && row.desired !== null && !row.applied && !row.broken && !row.error?.unclear;
  /** A policy that only such applications want and that no application in Cloudflare has. */
  const refusedPolicy = (row: Row) => {
    if (row.kind !== "access_policy" || !row.desired || row.broken || row.error?.unclear) return false;
    const { applied } = row;
    const wanted = ofKind("access_app").filter(
      ({ desired: want }) => want?.kind === "access_app" && want.body.policyKeys.includes(row.key),
    );
    return (
      wanted.length > 0 &&
      wanted.every(refusedApp) &&
      (applied === null || appsUsing(applied.id).length === 0)
    );
  };
  const refusedApps = ofKind("access_app").filter(refusedApp);
  const closedHosts = new Set(
    refusedApps.flatMap(({ desired: want }) =>
      // A host keeps its own guard without the application of one of its paths.
      appHostnames(asJson(want?.body ?? null)).filter((address) => !address.includes("/")),
    ),
  );
  const pendingHosts = new Set(closedHosts);
  let sharedReady = !outOfCalls;
  let onlyRefused = !outOfCalls;
  for (const row of rows.values()) {
    // A held row waits for what holds it, and the caller knows when to look again.
    if (row.retryAt !== null && !row.held)
      nextRetryAt = nextRetryAt === null ? row.retryAt : Math.min(nextRetryAt, row.retryAt);
    const body = row.desired === null ? null : (requestOf(row.desired)?.body ?? null);
    if (
      !row.held &&
      ((row.desired === null) !== (row.applied === null) ||
        (row.applied && (row.applied.revoke || !holds(row, body))))
    ) {
      if (row.kind === "dns" || row.kind === "worker_route" || row.kind === "page_worker")
        pendingHosts.add(row.key);
      else if (!refusedApp(row) && !refusedPolicy(row)) sharedReady = false;
      const waitsForApp = row.desired !== null && row.applied === null && closedHosts.has(row.key);
      if (!waitsForApp && !refusedApp(row) && !refusedPolicy(row)) onlyRefused = false;
    }
    if (!row.dirty) continue;
    if (row.desired === null && row.applied === null && row.error === null) store.remove(row.kind, row.key);
    else
      store.put({
        kind: row.kind,
        key: row.key,
        desired: row.storedDesired,
        applied: row.applied === null ? null : asJson(row.applied),
        error: row.error === null ? null : JSON.stringify(row.error),
        retryAt: row.retryAt,
      });
  }
  return {
    calls,
    effects,
    nextRetryAt,
    settled: sharedReady && !pendingHosts.size && refusedApps.length === 0,
    routesSettled: (hosts) => sharedReady && hosts.every((host) => !pendingHosts.has(host)),
    unguarded: onlyRefused ? refusedApps.map(({ key }) => key) : null,
  };
}

/** Section 7: an app that the v2 importer adopted keeps its id and AUD, so tunnels that check the AUD never break. */
function adopt(store: CfObjectStore, row: Row) {
  const legacyKey = `app:${row.key}`;
  const legacy = store.get(LEGACY_ACCESS_KIND, legacyKey);
  if (legacy?.applied == null) return;
  const applied = Schema.decodeUnknownOption(Applied)(legacy.applied);
  if (applied._tag === "None" || !isKitshnName(asJson(applied.value.body ?? null))) return;
  row.applied = {
    id: applied.value.id,
    aud: applied.value.aud,
    body: asJson(applied.value.body),
    revoke: false,
  };
  // The new row owns the object now, so nothing else ever deletes it through the old row.
  store.remove(LEGACY_ACCESS_KIND, legacyKey);
}

/**
 * #348: a desired app with no row takes any `kitshn ` Cloudflare app of the same domain when no other row owns it
 * (including legacy v2 names such as `kitshn climbing`), so it changes in place and keeps its AUD (as `adopt` does).
 * Its name and policies are updated to the plan's on the next write.
 */
function adoptListed(row: Row, ...search: Parameters<typeof listedApp>) {
  const app = listedApp(...search);
  if (app === undefined) return;
  row.applied = { id: app.id, aud: app.aud, body: { name: app.name, domain: app.domain }, revoke: false };
}

/** Whether a token of this application counts as a passkey. */
const provesPasskey = (domain: string) => domain.endsWith(LOGIN_PASSKEY_PATH);

/** The application of a domain that no row owns. */
function listedApp(
  body: Pick<Extract<DesiredCfObject, { kind: "access_app" }>["body"], "name" | "domain">,
  listed: readonly KitshnAppListing[],
  rows: ReadonlyMap<string, Row>,
): KitshnAppListing | undefined {
  const owned = new Set(
    [...rows.values()].flatMap((each) => (each.applied === null ? [] : [each.applied.id])),
  );
  const domain = body.domain.toLowerCase();
  const candidates = listed.filter(
    (each) =>
      each.name.startsWith(ACCESS_NAME_PREFIX) && each.domain.toLowerCase() === domain && !owned.has(each.id),
  );
  return candidates.find((each) => each.name === body.name) ?? candidates[0];
}

/** The part of an expired Wire that says which cards it reached. */
export type ExpiredWire = Pick<Wire, "targetKind" | "targetId" | "ops" | "asks">;

/** The cards whose Access an expired Wire fed: only Wires that `compileAccess` lets through give a session. */
export function cardsReachedBy(graph: Graph, expired: readonly ExpiredWire[]): string[] {
  const cards = new Set<string>();
  for (const wire of expired) {
    if (wire.ops !== null || wire.asks !== null) continue;
    for (const card of graph.cards.values())
      if (
        inheritanceChain(graph, cardTarget(card.id)).some(
          (link) => link.targetKind === wire.targetKind && link.targetId === wire.targetId,
        )
      )
        cards.add(card.id);
  }
  return [...cards].sort();
}

export interface ExpiryInput extends Omit<ReconcileInput, "revokeCards"> {
  readonly graph: Graph;
  readonly expired: readonly ExpiredWire[];
}

/**
 * K-409, the hook of the DO alarm (`KitshnV3.revokeSessions`): writes the plan without the expired Wires, then ends
 * the sessions of each application that they reached. `desired` must come from a plan at `now`, past each end. A
 * throw keeps the Wires, so the alarm tries again.
 */
export async function revokeSessionsForExpiredWires(input: ExpiryInput): Promise<ReconcileResult> {
  const cards = cardsReachedBy(input.graph, input.expired);
  const result = await reconcile({ ...input, revokeCards: cards });
  const left = cards.flatMap((cardId) =>
    input.store
      .list("access_app")
      .filter((row) => row.key.startsWith(`${cardId}:`) && field(row.applied, "revoke") === true),
  );
  if (left.length > 0)
    throw new Error(`K-409: the sessions of ${left.map((row) => row.key).join(", ")} have not ended yet`);
  return result;
}
