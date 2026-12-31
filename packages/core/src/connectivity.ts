import { VIEWER_HEADER } from "./ask.ts";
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
export type TunnelReport = {
  readonly state: (typeof TUNNEL_STATES)[number];
  readonly observedAt: number;
  /** Since when the tunnel holds one connection to Cloudflare. It normally holds four. */
  readonly singleSince?: number;
  /** Large answers get lost in the tunnel, or did until its machine changed the protocol. */
  readonly large?: { readonly lostSince?: number; readonly changedAt?: number };
};
/** What a person reads about it. `clock` writes a time as the reader knows it. */
export function largeText(
  { lostSince, changedAt }: NonNullable<TunnelReport["large"]>,
  clock: (at: number) => string,
) {
  const verb = lostSince === undefined ? "did" : "do";
  const since = lostSince === undefined || changedAt !== undefined ? "" : `, since ${clock(lostSince)}`;
  const changed = changedAt === undefined ? "" : ` kitshn changed its protocol at ${clock(changedAt)}`;
  const helped = changedAt === undefined ? "" : lostSince === undefined ? "." : ", but that did not help.";
  return `Large answers ${verb} not get through the tunnel${since}.${changed}${helped}`;
}
/** What an open Session does on a machine. `logs` follows something that goes on without it. */
export const OPEN_WORK = [
  "terminal",
  "command",
  "transfer",
  "action",
  "connection",
  "deploy",
  "logs",
] as const;
export type OpenWork = (typeof OPEN_WORK)[number];
/**
 * `open`: something is open there. `starting`: nothing is, and the update is on its way. `unsaid`: the daemon is too old
 * to say. `failed`: the last update did not work.
 */
export const UPDATE_WAITS = ["open", "starting", "unsaid", "failed"] as const;
/** Why a machine that is connected still runs an older version. */
export interface UpdateWait {
  readonly why: (typeof UPDATE_WAITS)[number];
  readonly since: number | null;
  /** All that is open. `open` holds what a daemon names one by one, so it can be shorter. */
  readonly count: number;
  /** Only with `open`. false: all that is open ends by itself, so events start nothing here until the update is done. */
  readonly takesRuns?: boolean;
  /** `what` and `who` are null for work that the viewer may not see. */
  readonly open: readonly {
    readonly jobId: string;
    readonly what: OpenWork | null;
    readonly who: string | null;
    /** An event started this command. */
    readonly run?: true;
    /** The app of a deploy, which "Update now" leaves alone. null: the viewer may not see it. */
    readonly stays?: string | null;
  }[];
}
/** Runs that start once one of `machines` is back. `more`: there can be more than `count`. */
export interface RunsWait {
  readonly cardId: CardId;
  readonly machines: readonly CardId[];
  readonly count: number;
  readonly more?: boolean;
  readonly since: number;
}
/** An app that is closed while its data goes back to `to`. `stuck`: it does not open, and kitshn keeps trying. */
export interface SiteWait {
  readonly since: number;
  readonly to: number;
  readonly stuck: boolean;
  /** Undo opens the app again with its data of `at`. null: it cannot now. */
  readonly undo: { readonly change: number; readonly at: number } | null;
}
/**
 * Why the address of a page does not open as the map says, or why kitshn did not confirm it for some minutes. `link`: where
 * an owner of the account changes that.
 */
export interface AddressWait {
  readonly text: string;
  readonly link?: string;
}
/** What the cards of one viewer wait for, except the update of a machine (`MachineConnection.update`). */
export interface CardWaits {
  readonly runs: readonly RunsWait[];
  readonly closed: Readonly<Record<string, SiteWait>>;
  /** Why the address of a page or of a new version is not there yet. */
  readonly address?: Readonly<Record<string, AddressWait>>;
  /** Sites whose new files start nothing, because a handler of their Room cannot get them (`missesFiles`). */
  readonly files?: readonly CardId[];
  /** What the storage of a Site did not take for some minutes: `timed runs`, `searches` or both. */
  readonly settings?: Readonly<Record<string, string>>;
}

const WORK_WORDS: Readonly<Record<OpenWork, readonly [state: string, name: string]>> = {
  terminal: ["open", "terminal"],
  command: ["running", "command"],
  transfer: ["running", "transfer"],
  action: ["running", "Action"],
  connection: ["open", "connection"],
  deploy: ["running", "deploy"],
  logs: ["open", "log view"],
};
const andList = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const counted = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
/** `1 open terminal of Alex and 2 running commands`. Work that the viewer may not see only counts. */
export function openText({ count, open }: Pick<UpdateWait, "count" | "open">): string {
  const seen = open.filter((each) => each.what !== null);
  const groups = [...Map.groupBy(seen, ({ what, who, run }) => `${what} ${run} ${who}`).values()].map(
    (group) => {
      const { what, who, run } = group[0]!;
      if (run) return `${counted(group.length, "run")}${who === null ? "" : ` of ${who}`}`;
      const [state, name] = WORK_WORDS[what!];
      return `${counted(group.length, name).replace(" ", ` ${state} `)}${who === null ? "" : ` of ${who}`}`;
    },
  );
  const hidden = count - seen.length;
  if (hidden <= 0) return andList(groups);
  if (groups.length > 0) return andList([...groups, `${hidden} more that you can't see`]);
  return hidden === 1 ? "something open that you can't see" : `${hidden} open things that you can't see`;
}
/** The part of the open work that "Update now" closes. */
export function closable<T extends Pick<UpdateWait, "count" | "open">>(update: T): T {
  const open = update.open.filter(({ stays }) => stays === undefined);
  return { ...update, open, count: update.count - update.open.length + open.length };
}
/** What "Update now" leaves alone, or an empty text: `the deploys of riffle and shop`. */
export function staysText({ open }: Pick<UpdateWait, "open">): string {
  const apps = open.flatMap(({ stays }) => (stays === undefined ? [] : [stays]));
  if (apps.length === 0) return "";
  if (apps.includes(null))
    return apps.length === 1 ? "a deploy that you can't see" : `${apps.length} deploys`;
  return `the deploy${apps.length === 1 ? "" : "s"} of ${andList(apps as string[])}`;
}
/** What "Update now" closes: `the terminal`, `2 commands`, `1 terminal and 1 command`. It closes only what has a name. */
export function closesText({ count, open }: Pick<UpdateWait, "count" | "open">): string {
  if (open.length < count) return `${open.length} of the ${count} things that are open there`;
  const names = open.flatMap(({ what, run }) => (what === null ? [] : [run ? "run" : WORK_WORDS[what][1]]));
  if (names.length < count)
    return count === 1 ? "what is open there" : `the ${count} things that are open there`;
  if (count === 1) return `the ${names[0]}`;
  return andList([...Map.groupBy(names, (name) => name)].map(([name, group]) => counted(group.length, name)));
}
export interface MachineConnection {
  readonly agent: "connected" | "legacy" | "disconnected";
  readonly generation: string | null;
  readonly tunnel: TunnelReport | null;
  /** Elapsed on the Worker at projection time. Never compare two hosts' clocks. */
  readonly tunnelAgeMs?: number;
  readonly checkAllowed?: boolean;
  readonly lastSeen: number | null;
  /** Missing on a machine that is up to date. */
  readonly update?: UpdateWait;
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
      headers: { ...headers, [GENERATION_HEADER]: scope.generation, [VIEWER_HEADER]: scope.viewer },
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
