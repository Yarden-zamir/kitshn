// The JSON reads of the KitshnV3 Durable Object (packages/edge/src/v3/kernel/do.ts) and their decoders. The
// shapes mirror `V3State` (kernel/state.ts) and `askView` (kernel/asks.ts).
import { identityEnabled, noteServerIdentity } from "./identity-enabled.ts";
import { noteSignIn } from "./sign-in-over.ts";
import {
  type AskingApp,
  LEVELS,
  MEMBER_HEADER,
  VERIFIERS,
  type AskDuration,
  type AskId,
  type CardId,
  type MemberId,
  type Requirement,
  type Verifier,
  isRecord,
} from "@kitshn/core/client";
// `ASK_DURATIONS` lives in the core ops module, which holds `effect`; the strip order of the Approval UI is the same list.
import { DURATION_ORDER, type DeployPart, type SharePart } from "../ask/model.ts";
import { checkPlan, isRedirectResponse } from "./op.ts";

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
  /** The connected app that asks. */
  readonly app?: AskingApp | null;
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
  /** Why this viewer cannot approve it, although they can deny it. */
  readonly cannotApprove?: string | null;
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
  /** The login works, and kitshn has no Member for it: the last share ended, or somebody deleted this person. */
  readonly noMember: boolean;
  /** `words`: what kitshn itself says about it. */
  constructor(path: string, status: number, words: string | null = null, noMember = false) {
    super(words ?? `${path}: HTTP ${status}`);
    this.status = status;
    this.noMember = noMember;
  }
}

/** The map, or the request of an approval page. The other reads can answer before anything is on the screen. */
const FILLS_PAGE = /^\/api\/(state$|asks\/(?!(pending|mine)$))/;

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
  noteSignIn(response);
  noteServerIdentity(response.headers.get("Kitshn-Identity"), response.ok && FILLS_PAGE.test(path));
  if (!response.ok) {
    // Cloudflare can answer too, with a page.
    const body: unknown = await response.json().catch(() => null);
    const refusal = isRecord(body) && isRecord(body.error) ? body.error.message : null;
    const noMember = response.headers.get(MEMBER_HEADER) === "none";
    throw new KernelReadError(path, response.status, typeof refusal === "string" ? refusal : null, noMember);
  }
  return response.json();
}

export const getJson = (path: string, init?: Pick<RequestInit, "headers">) => readJson(path, init);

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
    (value.callerVerifier === null || VERIFIERS.some((each) => each === value.callerVerifier)) &&
    isDuration(value.requestedDuration) &&
    (value.chosenDuration === null || isDuration(value.chosenDuration)) &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    typeof value.needsPasskey === "boolean" &&
    stringOrNull(value.cannotApprove ?? null) &&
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
