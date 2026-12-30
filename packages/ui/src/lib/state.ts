// The decoder of `GET /api/state` and the graph of a state. A module of its own, apart from kernel.ts: the `/ask`
// page loads it only when it shows a move, so it must not sit in the entry chunk of that page (bundle-guard.ts).
import {
  HIDDEN_PLACE_ID,
  ISSUE_SEVERITIES,
  PAUSE_MODES,
  PLACE_EDGE_ID,
  RETURNED_STATES,
  SITE_RELEASE_STATES,
  type GraphInput,
  isRecord,
  type Card,
  type CardAlerts,
  type CardId,
  type OpenLook,
  type OwnerNo,
  type CardHealth,
  type CardIssue,
  type Member,
  type MemberId,
  type ViewRight,
  type WireId,
  type PauseMode,
  type PlaceLive,
  type Room,
  type RoomId,
  type ScreenSettings,
  type SiteReleaseState,
  type Wire,
} from "@kitshn/core/client";

export interface SiteReleaseStatus {
  readonly revision: string;
  readonly state: SiteReleaseState;
  readonly active: string | null;
  /** Files that somebody put there, not a recipe. */
  readonly page?: boolean;
  /** The live version kept the confirmed address of the one before. */
  readonly known?: boolean;
}

export interface ScreenInfo extends ScreenSettings {
  readonly id: CardId;
  /** null: the viewer does not see its card. */
  readonly name: string | null;
  /** The viewer places its tiles for everybody. Else what they move stays in their own tab. */
  readonly arranges: boolean;
}

export interface KernelState {
  readonly siteStorageBound?: boolean;
  /** The viewer may turn combined approvals on or off, even when `admin` is false because their Wire needs a passkey. */
  readonly canSwitchIdentity?: boolean;
  /** When kitshn changed over to combined approvals by itself, for a viewer who was here before. */
  readonly changedOver?: number;
  readonly emptySites?: readonly string[];
  readonly placements?: Readonly<Record<string, import("@kitshn/core/client").Placement>>;
  readonly siteReleases: Readonly<Record<string, SiteReleaseStatus>>;
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly members: readonly Member[];
  readonly memberEdges: readonly { readonly setId: MemberId; readonly memberId: MemberId }[];
  readonly wires: readonly Wire[];
  readonly uiLayout: Readonly<Record<string, unknown>>;
  /** The Screens that this viewer can show, the one that a device starts with first. */
  readonly screens?: readonly ScreenInfo[];
  /** What each view may do here, by its Member. */
  readonly views?: Readonly<Record<string, ViewSays>>;
  /** `lockdown` also closes public cards behind Access (K-1504). */
  readonly pauseMode: PauseMode;
  readonly pageStop?: { readonly id: string; readonly closesAt: number; readonly canRestart: boolean };
  /** Who approves a Wire that needs several. */
  readonly approvers?: Readonly<Record<string, readonly MemberId[]>>;
  /** The open looks inside that the viewer has, and those into the cards that they control. */
  readonly looks?: readonly OpenLook[];
  readonly pageClosures?: readonly { host: string; closed: boolean }[];
  /** kitshn came back from a copy, and the owner still has something to look at (`copies.returned`). */
  readonly returned?: import("@kitshn/core/client").ReturnedState;
  /** The leaf Member of the viewer. */
  readonly viewer: MemberId;
  /** The viewer reads the whole map through the top Room. Only such a viewer writes the layout. */
  readonly admin: boolean;
  readonly pendingAsksCount: number;
  /** Warm cached site metadata per visible card id. */
  readonly siteMeta: Readonly<Record<string, unknown>>;
  /** Visible cards with a stored recipe that the viewer can check without an Ask or passkey, including previews. */
  readonly recipeCards?: readonly CardId[];
  /** Viewer-specific revision of stored envs, source grants and value edits. */
  readonly storesRevision?: string;
  /** The recipe `needs` between visible cards (app card → the cards that it needs). */
  readonly recipeNeeds: Readonly<Record<string, readonly CardId[]>>;
  /** The Compose cards with a health problem; a missing card is healthy. */
  readonly connections?: Readonly<Record<string, import("@kitshn/core/client").MachineConnection>>;
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  /** The cards with expiring or expired keys or failing checks; a missing card has none. */
  readonly cardAlerts: Readonly<Record<string, CardAlerts>>;
  /**
   * The active issues that the external plugin of a card reported (`card-issue`, protocol 4.6): `<plugin>.<kind>`.
   * A missing card has none. Optional: a Worker before 4.6 does not send it.
   */
  readonly cardIssues?: Readonly<Record<string, readonly CardIssue[]>>;
  /**
   * The live states of the online machines visible on the map (`place.status` snapshot). Optional: a Worker before 4.6
   * does not send it.
   */
  readonly liveMachines?: Readonly<Record<string, PlaceLive>>;
  /** What owners said no to, on the Members of repositories that the viewer sees. Missing: nothing. */
  readonly noes?: readonly OwnerNo[];
  /** The runs that wait for a machine and the apps that are closed. An older Worker sends none. */
  readonly waits?: import("@kitshn/core/client").CardWaits;
}

const records = (value: unknown, what: string): Record<string, unknown>[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`${what} is not a list of objects`);
  return value;
};

