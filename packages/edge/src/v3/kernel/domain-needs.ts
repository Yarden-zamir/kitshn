// What a call needs for the domain of an address, whether kitshn has that domain or not.
import {
  canonicalJson,
  cardTarget,
  isZoneCard,
  PLACE_EDGE_ID,
  type Graph,
  type Requirement,
} from "@kitshn/core";

/** To add a domain, and to use one for a day. */
export const domainNeed: Requirement = { ...cardTarget(PLACE_EDGE_ID), level: "control", op: "domains.add" };
const ENSURE = "deploy.ensure_card";
/** What an app needs whose domain kitshn does not have, for a caller who may only ask for one (`deploy.ensure_card`). */
export const NEW_DOMAIN: Requirement = { ...cardTarget(PLACE_EDGE_ID), level: "control", op: null };
export const isNewDomain = (op: string, need: Requirement) =>
  op === ENSURE && canonicalJson(need) === canonicalJson(NEW_DOMAIN);
/** Whether this need of `op` is about a domain. */
export function ofDomain(graph: Graph, op: string, need: Requirement): boolean {
  const card = need.targetKind === "card" ? graph.cards.get(need.targetId) : undefined;
  return isNewDomain(op, need) || (card !== undefined && isZoneCard(card));
}
