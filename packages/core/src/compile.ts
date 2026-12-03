// The projections of the audience that leave the kernel: Cloudflare Access, the daemon grant tables (K-706) and
// the game-port doors (K-2005). Only full-level, no-ask grants cross this boundary: of persons and tokens, and of places
// in the grant tables only. The `/op` middleware alone enforces `ops` and `asks` Wires.
import { effectiveAudience, type Grant } from "./audience.ts";
import {
  atLeast,
  cardTarget,
  higherLevel,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
} from "./model.ts";

export const REACH_VERIFIERS = ["person", "token"] as const;
export type ReachVerifier = (typeof REACH_VERIFIERS)[number];

/**
 * The verifiers of daemon grant rows: Access verifiers, and `place` for a machine that reaches a card on another
 * machine (Path A). The daemon maps the machine's Access service token to its place with the `places` of the push.
 */
export const DAEMON_VERIFIERS = [...REACH_VERIFIERS, "place"] as const;
export type DaemonVerifier = (typeof DAEMON_VERIFIERS)[number];

type ReachGrant = Grant & { readonly verifier: ReachVerifier };
type DaemonGrant = Grant & { readonly verifier: DaemonVerifier };

/** A grant of the full level with no ask: only these leave the `/op` middleware. */
const isFull = (grant: Grant) => grant.ops === null && grant.asks === null && atLeast(grant.level, "view");

const isReach = (grant: Grant): grant is ReachGrant =>
  isFull(grant) && (REACH_VERIFIERS as readonly string[]).includes(grant.verifier);

const isDaemonGrant = (grant: Grant): grant is DaemonGrant =>
  isFull(grant) && (DAEMON_VERIFIERS as readonly string[]).includes(grant.verifier);

/** The grants of a card that may compile into Access and doors. */
export function reachGrants(graph: Graph, cardId: CardId, now: number) {
  const audience = effectiveAudience(graph, cardTarget(cardId), now);
  return { publicView: audience.publicView, grants: audience.grants.filter(isReach) };
}

/** One entry per leaf and passkey need. A passkey entry goes into the passkey Access app (K-1723). */
const entryKey = (grant: Pick<Grant, "leafId" | "needsPasskey">) => `${grant.leafId}\n${grant.needsPasskey}`;

const byLeafThenPasskey = (
  a: { leafId: MemberId; needsPasskey: boolean },
  b: { leafId: MemberId; needsPasskey: boolean },
) => (a.leafId === b.leafId ? Number(a.needsPasskey) - Number(b.needsPasskey) : a.leafId < b.leafId ? -1 : 1);

export interface AccessAllow {
  readonly leafId: MemberId;
  readonly verifier: ReachVerifier;
  readonly externalId: string;
  readonly needsPasskey: boolean;
  /** The latest end of the grants behind this entry; null when one is permanent. Caps `session_duration`. */
  readonly endsAt: number | null;
}

export interface AccessPolicy {
  readonly cardId: CardId;
  /** `public: true` compiles to an Access Bypass. */
  readonly bypass: boolean;
  readonly allow: readonly AccessAllow[];
}

/** `off` and `pause` leave Access as the graph says. `lockdown` also closes public cards (K-1504). */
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
  return {
    cardId,
    // Lockdown drops every Bypass, so each hostname asks for an Access login; Wires still let their Members in.
    bypass: publicView && pauseMode !== "lockdown",
    allow: [...entries.values()].sort(byLeafThenPasskey),
  };
}

export interface GrantRow {
  readonly leafId: MemberId;
  readonly verifier: DaemonVerifier;
  readonly externalId: string;
  readonly level: Level;
  readonly needsPasskey: boolean;
}

/** What a daemon checks for one card. The DO pushes `grants-changed` when a Wire ends, so rows carry no end. */
export interface DaemonGrants {
  readonly cardId: CardId;
  /** Anyone gets `view`. */
  readonly public: boolean;
  /** One row per leaf and passkey need, with the highest level. */
  readonly rows: readonly GrantRow[];
}

export function daemonGrants(graph: Graph, cardId: CardId, now: number): DaemonGrants {
  const audience = effectiveAudience(graph, cardTarget(cardId), now);
  const publicView = audience.publicView;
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
  return { cardId, public: publicView, rows: [...rows.values()].sort(byLeafThenPasskey) };
}

/** The grant table of one machine: every card that runs on the place. */
export function placeGrantTable(
  graph: Graph,
  placeId: CardId,
  now: number,
): ReadonlyMap<CardId, DaemonGrants> {
  const table = new Map<CardId, DaemonGrants>();
  for (const card of graph.cards.values())
    if (card.placeId === placeId) table.set(card.id, daemonGrants(graph, card.id, now));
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
