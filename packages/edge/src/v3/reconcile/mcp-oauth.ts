// The Access application and policy that let the addresses for connected apps through, and nothing else. It changes only
// the two objects whose ids kitshn wrote down when it made them. Whatever it cannot be sure of, it leaves alone and says
// why. `oauth/addresses.ts` runs it.
import { MCP_ACCESS_PATHS as paths } from "../shared/mcp-paths.ts";
import type { CfObject } from "../db/store.ts";
import type { mcpInventory } from "./mcp-inventory.ts";
import {
  BACKOFF_BASE_MS,
  CALLS_PER_RUN,
  decodeError,
  reconcile,
  sameJson,
  type CfApiClient,
  type CfObjectStore,
} from "./engine.ts";
import { Option, Schema } from "effect";
import { ACCESS_NAME_PREFIX, type DesiredCfObject, type PlanInput } from "./plan.ts";

export const MCP_OAUTH_KEY = ":mcp-oauth";
const policyKey = `${MCP_OAUTH_KEY}:bypass`;
const name = `${ACCESS_NAME_PREFIX}mcp oauth` as const;
export const MCP_OAUTH_NAME = name;
export const NO_ADMIN = "missing admin application";
const policyName = `${name} bypass` as const;

const policyBody = {
  name: policyName,
  decision: "bypass",
  include: [{ everyone: {} }],
  require: [],
  exclude: [],
} as const;
function desired(host: string): DesiredCfObject[] {
  const destinations = paths.map((path) => ({ type: "public" as const, uri: host + path }));
  return [
    {
      kind: "access_policy",
      key: policyKey,
      body: policyBody,
    },
    {
      kind: "access_app",
      key: MCP_OAUTH_KEY,
      body: {
        name,
        type: "self_hosted",
        domain: host + paths[0],
        destinations,
        session_duration: "720h",
        same_site_cookie_attribute: "lax",
        eager_redirect_cookie_setting: false,
        policyKeys: [policyKey],
      },
    },
  ];
}

// The K-1623 cache filters bare hosts and drops destinations and IDs. Decode the entire
// account snapshot together so one unreadable entry cannot silently disappear.
const identity = { id: Schema.NonEmptyString, name: Schema.NonEmptyString };
const decodeInventory = Schema.decodeUnknownOption(
  Schema.Struct({
    apps: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        type: Schema.optionalKey(Schema.NonEmptyString),
        name: Schema.optionalKey(Schema.NullOr(Schema.String)),
        domain: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
        self_hosted_domains: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.NonEmptyString))),
        destinations: Schema.optionalKey(
          Schema.NullOr(
            Schema.Array(
              Schema.Struct({
                type: Schema.optionalKey(Schema.NonEmptyString),
                uri: Schema.optionalKey(Schema.NonEmptyString),
              }),
            ),
          ),
        ),
        policies: Schema.optionalKey(
          Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.NonEmptyString }))),
        ),
      }),
    ),
    policies: Schema.Array(Schema.Struct(identity)),
  }),
);

function validHost(host: string) {
  const labels = host.split(".");
  return (
    host.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /^[a-z]/.test(labels.at(-1)!) &&
    ((host !== "workers.dev" && !host.endsWith(".workers.dev")) ||
      (labels.length === 4 && labels[0] === "kitshn"))
  );
}

