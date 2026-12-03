// WP2.2: the desired Cloudflare state of the graph (docs/v3/architecture.md sections 1.1 and 2.2). Pure: the engine
// (`engine.ts`) diffs this against `cf_objects` and makes the calls.
import {
  ADMIN_KIND,
  compileAccess,
  getCard,
  type AccessAllow,
  type AccessPolicy,
  type CardId,
  type Graph,
  type PauseMode,
} from "@kitshn/core/client";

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
    }
  | { readonly kind: "worker"; readonly script: string }
  /** The kitshn Worker serves the file from R2. */
  | { readonly kind: "r2" }
  | { readonly kind: "external"; readonly cname: string; readonly offline: boolean };

export interface Exposure {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly zoneId: string;
  readonly target: ExposureTarget;
}

/** An Access entry that Access knows by a service token. */
export type ServiceTokenLeaf = Pick<AccessAllow, "externalId"> & {
  readonly verifier: Exclude<AccessAllow["verifier"], "person">;
};

export interface PlanInput {
  readonly graph: Graph;
  readonly exposures: readonly Exposure[];
  readonly now: number;
  /** The script of the kitshn Worker: it serves R2 files and the offline page (K-1108). */
  readonly edgeScript: string;
  /** K-402, K-107: the Access service token id of a token leaf (its client id) or a machine (its place card id). */
  readonly serviceTokenId: (leaf: ServiceTokenLeaf) => string | null;
  /** `lockdown` closes public cards: no Bypass policy, so every hostname asks for an Access login. */
  readonly pauseMode: PauseMode;
}

export type DnsBody = {
  readonly zoneId: string;
  readonly type: "CNAME" | "AAAA";
  readonly name: string;
  readonly content: string;
  readonly proxied: true;
  readonly comment: "kitshn";
};
/** The client appends the catch-all `http_status:404` rule. */
export type IngressBody = {
  readonly tunnelId: string;
  readonly ingress: ReadonlyArray<{ readonly hostname: string; readonly service: string }>;
};
export type RouteBody = { readonly zoneId: string; readonly pattern: string; readonly script: string };

export type AccessRule =
  | { readonly email: { readonly email: string } }
  | { readonly service_token: { readonly token_id: string } }
  | { readonly everyone: Record<string, never> };

export type AccessPolicyBody = {
  readonly name: KitshnName;
  readonly decision: "allow" | "bypass" | "non_identity";
  readonly include: readonly AccessRule[];
  readonly require: readonly AccessRule[];
  readonly exclude: readonly AccessRule[];
  /** K-103: independent MFA asks for a passkey or a security key after the login. */
  readonly mfa_config?: typeof PASSKEY_MFA;
};

export type AccessAppBody = {
  readonly name: KitshnName;
  readonly type: "self_hosted";
  readonly domain: string;
  readonly session_duration: string;
  readonly same_site_cookie_attribute: "lax";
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
}

const PASSKEY_MFA = {
  allowed_authenticators: ["biometrics", "security_key"],
  session_duration: "24h",
} as const;

const MINUTE = 60_000;
/** K-109 */
const ADMIN_SESSION_MS = 24 * 60 * MINUTE;
const SESSION_MS = 720 * 60 * MINUTE;
/**
 * The cap of a timed Wire rounds up to this step, so the app body changes at most once per step and not on every
 * run. Known limit: a session may outlast the Wire by less than one step; K-409 revokes it at the end. Revisit if
 * Access gets a per-policy session end.
 */
export const SESSION_STEP_MS = 15 * MINUTE;

/** The access application of one hostname of one card. v2 used `app:<card>:<address>` (adopted by the engine). */
export const appKey = (cardId: CardId, hostname: string) => `${cardId}:${hostname}`;

const formatDuration = (ms: number) =>
  ms % (60 * MINUTE) === 0 ? `${ms / (60 * MINUTE)}h` : `${ms / MINUTE}m`;

