// The approver's view of an Ask, and the pure parts of the Approval card: durations, scopes and the Wire preview.
import type { RequestView } from "@kitshn/core/client";
import {
  type AskingApp,
  wantWords,
  type AddressNote,
  type AskDecision,
  type ApprovedRoom,
  type ApprovedWire,
  type AskId,
  type AskSpot,
  type CardId,
  type Level,
  type MemberId,
  type OpInput,
  type RoomId,
  type Verifier,
  type OpOutput,
  type Inherited,
} from "@kitshn/core/client";

type Approve = Extract<OpInput<"ask.answer">, { answer: "approve" }>;
export type AskAnswer = Exclude<OpInput<"ask.answer">, { answer: "revoke" }>;
export type Grants = NonNullable<OpOutput<"ask.answer">["grants"]>;
export type Duration = Approve["duration"];
export type TargetScope = Approve["targetScope"];
export type OpScope = Approve["opScope"];

const MINUTE = 60_000;

/** Every duration of `ask.answer`, in strip order. `Record` makes the compiler fail when the core adds one. */
export const DURATIONS: Record<
  Duration,
  { readonly label: string; readonly spoken: string; readonly ms: number | null }
> = {
  once: { label: "Once", spoken: "Once", ms: 0 },
  "15m": { label: "15m", spoken: "15 minutes", ms: 15 * MINUTE },
  "1h": { label: "1h", spoken: "1 hour", ms: 60 * MINUTE },
  "24h": { label: "24h", spoken: "24 hours", ms: 24 * 60 * MINUTE },
  forever: { label: "∞", spoken: "Forever", ms: null },
};
export const DURATION_ORDER = Object.keys(DURATIONS) as Duration[];

export type WireState =
  | { readonly kind: "none" }
  | { readonly kind: "unknown" }
  | { readonly kind: "grants"; readonly grants: Grants };

/** Who answered: the name shows in a race, `byYou` decides who may revoke from this screen. */
type Answerer = { readonly by: string; readonly byYou: boolean };

/** The workflow run that waits for an approval (`runView` of packages/edge/src/v3/kernel/run-restarts.ts). */
export interface WaitingRun {
  readonly state: "starts" | "started" | "waits" | "retries" | "failed" | "byHand";
  /** Why kitshn could not start it again. */
  readonly why: string | null;
  readonly url: string;
}

/** In the other states, nobody has to do anything on GitHub. */
export const runNeedsYou = ({ state }: WaitingRun) => ["retries", "failed", "byHand"].includes(state);

export function runText({ state, why }: WaitingRun): string {
  switch (state) {
    case "starts":
      return "kitshn starts the run on GitHub again now.";
    case "started":
      return "kitshn started the run on GitHub again.";
    case "waits":
      return "The run on GitHub still goes on. kitshn starts it again as soon as it has ended.";
    case "retries":
      return `kitshn could not start the run on GitHub again yet. ${why ?? ""} It keeps trying.`;
    case "failed":
      return `kitshn could not start the run on GitHub again. ${why ?? ""} Start it there.`;
    case "byHand":
      return "Start the run on GitHub again. It then uses this approval.";
  }
}

/** What became of a command or of a button press after its approvals. */
export const ends: Record<NonNullable<RequestView["ran"]>, string> = {
  waits: "Everybody approved. It waits for the one who asked to start it.",
  starts: "Everybody approved. kitshn starts it now.",
  runs: "Everybody approved. It runs now.",
  well: "It ran and ended without an error.",
  badly: "It ran and ended with an error.",
  stopped: "It ran until somebody stopped it.",
  unused: "Everybody approved, but the one who asked never started it.",
  refused: "Everybody approved, but it could not start.",
  lost: "It started, but kitshn lost track of it. It is not known how it ended.",
  unsure: "It is not known whether it started. Look at the Jobs before anybody sends it again.",
};

/** Where the Ask stands. */
export type AskState =
  | { readonly status: "pending" }
  | (Answerer & {
      readonly status: "approved";
      /** What the approver chose, so the strips show it again. */
      readonly choice: Choice;
      readonly wire: WireState;
      readonly job?: string;
      readonly run?: WaitingRun;
      /** What became of the button press that asked. */
      readonly ran?: string;
    })
  | (Answerer & { readonly status: "denied" })
  | { readonly status: "canceled" }
  /** It left the queue while it was on screen: answered elsewhere, or canceled. Only the Worker knows which. */
  | { readonly status: "gone" }
  | { readonly status: "expired" }
  /** A newer request for the same app took its place. `newer`: its id, when the viewer may read it. */
  | { readonly status: "replaced"; readonly newer: AskId | null }
  /**
   * Something that it decides on changed, so nobody can approve it, or use its approval, any more. `by`: who had approved
   * it. `newer`: the new request of the same call. `run`: the workflow run that would have to send one.
   */
  | {
      readonly status: "outdated";
      readonly by: string | null;
      readonly newer: AskId | null;
      readonly byPause?: true;
      readonly run?: WaitingRun;
      /** Why the button press that asked could not start. */
      readonly why?: string;
    }
  /** The app came to exist while the request was open. `run`: the one that asked, whose build nobody deployed. */
  | { readonly status: "exists"; readonly run?: WaitingRun };

