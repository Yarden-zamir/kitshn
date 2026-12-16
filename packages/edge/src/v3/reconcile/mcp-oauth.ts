// Simulation only. No production caller, setting, Access read or route. Both custom zones and
// kitshn.<account>.workers.dev still need provider verification. Preview hosts are unsupported.
// Access can also match descendants (including the resource-specific discovery URL). Activation
// needs an exact Worker dispatcher and a closed fallback for every other descendant.
// No prefix fallback. /oauth/authorize, /mcp, /op and old hosts stay outside this plan.
// A plan proves neither provider acceptance nor read-back of the policy or routing.
import type { CfObjectStore } from "./engine.ts";
import { Option, Schema } from "effect";
import { ACCESS_NAME_PREFIX, type DesiredCfObject, type PlanInput } from "./plan.ts";

const paths = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
  "/oauth/mcp",
] as const;
export const MCP_OAUTH_KEY = ":mcp-oauth";
const policyKey = `${MCP_OAUTH_KEY}:bypass`;
const name = `${ACCESS_NAME_PREFIX}mcp oauth` as const;
const policyName = `${name} bypass` as const;

function desired(host: string): DesiredCfObject[] {
  const destinations = paths.map((path) => ({ type: "public" as const, uri: host + path }));
  return [
    {
      kind: "access_policy",
      key: policyKey,
      body: { name: policyName, decision: "bypass", include: [{ everyone: {} }], require: [], exclude: [] },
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
  if (!enable && applied.app === null && applied.policy === null) return { status: "planned", objects: [] };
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
      return { status: "blocked", reason: "Access destination conflict" };
  }
  if (enable && !admin) return { status: "blocked", reason: "missing admin application" };
  return {
    status: "planned",
    objects: enable ? desired(host) : [],
    ...(absent.app || absent.policy ? { absent } : {}),
  };
}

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
