// Zone cards (docs/v3/architecture.md section 2.2): one `zone` card per DNS zone of this kitshn. A hostname that a
// card does not hold yet needs `use` on the card of its zone, through the one rule, on every path that claims one.
import {
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  canonicalJson,
  cardHostnames,
  cardTarget,
  isZoneCard,
  evaluateRule,
  zoneOfCard,
  zoneCardId,
  zoneCardIdsOf,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { seesTarget } from "./state.ts";

/**
 * Makes the card of each configured zone that has none, in Private, where only the Wires of the top Room reach it.
 * An existing card stays as it is (its Room, title and Wires), so an owner can move and wire it. No change is recorded:
 * the zone comes from the Worker settings, so Undo has nothing to take back.
 */
export function syncZoneCards(sql: SqlStorage, zones: readonly string[]): void {
  for (const zone of zones) {
    const domain = zone.trim().toLowerCase();
    const id = zoneCardId(domain);
    if (id === null) {
      console.error(
        `v3 zone ${domain} has a name too long for a zone card; its hostnames need no zone grant.`,
      );
      continue;
    }
    // The usual wake needs only the primary-key lookup, not the card, tags and links.
    if (store.getCapability(sql, id, "zone") !== null) continue;
    const existing = store.getCard(sql, id);
    if (existing === null)
      store.putCard(sql, {
        id,
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        name: domain,
        icon: null,
        notes: "",
        capabilities: { zone: { version: 1, config: {}, grantedBy: null } },
        links: [],
        tags: [],
      });
    else if (!isZoneCard(existing))
      console.error(`v3 card ${id} has no zone capability, so the zone ${domain} has no zone card.`);
  }
}

export { zoneOfCard } from "@kitshn/core";

/** The zone card that governs a hostname: the card of its longest zone that has one, or null. */
export function zoneCardOf(graph: Graph, hostname: string): CardId | null {
  return (
    zoneCardIdsOf(hostname).find((id) => {
      const card = graph.cards.get(id);
      return card !== undefined && isZoneCard(card);
    }) ?? null
  );
}

/** What a card claims: its hostnames, and for a preview the app card whose zones it may share. */
export interface HostClaim {
  /** null: a card that does not exist yet, so it holds no hostname. */
  readonly cardId: CardId | null;
  readonly hostnames: readonly string[];
  /** A preview card's app: a hostname in a zone where the app holds one needs no further grant. */
  readonly previewOf?: CardId | null;
}

/** What an app needs whose domain kitshn does not have, for a caller who may only ask for one (`deploy.ensure_card`). */
export const NEW_DOMAIN: Requirement = { ...cardTarget(PLACE_EDGE_ID), level: "control", op: null };
/** Whether this need of `op` says something about a domain that `viewer` does not see. */
export function hidesDomain(graph: Graph, viewer: MemberId, op: string, need: Requirement, now: number) {
  if (op === "deploy.ensure_card" && canonicalJson(need) === canonicalJson(NEW_DOMAIN)) return true;
  const card = need.targetKind === "card" ? graph.cards.get(need.targetId) : undefined;
  return card !== undefined && isZoneCard(card) && !seesTarget(graph, viewer, need, now);
}

/** Who claims hostnames on a path that cannot Ask, for `zoneClaimRefusal`. */
export interface HostClaimant {
  readonly memberId: MemberId;
  readonly passkey: boolean;
  readonly op: string;
  readonly now: number;
  /** The app card of a preview card. */
  readonly previewOf?: CardId | null;
}

/**
 * The zone cards of the hostnames that `claim.cardId` does not hold yet. A hostname that the card already holds (in
 * its body or as a daemon exposure) is free, so a redeploy never needs a zone grant. `claimed` is `claimedHostnames`.
 */
export function newZoneCards(graph: Graph, claimed: ReadonlyMap<string, CardId>, claim: HostClaim): CardId[] {
  const appZones = new Set<CardId>();
  if (claim.previewOf != null)
    for (const [host, holder] of claimed)
      if (holder === claim.previewOf) {
        const zone = zoneCardOf(graph, host);
        if (zone !== null) appZones.add(zone);
      }
  const zones = new Set<CardId>();
  for (const raw of claim.hostnames) {
    const host = raw.trim().toLowerCase();
    if (claim.cardId !== null && claimed.get(host) === claim.cardId) continue;
    const zone = zoneCardOf(graph, host);
    if (zone !== null && !appZones.has(zone)) zones.add(zone);
  }
  return [...zones];
}

/** The requirements of a claim: `use` on each zone card of a new hostname, for the op that claims it. */
export const zoneRequirements = (
  graph: Graph,
  claimed: ReadonlyMap<string, CardId>,
  claim: HostClaim,
  op: string,
): Requirement[] =>
  newZoneCards(graph, claimed, claim).map((zone) => ({ ...cardTarget(zone), level: "use", op }));

/** A Member that may claim, and whether its claim counts a passkey (a joiner proved one when it made the code). */
export interface Claimer {
  readonly memberId: MemberId;
  readonly passkey: boolean;
}

const runs = (graph: Graph, claimer: Claimer, requirements: readonly Requirement[], now: number) =>
  graph.members.has(claimer.memberId) &&
  evaluateRule(graph, { caller: claimer.memberId, passkey: claimer.passkey, requirements }, now).verdict ===
    "run";

/**
 * What this claimer needs for a claim. A preview's app (`claim.previewOf`) counts only for a claimer that controls that
 * app card, so naming another card's id never borrows its zones.
 */
export function claimRequirements(
  graph: Graph,
  claimed: ReadonlyMap<string, CardId>,
  claimer: Claimer,
  claim: HostClaim,
  op: string,
  now: number,
): Requirement[] {
  const parent = claim.previewOf ?? null;
  const controlsParent =
    parent !== null &&
    graph.cards.has(parent) &&
    runs(graph, claimer, [{ ...cardTarget(parent), level: "control", op }], now);
  return zoneRequirements(graph, claimed, controlsParent ? claim : { ...claim, previewOf: null }, op);
}

/**
 * Why none of `claimers` may claim these hostnames now, or null. For a path that cannot make an Ask: only a standing
 * Wire that runs the op at once counts, never one that asks. A Member that the graph no longer holds claims nothing.
 */
export function zoneClaimRefusal(
  graph: Graph,
  claimed: ReadonlyMap<string, CardId>,
  claimers: readonly Claimer[],
  claim: HostClaim,
  op: string,
  now: number,
): string | null {
  const allowed = (claimer: Claimer) => {
    const requirements = claimRequirements(graph, claimed, claimer, claim, op, now);
    return requirements.length === 0 || runs(graph, claimer, requirements, now);
  };
  const requirements = zoneRequirements(graph, claimed, { ...claim, previewOf: null }, op);
  if (requirements.length === 0 || claimers.some(allowed)) return null;
  const zones = new Set<string>(requirements.map((need) => need.targetId));
  const hosts = claim.hostnames.filter((host) =>
    zones.has(zoneCardOf(graph, host.trim().toLowerCase()) ?? ""),
  );
  // It says the address that the caller sent, and not what kitshn has.
  return `${hosts.join(", ")} needs the right to use its domain, which an owner can share`;
}

/**
 * The domains that this Member learns: the one of the map, and each whose card they see, or a card with an address in it.
 * The others are for whoever may list them.
 */
export function seenZones(
  graph: Graph,
  viewer: MemberId,
  {
    zone,
    zones,
    host,
  }: { readonly zone: string | null; readonly zones: readonly string[]; readonly host: string | null },
  now: number,
): string[] {
  const within = (name: string, each: string) => name === each || name.endsWith("." + each);
  const known = new Set<string>(host === null ? [] : [host.toLowerCase()]);
  if (zone !== null) known.add(zone.toLowerCase());
  for (const card of graph.cards.values())
    if (seesTarget(graph, viewer, cardTarget(card.id), now))
      for (const name of isZoneCard(card) ? [zoneOfCard(card.id)] : cardHostnames(card))
        known.add(name.toLowerCase());
  return zones.filter((each) => [...known].some((name) => within(name, each.toLowerCase())));
}
