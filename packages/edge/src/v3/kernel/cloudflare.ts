import { approvedHooks } from "./site-standing.ts";
import { currentProjection, type Projection, type TimedWire } from "./external-projection.ts";
// The bridge from the graph and the plugin exposures (capability 3) to the single Cloudflare reconciler (WP2.2).
import { createHash } from "node:crypto";
import { LEFTOVER_STANDS, LEFTOVER_WAITS, observeSiteRoutes, pendingSiteRoutes } from "./release-store.ts";
import {
  type ById,
  cardTarget,
  effectiveAudience,
  everyoneViews,
  isIncluded,
  isJsonObject,
  machinePlace,
  workloadDriver,
  workloadIngress,
  type Card,
  type AddressWait,
  type CardId,
  type WireId,
  type Graph,
  signedInOpen,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { HOSTNAME } from "../../../../daemon/src/v3/protocol.ts";
import * as store from "../db/store.ts";
import type { CloudflareApi } from "../plugins/cf-app.ts";
import { sqlWorkerScriptOwners } from "../plugins/sql.ts";
import type { Registry } from "../plugins/registry.ts";
import { partitionMcpStore } from "../reconcile/mcp-oauth.ts";
import { NAME_TAKEN, NO_ROOM, sqlCfObjectStore } from "../reconcile/client.ts";
import {
  BACKOFF_BASE_MS,
  CALLS_PER_RUN,
  CfApiError,
  backoffMs,
  cardsReachedBy,
  decodeError,
  reconcile,
  revokeSessionsForExpiredWires,
  type CfApiClient,
  type KitshnAppListing,
  type ReconcileResult,
} from "../reconcile/engine.ts";
import type { InstallationRead } from "../shared/reads.ts";
import {
  ENROLLMENT_LOOK_MS,
  ENROLLMENT_POLICY_NAME,
  TURNED_ON_AGAIN_MS,
  syncEnrollment,
  type EnrollmentKnown,
} from "../reconcile/enroll-passkey.ts";
import { emailsOf, syncFreshPasskey } from "../reconcile/fresh-passkey.ts";
import { liveRules, rulesOf } from "../reconcile/tunnel-rules.ts";
import { adminPeople, syncAdminApp } from "../reconcile/admin.ts";
import {
  ACCESS_NAME_PREFIX,
  PUBLIC_OP_KEY,
  PUBLIC_OP_POLICY_KEY,
  freshPasskeyPolicy,
  type AccessPolicyBody,
  planDesired,
  unknownHostnames,
  type AccessAppListing,
  type CloudflaredRule,
  type DesiredCfObject,
  type DnsBody,
  type Exposure,
  type PlanInput,
  type PlacedTunnel,
  type SessionsAccess,
} from "../reconcile/plan.ts";
import { isSessionHost, placeMachines, tunnelHostProblem } from "./connect.ts";
import { seatsUsed } from "./seats.ts";
import { sessionHostname } from "@kitshn/core";
import {
  ingressOf,
  cardHostnames,
  daemonTunnels,
  includedRefusal,
  zoneIdForHost,
  type DaemonTunnel,
  type Zone,
} from "./hosts.ts";
import { serviceTokenIdOf } from "./graph.ts";
import { putReturned, returnedCopy } from "./closed.ts";
import {
  decodeWaits,
  waitAfter,
  waitsStill,
  type Wait,
  type WaitName,
  type Waits,
} from "../reconcile/waits.ts";
import { closeLeftovers } from "../reconcile/leftovers.ts";
import { takeoversFor } from "./takeover.ts";
import { pauseModeOf } from "./op.ts";

export interface CloudflareConfig {
  readonly client: CfApiClient;
  /** The primary Cloudflare zone id (`CLOUDFLARE_ZONE_ID`). Empty when the map has no primary zone. */
  readonly zoneId: string;
  /** K-1111, K-817: installed and attached extra zones whose hostnames use their own zone id. */
  readonly extraZones?: readonly Zone[];
  /** The script of the kitshn Worker, which serves R2 files and the offline page. */
  readonly edgeScript: string;
  /** The tunnel of a place card. null keeps the tunnel exposures of that place out of Cloudflare (fails closed). */
  readonly tunnelOf: (placeId: CardId) => string | null;
  /** K-603: the Access team of the origin checks, the first label of `ACCESS_TEAM_DOMAIN`. null: no check. */
  readonly teamName: string | null;
  /** The DNS zone of tunnel hostnames (`tunnelHostProblem`). null leaves only extra publishing domains. */
  readonly zone: string | null;
  /** The lowercase hosts of kitshn itself, which no card body may hold on a tunnel (#348). */
  readonly reservedHosts: ReadonlySet<string>;
  /** The admin host (`KITSHN_HOST`), lowercase: the people of `kitshn admin` and the `/public/op` Bypass follow the graph. */
  readonly adminHost?: string | null;
  /** The address of the Access team, where people register a passkey. */
  readonly team?: string | null;
}

/** Why the address of a page in the included domain does not open as the map says, by card. null without that domain. */
export function addressWaits(sql: SqlStorage, graph: Graph, config: CloudflareConfig | null, now: number) {
  if (!config?.extraZones?.some(({ name }) => isIncluded(name))) return null;
  const waits = new Map<string, AddressWait>();
  const text = store.getMeta(sql, ACCESS_APPS_KEY);
  const guarded =
    pauseModeOf(sql) !== "lockdown" &&
    text !== null &&
    Option.getOrNull(decodeAppsCache(text))?.allWorkers === true;
  for (const card of graph.cards.values())
    for (const host of cardHostnames(card).filter(isIncluded)) {
      const row = store.getCfObject(sql, "page_worker", host.toLowerCase());
      const error = decodeError(row?.error ?? null);
      // Any other refusal has the words of Cloudflare, which name the account. Health shows it to owners.
      if (error && [NAME_TAKEN, NO_ROOM].includes(error.message)) waits.set(card.id, { text: error.message });
      else if (guarded && row?.applied && everyoneViews(effectiveAudience(graph, cardTarget(card.id), now)))
        waits.set(card.id, ALL_WORKERS);
    }
  return waits;
}

/** The cards on an address that an application from before the copy may still open, as the last run saw it. */
export function leftoverWaits(graph: Graph, { leftovers }: Waits): Map<string, AddressWait> {
  const open = new Set(leftovers?.open);
  const waits = new Map<string, AddressWait>();
  if (open.size === 0) return waits;
  for (const card of graph.cards.values())
    if (cardHostnames(card).some((host) => open.has(host.toLowerCase())))
      waits.set(card.id, { text: LEFTOVER_WAITS });
  return waits;
}

/**
 * The exposures of every card whose plugin declares them, then the tunnel exposures that daemons reported (`daemon`,
 * from `daemonTunnels`). A card whose body does not decode loses its exposures, so its hostnames close and the rest of
 * the map still reconciles; the error goes to the log. A placed card keeps its hostnames through `placedTunnels` (#348). A hostname that two cards declare stays with the first card
 * in id order, and a daemon exposure of a hostname that another exposure claims stays out, so no card can take a
 * hostname away or stop the plan. Hostnames compare in lowercase.
 * Known limit: `offline` is always false, because the kernel has no machine state yet (K-1108). Revisit with WP3.
 */
export function exposuresOf(
  graph: Graph,
  registry: Registry,
  config: CloudflareConfig,
  daemon: readonly (DaemonTunnel & { readonly placeId: CardId })[] = [],
): Exposure[] {
  const claimed = new Set<string>();
  const declared = declaredExposures(graph, registry, config).filter(({ cardId, hostname }) => {
    const host = hostname.toLowerCase();
    if (!claimed.has(host)) return claimed.add(host);
    console.warn(`v3 exposure ${hostname} of ${cardId} is claimed already; it stays out`);
    return false;
  });
  const reported: Exposure[] = [];
  const cardTarget = new Map<CardId, Exposure["target"]>();
  for (const { placeId, cardId, hostname, service } of daemon) {
    if (!zoneIdForHost(hostname, config.zoneId, config.extraZones)) continue;
    if (claimed.has(hostname.toLowerCase())) {
      console.warn(`v3 daemon exposure ${hostname} of ${cardId} is claimed already; it stays out`);
      continue;
    }
    const tunnelId = config.tunnelOf(placeId);
    if (tunnelId === null) continue;
    claimed.add(hostname.toLowerCase());
    const target = { kind: "tunnel", tunnelId, service: ingressOf(service), offline: false } as const;
    if (!cardTarget.has(cardId)) cardTarget.set(cardId, target);
    reported.push({
      cardId,
      hostname,
      zoneId: zoneIdForHost(hostname, config.zoneId, config.extraZones),
      target,
    });
  }
  // K-817: after explicit daemon exposures keep their exact service, any extra valid hostnames on a card's body
  // (such as a custom domain in `KITSHN_ZONES`) share that card's tunnel service, provided no earlier card in graph
  // order owns that hostname (`claimedHostnames` / `placedTunnels` first-holder rule).
  const bodyOwner = new Map<string, CardId>();
  for (const card of graph.cards.values())
    for (const hostname of placedHostnames(card, config))
      if (!bodyOwner.has(hostname)) bodyOwner.set(hostname, card.id);
  for (const [cardId, target] of cardTarget) {
    const card = graph.cards.get(cardId);
    if (card === undefined) continue;
    for (const extra of placedHostnames(card, config)) {
      if (claimed.has(extra) || bodyOwner.get(extra) !== cardId) continue;
      claimed.add(extra);
      reported.push({
        cardId,
        hostname: extra,
        zoneId: zoneIdForHost(extra, config.zoneId, config.extraZones),
        target,
      });
    }
  }
  return [...declared, ...reported];
}

function declaredExposures(graph: Graph, registry: Registry, config: CloudflareConfig): Exposure[] {
  const extraZoneNames = (config.extraZones ?? []).map((zone) => zone.name);
  return [...graph.cards.values()].flatMap((card): Exposure[] => {
    let desired;
    try {
      desired = registry.exposuresOf(card);
    } catch (error) {
      console.error(`v3 exposures of card ${card.id} failed; its hostnames stay closed`, error);
      return [];
    }
    return desired.flatMap(({ hostname, target }): Exposure[] => {
      const lower = hostname.toLowerCase();
      // A hostname with a path would make Access keys of another card's path apps, such as a passkey login (K-415).
      if (!HOSTNAME.test(lower)) {
        console.warn(`v3 exposure ${hostname} of ${card.id} is no DNS name; it stays out`);
        return [];
      }
      // Only the daemon of a machine holds its session host (K-637).
      if (isSessionHost(lower)) return [];
      if (includedRefusal(lower, target.kind === "r2") !== null) return [];
      if (target.kind === "worker" || target.kind === "tunnel" || target.kind === "r2") {
        if (config.reservedHosts.has(lower)) return [];
        // Older Sites could claim the primary apex. Keep reconciling their R2 objects while
        // validateCardHostname still refuses new claims. Removing the address retires them normally.
        const existingSiteApex = target.kind === "r2" && lower === config.zone?.toLowerCase();
        if (
          (config.zone !== null || extraZoneNames.length > 0) &&
          !existingSiteApex &&
          tunnelHostProblem(lower, config.zone, config.reservedHosts, extraZoneNames) !== null
        )
          return [];
      }
      const zoneId = zoneIdForHost(lower, config.zoneId, config.extraZones);
      if (!zoneId) return [];
      const exposure = (planTarget: Exposure["target"]): Exposure[] => [
        { cardId: card.id, hostname: lower, zoneId, target: planTarget },
      ];
      switch (target.kind) {
        case "tunnel": {
          const tunnelId = config.tunnelOf(target.placeId);
          return tunnelId === null
            ? []
            : exposure({ kind: "tunnel", tunnelId, service: target.service, offline: false });
        }
        case "worker":
          return exposure({ kind: "worker", script: target.script });
        case "r2":
          return exposure({ kind: "r2" });
        case "external":
          return exposure({ kind: "external", cname: target.cname, offline: false });
      }
    });
  });
}

/**
 * The hostnames that the tunnel of a place serves for a card: those of its body that a daemon exposure could claim too
 * (`tunnelHostProblem`), so no outside URL or host of kitshn gets an Access application.
 */
function placedHostnames(card: Card, config: CloudflareConfig): string[] {
  const extraZoneNames = (config.extraZones ?? []).map((zone) => zone.name);
  return cardHostnames(card).filter(
    (hostname) =>
      !isIncluded(hostname) &&
      tunnelHostProblem(hostname, config.zone, config.reservedHosts, extraZoneNames) === null,
  );
}

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/**
 * `plugin_kv` rows keyed by tunnel id: the tunnels that this one replaced, and the ingress of the last one
 * (`carryIngress`). A row goes when the tunnel has its own ingress and no DNS record points at a replaced one.
 */
const CARRIED_INGRESS_KIND = "carried-ingress";
interface CarriedIngress {
  readonly from: readonly string[];
  readonly rules: readonly CloudflaredRule[];
}
const carriedIngress = (blob: ArrayBuffer) => JSON.parse(new TextDecoder().decode(blob)) as CarriedIngress;
const tunnelHost = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/** The ingress that the reconciler last wrote to a tunnel, or null when it wrote none. */
function writtenRules(sql: SqlStorage, tunnelId: string): CloudflaredRule[] | null {
  const applied = store.getCfObject(sql, "tunnel_ingress", tunnelId)?.applied ?? null;
  return rulesOf(fieldOf(fieldOf(applied, "body"), "ingress"));
}

/**
 * The machine of `from` gets the tunnel `to`, and every address of `from` goes along: its rules, so an app that is not on
 * the new computer keeps its address and holds up no other app (#348), and its DNS records (`movedRecords`).
 */
export function carryIngress(sql: SqlStorage, from: string, to: string) {
  const blob = store.getPluginKv(sql, CARRIED_INGRESS_KIND, from);
  const before = blob === null ? null : carriedIngress(blob);
  store.deletePluginKv(sql, CARRIED_INGRESS_KIND, from);
  const carried: CarriedIngress = {
    from: [...(before?.from ?? []), from],
    rules: writtenRules(sql, from) ?? before?.rules ?? [],
  };
  store.putPluginKv(
    sql,
    CARRIED_INGRESS_KIND,
    to,
    new TextEncoder().encode(JSON.stringify(carried)).buffer as ArrayBuffer,
  );
}

const carriedRows = (sql: SqlStorage) =>
  sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      CARRIED_INGRESS_KIND,
    )
    .toArray()
    .map((row) => ({ tunnelId: row.scope_key, ...carriedIngress(row.blob) }));