export type AskStatus = AskState["status"];

/** A machine that a deploy Ask can run on. */
export interface PlaceChoice {
  readonly id: CardId;
  readonly label: string;
  /** OS and architecture, or the online state when the machine does not report its OS. */
  readonly detail: string;
  /** The names of the Member sets that hold the machine. */
  readonly sets: readonly string[];
  readonly online: boolean;
  /** The viewer may approve a deploy to this machine. */
  readonly canApprove: boolean;
  /** Whether the connected daemon enforces the Compose containment guard (`K-818`, protocol 4.6). */
  readonly composeGuard?: boolean | null;
}

/** One Wire that a first deploy suggests (`SuggestedWireView` of packages/edge/src/v3/kernel/suggest.ts). */
export interface SuggestedWire {
  /** The position in `suggest.wires`. */
  readonly index: number;
  readonly label: string;
  readonly whoKind: "everyone" | "member" | "email" | "machine" | "repo";
  /** The Member that exists; null when the approval must create it (`create`) or cannot (`skipped`). */
  readonly memberId: MemberId | null;
  readonly create: { readonly verifier: "person" | "repo"; readonly externalId: string } | null;
  readonly level: Level;
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  readonly asks: MemberId | null;
  readonly asksName: string | null;
  readonly expiresIn: string | null;
  /** Why kitshn cannot make this Wire; null when it can. */
  readonly skipped: string | null;
}

/** A card that moves from a Worker or a Compose app to a site: it keeps its id, Room, Wires and keys. */
export interface TransitionPart {
  readonly cardId: CardId;
  readonly cardName: string;
  readonly from: "cf-worker" | "compose";
  readonly fromPlaceId: CardId | null;
  readonly fromPlaceName: string | null;
  readonly toPlaceId: CardId;
  readonly toPlaceName: string;
  /** What kitshn retires, such as `Worker script kitshn-app-x`. */
  readonly retire: string;
  /** What the move deletes for good, such as `KV namespace CACHE`; empty for a Compose app, whose volumes stay. */
  readonly deletes: readonly string[];
  readonly hostnames: readonly string[];
}

/** One person whom a share names (`RecipientView` of packages/edge/src/v3/kernel/share.ts). */
export interface SharePerson {
  readonly address: string | null;
  readonly name: string | null;
  /** `unknown`: this reader may not see who has the address. */
  readonly state: "new-guest" | "guest" | "member" | "unknown";
  readonly notes: readonly AddressNote[];
}

export interface SharePart {
  /** What the people get. `AskView.level` is what the call itself needs. */
  readonly level: Level;
  readonly endsAt: number | null;
  /** The zone of the caller, so that the approver reads the same date. */
  readonly timeZone: string | null;
  /** null: this viewer may not see who is on the map. */
  readonly people: readonly SharePerson[] | null;
}

/** The first-deploy part of an Ask (`deploy.ensure_card`): each part the approver keeps, changes or drops. */
export interface DeployPart {
  /** The Room that the card gets unless the approver picks another. */
  readonly roomId: RoomId;
  readonly roomName: string;
  /** A suggested Room that does not exist: the default is to create it. */
  readonly missingRoom: string | null;
  readonly wires: readonly SuggestedWire[];
  readonly envSummary: readonly {
    readonly key: string;
    readonly kind: "secret" | "value" | "literal";
    readonly optional: boolean;
  }[];
  /** Exact Compose host-access settings that the recipe asks for (`K-818`). */
  readonly hostAccess?: readonly string[];
  /** Linked API proxies that the recipe calls (`compose({ proxies })`). */
  readonly proxies?: readonly {
    readonly cardId: string;
    readonly name: string;
    readonly publicSpend: boolean;
  }[];
  readonly approvedWires?: readonly ApprovedWire[] | null;
  readonly approvedRoom: ApprovedRoom | null;
  /** An existing card that moves to a Site (`release.deploy`), or null for a first deploy. */
  readonly transition: TransitionPart | null;
  /** The Rooms and Members that the approver may pick; empty for the caller. */
  readonly inherited?: readonly Inherited[];
  /** Everyone can open the top Room, and so a new Room. */
  readonly open?: boolean;
  readonly rooms: readonly {
    readonly inherited?: readonly Inherited[];
    readonly id: RoomId;
    readonly name: string;
    readonly parentRoomId?: RoomId | null;
    readonly canPlace: boolean;
    /** Everyone can open this Room, and so what is in it. */
    readonly open?: boolean;
  }[];
  readonly members: readonly {
    readonly id: MemberId;
    readonly name: string;
    readonly kind: "leaf" | "identity" | "set";
    readonly verifier: Verifier | null;
    /** It is Everyone, or a group with Everyone in it. */
    readonly open?: boolean;
  }[];
}

