// WP2.2: the desired Cloudflare state of the graph (docs/v3/architecture.md sections 1.1 and 2.2). Pure: the engine
// (`engine.ts`) diffs this against `cf_objects` and makes the calls.
import {
  routingCapabilities,
  type RoutingAdapter,
  type HostClaim,
  accessPathOrder,
  CONTENT_MFA_MS,
  hasFullControl,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  compileAccess,
  effectiveAudience,
  getLeaf,
  isActive,
  leavesOf,
  cardHostnames,
  roomTarget,
  workloadIngress,
  type AccessAllow,
  type AccessPolicy,
  type CardId,
  type Graph,
  type PauseMode,
} from "@kitshn/core/client";
import type { Json } from "../db/store.ts";
import type { Projection } from "../kernel/external-projection.ts";
import { LOGIN_PASSKEY_PATH, LOGIN_PATH, hookTokenCards, siteLogins } from "@kitshn/core/active-site";

/** Everything kitshn makes in Access has a name with this start, so kitshn never touches other objects (K-408). */
export const ACCESS_NAME_PREFIX = "kitshn ";
export type KitshnName = `${typeof ACCESS_NAME_PREFIX}${string}`;

/** Where an exposure sends its hostname (plugin capability 3). */
export type ExposureTarget =
  | {
      readonly kind: "tunnel";
      readonly tunnelId: string;
      /** The ingress service of cloudflared, for example `http://localhost:8080` or `unix:/run/app.sock`. */
      readonly service: string;
      /** K-1108: the origin is down or a deploy job runs, so a route of the kitshn Worker answers first. */
      readonly offline: boolean;
      /** K-1105: a dev server gets the Host header `localhost`. */
      readonly httpHostHeader?: "localhost";
    }
  | { readonly kind: "worker"; readonly script: string }
  /** The kitshn Worker serves the file from R2. */
  | { readonly kind: "r2" }
  | { readonly kind: "external"; readonly cname: string; readonly offline: boolean };

export interface Exposure extends HostClaim {
  readonly cardId: CardId;
  readonly zoneId: string;
  readonly target: ExposureTarget;
}

/** An Access entry that Access knows by a service token. */
export type ServiceTokenLeaf = Pick<AccessAllow, "externalId"> & {
  readonly verifier: Exclude<AccessAllow["verifier"], "person">;
};

export interface PlanInput {
  readonly projection?: Projection | undefined;
  readonly graph: Graph;
  readonly exposures: readonly Exposure[];
  readonly now: number;
  /** The script of the kitshn Worker: it serves R2 files and the offline page (K-1108). */
  readonly edgeScript: string;
  /**
   * K-402, K-107: the Access service token id of a token leaf (its client id) or a machine (its place card id). null:
   * it is missing, so the Access of its cards stays as it is. undefined: the machine was cut off and gets no access.
   */
  readonly serviceTokenId: (leaf: ServiceTokenLeaf) => string | null | undefined;
  /** `lockdown` drops every Bypass policy, so every hostname asks for an Access login. */
  readonly pauseMode: PauseMode;
  /** `access/signed-in`: the account has seats for strangers. Missing: no Access policy lets in just anyone. */
  readonly signedInOpen?: boolean;
  /** K-603: the Access team of the origin checks (`<team>.cloudflareaccess.com`). null: no rule gets a check. */
  readonly teamName: string | null;
  /** K-1623: the Access applications of the account. null: kitshn could not read them, so every tunnel holds. */
  readonly accessApps: readonly AccessAppListing[] | null;
  /** #348: per tunnel whose place holds a card, the hostnames of its placed cards and the ingress of the tunnel now. */
  readonly tunnels: ReadonlyMap<string, PlacedTunnel>;
  /** Plan #401: who the `kitshn sessions` app admits, and its hosts. null: no app (no zone). */
  readonly sessions?: SessionsAccess | null;
  /** The admin host (`KITSHN_HOST`), lowercase: its `/public/op` path gets a Bypass for `everyone`. null: none. */
  readonly adminHost?: string | null;
  /**
   * K-414: the hook token id of each card that has one. A card's app admits only its own token, and only while
   * `hookTokenCards` names the card: a hook calls it, the configurer still uses it, and kitshn is not paused.
   */
  readonly hookTokenIds?: ReadonlyMap<string, string>;
}

/**
 * The one Access application of every exposed session host (section 3, K-637). Access proves "a known kitshn member";
 * the Pass decides. It admits each person leaf and the service token of each device, token and machine, and the
 * service token of the Worker's own relay. The reconciler builds it from the exposed session hosts and is its only
 * writer.
 */
export interface SessionsAccess {
  /** The exposed session host of each machine (`sessionHostname`), lowercase. */
  readonly hostnames: readonly string[];
  /** The email of each person leaf. */
  readonly people: readonly string[];
  /** The Access service token ids of every token leaf and machine, and of the relay. */
  readonly tokenIds: readonly string[];
}

/** The key of the `kitshn sessions` app and of its policies. No card id starts with `:`, so no card key equals one. */
export const SESSIONS_APP_KEY = ":sessions";
export const SESSIONS_APP_NAME = `${ACCESS_NAME_PREFIX}sessions` as const;