/** The DNS records of `kept` that point at a tunnel that another one replaced, as they should be. */
function movedRecords(sql: SqlStorage, kept: readonly string[]): DesiredCfObject[] {
  const targets = new Map(
    carriedRows(sql).flatMap(({ tunnelId, from }) =>
      from.map((old) => [tunnelHost(old), tunnelHost(tunnelId)] as const),
    ),
  );
  if (targets.size === 0) return [];
  const hosts = new Set(kept);
  return sqlCfObjectStore(sql)
    .list("dns")
    .flatMap((row) => {
      const body = fieldOf(row.applied, "body");
      const content = targets.get(String(fieldOf(body, "content")));
      if (content === undefined || !hosts.has(row.key.toLowerCase())) return [];
      return [{ kind: "dns", key: row.key, body: { ...(body as DnsBody), content } }];
    });
}

/** Forgets the replaced tunnels that nothing needs any more. */
function dropCarried(sql: SqlStorage) {
  for (const { tunnelId, from } of carriedRows(sql)) {
    const old = new Set(from.map(tunnelHost));
    if (
      writtenRules(sql, tunnelId) !== null &&
      !sqlCfObjectStore(sql)
        .list("dns")
        .some((row) => old.has(String(fieldOf(fieldOf(row.applied, "body"), "content"))))
    )
      store.deletePluginKv(sql, CARRIED_INGRESS_KIND, tunnelId);
  }
}

