// Zone cards (docs/v3/architecture.md section 2.2): one `zone` card per DNS zone of this kitshn. A hostname that a
// card does not hold yet needs `use` on the card of its zone, through the one rule, on every path that claims one.
import {
  PRIVATE_ROOM_ID,
  ZONE_KIND,
  cardTarget,
  evaluateRule,
  zoneCardId,
  zoneCardIdsOf,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import * as store from "../db/store.ts";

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
    const existing = store.getCard(sql, id);
    if (existing === null)
      store.putCard(sql, {
        id,
        kind: ZONE_KIND,
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        body: { name: domain },
      });
    else if (existing.kind !== ZONE_KIND)
      console.error(`v3 card ${id} is a ${existing.kind}, so the zone ${domain} has no zone card.`);
  }
}

/** The domain of a zone card, from its fixed id (`zoneCardId`). */
export const zoneOfCard = (cardId: CardId): string => cardId.slice("zone-".length).replaceAll("_", ".");

/** The zone card that governs a hostname: the card of its longest zone that has one, or null. */
export function zoneCardOf(graph: Graph, hostname: string): CardId | null {
  return zoneCardIdsOf(hostname).find((id) => graph.cards.get(id)?.kind === ZONE_KIND) ?? null;
}

/** What a card claims: its hostnames, and for a preview the app card whose zones it may share. */
export interface HostClaim {
  /** null: a card that does not exist yet, so it holds no hostname. */
  readonly cardId: CardId | null;
  readonly hostnames: readonly string[];
  /** A preview card's app: a hostname in a zone where the app holds one needs no further grant. */
  readonly previewOf?: CardId | null;
}

/** The app card of a preview card body (`previewOf`, deploy.ts), or null. */
export function previewParent(body: unknown): CardId | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const parent = (body as Record<string, unknown>)["previewOf"];
  return typeof parent === "string" && parent !== "" ? (parent as CardId) : null;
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

/**
 * Why none of `claimers` may claim these hostnames now, or null. For a path that cannot make an Ask: only a standing
 * Wire that runs the op at once counts, never one that asks. A Member that the graph no longer holds claims nothing. A
 * preview's app (`claim.previewOf`) counts only for a claimer that controls that app card, so naming another card's id
 * never borrows its zones.
 */
export function zoneClaimRefusal(
  graph: Graph,
  claimed: ReadonlyMap<string, CardId>,
  claimers: readonly Claimer[],
  claim: HostClaim,
  op: string,
  now: number,
): string | null {
  const runs = (claimer: Claimer, requirements: readonly Requirement[]) =>
    graph.members.has(claimer.memberId) &&
    evaluateRule(graph, { caller: claimer.memberId, passkey: claimer.passkey, requirements }, now).verdict ===
      "run";
  const parent = claim.previewOf ?? null;
  const controlsParent = (claimer: Claimer) =>
    parent !== null &&
    graph.cards.has(parent) &&
    runs(claimer, [{ ...cardTarget(parent), level: "control", op }]);
  const allowed = (claimer: Claimer) => {
    const own = controlsParent(claimer) ? claim : { ...claim, previewOf: null };
    const requirements = zoneRequirements(graph, claimed, own, op);
    return requirements.length === 0 || runs(claimer, requirements);
  };
  const requirements = zoneRequirements(graph, claimed, { ...claim, previewOf: null }, op);
  if (requirements.length === 0 || claimers.some(allowed)) return null;
  const zones = requirements.map((need) => zoneOfCard(need.targetId as CardId)).join(", ");
  return `a new hostname in ${zones} needs use on the zone card (${requirements.map((need) => need.targetId).join(", ")})`;
}
