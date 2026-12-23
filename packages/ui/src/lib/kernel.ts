// The JSON reads of the KitshnV3 Durable Object (packages/edge/src/v3/kernel/do.ts) and their decoders. The
// shapes mirror `V3State` (kernel/state.ts) and `askView` (kernel/asks.ts).
import { identityEnabled, noteServerIdentity } from "./identity-enabled.ts";
import {
  LEVELS,
  STANDARD_VERIFIERS,
  type AskDuration,
  type AskId,
  type Card,
  type CardAlerts,
  type CardHealth,
  type CardId,
  type CardIssue,
  type Member,
  type MemberId,
  type PauseMode,
  type PlaceLive,
  type Requirement,
  type Room,
  type SiteReleaseState,
  type Verifier,
  type Wire,
  isRecord,
} from "@kitshn/core/client";
// `ASK_DURATIONS` lives in the core ops module, which holds `effect`; the strip order of the Approval UI is the same list.
import { DURATION_ORDER, type DeployPart, type SharePart } from "../ask/model.ts";
import { checkPlan, isRedirectResponse } from "./op.ts";

/** The `ui_layout` scope of the Rooms map. */
export const LAYOUT_SCOPE = "map";

export interface SiteReleaseStatus {
  readonly revision: string;
  readonly state: SiteReleaseState;
  readonly active: string | null;
  /** Files that somebody put there, not a recipe. */
  readonly page?: boolean;
}

export interface KernelState {
  readonly siteStorageBound?: boolean;
  /** The viewer may turn combined approvals on or off, even when `admin` is false because their Wire needs a passkey. */
  readonly canSwitchIdentity?: boolean;
  readonly emptySites?: readonly string[];
  readonly placements?: Readonly<Record<string, import("@kitshn/core/client").Placement>>;
  readonly siteReleases: Readonly<Record<string, SiteReleaseStatus>>;
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly members: readonly Member[];
  readonly memberEdges: readonly { readonly setId: MemberId; readonly memberId: MemberId }[];
  readonly wires: readonly Wire[];
  readonly uiLayout: Readonly<Record<string, unknown>>;
  /** `lockdown` also closes public cards behind Access (K-1504). */
  readonly pauseMode: PauseMode;
  readonly pageStop?: { readonly id: string; readonly closesAt: number; readonly canRestart: boolean };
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
   * The active issues that a card's manager or external plugin reported (`card-issue`, protocol 4.6): `accounts.*`
   * and `<plugin>.<kind>`. A missing card has none. Optional: a Worker before 4.6 does not send it.
   */
  readonly cardIssues?: Readonly<Record<string, readonly CardIssue[]>>;
  /**
   * The live states of the online machines visible on the map (`place.status` snapshot). Optional: a Worker before 4.6
   * does not send it.
   */
  readonly liveMachines?: Readonly<Record<string, PlaceLive>>;
  /** The runs that wait for a machine and the apps that are closed. An older Worker sends none. */
  readonly waits?: import("@kitshn/core/client").CardWaits;
}

export const ASK_STATES = ["pending", "approved", "denied", "expired"] as const;

/** One machine that a deploy Ask can run on, resolved live from the graph and machine status. */
export interface KernelPlaceChoice {
  readonly id: CardId;
  readonly label: string;
  readonly detail: string;
  /** The names of the Member sets that hold the machine. */
  readonly sets: readonly string[];
  readonly online: boolean;
  /** The viewer has control of this machine for the op. */
  readonly canApprove: boolean;
  /**
   * Whether the machine's daemon enforces the Compose containment guard (`K-818`, protocol 4.6). false: an older,
   * unguarded daemon. Missing or null: the Worker did not say (an older Worker, or the machine is offline).
   */
  readonly composeGuard?: boolean | null;
}