interface KnownTunnel extends PlacedTunnel {
  /** The part of `applied` that the reconciler wrote, or took along from the tunnel before (`carryIngress`). */
  readonly written: readonly CloudflaredRule[];
}

/**
 * #348: per tunnel, the hostnames of every card that its place holds, of any kind (a site, a T3 app, a plugin card),
 * and the rules that the reconciler wrote. A place with no card besides its place card gets no entry. A hostname that
 * two cards name stays with the first card in graph order, as in `claimedHostnames`.
 */
export function placedTunnels(
  sql: SqlStorage,
  graph: Graph,
  config: CloudflareConfig,
): Map<string, KnownTunnel> {
  const placed = new Map<string, Map<string, CardId>>();
  const claimed = new Set<string>();
  for (const card of graph.cards.values()) {
    const { placeId } = card;
    if (machinePlace(card) === null || placeId === null || placeId === card.id) continue;
    // A lan place routes nothing through its tunnel, and a LAN workload nothing through its shared machine's (section 2.2).
    if (!graph.cards.has(placeId) || workloadIngress(graph, card) === "lan") continue;
    const tunnelId = config.tunnelOf(placeId);
    if (tunnelId === null) continue;
    const hosts = placed.get(tunnelId) ?? new Map<string, CardId>();
    for (const hostname of placedHostnames(card, config))
      if (!claimed.has(hostname)) {
        claimed.add(hostname);
        hosts.set(hostname, card.id);
      }
    placed.set(tunnelId, hosts);
  }
  const tunnels = new Map<string, KnownTunnel>();
  for (const [tunnelId, hosts] of placed) {
    const own = writtenRules(sql, tunnelId);
    const blob = own === null ? store.getPluginKv(sql, CARRIED_INGRESS_KIND, tunnelId) : null;
    const written = own ?? (blob === null ? null : carriedIngress(blob).rules);
    tunnels.set(tunnelId, { placed: hosts, written: written ?? [], applied: written });
  }
  return tunnels;
}

/** `rules`, then those of `more` for the hostnames that `rules` does not serve. */
function filled(rules: readonly CloudflaredRule[], more: readonly CloudflaredRule[]): CloudflaredRule[] {
  const hosts = new Set(rules.map((rule) => rule.hostname.toLowerCase()));
  return [...rules, ...more.filter((rule) => !hosts.has(rule.hostname.toLowerCase()))];
}

/** A run has calls for this many tunnels beside its writes (K-406). */
const TUNNEL_READS = 10;

/**
 * #348: reads each of `tunnels` that names an address with no known rule, and adds the live rules of the addresses that
 * kitshn did not write. So the read for one app never changes another one, also when the answer is older than the last
 * write. `retryIn`: when to try the tunnels again that it could not read, or Infinity.
 */
async function readTunnels(
  tunnels: Map<string, KnownTunnel>,
  unknown: readonly string[],
  client: CfApiClient,
  now: number,
): Promise<{ readonly reads: number; readonly retryIn: number }> {
  // Each minute starts after the tunnels of the minute before, so every one gets its turn.
  const first = (Math.floor(now / BACKOFF_BASE_MS) * TUNNEL_READS) % Math.max(1, unknown.length);
  const turn = [...unknown.slice(first), ...unknown.slice(0, first)].slice(0, TUNNEL_READS);
  let retryIn = turn.length < unknown.length ? BACKOFF_BASE_MS : Infinity;
  for (const tunnelId of turn) {
    let rules: CloudflaredRule[] | null = null;
    // The same unusable answer comes again until a person changes the tunnel, as a refusal does.
    let status = 422;
    try {
      rules = liveRules(await client.readTunnel(tunnelId));
    } catch (error) {
      if (!(error instanceof CfApiError)) throw error;
      status = error.status;
      // Cloudflare holds no configuration of this tunnel, so it serves nothing that a write could drop.
      if (status === 404) rules = [];
    }
    if (rules === null) {
      console.warn(`v3 could not use the live rules of tunnel ${tunnelId} (${status})`);
      retryIn = Math.min(retryIn, backoffMs(status, 1));
      continue;
    }
    const tunnel = tunnels.get(tunnelId)!;
    tunnels.set(tunnelId, { ...tunnel, applied: filled(tunnel.written, rules), live: true });
  }
  return { reads: turn.length, retryIn };
}

