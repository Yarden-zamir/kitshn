// The decoder of `GET /api/state` and the graph of a state. A module of its own, apart from kernel.ts: the `/ask`
// page loads it only when it shows a move, so it must not sit in the entry chunk of that page (bundle-guard.ts).
import {
  ISSUE_SEVERITIES,
  PAUSE_MODES,
  RETURNED_STATES,
  SITE_RELEASE_STATES,
  type GraphInput,
  isRecord,
} from "@kitshn/core/client";
import { type KernelState } from "./kernel.ts";

const records = (value: unknown, what: string): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`${what} is not a list of objects`);
  return value;
};

/** One `card-issue` row as the Worker sends it: a kind, a severity and a start. The Worker sanitized the detail. */
const isCardIssue = (value: unknown) =>
  isRecord(value) &&
  typeof value.kind === "string" &&
  ISSUE_SEVERITIES.some((severity) => severity === value.severity) &&
  typeof value.since === "number" &&
  (value.slotId === undefined || value.slotId === null || typeof value.slotId === "string") &&
  (value.expiresAt === undefined || value.expiresAt === null || typeof value.expiresAt === "number") &&
  (value.detail === undefined || value.detail === null || typeof value.detail === "string");

/** The active issues of one card, as `/api/state` and a `card.issue` event carry them. */
export const isCardIssueList = (value: unknown): boolean => Array.isArray(value) && value.every(isCardIssue);
const isCardIssues = (value: unknown) => isRecord(value) && Object.values(value).every(isCardIssueList);

const isPlaceLive = (value: unknown) =>
  isRecord(value) &&
  typeof value.version === "string" &&
  typeof value.os === "string" &&
  Array.isArray(value.plugins) &&
  value.plugins.every((name) => typeof name === "string") &&
  (value.sshReady === null || typeof value.sshReady === "boolean") &&
  (value.protocol === undefined || typeof value.protocol === "string") &&
  (value.mesh === undefined || value.mesh === "loopback" || value.mesh === "off") &&
  (value.uidCheck === undefined ||
    value.uidCheck === "enforced" ||
    value.uidCheck === "unsupported" ||
    value.uidCheck === "off") &&
  (value.composeGuard === undefined || typeof value.composeGuard === "boolean");
const isLiveMachines = (value: unknown) => isRecord(value) && Object.values(value).every(isPlaceLive);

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
  if (body.returned !== undefined && !RETURNED_STATES.some((state) => state === body.returned))
    throw new Error(`${where}: invalid returned state`);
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
  if (body.storesRevision !== undefined && typeof body.storesRevision !== "string")
    throw new Error(`${where}: invalid stores revision`);
  if (body.cardIssues !== undefined && !isCardIssues(body.cardIssues))
    throw new Error(`${where}: invalid card issues`);
  if (body.liveMachines !== undefined && !isLiveMachines(body.liveMachines))
    throw new Error(`${where}: invalid live machines`);
  if (
    body.waits !== undefined &&
    !(isRecord(body.waits) && Array.isArray(body.waits.runs) && isRecord(body.waits.closed))
  )
    throw new Error(`${where}: invalid waits`);
  const { emptySites } = body;
  if (
    emptySites !== undefined &&
    !(Array.isArray(emptySites) && emptySites.every((id) => typeof id === "string"))
  )
    throw new Error(where + ": invalid Sites without a file");
  if (
    body.placements !== undefined &&
    (!isRecord(body.placements) ||
      Object.values(body.placements).some(
        (value) =>
          !isRecord(value) ||
          (value.lastDeploy !== null && typeof value.lastDeploy !== "string") ||
          (value.tunnelReported !== undefined && typeof value.tunnelReported !== "boolean") ||
          (value.missing !== undefined && typeof value.missing !== "boolean") ||
          typeof value.busy !== "boolean" ||
          typeof value.deployed !== "boolean",
      ))
  )
    throw new Error(where + ": invalid placements");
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
