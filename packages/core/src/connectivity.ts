import { evaluateRule } from "./rule.ts";
import { cardTarget, EVERYONE_MEMBER_ID, type MemberId, type CardId, type Graph } from "./model.ts";

/** A harmless check needs unconditional machine metrics access. Never create an Ask. */
export function canCheckRoute(graph: Graph, caller: MemberId, id: CardId, now: number) {
  return (
    caller !== EVERYONE_MEMBER_ID &&
    evaluateRule(
      graph,
      { caller, passkey: false, requirements: [{ ...cardTarget(id), level: "view", op: "place.stats" }] },
      now,
    ).verdict === "run"
  );
}

// Presence, a local tunnel sample and a caller's route are independent observations.
export const TUNNEL_STATES = [
  "ready",
  "down",
  "stopped",
  "unknown",
  "no-host",
  "unconfirmed",
  "rejected",
] as const;
export type TunnelReport = { readonly state: (typeof TUNNEL_STATES)[number]; readonly observedAt: number };
export interface MachineConnection {
  readonly agent: "connected" | "legacy" | "disconnected";
  readonly generation: string | null;
  readonly tunnel: TunnelReport | null;
  /** Elapsed on the Worker at projection time. Never compare two hosts' clocks. */
  readonly tunnelAgeMs?: number;
  readonly checkAllowed?: boolean;
  readonly lastSeen: number | null;
}
export function visibleConnection(info: MachineConnection, allowed: boolean): MachineConnection {
  if (allowed) return info;
  return { agent: info.agent, lastSeen: info.lastSeen, generation: null, tunnel: null, checkAllowed: false };
}
export function localConnection(info: MachineConnection, now = Date.now()): MachineConnection {
  if (!info.tunnel || info.tunnelAgeMs === undefined) return info;
  const { tunnelAgeMs, ...local } = info;
  return { ...local, tunnel: { ...info.tunnel, observedAt: now - Math.max(0, tunnelAgeMs) } };
}
export const disconnected = (lastSeen: number | null = null): MachineConnection => ({
  agent: "disconnected",
  generation: null,
  tunnel: null,
  lastSeen,
});
export const FRESH_MS = 60_000;
export const fresh = (at: number, now: number) => now >= at && now - at < FRESH_MS;
export const tunnelText = {
  ready: "Tunnel connected",
  down: "Tunnel disconnected",
  stopped: "Tunnel service did not answer",
  unknown: "Tunnel not checked",
  "no-host": "No Session address",
  unconfirmed: "Session address pending",
  rejected: "Session address refused",
} as const;

export const ROUTE_KINDS = ["browser-relay", "direct", "local-link", "ci-relay", "app", "lan"] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];
export interface RouteScope {
  readonly viewer: string;
  readonly machine: string;
  readonly generation: string;
  readonly destination: string;
  readonly route: RouteKind;
  readonly operation: "session" | "app" | "transfer";
}
export const routeText = {
  reached: "Route reached",
  unreachable: "Route unreachable",
  login: "Sign in required",
  refused: "Access required",
  lockdown: "Lockdown",
  unavailable: "Check unavailable",
  unknown: "Route unknown",
} as const;
export type RouteResult = { readonly outcome: keyof typeof routeText; readonly http?: number };
export type RouteObservation = RouteResult & {
  readonly attemptedAt: number;
  readonly lastSuccess: number | null;
  readonly stale: boolean;
};
export const CHECK_HEADER = "x-kitshn-check";
export const REPLY_HEADER = "x-kitshn-reply";
export const GENERATION_HEADER = "x-kitshn-generation";

/** Redirects and opaque browser errors alone do not identify a login challenge. */
export function routeResponse(response: Response, nonce: string): RouteResult {
  const http = response.status;
  if (["opaque", "opaqueredirect"].includes(response.type) || http === 0) return { outcome: "unknown" };
  if (http === 204 && nonce && response.headers.get(REPLY_HEADER) === nonce)
    return { outcome: "reached", http };
  if (http >= 300 && http < 400) {
    try {
      const location = new URL(response.headers.get("location") ?? "", "https://invalid.invalid");
      if (
        location.protocol === "https:" &&
        location.hostname.endsWith(".cloudflareaccess.com") &&
        location.pathname.startsWith("/cdn-cgi/access/login/")
      )
        return { outcome: "login", http };
    } catch {
      /* unrecognized redirect */
    }
  }
  if (http === 401 || http === 403) return { outcome: "refused", http };
  if ([502, 503, 504, 530].includes(http)) return { outcome: "unreachable", http };
  return { outcome: "unknown", http };
}