/** K-109, capped to the remaining time of the shortest timed Wire behind the app (section 2.3). */
export function sessionDuration(cardKind: string, access: AccessPolicy, now: number): string {
  const base = cardKind === ADMIN_KIND ? ADMIN_SESSION_MS : SESSION_MS;
  const ends = access.allow.flatMap((entry) => (entry.endsAt === null ? [] : [entry.endsAt]));
  if (access.bypass || ends.length === 0) return formatDuration(base);
  const remaining = Math.min(...ends) - now;
  const capped = Math.max(1, Math.ceil(remaining / SESSION_STEP_MS)) * SESSION_STEP_MS;
  return formatDuration(Math.min(base, capped));
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const unique = (values: readonly string[]) => [...new Set(values)].sort(byText);

function policiesOf(
  cardId: CardId,
  access: AccessPolicy,
  serviceTokenId: PlanInput["serviceTokenId"],
  missingTokens: Set<string>,
): Array<Extract<DesiredCfObject, { kind: "access_policy" }>> {
  const policy = (
    role: string,
    body: Pick<AccessPolicyBody, "decision" | "include" | "mfa_config">,
  ): Extract<DesiredCfObject, { kind: "access_policy" }> => ({
    kind: "access_policy",
    key: `${cardId}:${role}`,
    body: { name: `${ACCESS_NAME_PREFIX}${cardId} ${role}`, require: [], exclude: [], ...body },
  });
  // K-403: a public card lets everyone in, so it needs no identity policy.
  if (access.bypass) return [policy("bypass", { decision: "bypass", include: [{ everyone: {} }] })];

  const people: string[] = [];
  const passkeyPeople: string[] = [];
  const tokens: string[] = [];
  for (const entry of access.allow) {
    if (entry.verifier === "person") (entry.needsPasskey ? passkeyPeople : people).push(entry.externalId);
    else if (entry.needsPasskey)
      throw new Error(`The ${entry.verifier} ${entry.leafId} holds a passkey grant (guardrail 1)`);
    else {
      const tokenId = serviceTokenId({ verifier: entry.verifier, externalId: entry.externalId });
      if (tokenId === null) missingTokens.add(`${entry.verifier}:${entry.externalId}`);
      else tokens.push(tokenId);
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
  ];
}

/**
 * Every Cloudflare object that the graph and the exposures want, sorted by kind and key. Only the Wires that
 * `compileAccess` lets through (full level, no ask, person, token or machine, or `public`) reach Access. A card with no such
 * Wire still gets an application with no policy, so its hostname fails closed.
 */
export function planDesired({
  graph,
  exposures,
  now,
  edgeScript,
  serviceTokenId,
  pauseMode,
}: PlanInput): Plan {
  const objects: DesiredCfObject[] = [];
  const missingTokens = new Set<string>();
  const accessOf = new Map<CardId, { access: AccessPolicy; policyKeys: string[] }>();
  const ingress = new Map<string, Array<{ hostname: string; service: string }>>();
  const hostnames = new Set<string>();

  for (const { cardId, hostname, zoneId, target } of exposures) {
    if (hostnames.has(hostname)) throw new Error(`Two exposures claim ${hostname}`);
    hostnames.add(hostname);
    const card = getCard(graph, cardId);
    let compiled = accessOf.get(cardId);
    if (compiled === undefined) {
      const access = compileAccess(graph, cardId, now, pauseMode);
      const policies = policiesOf(cardId, access, serviceTokenId, missingTokens);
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
        session_duration: sessionDuration(card.kind, compiled.access, now),
        same_site_cookie_attribute: "lax",
        policyKeys: compiled.policyKeys,
      },
    });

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
          { hostname, service: target.service },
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
  for (const [tunnelId, rules] of ingress)
    objects.push({
      kind: "tunnel_ingress",
      key: tunnelId,
      body: { tunnelId, ingress: rules.sort((a, b) => byText(a.hostname, b.hostname)) },
    });

  objects.sort((a, b) => PHASE[a.kind] - PHASE[b.kind] || byText(a.key, b.key));
  return { objects, missingTokens: [...missingTokens].sort(byText) };
}