/** The `meta` key of the Access applications that K-1623 reads, and when kitshn read them. */
const ACCESS_APPS_KEY = "v3_cf_access_apps";
/** K-1623: kitshn reads the Access applications again at most this often, as kitshn 2 did. */
export const ACCESS_APPS_MS = 10 * 60_000;
const ALL_WORKERS: AddressWait = {
  text: "Everyone may open this page, but it can ask for a login: Access protects all Workers of your Cloudflare account. An owner of the account can turn that off, or make an exception for the Worker of this page.",
  link: "https://dash.cloudflare.com/?to=/:account/workers-and-pages",
};

/** One Access application as kitshn keeps it in the cache. */
const CachedApp = Schema.Struct({
  name: Schema.String,
  domain: Schema.String,
  aud: Schema.String,
  self_hosted_domains: Schema.optionalKey(Schema.Array(Schema.String)),
  policies: Schema.optionalKey(Schema.Array(Schema.Struct({ decision: Schema.String }))),
});
/** One Access application as the API lists it: the API answers null for an empty list, so null means none. */
const AccessApp = Schema.Struct({
  ...CachedApp.fields,
  self_hosted_domains: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  policies: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ decision: Schema.String })))),
});
const decodeApp = Schema.decodeUnknownOption(
  Schema.Struct({ ...AccessApp.fields, id: Schema.optionalKey(Schema.String) }),
);
const KitshnApp = Schema.Struct({
  id: Schema.String,
  aud: Schema.String,
  name: Schema.String,
  domain: Schema.String,
});
const decodeAppsCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.Number,
      apps: Schema.Array(CachedApp),
      kitshn: Schema.Array(KitshnApp),
      /** The owner protects every Worker of the account with one application. */
      allWorkers: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

/** The Access applications that one reconciler run reads. */
export interface ListedAccessApps {
  /** K-1623: the path applications that kitshn did not make. */
  readonly foreign: readonly AccessAppListing[];
  /** #348: the applications with a kitshn name, which the engine adopts when it has no row for one. */
  readonly kitshn: readonly KitshnAppListing[];
}

/**
 * The Access applications of the account, from the cache of at most `ACCESS_APPS_MS`. A failed read keeps the old
 * lists; with none, the answer is null, so the plan holds every tunnel.
 */
export async function listedAccessApps(
  sql: SqlStorage,
  client: CfApiClient,
  now: number,
): Promise<ListedAccessApps | null> {
  const text = store.getMeta(sql, ACCESS_APPS_KEY);
  const cached = text === null ? null : Option.getOrNull(decodeAppsCache(text));
  const lists = (from: { apps: readonly AccessAppListing[]; kitshn: readonly KitshnAppListing[] }) => ({
    foreign: from.apps,
    kitshn: from.kitshn,
  });
  if (cached !== null && cached.at + ACCESS_APPS_MS > now) return lists(cached);
  try {
    const listed = await client.listAccessApps();
    const all = listed.flatMap((app) => Option.toArray(decodeApp(app)));
    const kitshn = all.flatMap(({ id, aud, name, domain }) =>
      id !== undefined && name.startsWith(ACCESS_NAME_PREFIX) ? [{ id, aud, name, domain }] : [],
    );
    const apps = all
      .filter(
        (app) =>
          !app.name.startsWith(ACCESS_NAME_PREFIX) &&
          [app.domain, ...(app.self_hosted_domains ?? [])].some((domain) => domain.includes("/")),
      )
      .map(({ name, domain, aud, self_hosted_domains, policies }) => ({
        name,
        domain,
        aud,
        ...(self_hosted_domains == null ? {} : { self_hosted_domains }),
        ...(policies == null ? {} : { policies: policies.map(({ decision }) => ({ decision })) }),
      }));
    const allWorkers = listed.some((app) => app.destinations?.some(({ type }) => type === "all_workers"));
    store.putMeta(
      sql,
      ACCESS_APPS_KEY,
      JSON.stringify({ at: now, apps, kitshn, ...(allWorkers && { allWorkers }) }),
    );
    return { foreign: apps, kitshn };
  } catch (error) {
    console.warn(`v3 could not read the Access applications (K-1623): ${String(error)}`);
    return cached === null ? null : lists(cached);
  }
}

/** The `meta` key of what kitshn knows of the `kitshn fresh passkey` policy in Cloudflare (K-1723). */
const FRESH_PASSKEY_KEY = "v3_cf_fresh_passkey";
const decodeFreshPasskey = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.Number,
      id: Schema.NullOr(Schema.String),
      emails: Schema.NullOr(Schema.Array(Schema.String)),
    }),
  ),
);

/** The `meta` key of the failures that wait and have no row in `cf_objects` (`waits.ts`). */
const WAITS_KEY = "v3_cf_waits";
export const cfWaits = (sql: SqlStorage): Waits => decodeWaits(store.getMeta(sql, WAITS_KEY));
/** The next run asks Cloudflare again for each of them. Whether there is one. */
export function endCfWaits(sql: SqlStorage, now: number): boolean {
  const waits = Object.entries(cfWaits(sql));
  if (waits.length === 0) return false;
  const ended = Object.fromEntries(waits.map(([name, wait]) => [name, { ...wait, retryAt: now }]));
  store.putMeta(sql, WAITS_KEY, JSON.stringify(ended));
  return true;
}
function putWait(sql: SqlStorage, name: WaitName, wait: Wait | null): void {
  const { [name]: before, ...others } = cfWaits(sql);
  if (JSON.stringify(before ?? null) === JSON.stringify(wait)) return;
  const next = { ...others, ...(wait ? { [name]: wait } : {}) };
  if (Object.keys(next).length === 0) store.deleteMeta(sql, WAITS_KEY);
  else store.putMeta(sql, WAITS_KEY, JSON.stringify(next));
}
/** What kitshn wants, as a wait keeps it: enough to see a change, and no address or host. */
const markOf = (wanted: unknown) =>
  createHash("sha256").update(JSON.stringify(wanted)).digest("hex").slice(0, 16);