/** One Ask as `askView` (kernel/asks.ts) sends it: with the names, so `/ask/<askId>` needs no `/api/state`. */
export interface KernelAsk {
  /** `wire.share` only. A Worker from before it sends none. */
  readonly share?: SharePart | null;
  readonly id: AskId;
  readonly caller: MemberId;
  readonly callerName: string;
  /** null: the caller is a set, or a Member that is gone. */
  readonly callerVerifier: Verifier | null;
  readonly approver: MemberId;
  readonly approverName: string;
  readonly op: string;
  /** The exact text that the approval binds to (K-1714). */
  readonly text: string;
  readonly requirements: readonly Requirement[];
  /** The requirements that only an `asks` Wire covers. */
  readonly pending: readonly { readonly requirement: Requirement; readonly needsPasskey: boolean }[];
  /** The viewer's approval goes through the passkey route (K-1723): its own Wires or the pending ones need one. */
  readonly needsPasskey: boolean;
  /** null: the Ask acts on a whole Room. */
  readonly cardId: string | null;
  readonly cardName: string | null;
  /** null: the card is gone. */
  readonly roomId: string | null;
  readonly roomName: string | null;
  readonly intent: string | null;
  readonly requestedDuration: AskDuration;
  /** The `runsOn` of the deploy as text; null: the Ask does not pick a machine. */
  readonly placeRunsOn: string | null;
  /** The machines of Deploy machines that `placeRunsOn` names; null: the Ask does not pick a machine. */
  readonly choices: readonly KernelPlaceChoice[] | null;
  /** The machine that the approver picked; null while pending or with no choices. */
  readonly chosenPlaceId: CardId | null;
  /** The first deploy of an app (`deploy.ensure_card`); null for any other Ask. */
  readonly deploy: DeployPart | null;
  /** Who answered; null while pending. */
  readonly answeredBy: string | null;
  readonly answeredByName: string | null;
  /** The window of an approval; null while pending and for a denial. */
  readonly chosenDuration: AskDuration | null;
  readonly state: (typeof ASK_STATES)[number];
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A failed read. `status` 404 means that the thing does not exist for this viewer. */
export class KernelReadError extends Error {
  readonly status: number;
  constructor(path: string, status: number) {
    super(`${path}: HTTP ${status}`);
    this.status = status;
  }
}

export async function readJson(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  if ((path === "/api/state" || path === "/api/stores/checks") && identityEnabled())
    headers.set("Kitshn-Identity", "1");
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    redirect: "manual",
    headers,
  });
  checkPlan(response);
  if (isRedirectResponse(response)) {
    throw new KernelReadError(path, 401);
  }
  noteServerIdentity(response.headers.get("Kitshn-Identity"));
  if (!response.ok) throw new KernelReadError(path, response.status);
  return response.json();
}

export const getJson = (path: string) => readJson(path);

const isRequirement = (value: unknown): value is Requirement =>
  isRecord(value) &&
  (value.targetKind === "card" || value.targetKind === "room") &&
  typeof value.targetId === "string" &&
  LEVELS.some((level) => level === value.level) &&
  (value.op === null || typeof value.op === "string");

const stringOrNull = (value: unknown) => value === null || typeof value === "string";
const isDuration = (value: unknown): value is AskDuration => DURATION_ORDER.some((each) => each === value);

const isStrings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const isPlaceChoice = (value: unknown): value is KernelPlaceChoice =>
  isRecord(value) &&
  ["id", "label", "detail"].every((key) => typeof value[key] === "string") &&
  isStrings(value.sets) &&
  typeof value.online === "boolean" &&
  typeof value.canApprove === "boolean";

/** Checks one Ask of `GET /api/asks/pending` or `GET /api/asks/<askId>`. */
export function decodeAsk(value: unknown): KernelAsk {
  const ok =
    isRecord(value) &&
    ["id", "caller", "callerName", "approver", "approverName", "op", "text"].every(
      (key) => typeof value[key] === "string",
    ) &&
    ["cardId", "cardName", "roomId", "roomName", "intent", "answeredBy", "answeredByName"].every((key) =>
      stringOrNull(value[key]),
    ) &&
    (value.callerVerifier === null || STANDARD_VERIFIERS.some((each) => each === value.callerVerifier)) &&
    isDuration(value.requestedDuration) &&
    (value.chosenDuration === null || isDuration(value.chosenDuration)) &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    typeof value.needsPasskey === "boolean" &&
    ASK_STATES.some((state) => state === value.state) &&
    Array.isArray(value.requirements) &&
    value.requirements.every(isRequirement) &&
    Array.isArray(value.pending) &&
    value.pending.every(
      (entry) =>
        isRecord(entry) && isRequirement(entry.requirement) && typeof entry.needsPasskey === "boolean",
    );
  if (!ok) throw new Error("The answer is not a kernel Ask");
  const { placeRunsOn, choices, chosenPlaceId, deploy, share } = value;
  if (!stringOrNull(placeRunsOn)) throw new Error("The Ask placeRunsOn is not a string");
  if (choices !== null && !(Array.isArray(choices) && choices.every(isPlaceChoice)))
    throw new Error("The Ask choices are not machine choices");
  if (!stringOrNull(chosenPlaceId)) throw new Error("The Ask chosenPlaceId is not a string");
  // The outer shape only: the Worker owns the deploy view (`deployView` of kernel/asks.ts).
  if (deploy !== null && !(isRecord(deploy) && Array.isArray(deploy.wires) && Array.isArray(deploy.rooms)))
    throw new Error("The Ask deploy part is not a deploy view");
  if (
    share != null &&
    !(
      isRecord(share) &&
      LEVELS.some((level) => level === share.level) &&
      (share.people === null ||
        (Array.isArray(share.people) &&
          share.people.every(
            (each) => isRecord(each) && stringOrNull(each.address) && Array.isArray(each.notes),
          )))
    )
  )
    throw new Error("The Ask share part is not a share view");
  return value as unknown as KernelAsk;
}