/** The parts of an approval that only a first deploy takes. */
export interface DeployAnswer {
  readonly room: ApprovedRoom;
  readonly wires: readonly ApprovedWire[];
}

export interface AskView {
  readonly oneUse?: boolean;
  /** A page: the approver can also allow new versions of it for a day. No other window and no Wire applies. */
  readonly newVersions?: boolean;
  /** An approval gives exactly the access that the page names, until an end that the approver chooses. Never once. */
  readonly lasting?: boolean;
  /** What the approval does and leaves behind, as the Worker states it (consequences.ts). */
  readonly decision: AskDecision;
  readonly review?: string;
  readonly pendingGrants?: readonly {
    readonly op: string;
    readonly level: string;
    readonly card: string;
    readonly room: string;
    readonly full: string;
    readonly needsPasskey: boolean;
  }[];
  readonly id: AskId;
  /** `verifier` is null when this viewer does not see the caller Member. */
  readonly caller: { readonly id: MemberId; readonly name: string; readonly verifier: Verifier | null };
  /** The caller is a connected app. */
  readonly app?: AskingApp;
  /** The name of the Member that the Ask goes to, often a set of approvers. */
  readonly approver: string;
  /** The Worker supplies this even when two approvers share a name. Demo requests can omit it. */
  readonly approverId?: MemberId;
  /** null: the Ask acts on a whole Room. */
  readonly card: { readonly id: CardId; readonly name: string } | null;
  /** The card or Room only takes part, such as the machine of a deploy: the operation acts on something else. */
  readonly part?: boolean;
  /** null: this viewer does not see the Room of the card. */
  readonly room: { readonly id: RoomId; readonly name: string } | null;
  /** The namespaced op, such as `deploy.start`. */
  readonly op: string;
  /** The level that the op needs. */
  readonly level: Level;
  /** The exact text that the approval binds to (K-1714). */
  readonly command: string;
  /** Where `command` says the card or the Room by its id. The page shows the name there. */
  readonly spots?: readonly AskSpot[];
  readonly intent: string | null;
  /** The window that the caller asked for. The strip starts there. */
  readonly requested: Duration;
  /** The approval must go through the passkey route (K-1723). */
  readonly needsPasskey: boolean;
  /** Why this viewer cannot approve it, although they can deny it. */
  readonly cannotApprove?: string;
  readonly expiresAt: number;
  readonly state: AskState;
  /** The `runsOn` of the deploy as text, such as `Docker`; null: the Ask does not pick a machine. */
  readonly placeRunsOn: string | null;
  /** Only a machine that finished its join can take the app. */
  readonly lan?: boolean;
  /** The matching machines; null: the Ask does not pick a machine. An empty list: no machine matches yet. */
  readonly choices: readonly PlaceChoice[] | null;
  /** The machine that the approver picked. */
  readonly chosenPlaceId: CardId | null;
  /** A first deploy or a move to a Site. */
  readonly deploy: DeployPart | null;
  /** `wire.share`: who gets the access and when it ends. */
  readonly share?: SharePart | null;
}

export interface Choice {
  readonly duration: Duration;
  readonly targetScope: TargetScope;
  readonly opScope: OpScope;
  /** The machine to deploy to, on an Ask with `choices`. */
  readonly selectedPlaceId?: CardId;
}

/** The machine that the picker starts at: the first one that the viewer may approve, else the first one. */
export const defaultPlaceId = (choices: readonly PlaceChoice[] | null): CardId | null =>
  (choices?.find((each) => each.canApprove) ?? choices?.[0])?.id ?? null;

/** The choice that the strips start at. An Ask on a Room has no card scope. */
export function defaultChoice(
  ask: Pick<AskView, "card" | "requested" | "choices" | "chosenPlaceId">,
): Choice {
  const placeId = ask.chosenPlaceId ?? defaultPlaceId(ask.choices);
  return {
    duration: ask.requested,
    targetScope: ask.card === null ? "room" : "card",
    opScope: "op",
    ...(placeId !== null && { selectedPlaceId: placeId }),
  };
}