/** Runs `sync` unless its last failure still waits. Returns when to run it again, or null when nothing is left. */
async function unlessItWaits(
  sql: SqlStorage,
  name: WaitName,
  wants: unknown,
  now: number,
  sync: () => Promise<CfApiError | null>,
): Promise<number | null> {
  const wanted = markOf(wants);
  const before = cfWaits(sql)[name];
  const still = waitsStill(before, wanted, now);
  if (still) return still.retryAt;
  const error = await sync();
  const wait = error && waitAfter(error, before, wanted, now);
  putWait(sql, name, wait);
  return wait && wait.retryAt;
}

/** K-1723: `syncFreshPasskey` on the stored state. Returns when it runs again, or null. */
async function reconcileFreshPasskey(
  sql: SqlStorage,
  desired: AccessPolicyBody | null,
  client: CfApiClient,
  now: number,
): Promise<number | null> {
  return unlessItWaits(sql, "passkey", desired?.include ?? null, now, async () => {
    const text = store.getMeta(sql, FRESH_PASSKEY_KEY);
    const { known, error } = await syncFreshPasskey({
      desired,
      known: text === null ? null : Option.getOrNull(decodeFreshPasskey(text)),
      client,
      now,
    });
    const next = known === null ? null : JSON.stringify(known);
    if (next === null && text !== null) store.deleteMeta(sql, FRESH_PASSKEY_KEY);
    else if (next !== null && next !== text) store.putMeta(sql, FRESH_PASSKEY_KEY, next);
    return error;
  });
}

/** The `meta` key of what kitshn knows of the App Launcher, where people register a passkey (`enroll-passkey.ts`). */
const ENROLLMENT_KEY = "v3_cf_enrollment";
const decodeEnrollment = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.Number,
      policyId: Schema.String,
      people: Schema.Array(Schema.String),
      launcher: Schema.Struct({
        id: Schema.String,
        kind: Schema.Literals(["ours", "foreign"]),
        opens: Schema.Boolean,
      }),
      again: Schema.optionalKey(Schema.Number),
    }),
  ),
);
/** null: kitshn has not been through with it once. */
export function enrollmentKnown(sql: SqlStorage): EnrollmentKnown | null {
  const text = store.getMeta(sql, ENROLLMENT_KEY);
  return text === null ? null : Option.getOrNull(decodeEnrollment(text));
}
/**
 * For the installer, which asks every few seconds: what a look at Cloudflare from the last minute found. null: that look is
 * still to come, and the reconciler has to run. `asked`: when the installer began one, or null.
 */
export function enrollmentNow(sql: SqlStorage, now: number, asked: number | null) {
  const known = enrollmentKnown(sql);
  const { enrollment: wait } = cfWaits(sql);
  const recent = now - BACKOFF_BASE_MS;
  // One that failed counts only if it ended after the question. One that went through counts from the last minute on, also if
  // kitshn began it by itself just before the question, as after each start.
  const looked = wait
    ? asked !== null && asked > recent && wait.retryAt > asked
    : known !== null && known.at > recent;
  if (looked)
    return {
      launcher: known && (known.launcher.opens ? ("opens" as const) : known.launcher.kind),
      error: wait?.message ?? null,
      // Else kitshn tries again within minutes, so the installer waits on.
      refused: wait?.refused ?? false,
    };
  if (asked === null || asked <= recent) {
    if (wait) putWait(sql, "enrollment", { ...wait, retryAt: now });
    if (known) store.putMeta(sql, ENROLLMENT_KEY, JSON.stringify({ ...known, at: 0 }));
  }
  return null;
}
/** What Health says of it. */
export function enrollmentRead(sql: SqlStorage, now: number): InstallationRead["enrollment"] {
  const known = enrollmentKnown(sql);
  const policy = ENROLLMENT_POLICY_NAME;
  if (known?.launcher.kind === "foreign" && !known.launcher.opens) return { state: "foreign", policy };
  return known?.again !== undefined && known.again + TURNED_ON_AGAIN_MS > now
    ? { state: "again", policy }
    : null;
}
/** `fresh`: the policy `kitshn fresh passkey`, whose people these are too. Returns when it looks again. */
async function reconcileEnrollment(
  sql: SqlStorage,
  fresh: AccessPolicyBody | null,
  { client, team, adminHost: host }: CloudflareConfig,
  now: number,
): Promise<number | null> {
  const people = emailsOf(fresh?.include);
  if (!team || !host || !people || people.length === 0) return null;
  const before = enrollmentKnown(sql);
  let known = before;
  const waits = await unlessItWaits(sql, "enrollment", people, now, async () => {
    const synced = await syncEnrollment({ people, team, host, known: before, client, now });
    ({ known } = synced);
    if (known !== null && known !== before) store.putMeta(sql, ENROLLMENT_KEY, JSON.stringify(known));
    return synced.error;
  });
  return waits ?? (known && known.at + ENROLLMENT_LOOK_MS);
}

/** The `meta` key of what kitshn knows of the `kitshn admin` application in Cloudflare (`admin.ts`). */
const ADMIN_KEY = "v3_cf_admin";
const decodeAdmin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      host: Schema.optionalKey(Schema.String),
      at: Schema.Number,
      appId: Schema.NullOr(Schema.String),
      people: Schema.NullOr(Schema.Array(Schema.String)),
    }),
  ),
);

/** The id of the `kitshn admin` application of this host. null: kitshn has not found it. */
export function adminAppId(sql: SqlStorage, host: string | null): string | null {
  const text = store.getMeta(sql, ADMIN_KEY);
  const known = text === null ? null : Option.getOrNull(decodeAdmin(text));
  return known !== null && known.host === host ? known.appId : null;
}
/** Somebody made the application again, so the next run of the reconciler looks for it. */
export const forgetAdminApp = (sql: SqlStorage): void => {
  store.deleteMeta(sql, ADMIN_KEY);
  putWait(sql, "admin", null);
};

/** `syncAdminApp` on the stored state. Returns when it runs again, or null. */
async function reconcileAdmin(
  sql: SqlStorage,
  graph: Graph,
  config: CloudflareConfig,
  now: number,
): Promise<number | null> {
  const host = config.adminHost ?? null;
  const people = adminPeople(graph);
  return unlessItWaits(sql, "admin", [host, people], now, async () => {
    const text = store.getMeta(sql, ADMIN_KEY);
    const { known, error } = await syncAdminApp({
      host,
      people,
      known: text === null ? null : Option.getOrNull(decodeAdmin(text)),
      client: config.client,
      now,
    });
    const next = known === null ? null : JSON.stringify(known);
    if (next === null && text !== null) store.deleteMeta(sql, ADMIN_KEY);
    else if (next !== null && next !== text) store.putMeta(sql, ADMIN_KEY, next);
    return error;
  });
}

/**
 * After a copy came back: closes what no card names. A run that wrote much leaves it to the next one. `open`: the hosts
 * that an old application may still open to people of before, or null while nobody knows them.
 */