/** The policies and the application of `kitshn sessions`, or none while no machine exposes a session host. */
function sessionsObjects(sessions: SessionsAccess): DesiredCfObject[] {
  const hosts = unique(sessions.hostnames.map((host) => host.toLowerCase()));
  const [first] = hosts;
  if (first === undefined) return [];
  const policy = (
    role: string,
    body: Pick<AccessPolicyBody, "decision" | "include">,
  ): Extract<DesiredCfObject, { kind: "access_policy" }> => ({
    kind: "access_policy",
    key: `${SESSIONS_APP_KEY}:${role}`,
    body: { name: `${SESSIONS_APP_NAME} ${role}`, require: [], exclude: [], ...body },
  });
  const people = unique(sessions.people.map((email) => email.toLowerCase()));
  const tokens = unique(sessions.tokenIds);
  const policies = [
    ...(people.length === 0
      ? []
      : [policy("people", { decision: "allow", include: people.map((email) => ({ email: { email } })) })]),
    // Access lets service tokens in only through Service Auth (K-402).
    ...(tokens.length === 0
      ? []
      : [
          policy("tokens", {
            decision: "non_identity",
            include: tokens.map((token_id) => ({ service_token: { token_id } })),
          }),
        ]),
  ];
  return [
    ...policies,
    {
      kind: "access_app",
      key: SESSIONS_APP_KEY,
      body: {
        name: SESSIONS_APP_NAME,
        type: "self_hosted",
        domain: first,
        destinations: hosts.map((uri) => ({ type: "public" as const, uri })),
        session_duration: formatDuration(SESSION_MS),
        same_site_cookie_attribute: "lax",
        // Browser Sessions relay through the Worker, and the CLI uses one JWT across all session hosts, so Access
        // never needs to chain redirect cookies across every host in `destinations`.
        eager_redirect_cookie_setting: false,
        policyKeys: policies.map((each) => each.key),
      },
    },
  ];
}

/**
 * #348: the cards that the place of one tunnel holds, of any kind. A tunnel has an entry only while its place holds a
 * card besides its place card. `placed` maps each lowercase hostname in the body of a placed card to that card.
 * `applied` holds the rules of the tunnel as kitshn knows them, or null when it knows none.
 */
export interface PlacedTunnel {
  readonly placed: ReadonlyMap<string, CardId>;
  readonly applied: readonly CloudflaredRule[] | null;
  /** `applied` holds every rule that the tunnel serves now, so an address with no rule has nothing to lose. */
  readonly live?: boolean;
  /** `ruleKey` of the rules that kitshn found in the tunnel and never made. They stay until kitshn plans the same rule. */
  readonly found?: ReadonlySet<string>;
}

/** Tells the rules of one tunnel apart. */
export const ruleKey = ({ hostname, path }: Pick<CloudflaredRule, "hostname" | "path">) =>
  `${hostname.toLowerCase()}${path === undefined ? "" : ` ${path}`}`;

/** K-1623: one Access application as Cloudflare lists it, with the fields that the path rules read. */
export interface AccessAppListing {
  /** The API lists it; the K-1623 cache leaves it out. */
  readonly id?: string;
  readonly name: string;
  readonly domain: string;
  readonly aud: string;
  readonly self_hosted_domains?: readonly string[];
  /** The API lists the id and precedence of each policy too; the K-1623 cache keeps the decision only. */
  readonly policies?: ReadonlyArray<{
    readonly decision: string;
    readonly id?: string;
    readonly precedence?: number;
  }>;
}

/** One reusable Access policy as Cloudflare lists it. */
export interface AccessPolicyListing {
  readonly id: string;
  readonly name: string;
  readonly include?: readonly unknown[] | null;
}

/**
 * K-603: the Access check of an ingress rule. `app`: the key of a kitshn application; the engine puts in its AUD once
 * Cloudflare holds it with no Bypass. `aud`: the AUD of an application that kitshn did not make (K-1623).
 */
export type IngressCheck = { readonly app: string } | { readonly aud: string };

export type IngressRule = {
  readonly hostname: string;
  /** K-1623: a cloudflared path expression (`ingressPath`). */
  readonly path?: string;
  readonly service: string;
  /** K-1105 */
  readonly httpHostHeader?: "localhost";
  readonly check: IngressCheck | null;
  /** The settings of a kept rule. They stay as they are, except for an Access check that `check` replaces. */
  readonly origin?: NonNullable<CloudflaredRule["originRequest"]>;
};

/** A rule as cloudflared takes it, and as `cf_objects` keeps the applied ingress. */
export type CloudflaredRule = {
  readonly hostname: string;
  readonly path?: string;
  readonly service: string;
  /** A rule that kitshn did not make can hold any other setting of cloudflared too, such as `noTLSVerify`. */
  readonly originRequest?: {
    readonly [setting: string]: Json;
    readonly access?: {
      readonly required?: boolean;
      readonly teamName: string;
      readonly audTag: readonly string[];
    };
  };
};

export type DnsBody = {
  readonly zoneId: string;
  readonly type: "CNAME" | "AAAA";
  readonly name: string;
  readonly content: string;
  readonly proxied: true;
  readonly comment: "kitshn";
};
/** The client appends the catch-all `http_status:404` rule. The engine turns each rule into a `CloudflaredRule`. */
export type IngressBody = {
  readonly tunnelId: string;
  readonly teamName: string | null;
  readonly ingress: readonly IngressRule[];
  /** `PlacedTunnel.found` for the next run. Only `cf_objects` keeps it. */
  readonly found?: readonly string[];
};
export type RouteBody = { readonly zoneId: string; readonly pattern: string; readonly script: string };

export type AccessRule =
  | { readonly email: { readonly email: string } }
  | { readonly service_token: { readonly token_id: string } }
  | { readonly everyone: Record<string, never> };

export type AccessPolicyBody = {
  readonly name: KitshnName;
  readonly decision: "allow" | "bypass" | "deny" | "non_identity";
  readonly include: readonly AccessRule[];
  readonly require: readonly AccessRule[];
  readonly exclude: readonly AccessRule[];
  /** K-103: independent MFA asks for a passkey or a security key after the login. */
  readonly mfa_config?: typeof PASSKEY_MFA | typeof FRESH_PASSKEY_MFA;
};