/** A HEAD reaches the same Access app and daemon listener. No upgrade, Pass, body or redirect. */
export async function probeSession(
  fetcher: (url: URL, init: RequestInit) => Promise<Response>,
  url: URL,
  headers: Readonly<Record<string, string>>,
  generation: string,
): Promise<RouteResult> {
  const nonce = crypto.randomUUID();
  try {
    const response = await fetcher(url, {
      method: "HEAD",
      headers: { ...headers, [CHECK_HEADER]: nonce, [GENERATION_HEADER]: generation },
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
    return routeResponse(response, nonce);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "name" in error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    )
      return { outcome: "unknown" };
    return { outcome: "unreachable" };
  }
}

const scopeKey = (s: RouteScope) =>
  JSON.stringify([s.viewer, s.machine, s.generation, s.route, s.operation, s.destination]);
interface Entry {
  value?: RouteObservation;
  pending?: Promise<void>;
  retryAt: number;
  failures: number;
  sequence: number;
}
/** One instance per client. Invalidate on identity/network changes and retire a replaced destination. */
export class RouteEvidence {
  private entries = new Map<string, Entry>();
  private entry(scope: RouteScope) {
    const key = scopeKey(scope);
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
      entry = { sequence: 0, failures: 0, retryAt: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }
  reset() {
    this.entries.clear();
  }
  stale() {
    for (const entry of this.entries.values()) {
      entry.sequence++;
      delete entry.pending;
      entry.retryAt = 0;
      if (entry.value) entry.value = { ...entry.value, stale: true };
    }
  }
  read(scope: RouteScope, now = Date.now()) {
    const value = this.entries.get(scopeKey(scope))?.value;
    return value && !fresh(value.attemptedAt, now) ? { ...value, stale: true } : value;
  }
  retryAt(scope: RouteScope) {
    return this.entries.get(scopeKey(scope))?.retryAt ?? 0;
  }
  /** Capture before I/O. A late reply cannot replace a newer attempt. */
  begin(scope: RouteScope) {
    const entry = this.entry(scope),
      sequence = ++entry.sequence;
    return (result: RouteResult, at = Date.now()) => {
      if (this.entries.get(scopeKey(scope)) !== entry || sequence !== entry.sequence) return false;
      const ok = result.outcome === "reached";
      entry.value = {
        ...result,
        attemptedAt: at,
        lastSuccess: ok ? at : (entry.value?.lastSuccess ?? null),
        stale: false,
      };
      entry.failures = ok ? 0 : Math.min(5, entry.failures + 1);
      entry.retryAt = ok ? 0 : at + 1000 * 2 ** entry.failures;
      return true;
    };
  }
  check(
    scope: RouteScope,
    request: () => Promise<RouteResult>,
    current: () => boolean = () => true,
  ): Promise<void> {
    const entry = this.entry(scope);
    if (entry.pending) return entry.pending;
    if (Date.now() < entry.retryAt) return Promise.resolve();
    const finish = this.begin(scope);
    const pending = Promise.resolve()
      .then(request)
      .then(
        (result) => {
          if (current()) finish(result);
        },
        () => {
          if (current()) finish({ outcome: "unknown" });
        },
      )
      .finally(() => {
        if (entry.pending === pending) delete entry.pending;
      });
    entry.pending = pending;
    return pending;
  }
}

export async function probeRelay(
  fetcher: (url: URL, init: RequestInit) => Promise<Response>,
  url: URL,
  headers: Readonly<Record<string, string>>,
  scope: RouteScope,
): Promise<RouteResult> {
  url.searchParams.set("check", scope.machine);
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { ...headers, [GENERATION_HEADER]: scope.generation, "x-kitshn-viewer": scope.viewer },
      redirect: "manual",
      signal: AbortSignal.timeout(9000),
    });
    if (
      String(response.type) === "opaqueredirect" &&
      scope.route === "browser-relay" &&
      url.origin === scope.destination
    )
      return { outcome: "login" };
    if (!response.ok)
      return response.status === 401 ? { outcome: "login", http: 401 } : routeResponse(response, "");
    const value: unknown = await response.json();
    if (
      value &&
      typeof value === "object" &&
      "outcome" in value &&
      typeof value.outcome === "string" &&
      Object.hasOwn(routeText, value.outcome)
    ) {
      return {
        outcome: value.outcome as RouteResult["outcome"],
        ...("http" in value && typeof value.http === "number" ? { http: value.http } : {}),
      };
    }
  } catch {
    /* An opaque browser error cannot identify the failed hop. */
  }
  return { outcome: "unknown" };
}