async function reconcileLeftovers(
  sql: SqlStorage,
  { client, reservedHosts }: CloudflareConfig,
  objects: readonly DesiredCfObject[],
  calls: number,
  now: number,
): Promise<{ readonly retryAt: number | null; readonly open: readonly string[] | null }> {
  const { leftovers } = returnedCopy(sql) ?? {};
  if (leftovers === undefined || leftovers.done) {
    putWait(sql, "leftovers", null);
    return { retryAt: null, open: [] };
  }
  const domains = objects.flatMap(({ kind, body }) =>
    kind === "access_app" ? [body.domain.toLowerCase()] : [],
  );
  // A Card that gets or leaves an address changes which applications are old.
  const wanted = markOf(domains.toSorted());
  const before = cfWaits(sql).leftovers;
  const still = waitsStill(before, wanted, now);
  if (still) return { retryAt: still.retryAt, open: still.open ?? null };
  if (calls > CALLS_PER_RUN / 2) return { retryAt: now + BACKOFF_BASE_MS, open: null };
  const { error, open, failed, ...found } = await closeLeftovers({
    client,
    reservedHosts,
    closed: leftovers.closed,
    failed: leftovers.failed ?? [],
    owned: new Set(
      store.cfObjectsOfKind(sql, "access_app").flatMap(({ applied }) => {
        const id = fieldOf(applied, "id");
        return typeof id === "string" ? [id] : [];
      }),
    ),
    wanted: new Set(domains),
  });
  const next = { ...found, ...(failed.length > 0 ? { failed } : {}) };
  const returned = returnedCopy(sql);
  if (returned !== null && JSON.stringify(returned.leftovers) !== JSON.stringify(next))
    putReturned(sql, { ...returned, leftovers: next });
  let wait = error && waitAfter(error, before, wanted, now);
  // Then every Site waits, so the end of an outage must not take them longer than this.
  if (wait && open === null && !wait.refused) wait = { ...wait, retryAt: now + BACKOFF_BASE_MS };
  putWait(sql, "leftovers", wait && { ...wait, ...(open ? { open } : {}) });
  return { retryAt: wait?.retryAt ?? (next.done ? null : now + BACKOFF_BASE_MS), open };
}

/**
 * The Access service token id of each client id (K-402): a `token` leaf keeps it in its member body, a machine in its
 * place card. A client id that both name with different ids resolves to null, so Access leaves it out (fails closed).
 * A machine resolves through its client id (K-107), so the same rule holds for it.
 */
/** The Cloudflare account API: machine provisioning (join.ts). */
export interface AccountApi {
  readonly accountId: string;
  readonly call: CloudflareApi["call"];
}

/** The name of the Access service token of the session relay. */
export const RELAY_TOKEN_NAME = "kitshn sessions proxy";
const ServiceTokenAnswer = Schema.Struct({
  id: Schema.String,
  client_id: Schema.String,
  client_secret: Schema.String,
});
const RotatedToken = Schema.Struct({ client_id: Schema.String, client_secret: Schema.String });
const ListedTokens = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }));

/**
 * A new secret for the kitshn service token `name` (the session relay's by default). A token of that name whose secret
 * kitshn lost, such as after a write that failed once the token was made, gets a new secret in place, so its id, which
 * Access apps admit, stays. Else kitshn makes the token.
 */
export async function relayServiceToken(
  account: AccountApi,
  /** Starts with `kitshn `, as every name that kitshn makes in Access. */
  name: string = RELAY_TOKEN_NAME,
): Promise<{ readonly id: string; readonly clientId: string; readonly clientSecret: string }> {
  const base = `/accounts/${account.accountId}/access/service_tokens`;
  const listed = Schema.decodeUnknownSync(ListedTokens)(
    await account.call("GET", `${base}?name=${encodeURIComponent(name)}`),
  );
  const existing = listed.find((token) => token.name === name);
  if (existing !== undefined) {
    const rotated = Schema.decodeUnknownSync(RotatedToken)(
      await account.call("POST", `${base}/${existing.id}/rotate`),
    );
    return { id: existing.id, clientId: rotated.client_id, clientSecret: rotated.client_secret };
  }
  const made = Schema.decodeUnknownSync(ServiceTokenAnswer)(
    await account.call("POST", base, { name, duration: "forever" }),
  );
  return { id: made.id, clientId: made.client_id, clientSecret: made.client_secret };
}

export function serviceTokenIds(sql: SqlStorage, graph: Graph): PlanInput["serviceTokenId"] {
  const ids = new Map<string, string | null>();
  const add = (clientId: string, tokenId: string) => {
    const seen = ids.get(clientId);
    if (seen === undefined) ids.set(clientId, tokenId);
    else if (seen !== tokenId) {
      console.error(`v3 client id ${clientId} names two Access service tokens; Access leaves it out`);
      ids.set(clientId, null);
    }
  };
  for (const member of graph.members.values()) {
    if (member.kind !== "leaf" || member.verifier !== "token") continue;
    const row = store.getMember(sql, member.id);
    if (row === null) throw new Error(`member ${member.id} went away while the plan ran`);
    const tokenId = serviceTokenIdOf(row.body);
    if (tokenId !== null) add(member.externalId, tokenId);
  }
  const machines = placeMachines(graph);
  for (const machine of machines.values())
    if (machine.clientId !== undefined && machine.serviceTokenId !== undefined)
      add(machine.clientId, machine.serviceTokenId);
  return ({ verifier, externalId }) => {
    const machine = verifier === "place" ? machines.get(externalId) : undefined;
    if (machine !== undefined && machine.clientId === undefined) return undefined;
    const clientId = verifier === "token" ? externalId : machine?.clientId;
    return clientId === undefined ? null : (ids.get(clientId) ?? null);
  };
}

/**
 * Who the `kitshn sessions` app admits (section 2.2): every person leaf, the service token of every token leaf and of
 * every machine, and the relay token of the Worker. Its hosts are only the session hosts present in `exposures`, so
 * unexposed machines never enter `self_hosted_domains` (where an unresolvable host would break login when Cloudflare
 * Access's eager redirect cookie setting is on, or if chosen as `domain`). Known limit: `exposures` reflects planned
 * rather than already-applied DNS/tunnel records, so a host whose DNS/tunnel apply is still retrying is included;
 * `eager_redirect_cookie_setting: false` on `kitshn sessions` prevents it from blocking other hosts. Revisit if
 * `sessionsAccess` should filter by applied DNS rows in `cf_objects`. null without a zone. A leaf with no service
 * token id stays out, as in `policiesOf`.
 */