export type AccessAppBody = {
  readonly name: KitshnName;
  readonly type: "self_hosted";
  readonly domain: string;
  /** Every hostname of an app that guards more than one: the `kitshn sessions` app lists each session host. */
  readonly destinations?: ReadonlyArray<{ readonly type: "public"; readonly uri: string }>;
  readonly session_duration: string;
  readonly same_site_cookie_attribute: "lax";
  /** Preemptive multi-host cookie redirect chain; off for `kitshn sessions` so login never chains across other hosts. */
  readonly eager_redirect_cookie_setting?: boolean;
  /** false: the session cookie of a path app holds for the whole host, so the Active Site login reaches every path. */
  readonly path_cookie_attribute?: boolean;
  /** Keys of `access_policy` objects in precedence order; the engine puts their Cloudflare ids in. */
  readonly policyKeys: readonly string[];
};

interface Bodies {
  readonly access_policy: AccessPolicyBody;
  readonly access_app: AccessAppBody;
  readonly tunnel_ingress: IngressBody;
  readonly dns: DnsBody;
  readonly worker_route: RouteBody;
}
export type CfKind = keyof Bodies;
export type DesiredCfObject = {
  [K in CfKind]: { readonly kind: K; readonly key: string; readonly body: Bodies[K] };
}[CfKind];

/** The order in which the engine creates and updates objects; it deletes in the reverse order (K-410). */
export const PHASE: Record<CfKind, number> = {
  access_policy: 0,
  access_app: 1,
  tunnel_ingress: 2,
  dns: 3,
  worker_route: 4,
};
export const CF_KINDS = (Object.keys(PHASE) as CfKind[]).sort((a, b) => PHASE[a] - PHASE[b]);

export interface Plan {
  readonly objects: readonly DesiredCfObject[];
  /** `token:<client id>` and `place:<place id>` entries with no service token id. They get no rule, so they fail closed. */
  readonly missingTokens: readonly string[];
  /** Only these cards need to wait when unrelated Cloudflare objects settled. */
  readonly heldCards: ReadonlyMap<CardId, string>;
  /** #348: tunnels whose ingress the engine must neither write nor delete in this run, and why. */
  readonly heldTunnels: ReadonlyArray<{ readonly tunnelId: string; readonly reason: string }>;
  /**
   * #348: lowercase hostnames whose DNS records the engine keeps: those of placed cards that no exposure reports (the
   * plan also keeps their ingress rules and their Access, which follows the Wires as usual), and every hostname of a
   * held tunnel that no exposure claims.
   */
  readonly keptHostnames: readonly string[];
  /**
   * H6: the hostnames that the plan left out, with the card and the reason: a second claim of a hostname (the first
   * claim keeps it), or a hostname that is no DNS name. One bad claim never stops the plan of every other card.
   */
  readonly conflicts: ReadonlyArray<{
    readonly hostname: string;
    readonly cardId: CardId;
    readonly reason: string;
  }>;
}

const PASSKEY_MFA = {
  allowed_authenticators: ["biometrics", "security_key"],
  session_duration: "24h",
} as const;

/** K-1723: the session of the passkey application on `/op/passkey`, so a passkey op asks for the passkey again. */
export const FRESH_PASSKEY_MFA = {
  allowed_authenticators: ["biometrics", "security_key"],
  session_duration: "10m",
} as const;
/** The reusable policy of the passkey application. The bootstrap script makes it, and the reconciler owns its people. */
export const FRESH_PASSKEY_NAME = `${ACCESS_NAME_PREFIX}fresh passkey` as const;

const MINUTE = 60_000;
/** K-109 */
const SESSION_MS = 720 * 60 * MINUTE;
/** The session of an Active Site passkey login app, as long as its MFA session and the pages passkey login (K-1004). */
const PASSKEY_LOGIN_MS = 24 * 60 * MINUTE;
/**
 * The cap of a timed Wire rounds up to this step, so the app body changes at most once per step and not on every
 * run. Known limit: a session may outlast the Wire by less than one step; K-409 revokes it at the end. Revisit if
 * Access gets a per-policy session end.
 */
export const SESSION_STEP_MS = 15 * MINUTE;

/** The access application of one hostname of one card. v2 used `app:<card>:<address>` (adopted by the engine). */
export const appKey = (cardId: CardId, hostname: string) => `${cardId}:${hostname}`;

/**
 * K-1623: the paths on `host` of applications that kitshn did not make. A path of an application with a Bypass policy
 * comes with no Access token, so it gets no check; any other path comes with its own application's token. Longest
 * first, as cloudflared takes the first rule that matches.
 */
export function foreignPaths(
  apps: readonly AccessAppListing[],
  host: string,
): Array<{ readonly path: string; readonly aud: string | null }> {
  return apps
    .filter((app) => !app.name.startsWith(ACCESS_NAME_PREFIX))
    .flatMap((app) => {
      const bypass = (app.policies ?? []).some((policy) => policy.decision === "bypass");
      return [...new Set([app.domain, ...(app.self_hosted_domains ?? [])])].flatMap((domain) => {
        // DNS names compare in lowercase; a path keeps its case, as Access matches it.
        const slash = domain.indexOf("/");
        return slash > 0 && domain.slice(0, slash).toLowerCase() === host.toLowerCase()
          ? [{ path: domain.slice(slash), aud: bypass ? null : app.aud }]
          : [];
      });
    })
    .sort(accessPathOrder);
}

/**
 * K-1623: the cloudflared path rule of an Access application path. `*` matches anything, and a path without one also
 * covers the paths below it, as Access does. cloudflared takes a regular expression.
 */
export function ingressPath(path: string): string {
  const pattern = path
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return path.endsWith("*") ? `^${pattern}` : `^${pattern}(/|$)`;
}