// Restrict interpretation to unambiguous Access host/path syntax. Treat wildcard paths
// conservatively from the first star. Parent and child applications both affect routing.
function overlaps(host: string, uri: string) {
  const [authority, ...parts] = uri
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/");
  const domain = authority?.replace(/:\d+$/, "");
  if (!domain || !/^[a-z0-9*.-]+$/.test(domain)) return true;
  if (domain.endsWith(".") || domain.includes("..")) return true;
  if (domain.includes("*")) {
    if (!host.endsWith(domain.slice(domain.lastIndexOf("*") + 1))) return false;
  } else if (domain !== host) return false;
  const path = "/" + parts.join("/");
  if (/[^a-z0-9_./*-]|\/\/|\/\.{1,2}(?:\/|$)/.test(path)) return true;
  const prefix = path.split("*")[0]!.replace(/\/$/, "");
  return paths.some(
    (leaf) =>
      leaf === prefix ||
      leaf.startsWith(prefix + "/") ||
      prefix.startsWith(leaf + "/") ||
      (path.includes("*") && leaf.startsWith(prefix)),
  );
}

type Simulation = Pick<PlanInput, "adminHost" | "pauseMode"> & {
  readonly ownerEnabled: boolean;
  readonly adminId: string;
  /** IDs recorded for these two keys in cf_objects. A lost reply or unreadable row means unknown. */
  readonly applied:
    | "unknown"
    | {
        readonly app: string | null;
        readonly policy: string | null;
        /** From the last applied app body. */ readonly host?: string;
      };
  /** Only a successful, uncached, complete listing of both collections qualifies. */
  readonly inventory: {
    readonly fresh: boolean;
    readonly complete: boolean;
    readonly listing: unknown;
  } | null;
};

type Plan =
  | { readonly status: "blocked"; readonly reason: string }
  | {
      readonly status: "planned";
      readonly objects: readonly DesiredCfObject[];
      readonly absent?: { app?: string; policy?: string };
    };

// A blocked result must hold both rows. An empty plan means deletion in the engine.
// Only combine this delta with the full desired state or use a store scoped to these two keys.
export function planMcpOAuth(input: Simulation): Plan {
  const { applied, inventory } = input;
  const host = input.adminHost ?? "";
  if (applied === "unknown" || [applied.app, applied.policy].some((id) => id !== null && !id.trim()))
    return { status: "blocked", reason: "unknown applied state" };
  const enable = input.ownerEnabled === true && input.pauseMode !== "lockdown";
  if (enable && !validHost(host)) return { status: "blocked", reason: "unsupported host" };
  const snapshot =
    inventory?.fresh && inventory.complete ? Option.getOrNull(decodeInventory(inventory.listing)) : null;
  if (!snapshot) return { status: "blocked", reason: "incomplete Access inventory" };
  const { apps, policies } = snapshot;
  const owned = (
    rows: readonly { id: string; name?: string | null }[],
    id: string | null,
    expected: string,
  ) => {
    const matches = rows.filter((row) => row.id === id || row.name === expected);
    return (
      matches.length === 0 || (matches.length === 1 && matches[0]?.id === id && matches[0].name === expected)
    );
  };
  if (!owned(apps, applied.app, name) || !owned(policies, applied.policy, policyName))
    return { status: "blocked", reason: "unconfirmed Access ownership" };
  if (!enable && applied.app === null && applied.policy === null) return { status: "planned", objects: [] };

  const absent = {
    ...(applied.app && !apps.some((row) => row.id === applied.app) ? { app: applied.app } : {}),
    ...(applied.policy && !policies.some((row) => row.id === applied.policy)
      ? { policy: applied.policy }
      : {}),
  };
  let admin = false;
  for (const app of apps) {
    const destinations = app.destinations ?? [];
    const hasPrivate = destinations.some((d) => d.type === "private");
    const special = ["warp", "app_launcher", "dash_sso", "bookmark", "saas", "infra"].includes(
      app.type ?? "",
    );
    const uris = [app.domain, ...(app.self_hosted_domains ?? []), ...destinations.map((d) => d.uri)]
      .filter((uri): uri is string => !!uri)
      .map((uri) => uri.replace(/^[^/]+/, (authority) => authority.toLowerCase()));
    if (
      destinations.some((d) => !d.uri && d.type !== "private") ||
      (!special && !hasPrivate && !uris.length) ||
      (!special && app.policies === undefined)
    )
      return { status: "blocked", reason: "incomplete Access inventory" };
    const ids = (app.policies ?? []).map((policy) => policy.id);
    const managedType = (!app.type || app.type === "self_hosted") && !hasPrivate && uris.length > 0;
    if (app.id === applied.app) {
      const prior = applied.host ?? host;
      if (
        !managedType ||
        !validHost(prior) ||
        ids.length !== 1 ||
        ids[0] !== applied.policy ||
        uris.some((uri) => !paths.some((path) => uri === prior + path)) ||
        paths.some((path) => !uris.includes(prior + path))
      )
        return { status: "blocked", reason: "unexpected OAuth application" };
      continue;
    }
    if (ids.some((id) => id === applied.policy)) return { status: "blocked", reason: "shared OAuth policy" };
    if (!enable) continue;
    if (
      managedType &&
      app.id === input.adminId &&
      app.name === "kitshn admin" &&
      uris.every((uri) => uri === host) &&
      !admin
    ) {
      admin = true;
      continue;
    }
    if (uris.some((uri) => overlaps(host, uri)))
      // One of kitshn itself is its login under an ID that it does not know. Whoever removes that locks everybody out.
      return {
        status: "blocked",
        reason: app.name?.startsWith(ACCESS_NAME_PREFIX) ? NO_ADMIN : "Access destination conflict",
      };
  }
  if (enable && !admin) return { status: "blocked", reason: NO_ADMIN };
  return {
    status: "planned",
    objects: enable ? desired(host) : [],
    ...(absent.app || absent.policy ? { absent } : {}),
  };
}

/** Nobody asked for these two rows, so Health does not name them, and the general reconciler leaves their retries alone. */
export const MCP_ROWS = [
  ["access_app", MCP_OAUTH_KEY],
  ["access_policy", policyKey],
] as const;
export const NOT_FOR_APPS = `key NOT IN ('${MCP_OAUTH_KEY}', '${policyKey}')`;

const scopedKey = (kind: string) =>
  kind === "access_app" ? MCP_OAUTH_KEY : kind === "access_policy" ? policyKey : null;

// Separate engines must each see only their own rows. A missing desired object means delete.
// Use exact lookups for the two OAuth rows on both workers.dev and custom zones.
export function partitionMcpStore(store: CfObjectStore) {
  function scope(managed: boolean): CfObjectStore {
    const owns = (kind: string, id: string) => (scopedKey(kind) === id) === managed;
    function check(kind: string, id: string) {
      if (!owns(kind, id)) throw new Error("Outside Access reconciliation scope");
    }
    return {
      get: (kind, id) => (owns(kind, id) ? store.get(kind, id) : null),
      list(kind) {
        if (!managed) return store.list(kind).filter((row) => owns(kind, row.key));
        const id = scopedKey(kind);
        const row = id === null ? null : store.get(kind, id);
        return row ? [row] : [];
      },
      put(row) {
        check(row.kind, row.key);
        store.put(row);
      },
      remove(kind, id) {
        check(kind, id);
        store.remove(kind, id);
      },
    };
  }
  return { ordinary: scope(false), oauth: scope(true) };
}

// Run synchronously before reconciliation. Never send a DELETE to an absent ID, or let an
// unchanged applied body hide a missing app. A newer row requires another inventory.
export function retireMissingMcpRows(
  store: CfObjectStore,
  plan: Extract<Plan, { status: "planned" }>,
): boolean {
  const missing = [
    ["access_app", MCP_OAUTH_KEY, plan.absent?.app],
    ["access_policy", policyKey, plan.absent?.policy],
  ] as const;
  for (const [kind, id, expected] of missing) {
    if (!expected) continue;
    const applied = store.get(kind, id)?.applied;
    if (!applied || typeof applied !== "object" || !("id" in applied) || applied.id !== expected)
      return false;
  }
  for (const [kind, id, expected] of missing) if (expected) store.remove(kind, id);
  return true;
}

const savedObject = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.NonEmptyString,
    aud: Schema.String,
    body: Schema.Unknown,
    revoke: Schema.optionalKey(Schema.Literal(false)),
  }),
);