export function sessionsAccess(
  graph: Graph,
  zone: string | null,
  serviceTokenId: PlanInput["serviceTokenId"],
  relayTokenId: string | null,
  exposures: readonly Pick<Exposure, "hostname">[],
): SessionsAccess | null {
  if (zone === null) return null;
  const machines = placeMachines(graph);
  const exposed = new Set(exposures.map((each) => each.hostname.toLowerCase()));
  const hostnames = [...machines.keys()].flatMap((placeId) => {
    const host = sessionHostname(placeId, zone);
    return host !== null && exposed.has(host) ? [host] : [];
  });
  const people: string[] = [];
  const tokenIds: string[] = relayTokenId === null ? [] : [relayTokenId];
  for (const member of graph.members.values()) {
    if (member.kind !== "leaf") continue;
    if (member.verifier === "person") people.push(member.externalId);
    // A `place` leaf of an attested subject has no service token: only a machine's own leaf does.
    else if (
      member.verifier === "token" ||
      (member.verifier === "place" && machines.has(member.externalId))
    ) {
      const tokenId = serviceTokenId({ verifier: member.verifier, externalId: member.externalId });
      if (typeof tokenId === "string") tokenIds.push(tokenId);
    }
  }
  return { hostnames, people, tokenIds };
}

// Only the scope leaves the policy reader. A stricter inherited default can
// omit a formerly projected Wire while its old Access sessions still exist.
function expiryScopes(wires: readonly TimedWire[], projection: Projection | undefined) {
  return wires.flatMap((wire) => {
    if ("requirements" in wire) {
      if (!projection) throw new Error("Extended expiry requires a projection");
      const omitted = projection.omitted.get(wire.id as WireId);
      if (omitted && omitted !== "freshness") return [];
    }
    return [{ targetKind: wire.targetKind, targetId: wire.targetId, ops: wire.ops, asks: wire.asks ?? null }];
  });
}

/** A missing provider cannot confirm retirement of a previously managed application. */
export function needsAccessRevocation(sql: SqlStorage, wires: readonly TimedWire[]) {
  const projection = currentProjection(sql);
  if (!projection) return false;
  const cards = cardsReachedBy(projection.facts, expiryScopes(wires, projection));
  return store
    .cfObjectsOfKind(sql, "access_app")
    .some((row) => row.applied !== null && cards.some((id) => row.key.startsWith(id + ":")));
}

