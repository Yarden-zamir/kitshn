// The projections of the audience that leave the kernel: Cloudflare Access, the daemon grant tables (K-706) and
// the game-port doors (K-2005). Only full-level, no-ask grants reach those checks. A leased plugin also receives
// separate client permissions for specific operations. These never count as visitor grants.
import { hasActiveFeatures } from "./active-features.ts";
import type { ActiveConfig } from "./active-site.ts";
import { buildGraph } from "./build.ts";
import { signedInLevel } from "./signed-in.ts";
import { siteName } from "./site-name.ts";
import type { PolicyWire } from "./wire-policy.ts";
import { normalizeWireRequirements } from "./wire-requirements.ts";
import {
  capabilityConfig,
  capabilityKeys,
  isPlaceCard,
  ownWorkloadIngress,
  placeIngress,
  previewOf,
  workloadDriver,
  type JsonObject,
  type PlaceIngress,
} from "./card.ts";
import { permissionChanges, effectiveAudience, everyoneViews, isFullGrant, type Grant } from "./audience.ts";
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  atLeast,
  cardTarget,
  getLeaf,
  higherLevel,
  machinePlace,
  ownerPlace,
  principalOf,
  type Card,
  type CardId,
  type Graph,
  type GraphInput,
  type Wire,
  type WireId,
  type Level,
  type MemberId,
} from "./model.ts";