/** Cloudflare gave no id and no clear no, so the object can exist. */
const unanswered = (row: CfObject) =>
  row.applied === null && row.error !== null && !decodeError(row.error)?.refused;

// Read only the two reserved rows. An unanswered creation has no trusted identity. A failed
// deletion retains its identity and can be resolved by a fresh listing.
function savedAccess(app: CfObject | null, policy: CfObject | null): Simulation["applied"] {
  function read(row: CfObject | null) {
    if (!row) return null;
    if (row.applied === null) return unanswered(row) ? undefined : null;
    const value = Option.getOrUndefined(savedObject(row.applied));
    return value?.id.trim() ? value : undefined;
  }
  const a = read(app),
    p = read(policy);
  if (a === undefined || p === undefined) return "unknown";
  if (!p) return a ? "unknown" : { app: null, policy: null };
  if (!sameJson(p.body, policyBody)) return "unknown";
  if (!a) return { app: null, policy: p.id };
  const body = a.body;
  if (!body || typeof body !== "object" || !("domain" in body) || typeof body.domain !== "string")
    return "unknown";
  const host = body.domain.split("/")[0];
  if (!host || !validHost(host)) return "unknown";
  const expected = desired(host)[1];
  if (expected?.kind !== "access_app") return "unknown";
  const { policyKeys: _, ...fields } = expected.body;
  if (!sameJson(body, { ...fields, policies: [{ id: p.id, precedence: 1 }] })) return "unknown";
  return { app: a.id, policy: p.id, host };
}

// One instance per Durable Object. Concurrent alarms or settings changes cannot
// start another write. Return a retry deadline instead of sharing call accounting.
export function mcpAccessReconciler(store: CfObjectStore) {
  let running = false;
  return async (input: Omit<Parameters<typeof reconcileMcpAccess>[0], "store">) => {
    if (running)
      return {
        status: "reconciled" as const,
        settled: false,
        calls: 0,
        nextRetryAt: input.now + BACKOFF_BASE_MS,
      };
    running = true;
    try {
      return await reconcileMcpAccess({ ...input, store });
    } finally {
      running = false;
    }
  };
}