/** One reconciler run at `now`. With expired Wires it is the K-409 run, which also ends their Access sessions. */
export async function reconcileCloudflare(input: {
  readonly pending?: ReturnType<typeof pendingSiteRoutes>;
  readonly onSiteConfirmed?: () => void;
  /** An approved takeover of an address got its answer. */
  readonly onTakeoverSettled?: () => void;
  readonly sql: SqlStorage;
  readonly graph: Graph;
  readonly registry: Registry;
  readonly config: CloudflareConfig;
  readonly now: number;
  readonly expired: readonly TimedWire[];
  /** The Access service token id of the Worker's session relay; null while it has none. */
  readonly relayTokenId?: string | null;
  /** K-414: the hook token id of each card that has one made (`hookTokenName`). */
  readonly hookTokenIds?: ReadonlyMap<string, string>;
}): Promise<ReconcileResult & { heldCards: ById<CardId, string> }> {
  const { sql, registry, config, now } = input;
  const projection = currentProjection(sql);
  const graph = projection.facts;
  const checkSnapshot = () => {
    if (currentProjection(sql) !== projection) throw new Error("Projection changed during reconciliation");
  };
  const expired = expiryScopes(input.expired, projection);
  const publishing = Boolean(config.zoneId || config.extraZones?.length);
  const pending = input.pending ?? pendingSiteRoutes(sql);
  const reports = publishing ? daemonTunnels(sql, graph) : [];
  const exposures = publishing ? exposuresOf(graph, registry, config, reports) : [];
  const tunnels = publishing ? placedTunnels(sql, graph, config) : new Map<string, KnownTunnel>();
  const serviceTokenId = serviceTokenIds(sql, graph);
  const sessions = sessionsAccess(graph, config.zone, serviceTokenId, input.relayTokenId ?? null, exposures);
  // Every exposure and every placed card may need an Access application, which the engine may adopt. `sessions.hostnames`
  // is a subset of `exposures`, so `exposures.length > 0` already covers the sessions app.
  const listed =
    tunnels.size > 0 || exposures.length > 0
      ? await listedAccessApps(sql, config.client, now)
      : { foreign: [], kitshn: [] };
  const accessApps = listed?.foreign ?? null;
  // Without the Access applications every tunnel holds, so no read helps.
  const unknown =
    accessApps === null ? [] : [...unknownHostnames({ graph, exposures, sessions, tunnels }).keys()];
  const { reads, retryIn } = await readTunnels(tunnels, unknown, config.client, now);
  checkSnapshot();
  const plan = planDesired({
    projection,
    graph,
    exposures,
    now,
    edgeScript: config.edgeScript,
    serviceTokenId,
    sessions,
    pauseMode: pauseModeOf(sql),
    signedInOpen: signedInOpen(seatsUsed(sql, now)),
    teamName: config.teamName,
    accessApps,
    tunnels,
    adminHost: config.adminHost ?? null,
    hookTokenIds: input.hookTokenIds ?? new Map(),
    approvedHooks: approvedHooks(sql, graph, now),
  });
  if (plan.missingTokens.length > 0)
    console.warn(`v3 Members with no Access service token: ${plan.missingTokens.join(", ")}`);
  for (const { hostname, cardId, reason } of plan.conflicts)
    console.warn(`v3 leaves ${hostname} of ${cardId} out of the plan: ${reason}`);
  for (const { tunnelId, reason } of plan.heldTunnels)
    console.warn(`v3 leaves the ingress of tunnel ${tunnelId} as it is: ${reason}`);
  if (plan.keptHostnames.length > 0)
    console.warn(
      `v3 keeps the ingress, DNS and Access of placed cards that no daemon reports: ${plan.keptHostnames.join(", ")}`,
    );
  const { ordinary: objects } = partitionMcpStore(sqlCfObjectStore(sql));
  const preservedTunnels = new Set<string>();
  // An absent desired row normally means delete. A domainless map owns only /public/op.
  if (!config.zoneId && publishing) {
    // An extra domain on workers.dev does not take ownership of old primary-domain rows.
    const list = objects.list.bind(objects);
    const managed = (host: string) => Boolean(zoneIdForHost(host, "", config.extraZones));
    const appHost = (key: string) => key.slice(key.indexOf(":") + 1).split("/")[0] ?? "";
    // Keep out-of-scope rules visible to the Access deletion guard. A configuration
    // write replaces the entire tunnel, so even a mixed tunnel must stay intact.
    for (const row of list("tunnel_ingress")) {
      const body = row.applied === null ? row.desired : fieldOf(row.applied, "body");
      const rules = fieldOf(body, "ingress");
      if (
        !Array.isArray(rules) ||
        !rules.every((rule) => {
          const hostname = fieldOf(rule, "hostname");
          return typeof hostname === "string" && managed(hostname);
        })
      )
        preservedTunnels.add(row.key);
    }
    // A policy has no hostname. Save its scope on a pending deletion so retries
    // still find it after the corresponding app has gone.
    const hosts = new Map<string, string>();
    const owner = (key: string) => key.split(":")[0]!;
    for (const row of [...list("access_app"), ...plan.objects.filter((o) => o.kind === "access_app")]) {
      const host = appHost(row.key);
      if (managed(host)) hosts.set(owner(row.key), host);
    }
    const policyHosts = new Map<string, string>();
    const put = objects.put.bind(objects);
    objects.put = (row) => {
      const host = policyHosts.get(row.key) ?? hosts.get(owner(row.key));
      if (row.kind === "access_policy" && row.desired === null && host && isJsonObject(row.applied))
        put({ ...row, applied: { ...row.applied, publishingHost: host } });
      else put(row);
    };
    objects.list = (kind) =>
      list(kind).filter((row) => {
        if (kind === "dns" || kind === "worker_route" || kind === "page_worker") return managed(row.key);
        if (kind === "access_app") return row.key === PUBLIC_OP_KEY || managed(appHost(row.key));
        if (kind === "access_policy") {
          if (row.key === PUBLIC_OP_POLICY_KEY) return true;
          const saved = fieldOf(row.applied, "publishingHost");
          const host = hosts.get(owner(row.key)) ?? saved;
          if (typeof host !== "string" || !managed(host)) return false;
          policyHosts.set(row.key, host);
          return true;
        }
        return kind === "tunnel_ingress";
      });
  }
  if (!publishing) {
    objects.get = () => null;
    objects.list = (kind) => {
      const key =
        kind === "access_app" ? PUBLIC_OP_KEY : kind === "access_policy" ? PUBLIC_OP_POLICY_KEY : null;
      const row = key === null ? null : store.getCfObject(sql, kind, key);
      return row === null ? [] : [row];
    };
  }
  const heldCards = new Map(plan.heldCards);
  const blockedHosts = new Set<string>();
  for (const { target, hostname, cardId } of exposures) {
    if (target.kind !== "tunnel" || !preservedTunnels.has(target.tunnelId)) continue;
    blockedHosts.add(hostname);
    heldCards.set(cardId, "The tunnel contains rules outside the attached publishing domains.");
  }
  const takeovers = takeoversFor(sql, now);
  const moved = movedRecords(sql, plan.keptHostnames);
  const movedHosts = new Set(moved.map((record) => record.key.toLowerCase()));
  const run = {
    desired: [...plan.objects, ...moved].filter((o) =>
      o.kind === "tunnel_ingress"
        ? !preservedTunnels.has(o.key)
        : o.kind !== "dns" || !blockedHosts.has(o.key),
    ),
    store: objects,
    client: config.client,
    now,
    maxCalls: CALLS_PER_RUN - reads,
    reservedHosts: config.reservedHosts,
    // A card from kitshn 2 keeps its id, so its old Worker has the default script name of the card. That alone is no
    // claim: only a card that still runs a Worker keeps its address there.
    scriptOwners: (script: string) =>
      sqlWorkerScriptOwners(sql)(script).filter((id) => {
        const card = graph.cards.get(id);
        // Also where a later version runs something that this one does not know.
        return card === undefined || ["cf-worker", "unknown"].includes(workloadDriver(card) ?? "");
      }),
    takeovers,
    pauseMode: () => pauseModeOf(sql),
    heldTunnels: [...plan.heldTunnels.map((held) => held.tunnelId), ...preservedTunnels],
    keptHostnames: [...plan.keptHostnames.filter((host) => !movedHosts.has(host)), ...blockedHosts],
    kitshnApps: listed?.kitshn ?? [],
  };
  const result = await (expired.length === 0
    ? reconcile(run)
    : revokeSessionsForExpiredWires({ ...run, graph, expired }));
  dropCarried(sql);
  if (takeovers.settle()) input.onTakeoverSettled?.();
  // K-1723: after the run, so a failure of this policy never stops the K-409 run of expired Wires.
  checkSnapshot();
  // Neither of the first two guards a Site: one says who may sign in on the admin host, the other who reaches
  // `/op/passkey`, and each Site has policies of its own. Only their own next try waits.
  const fresh = freshPasskeyPolicy(graph, now, projection);
  const freshPasskey = await reconcileFreshPasskey(sql, fresh, config.client, now);
  checkSnapshot();
  const admin = await reconcileAdmin(sql, graph, config, now);
  checkSnapshot();
  const enrollment = await reconcileEnrollment(sql, fresh, config, now);
  checkSnapshot();
  const leftovers = await reconcileLeftovers(sql, config, plan.objects, reads + result.calls, now);
  // An old application can let people of before in on the address of a card, so that card waits for it.
  for (const { hostname, cardId } of exposures)
    if (leftovers.open?.includes(hostname.toLowerCase())) heldCards.set(cardId, LEFTOVER_STANDS);
  // K-1623: no daemon report changes the Access list, so the alarm reads it again. Known limit: a fixed delay with no
  // doubling, so a long Cloudflare outage costs one list call each minute. Revisit if that costs too many subrequests.
  if (
    observeSiteRoutes(
      sql,
      pending,
      reports,
      graph,
      { ...plan, heldCards, objects: run.desired },
      config.edgeScript,
      now,
      leftovers.open !== null && listed !== null && pauseModeOf(sql) === "off"
        ? result.routesSettled
        : () => false,
      projection,
    )
  )
    input.onSiteConfirmed?.();

  const done = leftovers.open !== null && (accessApps !== null || plan.heldTunnels.length === 0);
  const retryAt = Math.min(
    now + (accessApps !== null || plan.heldTunnels.length === 0 ? retryIn : BACKOFF_BASE_MS),
    ...[freshPasskey, admin, enrollment, leftovers.retryAt].map((at) => at ?? Infinity),
  );
  if (retryAt === Infinity) return { ...result, heldCards };
  return {
    ...result,
    heldCards,
    // A tunnel that kitshn could not read concerns only its own cards, and `heldCards` names them.
    settled: done && result.settled,
    unguarded: done ? result.unguarded : null,
    nextRetryAt: result.nextRetryAt === null ? retryAt : Math.min(result.nextRetryAt, retryAt),
  };
}
