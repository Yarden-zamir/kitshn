import { LOGIN_PASSKEY_PATH } from "@kitshn/core/active-site";
// One fresh application listing supplies the passkey intervals and tunnel path policies.
import { Schema } from "effect";
import { CONTENT_MFA_MS, KEEPALIVE_MS, LEASE_MS } from "@kitshn/core";
import { T3_MCP_POST_PATHS } from "../../../../daemon/src/v3/protocol.ts";
import { getMeta, putMeta } from "../db/store.ts";
import { ACCESS_NAME_PREFIX, foreignPaths } from "../reconcile/plan.ts";
import { sha256Hex } from "./parity.ts";

const mfa = Schema.is(
  Schema.Struct({
    mfa_disabled: Schema.Literal(false),
    allowed_authenticators: Schema.Array(Schema.Literals(["biometrics", "security_key"])).check(
      Schema.isMinLength(1),
    ),
  }),
);
const boundedMfa = Schema.is(Schema.Struct({ session_duration: Schema.Literal("24h") }));
// Accept the same duration units the reconciler writes. A short Wire can lower the app bound.
function boundedSession(duration: unknown) {
  const match = typeof duration === "string" && /^([1-9]\d*)([hm])$/.exec(duration);
  return !!match && Number(match[1]) * (match[2] === "h" ? 3_600_000 : 60_000) <= CONTENT_MFA_MS;
}
const passkeyApp = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    domain: Schema.String,
    aud: Schema.String,
    type: Schema.optionalKey(Schema.String),
    self_hosted_domains: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    session_duration: Schema.optionalKey(Schema.Unknown),
    updated_at: Schema.String,
    policies: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        updated_at: Schema.String,
        decision: Schema.Literals(["allow", "non_identity"]),
        mfa_config: Schema.optionalKey(Schema.Unknown),
        precedence: Schema.optionalKey(Schema.Int),
        uid: Schema.optionalKey(Schema.String),
        include: Schema.optionalKey(Schema.Unknown),
        require: Schema.optionalKey(Schema.Unknown),
        exclude: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
);
const emails = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ email: Schema.Struct({ email: Schema.String }) })).check(
    Schema.isMinLength(1),
  ),
  { onExcessProperty: "error" },
);
const tokens = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ service_token: Schema.Struct({ token_id: Schema.NonEmptyString }) })).check(
    Schema.isMinLength(1),
  ),
  { onExcessProperty: "error" },
);
const empty = Schema.is(Schema.Tuple([]));
const appliedPolicies = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        precedence: Schema.optionalKey(Schema.Int),
      }),
    ),
  ),
);
const desiredKeys = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

export type PasskeyHost = {
  readonly cardId: string;
  readonly domain: string;
  readonly id: string;
  readonly aud: string;
  readonly policies: string;
  readonly keys: string;
};

type Proof = {
  bounded: boolean;
  after: number;
  policies: readonly { readonly id: string; readonly name: string; readonly role: string }[];
  emails: readonly string[] | null;
};

/** The signed email must identify exactly one admission rule. Only accept the
 * literal selectors and policy order that policiesOf emits for a shared host. */