/** Both the ingress and the gate take the first match. A literal beats an equally long wildcard. */
export function accessPathOrder(a: { path: string }, b: { path: string }) {
  return (
    b.path.length - a.path.length ||
    Number(a.path.includes("*")) - Number(b.path.includes("*")) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}

/** What an Access token proves: an email, or the client id of a service token. */
export const REACH_VERIFIERS = ["person", "token"] as const;
export type ReachVerifier = (typeof REACH_VERIFIERS)[number];

/**
 * The verifiers of Access policies and daemon grant rows: Access verifiers, and `place` for a machine that reaches a
 * card on another machine (the direct path, K-1609). Access names the machine's service token (K-107). The daemon maps that token to
 * its place with the `places` of the push.
 */
export const DAEMON_VERIFIERS = [...REACH_VERIFIERS, "place"] as const;
export type DaemonVerifier = (typeof DAEMON_VERIFIERS)[number];

type DaemonGrant = Grant & { readonly verifier: DaemonVerifier };

const isDaemonGrant = (grant: Grant): grant is DaemonGrant =>
  isFullGrant(grant) && (DAEMON_VERIFIERS as readonly string[]).includes(grant.verifier);

/**
 * K-107: the place leaf of a machine names its place card, and Access knows the machine by its service token. An
 * attested sub-identity (`<placeId>/<plugin>:<subject>`) names no card and holds no service token, so only the
 * daemon checks it.
 */
const isPlaceCardId = (graph: Graph, cardId: CardId) => {
  const card = graph.cards.get(cardId);
  return card !== undefined && isPlaceCard(card);
};

const isAccessGrant = (graph: Graph, grant: Grant): grant is DaemonGrant =>
  isDaemonGrant(grant) && (grant.verifier !== "place" || isPlaceCardId(graph, grant.externalId as CardId));

/**
 * The grants of a card that may compile into Access and doors: of persons, tokens and machines. `publicView`: anyone
 * views the card, because `everyone` holds a full-level grant on it.
 */
export function reachGrants(graph: Graph, cardId: CardId, now: number) {
  const audience = effectiveAudience(graph, cardTarget(cardId), now);
  return {
    publicView: everyoneViews(audience),
    grants: audience.grants.filter((grant) => isAccessGrant(graph, grant)),
  };
}

/** One entry per leaf and passkey need. A passkey entry goes into the passkey Access app (K-1723). */
const entryKey = (grant: Pick<Grant, "leafId" | "needsPasskey">) => `${grant.leafId}\n${grant.needsPasskey}`;

const byLeafThenPasskey = (
  a: { leafId: MemberId; needsPasskey: boolean },
  b: { leafId: MemberId; needsPasskey: boolean },
) => (a.leafId === b.leafId ? Number(a.needsPasskey) - Number(b.needsPasskey) : a.leafId < b.leafId ? -1 : 1);

export interface AccessAllow {
  readonly leafId: MemberId;
  /** A `place` entry is a machine: Access names its service token. */
  readonly verifier: DaemonVerifier;
  readonly externalId: string;
  readonly needsPasskey: boolean;
  /** The latest end of the grants behind this entry; null when one is permanent. Caps `session_duration`. */
  readonly endsAt: number | null;
}

export interface AccessPolicy {
  readonly cardId: CardId;
  /** A full-level `everyone` grant compiles to an Access Bypass. */
  readonly bypass: boolean;
  readonly allow: readonly AccessAllow[];
  /** Access admits every person who proves an email: a Site holds a Wire to `Anyone who signs in`. */
  readonly anyLogin?: true;
}

/** `off` and `pause` leave Access as the graph says. `lockdown` also drops every Bypass (K-1504). */
export const PAUSE_MODES = ["off", "pause", "lockdown"] as const;
export type PauseMode = (typeof PAUSE_MODES)[number];

export function compileAccess(
  graph: Graph,
  cardId: CardId,
  now: number,
  pauseMode: PauseMode = "off",
): AccessPolicy {
  const { publicView, grants } = reachGrants(graph, cardId, now);
  const entries = new Map<string, AccessAllow>();
  for (const grant of grants) {
    const key = entryKey(grant);
    const seen = entries.get(key);
    const endsAt =
      seen === undefined
        ? grant.endsAt
        : seen.endsAt === null || grant.endsAt === null
          ? null
          : Math.max(seen.endsAt, grant.endsAt);
    entries.set(key, {
      leafId: grant.leafId,
      verifier: grant.verifier,
      externalId: grant.externalId,
      needsPasskey: grant.needsPasskey,
      endsAt,
    });
  }
  const anyLogin = !publicView && pauseMode !== "lockdown" && signedInLevel(graph, cardId, now) !== null;
  return {
    cardId,
    // Lockdown drops every Bypass, so each hostname asks for an Access login; Wires still let their Members in.
    bypass: publicView && pauseMode !== "lockdown",
    allow: [...entries.values()].sort(byLeafThenPasskey),
    ...(anyLogin ? { anyLogin: true as const } : {}),
  };
}

/**
 * K-415: the people of the passkey login of a private Site that turns on no Active Site feature, or null for none. Only
 * whoever reads the Site through a passkey alone needs it. A token of the host does not say which policy let its person
 * in, so it proves no passkey. A Pause or a Lockdown changes nothing here: the login would have to be made again after it.
 * A Site on a machine needs none, because its daemon reads the proof from the application of the host.
 */
export function readerLogin(graph: Graph, cardId: CardId, now: number): AccessPolicy | null {
  const card = graph.cards.get(cardId);
  if (card === undefined || workloadDriver(card) !== "site") return null;
  if ((card.placeId ?? PLACE_EDGE_ID) !== PLACE_EDGE_ID) return null;
  const { bypass, anyLogin, allow } = compileAccess(graph, cardId, now);
  if (bypass || anyLogin) return null;
  const ordinary = new Set(allow.flatMap((entry) => (entry.needsPasskey ? [] : [entry.leafId])));
  const people = allow.filter(
    (entry) => entry.needsPasskey && entry.verifier === "person" && !ordinary.has(entry.leafId),
  );
  return people.length === 0 ? null : { cardId, bypass: false, allow: people };
}

export interface GrantRow {
  /** Display only. Never used to match a visitor. */
  readonly displayName?: string;
  readonly leafId: MemberId;
  readonly verifier: DaemonVerifier;
  readonly externalId: string;
  readonly level: Level;
  readonly needsPasskey: boolean;
}

/** One operation on one destination. The entry plugin can also see selected destinations on other machines. */
export interface ClientGrant {
  readonly memberId: string;
  readonly entryPlaceId: string;
  readonly connectionId: string;
  readonly cardId: string;
  readonly placeId: string;
  readonly level: Level;
  readonly op: string;
  /** Exclusive end in epoch milliseconds. Even a permanent grant requires a current machine lease. */
  readonly endsAt: number | null;
  /** How this grant was projected: `oauth` (connected client, default) or `wire` (a Wire, such as a port for one address). */
  readonly source?: "oauth" | "wire";
  /** External identity of the person, for a check on the machine. */
  readonly externalId?: string;
}

export interface ClientGrants {
  readonly paused: boolean;
  readonly grants: readonly ClientGrant[];
}

/** One proxy card reachable from a Compose card's own proxy bridge (`protocol 4.6.0`, no host machine Wire needed). */
export interface MeshProxyTarget {
  readonly cardId: CardId;
  readonly slug: string | null;
  readonly address: string;
  /** Optional explicit recipe alias (`compose({ proxies: { anthropic: cardId } })`) for `KITSHN_MESH_PROXY_<ALIAS>`. */
  readonly alias?: string;
}

/** One projection at one instant. Each effective change in the lease gets its own projection. */
export interface DaemonGrants {
  /** Only on the gateway's own table. Omission revokes the corresponding routes. */
  readonly gatewayRoutes?: readonly {
    readonly cardId: CardId;
    readonly placeId: CardId;
    readonly routes: readonly import("./routing.ts").GatewayRoute[];
    /** Missing closes at lease expiry. Null permits offline service until the next policy. */
    readonly offlineUntil?: number | null;
  }[];
  readonly cardId: CardId;
  /**
   * The capability keys of the card, so the daemon lets an external plugin expose only cards that hold its own
   * `external:<plugin>` capability. A table without them gets no exposure of an external plugin.
   */
  readonly capabilities?: readonly string[];
  /**
   * Anyone gets `view`: `everyone` holds a full-level grant and kitshn is not in Lockdown. Limit: an `everyone` grant
   * above `view` reaches the daemon as `view` only; the `/op` middleware enforces the rest. Revisit when a daemon
   * plugin checks `use` for visitors that hold no Wire of their own.
   */
  readonly public: boolean;
  /**
   * The LAN door of the card (section 2.2): it is `lan` on a machine (`workloadIngress`), `everyone` views it, and its
   * workload names a `lanPort`. The daemon then serves the card on that port of every address of the machine. Missing: no door.
   */
  readonly lanPort?: number;
  /** One row per leaf and passkey need, with the highest level. */
  readonly rows: readonly GrantRow[];
  /** Only the Worker adds this projection, in a leased policy: on external cards, and on a port that approvals opened. */
  readonly clientGrants?: ClientGrants;
  /**
   * Compose cards only: the proxy cards this card may call (`CardId` for pre-4.5 daemons, `MeshProxyTarget` for 4.5+
   * daemons so no host-machine Wire is needed).
   */
  readonly meshProxies?: readonly MeshProxyTarget[];
  /** Compose cards only (`K-818`): exact owner-approved host-access risk strings allowed for this card. */
  readonly hostAccess?: readonly string[];
  /**
   * The Active Site of a `site` card that holds `data`, which its daemon serves at `/_kitshn/*` (`MachineSiteBackend`).
   * Missing: the site serves static files only and opens no database.
   */
  readonly activeSite?: ActiveSiteGrant;
}

/** What a daemon needs to serve an Active Site as the Worker would. */
export interface ActiveSiteGrant {
  /** The `data` capability config; the daemon decodes it with `ActiveConfigSchema`. */
  readonly config: JsonObject;
  /** The highest full level of `everyone` (null in Lockdown or with none), above the `view` of `public`. */
  readonly everyoneLevel: Level | null;
  /** K-1504: kitshn is paused, so the site takes no runtime writes. */
  readonly paused: boolean;
  /** Which logins of its own the Site has (`siteLogins`). Only the Worker adds them, in a leased policy. */
  readonly logins?: { readonly plain: boolean; readonly passkey: boolean };
  /** Who stands behind each leaf of the rows. Missing from a kitshn that does not send it. */
  readonly people?: Readonly<Record<string, SitePerson>>;
}

/** Who an Active Site knows a login as. */
export interface SitePerson {
  /** The identity of the leaf, else the leaf itself. */
  readonly principalId: MemberId;
  /** As the pages of the Site may show it to others (`siteName`). */
  readonly name: string;
  /** `identity` for a leaf inside an identity, else the verifier of the leaf. */
  readonly kind: string;
  /** The sets that hold the leaf. */
  readonly sets: readonly MemberId[];
}

export function sitePerson(graph: Graph, leafId: MemberId, name: string): SitePerson {
  const { id: principalId, kind } = principalOf(graph, leafId);
  const sets = [...graph.members.values()].filter(
    (member) => member.kind === "set" && graph.leavesOf.get(member.id)?.has(leafId) === true,
  );
  return {
    principalId,
    name,
    kind: kind === "identity" ? kind : getLeaf(graph, leafId).verifier,
    sets: sets.map((member) => member.id).sort(),
  };
}

export function daemonGrants(
  graph: Graph,
  cardId: CardId,
  now: number,
  pauseMode: PauseMode = "off",
  /** The map with each share (`siteName`), where `graph` holds fewer of them. */
  everyWire: () => Graph = () => graph,
): DaemonGrants {
  const audience = effectiveAudience(graph, cardTarget(cardId), now);
  const publicView = everyoneViews(audience);
  const grants = audience.grants.filter(isDaemonGrant);
  const rows = new Map<string, GrantRow>();
  for (const grant of grants) {
    const key = entryKey(grant);
    const seen = rows.get(key);
    rows.set(key, {
      leafId: grant.leafId,
      verifier: grant.verifier,
      externalId: grant.externalId,
      level: seen === undefined ? grant.level : higherLevel(seen.level, grant.level),
      needsPasskey: grant.needsPasskey,
    });
  }
  const card = graph.cards.get(cardId);
  // K-1504: Lockdown drops every Bypass. A public card and a LAN door are Bypasses too, so they close as well.
  const open = publicView && pauseMode !== "lockdown";
  const lanPort = card === undefined || !open ? null : lanDoorPort(graph, card);
  const data = card === undefined || workloadDriver(card) !== "site" ? null : capabilityConfig(card, "data");
  return {
    cardId,
    ...(card === undefined ? {} : { capabilities: capabilityKeys(card) }),
    public: open,
    ...(lanPort === null ? {} : { lanPort }),
    rows: [...rows.values()].sort(byLeafThenPasskey),
    ...(data === null
      ? {}
      : {
          activeSite: {
            config: data,
            everyoneLevel: pauseMode === "lockdown" ? null : everyoneLevel(audience.grants),
            paused: pauseMode !== "off",
            ...(hasActiveFeatures(data as ActiveConfig) && {
              people: Object.fromEntries(
                [...rows.values()].map(({ leafId }) => [
                  leafId,
                  sitePerson(graph, leafId, siteName(graph, everyWire, leafId, cardId, now)),
                ]),
              ),
            }),
          },
        }),
  };
}

/** The highest full level that `everyone` holds with no passkey need, as `siteLevel` of the Worker reads it. */
function everyoneLevel(grants: readonly Grant[]): Level | null {
  let best: Level | null = null;
  for (const grant of grants)
    if (grant.leafId === EVERYONE_MEMBER_ID && isFullGrant(grant) && !grant.needsPasskey)
      best = best === null ? grant.level : higherLevel(best, grant.level);
  return best;
}

/**
 * How traffic reaches a card. `lan` when its machine has `ingress: "lan"` (the ceiling of every card there), when its
 * own workload asks for `lan`, or when it previews an app whose workload asks for `lan`: kitshn then makes no
 * Cloudflare DNS record, Tunnel route, Access application or tunnel host for it. `tunnel` otherwise. Writes keep a
 * `lan` workload off the edge (`moveProblem`, `deploy.ensure_card`, schema triggers); if one got there, it would still
 * read `lan`, so it fails closed.
 */
export function workloadIngress(
  graph: Pick<Graph, "cards">,
  card: Pick<Card, "id" | "placeId" | "capabilities" | "links">,
): PlaceIngress {
  const placeId = machinePlace(card);
  const place = placeId === null ? undefined : graph.cards.get(placeId);
  if (place !== undefined && placeIngress(place) === "lan") return "lan";
  if (ownWorkloadIngress(card) === "lan") return "lan";
  const parentId = previewOf(card);
  const parent = parentId === null ? undefined : graph.cards.get(parentId as CardId);
  return parent !== undefined && ownWorkloadIngress(parent) === "lan" ? "lan" : "tunnel";
}

/** The `lanPort` of a card's workload on a machine when the card is `lan` (`workloadIngress`); null otherwise. */
export function lanDoorPort(graph: Pick<Graph, "cards">, card: Card): number | null {
  if (machinePlace(card) === null || workloadIngress(graph, card) !== "lan") return null;
  const port = capabilityConfig(card, "workload")?.["lanPort"];
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

/** The grant table of one machine: every card that runs on the place, its own place card included. */
export function placeGrantTable(
  graph: Graph,
  placeId: CardId,
  now: number,
  pauseMode: PauseMode = "off",
  everyWire?: () => Graph,
): ReadonlyMap<CardId, DaemonGrants> {
  const table = new Map<CardId, DaemonGrants>();
  for (const card of graph.cards.values())
    if (ownerPlace(card) === placeId)
      table.set(card.id, daemonGrants(graph, card.id, now, pauseMode, everyWire));
  return table;
}

/** K-2005: a public port card needs no doors. Else each person with reach may open a door. */
export type Doors =
  | { readonly cardId: CardId; readonly openToAll: true }
  | {
      readonly cardId: CardId;
      readonly openToAll: false;
      readonly people: readonly { readonly leafId: MemberId; readonly externalId: string }[];
    };

export function doorProjection(graph: Graph, cardId: CardId, now: number): Doors {
  const { publicView, grants } = reachGrants(graph, cardId, now);
  if (publicView) return { cardId, openToAll: true };
  const people = new Map<MemberId, string>();
  for (const grant of grants) if (grant.verifier === "person") people.set(grant.leafId, grant.externalId);
  return {
    cardId,
    openToAll: false,
    people: [...people]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([leafId, externalId]) => ({ leafId, externalId })),
  };
}

/**
 * Project the same graph at Wire boundaries. A weaker or independent grant survives a stronger grant's end.
 * Limit the work of a single push. A dense burst shortens the lease to the first unexamined boundary.
 */
export function machinePolicy<T>(
  graph: Graph,
  now: number,
  deadline: number,
  project: (at: number) => T,
  /** Other times at which it changes, such as the end of an approval that a Session runs on. */
  ends: readonly number[] = [],
) {
  const also = ends.filter((at) => now < at && at < deadline);
  const changes = [...new Set([...permissionChanges(graph, now, deadline), ...also])].sort((a, b) => a - b);
  const current = project(now);
  const transitions: { at: number; value: T }[] = [];
  const limit = 32;
  let last = changes.length ? JSON.stringify(current) : "";
  for (const at of changes.slice(0, limit)) {
    const value = project(at);
    const encoded = JSON.stringify(value);
    if (encoded === last) continue;
    transitions.push({ at, value });
    last = encoded;
  }
  return { current, transitions, expiresAt: changes[limit] ?? deadline };
}

export const CONTENT_MFA_MS = 24 * 60 * 60_000;

type Limitation = "approval" | "signed-check" | "access-excluded" | "freshness" | "operation-scope";

// Only complete paths leave the kernel. The private graph indexes external grants only.
// Never return it to a caller, even when every Wire happens to be representable.
export function externalProjection(
  input: Omit<GraphInput, "wires"> & { readonly wires: readonly PolicyWire[] },
  defaultAgeMs: number,
) {
  if (!Number.isSafeInteger(defaultAgeMs) || defaultAgeMs < 0)
    throw new Error("Invalid default verification age");
  const omitted = new Map<WireId, Limitation>();
  const unconditional = new Set<WireId>();
  const seen = new Set<WireId>();
  const wires: Wire[] = [];
  for (const wire of input.wires) {
    if (seen.has(wire.id)) throw new Error("Duplicate Wire");
    seen.add(wire.id);
    const rows = normalizeWireRequirements(wire);
    if (!rows.length) unconditional.add(wire.id);
    for (const row of rows) {
      if (row.kind !== "verification") omitted.set(wire.id, row.kind);
      else if (!row.methods.includes("access-passkey")) omitted.set(wire.id, "access-excluded");
      // Only the original flags carry the historical split between content MFA and kernel freshness.
      else if ("requirements" in wire && (row.maxAgeMs ?? defaultAgeMs) < CONTENT_MFA_MS)
        omitted.set(wire.id, "freshness");
      if (omitted.has(wire.id)) break;
    }
    if (omitted.has(wire.id)) continue;
    if (wire.ops !== null) {
      omitted.set(wire.id, "operation-scope");
      // Keep the boundary for client permissions. isFullGrant excludes scoped rows.
    }
    const { requirements: _, ...scope } = wire;
    wires.push({ ...scope, asks: null, needsPasskey: rows.length > 0 });
  }
  const graph = buildGraph({ ...input, wires });
  // Who may open a Site at all, also after an approval, a passkey or a fresh login. Only its names need this.
  let all: Graph | undefined;
  const everyWire = () =>
    (all ??= buildGraph({
      ...input,
      wires: input.wires.map((wire) => {
        const { requirements: _, ...scope } = wire;
        return { ...scope, asks: null, needsPasskey: false };
      }),
    }));
  const daemon = (id: CardId, now: number, mode: PauseMode) => daemonGrants(graph, id, now, mode, everyWire);
  const access = (id: CardId, now: number, mode: PauseMode) => compileAccess(graph, id, now, mode);

  function siteLevel(
    id: CardId,
    leaf: MemberId | null,
    accessPasskey: boolean,
    now: number,
    mode: PauseMode,
  ) {
    const table = daemon(id, now, mode);
    let best: Level | null = table.activeSite?.everyoneLevel ?? (table.public ? "view" : null);
    if (mode !== "off" && !table.public) return null;
    for (const row of table.rows) {
      if (row.leafId !== leaf || (row.needsPasskey && !accessPasskey)) continue;
      best = best === null ? row.level : higherLevel(best, row.level);
    }
    return best;
  }

  // Without an active feature only `readerLogin`. On public hosts login apps identify writers. On private
  // hosts the ordinary host app already identifies visitors. Only the MFA app proves MFA.
  function siteLogins(id: CardId, now: number, mode: PauseMode) {
    const host = access(id, now, mode);
    const table = daemon(id, now, mode);
    const everyone = table.activeSite?.everyoneLevel;
    if (!hasActiveFeatures(table.activeSite?.config as ActiveConfig | undefined))
      return { plain: null, passkey: readerLogin(graph, id, now) };
    if (everyone && atLeast(everyone, "use")) return { plain: null, passkey: null };
    const writers = host.allow.filter(
      (entry) =>
        !host.bypass ||
        table.rows.some(
          (row) =>
            row.leafId === entry.leafId &&
            row.needsPasskey === entry.needsPasskey &&
            atLeast(row.level, "use"),
        ),
    );
    const policy = (allow: AccessPolicy["allow"], anyLogin = false): AccessPolicy | null =>
      allow.length || anyLogin
        ? { cardId: id, bypass: false, allow, ...(anyLogin ? { anyLogin: true as const } : {}) }
        : null;
    const anyLogin = host.bypass && signedInLevel(graph, id, now) !== null;
    const plain = host.bypass ? writers.filter((entry) => !entry.needsPasskey) : [];
    const protectedWriters = writers.filter((entry) => entry.needsPasskey);
    return {
      plain:
        plain.length || anyLogin
          ? policy(
              [
                ...plain,
                ...protectedWriters
                  .filter((entry) => !plain.some((p) => p.leafId === entry.leafId))
                  .map((entry) => ({ ...entry, needsPasskey: false })),
              ],
              anyLogin,
            )
          : null,
      passkey: policy(protectedWriters),
    };
  }

  function doors(id: CardId, now: number, mode: PauseMode): Doors {
    const table = daemon(id, now, mode);
    if (table.public) return { cardId: id, openToAll: true };
    return {
      cardId: id,
      openToAll: false,
      people:
        mode === "lockdown"
          ? []
          : table.rows
              .filter((row) => row.verifier === "person" && !row.needsPasskey && atLeast(row.level, "use"))
              .map(({ leafId, externalId }) => ({ leafId, externalId })),
    };
  }

  return {
    omitted: omitted as ReadonlyMap<WireId, Limitation>,
    // Additional filter for separately authorized, op-scoped plugin grants. Never a grant on its own.
    unconditional: (id: WireId) => unconditional.has(id),
    access,
    siteLevel,
    siteLogins,
    daemon,
    everyWire,
    doors,
    tables: (place: CardId, now: number, mode: PauseMode) =>
      placeGrantTable(graph, place, now, mode, everyWire),
    schedule: <T>(now: number, deadline: number, project: (at: number) => T, ends?: readonly number[]) =>
      machinePolicy(graph, now, deadline, project, ends),
  };
}