const isIssueAdvice = (value: unknown) =>
  isRecord(value) &&
  Array.isArray(value.steps) &&
  value.steps.every((step) => typeof step === "string") &&
  (value.command === undefined || value.command === null || typeof value.command === "string");

/** One `card-issue` row as the Worker sends it: a kind, a severity and a start. The Worker sanitized the detail. */
const isCardIssue = (value: unknown) =>
  isRecord(value) &&
  typeof value.kind === "string" &&
  ISSUE_SEVERITIES.some((severity) => severity === value.severity) &&
  typeof value.since === "number" &&
  (value.slotId === undefined || value.slotId === null || typeof value.slotId === "string") &&
  (value.expiresAt === undefined || value.expiresAt === null || typeof value.expiresAt === "number") &&
  (value.detail === undefined || value.detail === null || typeof value.detail === "string") &&
  (value.advice === undefined || value.advice === null || isIssueAdvice(value.advice));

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
  (value.sshAgain === undefined || isRecord(value.sshAgain)) &&
  (value.sshFirst === undefined || isRecord(value.sshFirst)) &&
  (value.protocol === undefined || typeof value.protocol === "string") &&
  (value.mesh === undefined || value.mesh === "loopback" || value.mesh === "off") &&
  (value.uidCheck === undefined ||
    value.uidCheck === "enforced" ||
    value.uidCheck === "unsupported" ||
    value.uidCheck === "off") &&
  (value.composeGuard === undefined || typeof value.composeGuard === "boolean") &&
  (value.buildCache === undefined ||
    (isRecord(value.buildCache) && typeof value.buildCache.docker === "string"));
const isLiveMachines = (value: unknown) => isRecord(value) && Object.values(value).every(isPlaceLive);

/**
 * Checks the frame of `GET /api/state`. Limit: the fields of each Room, card, Member and Wire are not checked one by
 * one; `buildGraph` checks their references. Revisit when the kernel shares a client-safe schema of `V3State`.
 */
/** What a view may read of this state. */
export interface ViewReads {
  readonly rooms: readonly RoomId[];
  readonly cards: readonly CardId[];
  readonly members: readonly MemberId[];
  readonly wires: readonly WireId[];
}
export interface ViewSays {
  /** Its name in Who. */
  readonly name: string;
  /** The card that brings it. Missing for a view of kitshn. */
  readonly cardId?: CardId;
  /** `all`: whatever is here. */
  readonly reads: ViewReads | "all";
  readonly may: readonly ViewRight[];
}
const isViewSays = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.name === "string" &&
  (value.cardId === undefined || typeof value.cardId === "string") &&
  Array.isArray(value.may) &&
  (value.reads === "all" ||
    (isRecord(value.reads) &&
      [value.reads.rooms, value.reads.cards, value.reads.members, value.reads.wires].every(Array.isArray)));

export function decodeState(body: unknown): KernelState {
  const where = "/api/state";
  if (!isRecord(body)) throw new Error(`${where}: the answer is not an object`);
  for (const noun of ["rooms", "cards", "members", "wires"] as const) records(body[noun], `${where} ${noun}`);
  const edges = records(body.memberEdges, `${where} memberEdges`);
  if (!edges.every((edge) => typeof edge.setId === "string" && typeof edge.memberId === "string"))
    throw new Error(`${where}: a member edge has no setId or memberId`);
  if (!isRecord(body.uiLayout)) throw new Error(`${where}: uiLayout is not an object`);
  if (
    body.screens !== undefined &&
    !(
      Array.isArray(body.screens) &&
      body.screens.every(
        (each) => isRecord(each) && typeof each.id === "string" && typeof each.tiles === "string",
      )
    )
  )
    throw new Error(`${where}: invalid Screens`);
  if (body.views !== undefined && !(isRecord(body.views) && Object.values(body.views).every(isViewSays)))
    throw new Error(`${where}: invalid views`);
  if (!PAUSE_MODES.some((mode) => mode === body.pauseMode))
    throw new Error(`${where}: pauseMode is not a pause mode`);
  if (body.returned !== undefined && !RETURNED_STATES.some((state) => state === body.returned))
    throw new Error(`${where}: invalid returned state`);
  if (body.changedOver !== undefined && typeof body.changedOver !== "number")
    throw new Error(`${where}: changedOver is not a time`);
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
  if (body.noes !== undefined && !(Array.isArray(body.noes) && body.noes.every(isRecord)))
    throw new Error(`${where}: invalid noes`);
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
  return withUnseenPlaces(body as unknown as KernelState);
}

/**
 * `map/hidden-machine`: a viewer can have an app and not the card of its machine. The app then keeps a place that says
 * so. The edge has its own name, also without its card.
 */
function withUnseenPlaces(state: KernelState): KernelState {
  const cards = new Set<string>(state.cards.map(({ id }) => id));
  const seen = (placeId: string | null) =>
    placeId === null || placeId === PLACE_EDGE_ID || cards.has(placeId)
      ? (placeId as CardId | null)
      : HIDDEN_PLACE_ID;
  return {
    ...state,
    cards: state.cards.map((card) => ({ ...card, placeId: seen(card.placeId) })),
    ...(state.placements && {
      placements: Object.fromEntries(
        Object.entries(state.placements).map(([id, each]) => [
          id,
          { ...each, lastDeploy: seen(each.lastDeploy) },
        ]),
      ),
    }),
  };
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