/**
 * #348: an applied rule, kept as it is. Its check names the AUD that Cloudflare holds. `origin` goes along for a live
 * rule and for settings that kitshn never writes, so a rule of kitshn plans the same body before and after a report.
 */
const keptRule = (rule: CloudflaredRule, live: boolean): IngressRule => {
  const { access, httpHostHeader, ...more } = rule.originRequest ?? {};
  const aud = access?.audTag[0];
  const plain =
    Object.keys(more).length === 0 &&
    (httpHostHeader === undefined || httpHostHeader === "localhost") &&
    (access === undefined || (access.required === true && access.audTag.length === 1));
  return {
    hostname: rule.hostname,
    ...(rule.path === undefined ? {} : { path: rule.path }),
    service: rule.service,
    ...(rule.originRequest !== undefined && (live || !plain)
      ? { origin: rule.originRequest }
      : httpHostHeader === undefined
        ? {}
        : { httpHostHeader: "localhost" as const }),
    check: aud === undefined ? null : { aud },
  };
};

const formatDuration = (ms: number) =>
  ms % (60 * MINUTE) === 0 ? `${ms / (60 * MINUTE)}h` : `${ms / MINUTE}m`;

/** K-109, capped to the remaining time of the shortest timed Wire behind the app (section 2.3). */
export function sessionDuration(access: AccessPolicy, now: number, base = SESSION_MS): string {
  const ends = access.allow.flatMap((entry) => (entry.endsAt === null ? [] : [entry.endsAt]));
  if (access.bypass || ends.length === 0) return formatDuration(base);
  const remaining = Math.min(...ends) - now;
  const capped = Math.max(1, Math.ceil(remaining / SESSION_STEP_MS)) * SESSION_STEP_MS;
  return formatDuration(Math.min(base, capped));
}

