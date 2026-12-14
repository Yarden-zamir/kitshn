// One fresh application listing supplies the passkey intervals and tunnel path policies.
import { Schema } from "effect";
import { LEASE_MS } from "@kitshn/core";
import { T3_MCP_POST_PATHS } from "../../../../daemon/src/v3/protocol.ts";
import { getMeta, putMeta } from "../db/store.ts";
import { ACCESS_NAME_PREFIX, foreignPaths } from "../reconcile/plan.ts";

const passkeyApp = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    domain: Schema.String,
    aud: Schema.String,
    updated_at: Schema.String,
    policies: Schema.Tuple([
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        updated_at: Schema.String,
        decision: Schema.Literal("allow"),
        mfa_config: Schema.Struct({
          mfa_disabled: Schema.Literal(false),
          allowed_authenticators: Schema.Array(Schema.Literals(["biometrics", "security_key"])),
        }),
      }),
    ]),
  }),
);

export type PasskeyHost = {
  readonly cardId: string;
  readonly domain: string;
  readonly id: string;
  readonly aud: string;
  readonly policyId: string;
};

/** Match each provider identity, not just the hostname or the policy that we planned. */
function passkeyEvidence(apps: readonly unknown[], now: number) {
  const proofs = new Map<string, number>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of apps) {
    if (entry && typeof entry === "object" && "aud" in entry && typeof entry.aud === "string") {
      if (seen.has(entry.aud)) duplicates.add(entry.aud);
      seen.add(entry.aud);
    }
  }
  for (const entry of apps) {
    const parsed = passkeyApp(entry);
    if (parsed._tag === "None") continue;
    const app = parsed.value;
    const policy = app.policies[0];
    if (
      !app.id ||
      !app.aud ||
      duplicates.has(app.aud) ||
      !policy.id ||
      !app.domain ||
      app.domain.includes("/") ||
      app.name !== ACCESS_NAME_PREFIX + app.domain ||
      !policy.mfa_config.allowed_authenticators.length
    )
      continue;
    const updated = Math.max(Date.parse(app.updated_at), Date.parse(policy.updated_at));
    if (!(updated > 0 && updated <= now)) continue;
    proofs.set(
      JSON.stringify([app.id, app.aud, app.domain, policy.id, policy.name]),
      Math.floor(updated / 1000),
    );
  }
  return proofs;
}

// Path applications share the fresh provider read with passkey checks. Never
// convert a conditional Bypass (for example, a network rule) into anonymous access.
const application = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.String,
    domain: Schema.String,
    aud: Schema.String,
    self_hosted_domains: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    policies: Schema.optionalKey(Schema.Unknown),
  }),
);

const universal = Schema.is(
  Schema.Tuple([
    Schema.Struct({
      decision: Schema.Literal("bypass"),
      include: Schema.Tuple([Schema.Struct({ everyone: Schema.JsonObject })]),
      require: Schema.Tuple([]),
      exclude: Schema.Tuple([]),
    }),
  ]),
);
const authenticated = Schema.is(
  Schema.Array(Schema.Struct({ decision: Schema.Literals(["allow", "non_identity"]) })).check(
    Schema.isMinLength(1),
  ),
);
const PATH_AUDIENCES = "machine-path-audiences";
const readAudiences = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
type PathRule = { hostname: string; path: string; aud: string | null };
type HostPaths = { rules: PathRule[]; t3Mcp: boolean };
const T3_MCP_PATHS = [
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp",
  ...T3_MCP_POST_PATHS,
];

// Mirror T3's siteHostname contract. The MCP hostname reserves four
// characters for "-mcp" and trims a hyphen at the cut.
function isT3McpHost(site: string, domain: string) {
  const dot = site.indexOf(".");
  if (!site.startsWith("t3-") || dot <= 3 || site === domain) return false;
  const label = site.slice(0, Math.min(dot, 63 - "-mcp".length));
  return domain === (label.endsWith("-") ? label.slice(0, -1) : label) + "-mcp" + site.slice(dot);
}