/** The picked machine of `choice`, or null when the Ask picks no machine or none is picked. */
export const selectedPlace = (ask: AskView, choice: Choice): PlaceChoice | null =>
  ask.choices?.find((each) => each.id === choice.selectedPlaceId) ?? null;

/**
 * `choice` with a machine pick that is in the live `ask.choices`. The choices change while the card is open (a
 * machine gains or loses a label), so a pick that is gone or was never made falls back to the default pick.
 */
export function effectiveChoice(ask: AskView, choice: Choice): Choice {
  if (ask.choices === null || selectedPlace(ask, choice) !== null) return choice;
  const { selectedPlaceId: _gone, ...scopes } = choice;
  const placeId = defaultPlaceId(ask.choices);
  return placeId === null ? scopes : { ...scopes, selectedPlaceId: placeId };
}

/** Approve needs a picked machine that the viewer may approve, on an Ask with `choices`. */
export const canApproveChoice = (ask: AskView, choice: Choice): boolean =>
  ask.choices === null || selectedPlace(ask, choice)?.canApprove === true;

export const initialChoice = (ask: AskView): Choice =>
  ask.state.status === "approved" ? ask.state.choice : defaultChoice(ask);

/** The name of what the Ask acts on, for one line of text. */
export const targetName = (ask: AskView): string =>
  ask.deploy?.transition?.cardName ??
  ask.card?.name ??
  (ask.room === null ? "an unknown Room" : `Room ${ask.room.name}`);

/** What the caller wants, after "wants to": `deploy shop`. The details show the exact operation. */
export const wants = (ask: AskView): string => {
  const moved = ask.deploy?.transition != null;
  const kind = moved || ask.card !== null ? "card" : "room";
  return `${wantWords(ask.op, { kind, part: ask.part === true && !moved })} ${targetName(ask)}`;
};

/** The status at `now`: a pending Ask past its expiry shows as expired before the server says so. */
export const statusAt = (ask: AskView, now: number): AskStatus =>
  ask.state.status === "pending" && now >= ask.expiresAt ? "expired" : ask.state.status;

/** The one-line preview of what Approve does. */
export function wirePreview(ask: AskView, choice: Choice): string {
  if (ask.newVersions)
    return choice.duration === "once"
      ? "Approves this version only. The next one asks again."
      : `${ask.caller.name} can publish new versions of this page for 24 hours. It asks again if somebody else can open the page.`;
  if (ask.lasting)
    return choice.duration === "forever"
      ? "This counts until you withdraw it."
      : `This ends after ${DURATIONS[choice.duration].spoken}. Then nothing starts any more, and the next deploy asks again.`;
  if (choice.duration === "once") return "Approves this call once.";
  if (ask.pendingGrants?.length) {
    const targets = ask.pendingGrants.map(
      (g) =>
        `${choice.opScope === "op" ? g.op : g.full} on ${choice.targetScope === "room" ? g.room : g.card}${g.needsPasskey ? " with passkey" : ""}`,
    );
    return `${ask.caller.name} gets ${targets.join(" · ")} ${choice.duration === "forever" ? "forever" : "for " + DURATIONS[choice.duration].label}`;
  }
  const what = choice.opScope === "op" ? ask.op : `full ${ask.level}`;
  const where =
    choice.targetScope === "card"
      ? targetName(ask)
      : ask.room === null
        ? `the Room of ${targetName(ask)}`
        : `Room ${ask.room.name}`;
  const place = selectedPlace(ask, choice);
  const span = choice.duration === "forever" ? "forever" : `for ${DURATIONS[choice.duration].label}`;
  return `${ask.caller.name} gets ${what} on ${where}${place === null ? "" : ` and ${place.label}`} ${span}`;
}

export function approveInput(ask: AskView, choice: Choice, deploy?: DeployAnswer): AskAnswer {
  const { selectedPlaceId, ...scopes } = choice;
  return {
    askId: ask.id,
    answer: "approve",
    ...(ask.review && { review: ask.review }),
    ...scopes,
    ...(ask.choices !== null && selectedPlaceId !== undefined && { choice: selectedPlaceId }),
    ...deploy,
  };
}

const DAY = 86_400_000;
/** `mm:ss`, `h:mm:ss` from one hour, and `3 days` from one day. */
export function countdown(ms: number): string {
  if (ms >= DAY) {
    const days = Math.round(ms / DAY);
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}