export function projectedSessionDuration(access: AccessPolicy, now: number) {
  return sessionDuration(
    access,
    now,
    access.allow.some((entry) => entry.needsPasskey) ? CONTENT_MFA_MS : undefined,
  );
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const unique = (values: readonly string[]) => [...new Set(values)].sort(byText);

/**
 * `access/signed-in`: the policy of a Wire to `Anyone who signs in`, beside the named people of the card, so adding it
 * takes no rule away. Without seats for strangers it turns into a refusal and stays on the app. So the engine can tell
 * that from a Wire that ended, which removes the policy: only the end of the Wire ends the sessions of who is in.
 */
export const isSignedInPolicy = (key: string): boolean => /:(login-)?anyone$/.test(key);

function policiesOf(
  cardId: CardId,
  access: AccessPolicy,
  signedInOpen: boolean,
  serviceTokenId: PlanInput["serviceTokenId"],
  missingTokens: Set<string>,
  heldCards: Map<CardId, string>,
  /** A role prefix for a second app of the card (`login-`), so its policies never share a key with the host app. */
  scope = "",
  /** Service token ids that no Member gives, such as the hook token of a hook target. */
  extraTokens: readonly string[] = [],
): Array<Extract<DesiredCfObject, { kind: "access_policy" }>> {
  const policy = (
    role: string,
    body: Pick<AccessPolicyBody, "decision" | "include" | "mfa_config">,
  ): Extract<DesiredCfObject, { kind: "access_policy" }> => ({
    kind: "access_policy",
    key: `${cardId}:${scope}${role}`,
    body: { name: `${ACCESS_NAME_PREFIX}${cardId} ${scope}${role}`, require: [], exclude: [], ...body },
  });
  // K-403: a card that everyone views lets everyone in, so it needs no identity policy.
  if (access.bypass) return [policy("bypass", { decision: "bypass", include: [{ everyone: {} }] })];

  const people: string[] = [];
  const passkeyPeople: string[] = [];
  const tokens: string[] = [...extraTokens];
  for (const entry of access.allow) {
    if (entry.verifier === "person") (entry.needsPasskey ? passkeyPeople : people).push(entry.externalId);
    else if (entry.needsPasskey)
      throw new Error(`The ${entry.verifier} ${entry.leafId} holds a passkey grant (guardrail 1)`);
    else {
      const tokenId = serviceTokenId({ verifier: entry.verifier, externalId: entry.externalId });
      if (tokenId === undefined) continue;
      if (tokenId === null) {
        missingTokens.add(`${entry.verifier}:${entry.externalId}`);
        heldCards.set(cardId, "A service token is missing.");
      } else tokens.push(tokenId);
    }
  }
  const emails = (list: string[]) => unique(list).map((email) => ({ email: { email } }));
  return [
    ...(people.length === 0 ? [] : [policy("people", { decision: "allow", include: emails(people) })]),
    ...(passkeyPeople.length === 0
      ? []
      : [
          policy("people-passkey", {
            decision: "allow",
            include: emails(passkeyPeople),
            mfa_config: PASSKEY_MFA,
          }),
        ]),
    // Access lets service tokens in only through Service Auth (K-402).
    ...(tokens.length === 0
      ? []
      : [
          policy("tokens", {
            decision: "non_identity",
            include: unique(tokens).map((token_id) => ({ service_token: { token_id } })),
          }),
        ]),
    // Last, so a refusal of strangers never comes before the named people. An allow policy still asks for a login, so
    // `everyone` here is each person who proves an identity.
    ...(access.anyLogin
      ? [policy("anyone", { decision: signedInOpen ? "allow" : "deny", include: [{ everyone: {} }] })]
      : []),
  ];
}

/**
 * K-1723: the policy that lets people reach `/op/passkey`: each person of an active passkey Wire on any target, and
 * each person with a full `control` grant on the top Room, whose owner routes also answer there. null with no such person,
 * so the policy never gets an empty include list.
 */
export function freshPasskeyPolicy(
  graph: Graph,
  now: number,
  projection?: Projection,
): AccessPolicyBody | null {
  const emails: string[] = [];
  for (const wire of projection?.freshPasskey ?? [...graph.wires.values()].filter((w) => w.needsPasskey)) {
    if (!isActive(wire, now)) continue;
    for (const leafId of leavesOf(graph, wire.who)) {
      const leaf = getLeaf(graph, leafId);
      if (leaf.verifier === "person") emails.push(leaf.externalId.toLowerCase());
    }
  }
  // The facts graph has no Wires. Plain owners still need the independent passkey route.
  const owners = (index: Graph) => effectiveAudience(index, roomTarget(KITSHN_ROOM_ID), now).grants;
  if (graph.rooms.has(KITSHN_ROOM_ID))
    for (const grant of projection ? projection.compileOffline(owners) : owners(graph))
      if (grant.verifier === "person" && hasFullControl(grant) && grant.asks === null)
        emails.push(grant.externalId.toLowerCase());
  if (emails.length === 0) return null;
  return {
    name: FRESH_PASSKEY_NAME,
    decision: "allow",
    include: unique(emails).map((email) => ({ email: { email } })),
    require: [],
    exclude: [],
    mfa_config: FRESH_PASSKEY_MFA,
  };
}

/**
 * Whether the graph opens `/public/op` to a visitor with no login: an active `everyone` Wire above `view` or with an
 * `ops` list. A full-level `view` Wire needs no op: it opens the hostname of its card through `compileAccess`. A
 * passkey Wire of `everyone` opens nothing, because only a person proves a passkey. `lockdown` opens nothing.
 */
export function opensPublicOps(graph: Graph, now: number, pauseMode: PauseMode): boolean {
  if (pauseMode === "lockdown") return false;
  return [...graph.wires.values()].some(
    (wire) =>
      isActive(wire, now) &&
      leavesOf(graph, wire.who).has(EVERYONE_MEMBER_ID) &&
      !wire.needsPasskey &&
      (atLeast(wire.level, "use") || wire.ops !== null),
  );
}

/** The key of the `/public/op` application. No card id starts with `:`, so no card key equals one. */
export const PUBLIC_OP_KEY = ":public-op";
export const PUBLIC_OP_POLICY_KEY = `${PUBLIC_OP_KEY}:bypass`;

/**
 * The Bypass application of `/public/op` on the admin host. The Worker runs every call there as `everyone`, so a
 * signed-in person and a machine keep calling `/op` with their own identity.
 */
function publicOpObjects(host: string): DesiredCfObject[] {
  const policy: Extract<DesiredCfObject, { kind: "access_policy" }> = {
    kind: "access_policy",
    key: PUBLIC_OP_POLICY_KEY,
    body: {
      name: `${ACCESS_NAME_PREFIX}public op bypass`,
      decision: "bypass",
      include: [{ everyone: {} }],
      require: [],
      exclude: [],
    },
  };
  return [
    policy,
    {
      kind: "access_app",
      key: PUBLIC_OP_KEY,
      body: {
        name: `${ACCESS_NAME_PREFIX}public op`,
        type: "self_hosted",
        domain: `${host}/public/op`,
        session_duration: formatDuration(SESSION_MS),
        same_site_cookie_attribute: "lax",
        policyKeys: [policy.key],
      },
    },
  ];
}

/**
 * Every Cloudflare object that the graph and the exposures want, sorted by kind and key. Only the Wires that
 * `compileAccess` lets through (full level, no ask, person, token or machine, or `everyone` as a Bypass) reach Access. A card with no such
 * Wire still gets an application with no policy, so its hostname fails closed.
 */
/**
 * The cards that are `lan` (`workloadIngress`): every card of a machine with `ingress: "lan"`, and each LAN
 * workload of a machine with tunnel ingress. kitshn makes no Cloudflare object for them (section 2.2).
 */
export function lanCardsOf(graph: Graph): ReadonlySet<CardId> {
  const cards = new Set<CardId>();
  for (const card of graph.cards.values()) if (workloadIngress(graph, card) === "lan") cards.add(card.id);
  return cards;
}

export const cloudflareRouting: RoutingAdapter<"cloudflare", Omit<PlanInput, "exposures">, Exposure, Plan> = {
  provider: "cloudflare",
  capabilities: routingCapabilities.cloudflare,
  plan: planCloudflare,
};

/** The hostnames, in lowercase, of the exposures that get Cloudflare objects. */
const exposedHosts = (
  exposures: readonly Exposure[],
  lanCards: ReadonlySet<CardId>,
  sessions: SessionsAccess | null | undefined,
) => {
  const sessionHosts = new Set(sessions?.hostnames.map((host) => host.toLowerCase()));
  return new Set(
    exposures.flatMap(({ cardId, hostname }) => {
      const host = hostname.toLowerCase();
      return host.includes("/") || (lanCards.has(cardId) && !sessionHosts.has(host)) ? [] : [host];
    }),
  );
};

/**
 * #348: per tunnel, the hostnames of placed cards that no exposure reports and for which kitshn knows no rule. The run
 * reads the live rules of exactly these tunnels before it plans. The plan holds those that are still in here.
 */
export function unknownHostnames({
  graph,
  exposures,
  sessions,
  tunnels,
}: Pick<PlanInput, "graph" | "exposures" | "sessions" | "tunnels">): Map<string, string[]> {
  const lanCards = lanCardsOf(graph);
  const exposed = exposedHosts(exposures, lanCards, sessions);
  const unknown = new Map<string, string[]>();
  for (const [tunnelId, { placed, applied, live }] of tunnels) {
    if (live) continue;
    const known = new Set(applied?.map((rule) => rule.hostname.toLowerCase()));
    const hosts = [...placed].flatMap(([hostname, cardId]) =>
      exposed.has(hostname) || lanCards.has(cardId) || known.has(hostname) ? [] : [hostname],
    );
    if (hosts.length > 0) unknown.set(tunnelId, hosts.sort(byText));
  }
  return unknown;
}

const WAITING = "Waiting for the machine to report the hostname.";

/** cloudflared takes the first rule that matches, so a wildcard that a person made comes after every exact hostname. */
const byHostname = (a: IngressRule, b: IngressRule) => {
  const wild = (rule: IngressRule) => Number(rule.hostname.startsWith("*"));
  return wild(a) - wild(b) || (wild(a) ? 0 : byText(a.hostname, b.hostname));
};

export function planDesired({ exposures, ...config }: PlanInput): Plan {
  return cloudflareRouting.plan(config, exposures);
}

function planCloudflare(
  {
    projection,
    graph,
    now,
    edgeScript,
    serviceTokenId,
    pauseMode,
    signedInOpen = false,
    teamName,
    accessApps,
    tunnels,
    sessions = null,
    adminHost = null,
    hookTokenIds = new Map(),
  }: Omit<PlanInput, "exposures">,
  exposures: readonly Exposure[],
): Plan {
  const publicOps = (index: Graph) => opensPublicOps(index, now, pauseMode);
  const objects: DesiredCfObject[] = [
    ...(sessions === null ? [] : sessionsObjects(sessions)),
    ...(adminHost !== null && (projection ? projection.compileOffline(publicOps) : publicOps(graph))
      ? publicOpObjects(adminHost)
      : []),
  ];
  const sessionHosts = new Set(sessions?.hostnames.map((host) => host.toLowerCase()) ?? []);
  const lanCards = lanCardsOf(graph);
  /** The hostnames of `lan` cards: no hold keeps their DNS records or tunnel rules, whatever a tunnel still serves. */
  const lanHosts = new Set<string>();
  for (const card of graph.cards.values())
    if (lanCards.has(card.id) && card.capabilities.place === undefined)
      for (const host of cardHostnames(card)) lanHosts.add(host.toLowerCase());
  const missingTokens = new Set<string>();
  const heldCards = new Map<CardId, string>();
  const hookTargets = new Set<CardId>(
    projection
      ? projection.compileOffline((index) => hookTokenCards(index, now, pauseMode))
      : hookTokenCards(graph, now, pauseMode),
  );
  const accessOf = new Map<CardId, { access: AccessPolicy; policyKeys: string[] }>();
  const loginPolicyKeys = new Map<string, string[]>();
  /** The host rule of each tunnel exposure; the path rules come later. */
  const ingress = new Map<string, IngressRule[]>();
  const hostnames = new Set<string>();
  const conflicts: Array<{ hostname: string; cardId: CardId; reason: string }> = [];

  /** The Access application of one hostname of one card, and the policies of the card once. */
  const guard = (cardId: CardId, hostname: string): AccessPolicy => {
    let compiled = accessOf.get(cardId);
    if (compiled === undefined) {
      const access =
        projection?.access(cardId, now, pauseMode) ?? compileAccess(graph, cardId, now, pauseMode);
      const hookTokenId = hookTargets.has(cardId) ? hookTokenIds.get(cardId) : undefined;
      const hookToken = hookTokenId === undefined ? [] : [hookTokenId];
      const policies = policiesOf(
        cardId,
        access,
        signedInOpen,
        serviceTokenId,
        missingTokens,
        heldCards,
        "",
        hookToken,
      );
      objects.push(...policies);
      compiled = { access, policyKeys: policies.map((policy) => policy.key) };
      accessOf.set(cardId, compiled);
    }
    objects.push({
      kind: "access_app",
      key: appKey(cardId, hostname),
      body: {
        name: `${ACCESS_NAME_PREFIX}${hostname}`,
        type: "self_hosted",
        domain: hostname,
        session_duration: (projection ? projectedSessionDuration : sessionDuration)(compiled.access, now),
        same_site_cookie_attribute: "lax",
        policyKeys: compiled.policyKeys,
      },
    });
    const logins = projection
      ? projection.siteLogins(cardId, now, pauseMode)
      : siteLogins(graph, cardId, compiled.access, now);
    /** A second app of the card on a path of its host, with policies of their own role prefix. */
    const loginApp = (
      path: string,
      access: AccessPolicy,
      scope: string,
      base: number,
      pathCookie: boolean,
    ) => {
      const cacheKey = `${cardId}:${scope}`;
      let keys = loginPolicyKeys.get(cacheKey);
      if (keys === undefined) {
        const policies = policiesOf(
          cardId,
          access,
          signedInOpen,
          serviceTokenId,
          missingTokens,
          heldCards,
          scope,
        );
        // K-1723: the Worker reads the passkey app's AUD as a passkey proof, so the app never gets a plain policy.
        if (path === LOGIN_PASSKEY_PATH && policies.some((policy) => policy.body.mfa_config === undefined))
          throw new Error(`The passkey login app of ${cardId} would admit a login without a passkey`);
        objects.push(...policies);
        keys = policies.map((policy) => policy.key);
        loginPolicyKeys.set(cacheKey, keys);
      }
      const domain = `${hostname}${path}`;
      objects.push({
        kind: "access_app",
        key: appKey(cardId, domain),
        body: {
          name: `${ACCESS_NAME_PREFIX}${domain}`,
          type: "self_hosted",
          domain,
          session_duration: sessionDuration(access, now, base),
          same_site_cookie_attribute: "lax",
          path_cookie_attribute: pathCookie,
          policyKeys: keys,
        },
      });
    };
    // The plain app's cookie covers the host, so the Worker reads it on every `/_kitshn/*` route.
    if (logins.plain !== null)
      loginApp(LOGIN_PATH, logins.plain, "login-", projection ? PASSKEY_LOGIN_MS : SESSION_MS, false);
    // The passkey app keeps its cookie on its path, so it never replaces the host app's cookie of a private site;
    // the Worker copies its token to a host cookie of its own (`shared/site-router.ts`).
    if (logins.passkey !== null)
      loginApp(LOGIN_PASSKEY_PATH, logins.passkey, "login-passkey-", PASSKEY_LOGIN_MS, true);
    return compiled.access;
  };

  for (const { cardId, hostname, zoneId, target } of exposures) {
    // A `lan` card gets no DNS, Tunnel route or Access app; the session host of its machine stays.
    if (lanCards.has(cardId) && !sessionHosts.has(hostname.toLowerCase())) {
      lanHosts.add(hostname.toLowerCase());
      continue;
    }
    // H6: the first claim keeps a hostname; a later one stays out, so it can neither take the hostname nor stop the plan.
    if ([...hostnames].some((each) => each.toLowerCase() === hostname.toLowerCase())) {
      conflicts.push({ hostname, cardId, reason: "another exposure claims it first" });
      continue;
    }
    // An app key is `<card>:<hostname>[<path>]`, so a hostname with a path could name a path app of another card.
    if (hostname.includes("/")) {
      conflicts.push({ hostname, cardId, reason: "it is no hostname" });
      continue;
    }
    hostnames.add(hostname);
    // A session host has no app of its own: the `kitshn sessions` app guards every one of them.
    const session = sessionHosts.has(hostname.toLowerCase());
    const access = session ? null : guard(cardId, hostname);

    const dns = (type: DnsBody["type"], content: string): DesiredCfObject => ({
      kind: "dns",
      key: hostname,
      body: { zoneId, type, name: hostname, content, proxied: true, comment: "kitshn" },
    });
    const route = (script: string): DesiredCfObject => ({
      kind: "worker_route",
      key: hostname,
      body: { zoneId, pattern: `${hostname}/*`, script },
    });
    // A Worker route needs a proxied record; `100::` is the documented placeholder for an origin-less host.
    switch (target.kind) {
      case "tunnel":
        ingress.set(target.tunnelId, [
          ...(ingress.get(target.tunnelId) ?? []),
          {
            hostname,
            service: target.service,
            ...(target.httpHostHeader === undefined ? {} : { httpHostHeader: target.httpHostHeader }),
            // K-403: a Bypass application issues no token, so its rule gets no check.
            check:
              access === null
                ? { app: SESSIONS_APP_KEY }
                : access.bypass
                  ? null
                  : { app: appKey(cardId, hostname) },
          },
        ]);
        objects.push(dns("CNAME", `${target.tunnelId}.cfargotunnel.com`));
        // K-1108: the route goes in front while the origin is down; DNS and ingress stay, so the way back is one call.
        if (target.offline) objects.push(route(edgeScript));
        break;
      case "external":
        objects.push(dns("CNAME", target.cname));
        if (target.offline) objects.push(route(edgeScript));
        break;
      case "worker":
        objects.push(dns("AAAA", "100::"), route(target.script));
        break;
      case "r2":
        objects.push(dns("AAAA", "100::"), route(edgeScript));
        break;
    }
  }
  const heldTunnels: Array<{ tunnelId: string; reason: string }> = [];
  const keptHostnames = new Set<string>();
  const placedClaims = new Set<string>();
  // Any exposure counts, also one on another tunnel or a Worker: the plan wants its DNS record, so the engine must
  // not keep it.
  const exposed = exposedHosts(exposures, lanCards, sessions);
  const unknownOf = unknownHostnames({ graph, exposures, sessions, tunnels });
  for (const tunnelId of unique([...ingress.keys(), ...tunnels.keys()])) {
    const hostRules = ingress.get(tunnelId) ?? [];
    const placedTunnel = tunnels.get(tunnelId);
    const applied = placedTunnel?.applied ?? null;
    const missing = [...(placedTunnel?.placed ?? [])]
      .filter(([hostname, cardId]) => !exposed.has(hostname) && !lanCards.has(cardId))
      .sort(([a], [b]) => byText(a, b));
    // #348: a placed card keeps the Access application of a hostname that its plugin does not report now, so a late
    // plugin after a daemon restart never finds it gone, and its policies still follow the Wires.
    const keptAccess = new Map<string, AccessPolicy>();
    for (const [hostname, cardId] of missing) {
      if (placedClaims.has(hostname)) {
        conflicts.push({ hostname, cardId, reason: "another placed card claims it first" });
        continue;
      }
      placedClaims.add(hostname);
      heldCards.set(cardId, WAITING);
      keptHostnames.add(hostname);
      keptAccess.set(hostname, guard(cardId, hostname));
    }
    /** #348: a held tunnel keeps the DNS records of every hostname that it serves now or that its cards name. */
    const hold = (reason: string) => {
      heldTunnels.push({ tunnelId, reason });
      for (const cardId of placedTunnel?.placed.values() ?? [])
        if (!lanCards.has(cardId)) heldCards.set(cardId, reason);
      for (const { cardId, target } of exposures)
        if (target.kind === "tunnel" && target.tunnelId === tunnelId && !lanCards.has(cardId))
          heldCards.set(cardId, reason);
      for (const hostname of [
        ...(applied ?? []).map((rule) => rule.hostname.toLowerCase()),
        ...[...(placedTunnel?.placed ?? [])].flatMap(([host, cardId]) =>
          lanCards.has(cardId) ? [] : [host],
        ),
      ])
        if (!exposed.has(hostname) && !lanHosts.has(hostname)) keptHostnames.add(hostname);
    };
    // K-1623: without the list, a write could drop the path rules of other applications.
    if (accessApps === null) {
      hold("kitshn could not read the Access applications (K-1623)");
      continue;
    }
    // #348: a placed card that no exposure reports never loses the rule that serves it now. What kitshn knows can be
    // older than the tunnel, so an address with no known rule needs the live rules. Without them, a write could drop one.
    const unknown = unknownOf.get(tunnelId);
    if (unknown !== undefined) {
      hold(
        `no exposure reports ${unknown.join(", ")}, and kitshn could not read whether the tunnel has a rule for it`,
      );
      continue;
    }
    // A kept host rule takes its check from the card, as a reported one does; a path rule keeps the AUD of its own
    // application (K-1623).
    const keep = (rule: CloudflaredRule) => keptRule(rule, placedTunnel?.live === true);
    const kept = missing.flatMap(([hostname, cardId]) =>
      (applied ?? [])
        .filter((rule) => rule.hostname.toLowerCase() === hostname)
        .map((rule): IngressRule => {
          const access = keptAccess.get(hostname);
          if (rule.path !== undefined || access === undefined) return keep(rule);
          return { ...keep(rule), check: access.bypass ? null : { app: appKey(cardId, hostname) } };
        }),
    );
    // K-1623: cloudflared takes the first rule that matches, so the paths of other applications come first, each with
    // its own check; the host keeps kitshn's. The sort is stable, so each host keeps its paths in front.
    const own = hostRules.flatMap((rule) => [
      ...foreignPaths(accessApps, rule.hostname).map((item): IngressRule => ({
        ...rule,
        path: ingressPath(item.path),
        check: item.aud === null ? null : { aud: item.aud },
      })),
      rule,
    ]);
    const planned = new Set(own.map(ruleKey));
    const placedHosts = new Set(missing.map(([hostname]) => hostname));
    const ownHosts = new Set(hostRules.map((rule) => rule.hostname.toLowerCase()));
    /** A rule that kitshn did not make stays: only a person knows what it serves. */
    const carried = (applied ?? []).filter((rule) => {
      const hostname = rule.hostname.toLowerCase();
      if (!placedTunnel?.found?.has(ruleKey(rule)) || planned.has(ruleKey(rule))) return false;
      if (placedHosts.has(hostname) || lanHosts.has(hostname)) return false;
      return !exposed.has(hostname) || (rule.path !== undefined && ownHosts.has(hostname));
    });
    for (const { hostname } of carried)
      if (!exposed.has(hostname.toLowerCase())) keptHostnames.add(hostname.toLowerCase());
    const rules = [
      ...own.flatMap((rule) => [
        ...(rule.path === undefined
          ? carried.filter((each) => each.hostname.toLowerCase() === rule.hostname.toLowerCase()).map(keep)
          : []),
        rule,
      ]),
      ...kept,
      ...carried.filter((rule) => !ownHosts.has(rule.hostname.toLowerCase())).map(keep),
    ].sort(byHostname);
    // #348: the circuit breaker. A place that still holds cards never loses every route of its tunnel, even when no
    // card body names the hostnames (a plugin that has not reconnected yet), and even when `applied` says the tunnel
    // has none. Known limit: when a person removes the last hostname but keeps the cards, the stale rules stay until
    // the last card leaves. Revisit if a machine needs a tunnel with no route while it holds cards.
    if (rules.length === 0 && placedTunnel !== undefined) {
      hold("the plan has no route for the tunnel while its place still holds cards");
      for (const [, cardId] of missing) heldCards.set(cardId, WAITING);
      continue;
    }
    if (rules.length > 0)
      objects.push({
        kind: "tunnel_ingress",
        key: tunnelId,
        body: {
          tunnelId,
          teamName,
          ingress: rules,
          ...(carried.length === 0 ? {} : { found: carried.map(ruleKey) }),
        },
      });
  }

  objects.sort((a, b) => PHASE[a.kind] - PHASE[b.kind] || byText(a.key, b.key));
  for (const { cardId, reason } of conflicts) heldCards.set(cardId, reason);
  return {
    objects,
    heldCards,
    missingTokens: [...missingTokens].sort(byText),
    heldTunnels,
    keptHostnames: unique([...keptHostnames]),
    conflicts,
  };
}

/** Only a settled plan for this exact Site proves the route. A held tunnel keeps serving its previous target. */
export function routesSite(
  plan: Plan,
  cardId: CardId,
  hostnames: readonly string[],
  edgeScript: string,
  endpoint: string | null,
): boolean {
  if (!hostnames.length || plan.missingTokens.length) return false;
  return hostnames.every((host) => {
    if (plan.keptHostnames.includes(host) || plan.conflicts.some((item) => item.hostname === host))
      return false;
    const access = plan.objects.some(
      (item) => item.kind === "access_app" && item.key === appKey(cardId, host) && item.body.domain === host,
    );
    if (!access) return false;
    const route = plan.objects.find((item) => item.kind === "worker_route" && item.key === host);
    const dns = plan.objects.find((item) => item.kind === "dns" && item.key === host);
    if (dns?.kind !== "dns" || !dns.body.proxied) return false;
    if (endpoint === null)
      return (
        dns.body.type === "AAAA" &&
        route?.kind === "worker_route" &&
        route.body.script === edgeScript &&
        route.body.pattern === host + "/*"
      );
    return (
      route === undefined &&
      plan.objects.some(
        (item) =>
          item.kind === "tunnel_ingress" &&
          !plan.heldTunnels.some((t) => t.tunnelId === item.body.tunnelId) &&
          dns.body.content === item.body.tunnelId + ".cfargotunnel.com" &&
          item.body.ingress.some(
            (rule) => rule.hostname === host && rule.path === undefined && rule.service === endpoint,
          ),
      )
    );
  });
}