function pathEvidence(entries: readonly unknown[], previous: ReadonlySet<string>) {
  const paths = new Map<string, HostPaths>();
  const apps = entries.flatMap((entry) => {
    const parsed = application(entry);
    return parsed._tag === "Some"
      ? [{ ...parsed.value, self_hosted_domains: parsed.value.self_hosted_domains ?? [] }]
      : [];
  });
  // Never restore a stale card audience because a provider read failed or omitted a child.
  const complete = entries.length > 0 && entries.length < 1000 && entries.length === apps.length;
  const scoped = new Set(previous);
  const foreign = apps
    .filter(
      (app) =>
        !app.name.startsWith(ACCESS_NAME_PREFIX) &&
        [app.domain, ...app.self_hosted_domains].some((domain) => domain.includes("/")),
    )
    .map((app) => ({
      ...app,
      policies:
        app.type !== "self_hosted"
          ? []
          : universal(app.policies)
            ? [{ decision: "bypass" }]
            : authenticated(app.policies)
              ? app.policies
              : [],
    }));
  for (const app of foreign) if (app.aud) scoped.add(app.aud);
  if (!complete) return { paths, scoped };
  for (const { id, aud, domain, name, type, self_hosted_domains } of apps) {
    if (
      type !== "self_hosted" ||
      domain.includes("/") ||
      name !== ACCESS_NAME_PREFIX + domain ||
      !id ||
      !aud ||
      self_hosted_domains.some((entry) => entry !== domain) ||
      apps.filter((other) => other.aud === aud || other.id === id).length !== 1
    )
      continue;
    const key = JSON.stringify([id, aud, domain]);
    // An empty path list still proves the exact host binding of a former path app.
    if (scoped.has(aud)) paths.set(key, { rules: [], t3Mcp: false });
    const applicable = [];
    const seen = new Set<string>();
    for (const app of foreign) {
      const rules = foreignPaths([app], domain);
      if (!rules.length) continue;
      // A skipped rule could sit below a broader public wildcard. Refuse
      // ambiguous or unsupported sets as a whole for this host.
      if (
        !app.id ||
        !app.aud ||
        apps.filter((other) => other.aud === app.aud || other.id === app.id).length !== 1 ||
        !app.policies.length ||
        rules.some(
          ({ path }) => !/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*(?:\/\*)?$/.test(path) || seen.has(path),
        )
      ) {
        applicable.length = 0;
        break;
      }
      applicable.push(app);
      for (const rule of rules) seen.add(rule.path);
    }
    if (!applicable.length) continue;
    const rules = foreignPaths(applicable, domain).map((rule) => ({ hostname: domain, ...rule }));
    // Check the complete application before a projection can merge different
    // applications or omit destinations on another host.
    const first = applicable[0]!;
    const destinations = new Set([first.domain, ...first.self_hosted_domains]);
    const t3Mcp =
      applicable.length === 1 &&
      rules.every((rule) => rule.aud === null) &&
      destinations.size === T3_MCP_PATHS.length &&
      T3_MCP_PATHS.every((path) => destinations.has(domain + path));
    paths.set(key, { rules, t3Mcp });
  }
  return { paths, scoped };
}

/** Refresh on policy pushes. Never block delivery of a revocation on the provider. */
export class MachineAccess {
  private pathAudiences: Set<string>;
  private paths = new Map<string, HostPaths>();
  private proofs = new Map<string, number>();
  private checkedAt = -Infinity;
  pending: Promise<boolean> | undefined;
  private observedAt = -Infinity;

  constructor(
    private readonly sql: SqlStorage,
    private readonly list: () => Promise<readonly unknown[]>,
    private readonly publish: (read: Promise<boolean>) => void,
  ) {
    // Persist exclusions only. Positive observations always expire and never survive a restart.
    this.pathAudiences = new Set(readAudiences(getMeta(sql, PATH_AUDIENCES) ?? "[]"));
  }

  graphChanged() {
    // These intervals prove past logins only. Recheck the provider, but let cardAccess
    // decide immediately which exact applications still qualify under the new graph.
    this.checkedAt = -Infinity;
  }

  // A verified person token can be newer than our last observation. Coalesce across machines.
  recheck(now: number) {
    if (!this.pending && Math.floor(now / 1000) > Math.floor(this.checkedAt / 1000))
      this.checkedAt = -Infinity;
  }

  private refresh(now: number) {
    const age = now - this.checkedAt;
    if (!this.pending && (age < 0 || age >= LEASE_MS / 2)) {
      this.checkedAt = now;
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<readonly unknown[]>((resolve) => {
        timer = setTimeout(() => resolve([]), 4000);
      });
      const read = Promise.race([this.list(), timeout])
        .catch(() => [])
        .then((apps) => {
          const proofs = passkeyEvidence(apps, now);
          const { paths, scoped } = pathEvidence(apps, this.pathAudiences);
          clearTimeout(timer);
          this.pending = undefined;
          const discovered = scoped.size !== this.pathAudiences.size;
          if (discovered) {
            putMeta(this.sql, PATH_AUDIENCES, JSON.stringify([...scoped]));
            this.pathAudiences = scoped;
            this.paths.clear();
          }
          if (this.checkedAt !== now) return true;
          const changed =
            proofs.size > 0 || this.proofs.size > 0 || paths.size > 0 || this.paths.size > 0 || discovered;
          this.paths = paths;
          this.proofs = proofs;
          this.observedAt = now;
          return changed;
        });
      this.pending = read;
      this.publish(read);
    }
    if (age < 0 || now < this.observedAt) {
      this.proofs.clear();
      this.paths.clear();
    }
  }

  get expiresAt() {
    return this.observedAt + LEASE_MS;
  }

  needsObservation(aud: string) {
    return this.pathAudiences.has(aud);
  }

  allowsAudience(id: string, aud: string, domain: string, now: number) {
    this.refresh(now);
    return (
      !this.needsObservation(aud) ||
      (this.paths.has(JSON.stringify([id, aud, domain])) && this.expiresAt > now + 15000)
    );
  }

  pathsFor(id: string, aud: string, domain: string, now: number, site: string | null) {
    this.refresh(now);
    if (this.expiresAt <= now + 15000) return [];
    const evidence = this.paths.get(JSON.stringify([id, aud, domain]));
    if (!evidence) return [];
    if (!evidence.t3Mcp || !site || !isT3McpHost(site, domain)) return evidence.rules;
    return evidence.rules.map((rule) => ({ ...rule, t3McpSite: site }));
  }

  interval(host: PasskeyHost, now: number) {
    this.refresh(now);
    const name = ACCESS_NAME_PREFIX + host.cardId + " people-passkey";
    const after = this.proofs.get(JSON.stringify([host.id, host.aud, host.domain, host.policyId, name]));
    const before = Math.floor(this.observedAt / 1000);
    return after === undefined || before * 1000 + LEASE_MS <= now + 15000 ? null : { after, before };
  }
}