// Recheck local state after listing and debit inventory and effects from one run budget.
async function reconcileMcpAccess(input: {
  store: CfObjectStore;
  client: CfApiClient;
  now: number;
  budget: number;
  settings: () => Omit<Simulation, "applied" | "inventory">;
  inventory: (budget: number) => ReturnType<typeof mcpInventory>;
}) {
  const { oauth: store } = partitionMcpStore(input.store);
  const snapshot = () => ({
    settings: input.settings(),
    app: store.get("access_app", MCP_OAUTH_KEY),
    policy: store.get("access_policy", policyKey),
  });
  const before = structuredClone(snapshot());
  const applied = savedAccess(before.app, before.policy);
  const blocked = (reason: string, calls = 0) => ({ status: "blocked" as const, reason, calls });
  const limit = Math.min(input.budget, CALLS_PER_RUN);
  if (!Number.isSafeInteger(input.budget) || limit < 0) return blocked("invalid call budget");
  if (applied === "unknown") {
    // Cloudflare never answered a creation. Only a full list without that name proves that nothing came of it.
    const lost = [before.app, before.policy].filter((row) => row !== null && unanswered(row)) as CfObject[];
    if (lost.length === 0) return blocked("unknown applied state");
    const { inventory, calls } = await input.inventory(limit);
    const listed = inventory ? Option.getOrNull(decodeInventory(inventory.listing)) : null;
    if (!listed) return blocked("incomplete Access inventory", calls);
    if (!sameJson(before, snapshot())) return blocked("state changed during Access inventory", calls);
    const exists = (row: CfObject) =>
      row.kind === "access_app"
        ? listed.apps.some((app) => app.name === name)
        : listed.policies.some((policy) => policy.name === policyName);
    if (lost.some(exists)) return blocked("unconfirmed Access ownership", calls);
    for (const row of lost) store.remove(row.kind, row.key);
    return { status: "reconciled" as const, settled: false, calls, nextRetryAt: input.now };
  }
  const { ownerEnabled, pauseMode } = before.settings;
  const active = ownerEnabled && pauseMode !== "lockdown";
  if (active && !validHost(before.settings.adminHost ?? "")) return blocked("unsupported host");
  // Without its id, the login application of kitshn itself looks like one of somebody else.
  if (active && !before.settings.adminId) return blocked(NO_ADMIN);
  // A change of desired state cancels backoff. Otherwise avoid even an inventory read.
  const wanted = active && before.settings.adminHost ? desired(before.settings.adminHost) : [];
  for (const row of [before.app, before.policy]) {
    const body = wanted.find((object) => object.key === row?.key)?.body ?? null;
    if (row?.retryAt != null && row.retryAt > input.now && sameJson(row.desired, body))
      return { status: "reconciled" as const, settled: false, calls: 0, nextRetryAt: row.retryAt };
  }
  // Also when nothing is to be open: an application that this kitshn does not know would stay open.
  const { inventory, calls } = await input.inventory(limit);
  if (!Number.isSafeInteger(calls) || calls < 0 || calls > limit)
    return blocked("invalid Access inventory accounting", limit);
  if (!sameJson(before, snapshot())) return blocked("state changed during Access inventory", calls);
  const plan = planMcpOAuth({ ...before.settings, applied, inventory });
  if (plan.status === "blocked") return blocked(plan.reason, calls);
  if (!retireMissingMcpRows(store, plan)) return blocked("applied rows changed", calls);
  const result = await reconcile({
    store,
    client: input.client,
    desired: plan.objects,
    now: input.now,
    // Checkpoint the first effect before another can start. The next run re-reads
    // ownership and settings, including disable and Lockdown during the first call.
    maxCalls: Math.min(1, limit - calls),
    maxWithReads: limit - calls,
    beforeCreate(request) {
      const object = plan.objects.find((item) => item.key === request.key && item.kind === request.kind);
      if (!object) throw new Error("Missing managed Access plan");
      store.put({
        kind: request.kind,
        key: request.key,
        desired: object.body,
        applied: null,
        error: "Unconfirmed Access creation",
        retryAt: null,
      });
    },
  });
  const changed = !sameJson(before.settings, input.settings());
  const deferred = result.effects === 0 && result.nextRetryAt !== null && result.nextRetryAt <= input.now;
  return {
    status: "reconciled" as const,
    calls: calls + result.calls,
    settled: !changed && result.settled,
    nextRetryAt: changed ? input.now : deferred ? input.now + BACKOFF_BASE_MS : result.nextRetryAt,
  };
}
