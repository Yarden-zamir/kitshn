// The decoder of `GET /api/state` and the graph of a state. A module of its own, apart from kernel.ts: the `/ask`
// page loads it only when it shows a move, so it must not sit in the entry chunk of that page (bundle-guard.ts).
import { PAUSE_MODES, SITE_RELEASE_STATES, type GraphInput } from "@kitshn/core/client";
import { isRecord, type KernelState } from "./kernel.ts";

const records = (value: unknown, what: string): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`${what} is not a list of objects`);
  return value;
};

/**
 * Checks the frame of `GET /api/state`. Limit: the fields of each Room, card, Member and Wire are not checked one by
 * one; `buildGraph` checks their references. Revisit when the kernel shares a client-safe schema of `V3State`.
 */
export function decodeState(body: unknown): KernelState {
  const where = "/api/state";
  if (!isRecord(body)) throw new Error(`${where}: the answer is not an object`);
  for (const noun of ["rooms", "cards", "members", "wires"] as const) records(body[noun], `${where} ${noun}`);
  const edges = records(body.memberEdges, `${where} memberEdges`);
  if (!edges.every((edge) => typeof edge.setId === "string" && typeof edge.memberId === "string"))
    throw new Error(`${where}: a member edge has no setId or memberId`);
  if (!isRecord(body.uiLayout)) throw new Error(`${where}: uiLayout is not an object`);
  if (!PAUSE_MODES.some((mode) => mode === body.pauseMode))
    throw new Error(`${where}: pauseMode is not a pause mode`);
  if (typeof body.admin !== "boolean") throw new Error(`${where}: admin is not a boolean`);
  if (typeof body.viewer !== "string") throw new Error(`${where}: viewer is not a Member id`);
  if (typeof body.pendingAsksCount !== "number")
    throw new Error(`${where}: pendingAsksCount is not a number`);
  for (const field of ["siteMeta", "recipeNeeds", "cardHealth", "cardAlerts"] as const)
    if (!isRecord(body[field])) throw new Error(`${where}: ${field} is not an object`);
  if (
    body.recipeCards !== undefined &&
    (!Array.isArray(body.recipeCards) || !body.recipeCards.every((id) => typeof id === "string"))
  )
    throw new Error(`${where}: invalid recipe cards`);
  if (
    body.reservedSites !== undefined &&
    (!Array.isArray(body.reservedSites) || !body.reservedSites.every((id) => typeof id === "string"))
  )
    throw new Error(where + ": invalid reserved Sites");
  if (!isRecord(body.siteReleases)) throw new Error(`${where}: siteReleases is not an object`);
  for (const release of Object.values(body.siteReleases)) {
    if (
      !isRecord(release) ||
      typeof release.revision !== "string" ||
      !release.revision ||
      !SITE_RELEASE_STATES.some((state) => state === release.state) ||
      !(release.active === null || (typeof release.active === "string" && release.active))
    )
      throw new Error(`${where}: invalid Site release`);
  }
  return body as unknown as KernelState;
}

/**
 * The graph of a state. An account or set takes its children from `memberEdges`, which hold only the Members that this
 * viewer sees, so the graph never names a Member that the snapshot lacks.
 */
export function graphOf(state: KernelState): GraphInput {
  const edges = Map.groupBy(state.memberEdges, (edge) => edge.setId);
  return {
    rooms: state.rooms,
    cards: state.cards,
    wires: state.wires,
    members: state.members.map((member) => {
      const children = (edges.get(member.id) ?? []).map((edge) => edge.memberId);
      if (member.kind === "set") return { ...member, memberIds: children };
      if (member.kind === "identity") return { ...member, leafIds: children };
      return member;
    }),
  };
}