function passkeyEvidence(apps: readonly unknown[], now: number) {
  const proofs = new Map<string, Proof>();
  if (apps.length >= 1000) return proofs;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of apps) {
    if (!entry || typeof entry !== "object") continue;
    for (const key of ["id", "aud"] as const) {
      const value = (entry as Record<string, unknown>)[key];
      if (typeof value !== "string") continue;
      if (seen.has(key + value)) duplicates.add(key + value);
      seen.add(key + value);
    }
  }
  for (const entry of apps) {
    const parsed = passkeyApp(entry);
    if (parsed._tag === "None") continue;
    const app = parsed.value;
    const { policies } = app;
    const shared = policies.length > 1;
    const site =
      app.domain.endsWith(LOGIN_PASSKEY_PATH) &&
      !app.domain.slice(0, -LOGIN_PASSKEY_PATH.length).includes("/");
    if (
      !app.id ||
      !app.aud ||
      duplicates.has("id" + app.id) ||
      duplicates.has("aud" + app.aud) ||
      !app.domain ||
      (app.domain.includes("/") && (!site || shared)) ||
      app.name !== ACCESS_NAME_PREFIX + app.domain ||
      !policies.length ||
      policies.length > 3 ||
      new Set(policies.map((p) => p.id)).size !== policies.length ||
      (shared &&
        (app.type !== "self_hosted" ||
          app.self_hosted_domains?.length !== 1 ||
          app.self_hosted_domains[0] !== app.domain))
    )
      continue;
    const updates = [app.updated_at, ...policies.map((p) => p.updated_at)].map(Date.parse);
    if (!updates.every((time) => time > 0 && time <= now)) continue;
    const roles = [
      ...(policies[0]!.name.endsWith(" people") ? ["people"] : []),
      "people-passkey",
      ...(policies.at(-1)!.name.endsWith(" tokens") ? ["tokens"] : []),
    ];
    if (roles.length !== policies.length) continue;
    const people = new Set<string>();
    const eligible: string[] = [];
    const valid = policies.every((policy, index) => {
      const role = roles[index]!;
      if (!policy.id || (policy.uid !== undefined && policy.uid !== policy.id)) return false;
      if (role === "people-passkey" && !mfa(policy.mfa_config)) return false;
      if (!shared) return policy.decision === "allow";
      if (policy.precedence !== index + 1 || !empty(policy.require) || !empty(policy.exclude)) return false;
      if (role === "tokens")
        return policy.decision === "non_identity" && tokens(policy.include)._tag === "Some";
      const selectors = emails(policy.include);
      if (policy.decision !== "allow" || selectors._tag === "None") return false;
      for (const selector of selectors.value) {
        const address = selector.email.email.toLowerCase();
        if (!/^[^\s@*]{1,64}@[^\s@*]{1,253}$/.test(address) || people.has(address)) return false;
        people.add(address);
        if (role === "people-passkey") eligible.push(address);
      }
      return true;
    });
    if (valid)
      proofs.set(JSON.stringify([app.id, app.aud, app.domain]), {
        bounded:
          boundedSession(app.session_duration) &&
          boundedMfa(policies[roles.indexOf("people-passkey")]!.mfa_config),
        after: Math.floor(Math.max(...updates) / 1000),
        policies: policies.map(({ id, name }, index) => ({
          id,
          name,
          role: (site ? "login-passkey-" : "") + roles[index]!,
        })),
        emails: shared ? eligible.sort() : null,
      });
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
/**
 * The last observation with its time. After a cold start it counts as long as in a warm kernel (`current`), and never
 * longer. Give the key another name when the meaning of its value changes.
 */
const OBSERVATION = "machine-access-observation";
const SAVE_MS = 30_000;
const Text = Schema.String;
const Saved = Schema.fromJsonString(
  Schema.Struct({
    observedAt: Schema.Finite,
    digest: Text,
    proofs: Schema.Array(
      Schema.Tuple([
        Text,
        Schema.Struct({
          bounded: Schema.Boolean,
          after: Schema.Finite,
          policies: Schema.Array(Schema.Struct({ id: Text, name: Text, role: Text })),
          emails: Schema.NullOr(Schema.Array(Text)),
        }),
      ]),
    ),
    paths: Schema.Array(
      Schema.Tuple([
        Text,
        Schema.Struct({
          rules: Schema.Array(Schema.Struct({ hostname: Text, path: Text, aud: Schema.NullOr(Text) })),
          t3Mcp: Schema.Boolean,
        }),
      ]),
    ),
  }),
);
const readSaved = Schema.decodeUnknownOption(Saved);
const readAudiences = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
type PathRule = { hostname: string; path: string; aud: string | null };
type HostPaths = { readonly rules: readonly Readonly<PathRule>[]; readonly t3Mcp: boolean };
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
  private proofs = new Map<string, Proof>();
  private checkedAt = -Infinity;
  pending: Promise<boolean> | undefined;
  private observedAt = -Infinity;
  private observed: string | undefined;
  /** The row of the last observation, read once. Null: there is none. */
  private saved: typeof Saved.Type | null | undefined;
  private restored = false;
  /** Cloudflare gave no answer to the last listing. */
  private unanswered = false;

  constructor(
    private readonly sql: SqlStorage,
    private readonly list: () => Promise<readonly unknown[]>,
    private readonly publish: (read: Promise<boolean>) => void,
  ) {
    this.pathAudiences = new Set(readAudiences(getMeta(sql, PATH_AUDIENCES) ?? "[]"));
  }

  private last() {
    if (this.saved === undefined) {
      const saved = readSaved(getMeta(this.sql, OBSERVATION));
      this.saved = saved._tag === "Some" ? saved.value : null;
    }
    return this.saved;
  }

  /** What the last observation took away has to be gone after a cold start too, so only its time can wait. */
  private save(observedAt: number, digest: string, changed: boolean) {
    if (!changed && (digest === "" || observedAt - (this.last()?.observedAt ?? 0) < SAVE_MS)) return;
    this.saved = { observedAt, digest, proofs: [...this.proofs], paths: [...this.paths] };
    putMeta(this.sql, OBSERVATION, JSON.stringify(this.saved));
  }

  /**
   * Before a policy or a login is built. Without the saved observation, the first policy after a cold start has no proof,
   * and each machine ends the logins that need it. An old one, or one from later than now, counts as little as in a warm
   * kernel (`current`, `refresh`).
   */
  private look(now: number) {
    const saved = !this.restored && this.observed === undefined ? this.last() : null;
    this.restored = true;
    if (saved) {
      this.observedAt = saved.observedAt;
      this.observed = saved.digest;
      this.proofs = new Map(saved.proofs);
      this.paths = new Map(saved.paths);
    }
    this.refresh(now);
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

  /** A lease renewal still polls for newly scoped audiences, without rebuilding policy. */
  refresh(now: number, force = false) {
    const age = now - this.checkedAt;
    if (!this.pending && (force || age < 0 || age >= LEASE_MS / 2)) {
      this.checkedAt = now;
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 4000);
      });
      const read = Promise.race([this.list(), timeout])
        .catch(() => null)
        .then(async (apps) => {
          clearTimeout(timer);
          if (apps === null) {
            // No answer is no removal. What the last one proved counts to its end.
            this.unanswered = true;
            return this.checkedAt !== now;
          }
          const proofs = passkeyEvidence(apps, now);
          const { paths, scoped } = pathEvidence(apps, this.pathAudiences);
          // Application order and observation time do not change the evidence. Policy
          // order, passkey cutoffs, literal selectors and path rules do.
          const digest =
            proofs.size || paths.size
              ? await sha256Hex(
                  JSON.stringify([
                    [...proofs.keys()].sort().map((key) => [key, proofs.get(key)]),
                    [...paths.keys()].sort().map((key) => [key, paths.get(key)]),
                  ]),
                )
              : "";
          const discovered = scoped.size !== this.pathAudiences.size;
          if (discovered) {
            putMeta(this.sql, PATH_AUDIENCES, JSON.stringify([...scoped]));
            this.pathAudiences = scoped;
            this.paths.clear();
            this.observed = undefined;
          }
          if (this.checkedAt !== now) return true;
          const changed = digest !== (this.last()?.digest ?? "");
          this.observed = digest;
          this.paths = paths;
          this.proofs = proofs;
          this.observedAt = now;
          this.unanswered = false;
          this.save(now, digest, changed || discovered);
          return changed || discovered;
        })
        .finally(() => {
          this.pending = undefined;
        });
      this.pending = read;
      this.publish(read);
    }
    if (age < 0 || now < this.observedAt) {
      this.proofs.clear();
      this.paths.clear();
      this.observed = undefined;
    }
  }

  get observing() {
    return this.pending !== undefined || Number.isFinite(this.checkedAt);
  }

  /** Passkey timestamps use whole seconds. A snapshot built inside the final
   * fifteen seconds omits evidence and needs a follow-up after the provider read. Without an answer no follow-up comes.
   * Then the lease that ends with this evidence has to reach the next question of the machine, or everything on it closes. */
  current(now: number) {
    const rest = this.unanswered ? KEEPALIVE_MS + 15000 : 15000;
    return this.observed !== undefined && Math.floor(this.observedAt / 1000) * 1000 + LEASE_MS > now + rest;
  }

  /** After a cold start it can be the saved one. A renewal needs a fresh listing all the same (`extend`). */
  get evidence() {
    return this.observed;
  }

  get expiresAt() {
    return this.observedAt + LEASE_MS;
  }

  needsObservation(aud: string) {
    return this.pathAudiences.has(aud);
  }

  allowsAudience(id: string, aud: string, domain: string, now: number) {
    this.look(now);
    return (
      !this.needsObservation(aud) || (this.paths.has(JSON.stringify([id, aud, domain])) && this.current(now))
    );
  }

  pathsFor(id: string, aud: string, domain: string, now: number, site: string | null) {
    this.look(now);
    if (!this.current(now)) return [];
    const evidence = this.paths.get(JSON.stringify([id, aud, domain]));
    if (!evidence) return [];
    if (!evidence.t3Mcp || !site || !isT3McpHost(site, domain)) return evidence.rules;
    return evidence.rules.map((rule) => ({ ...rule, t3McpSite: site }));
  }

  interval(host: PasskeyHost, now: number, requireBound = false) {
    this.look(now);
    const proof = this.proofs.get(JSON.stringify([host.id, host.aud, host.domain]));
    const before = Math.floor(this.observedAt / 1000);
    if (!proof || (requireBound && !proof.bounded) || !this.current(now)) return null;
    const applied = appliedPolicies(host.policies);
    const keys = desiredKeys(host.keys);
    if (
      applied._tag === "None" ||
      keys._tag === "None" ||
      applied.value.length !== proof.policies.length ||
      keys.value.length !== proof.policies.length ||
      !proof.policies.every(
        ({ id, name, role }, i) =>
          applied.value[i]!.id === id &&
          (proof.emails === null || applied.value[i]!.precedence === i + 1) &&
          keys.value[i] === host.cardId + ":" + role &&
          name === ACCESS_NAME_PREFIX + host.cardId + " " + role,
      )
    )
      return null;
    return { after: proof.after, before, emails: proof.emails };
  }
}
