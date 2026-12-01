// The approver's view of an Ask, and the pure parts of the Approval card: durations, scopes and the Wire preview.
import type { AskId, CardId, Level, MemberId, OpInput, RoomId, Verifier, WireId } from "@kitshn/core/client";

type Approve = Extract<OpInput<"ask.answer">, { answer: "approve" }>;
export type AskAnswer = OpInput<"ask.answer">;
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

/**
 * The Wire of an approval. `none`: a `once` approval. `sending`: still inside the Undo window. `unknown`: answered
 * on another load of the page, and the kernel Ask view does not name the Wire.
 */
export type WireState =
  | { readonly kind: "none" }
  | { readonly kind: "unknown" }
  | { readonly kind: "sending" }
  | { readonly kind: "active"; readonly id: WireId; readonly endsAt: number | null }
  | { readonly kind: "revoked" };

/** Who answered: the name shows in a race, `byYou` decides who may revoke from this screen. */
type Answerer = { readonly by: string; readonly byYou: boolean };

/** Where the Ask stands. */
export type AskState =
  | { readonly status: "pending" }
  | (Answerer & {
      readonly status: "approved";
      /** What the approver chose, so the strips show it again. */
      readonly choice: Choice;
      readonly wire: WireState;
    })
  | (Answerer & { readonly status: "denied" })
  | { readonly status: "expired" };

export type AskStatus = AskState["status"];

export interface AskView {
  readonly id: AskId;
  /** `verifier` is null when this viewer does not see the caller Member. */
  readonly caller: { readonly id: MemberId; readonly name: string; readonly verifier: Verifier | null };
  /** The name of the Member that the Ask goes to, often a set of approvers. */
  readonly approver: string;
  /** null: the Ask acts on a whole Room. */
  readonly card: { readonly id: CardId; readonly name: string } | null;
  /** null: this viewer does not see the Room of the card. */
  readonly room: { readonly id: RoomId; readonly name: string } | null;
  /** The namespaced op, such as `compose.deploy`. */
  readonly op: string;
  /** The level that the op needs. */
  readonly level: Level;
  /** The exact text that the approval binds to (K-1714). */
  readonly command: string;
  readonly reason: string | null;
  /** The window that the caller asked for. The strip starts there. */
  readonly requested: Duration;
  /** The approval must go through the passkey route (K-1723). */
  readonly needsPasskey: boolean;
  readonly expiresAt: number;
  readonly state: AskState;
}

export interface Choice {
  readonly duration: Duration;
  readonly targetScope: TargetScope;
  readonly opScope: OpScope;
}

/** The choice that the strips start at. An Ask on a Room has no card scope. */
export const defaultChoice = (ask: Pick<AskView, "card" | "requested">): Choice => ({
  duration: ask.requested,
  targetScope: ask.card === null ? "room" : "card",
  opScope: "op",
});

export const initialChoice = (ask: AskView): Choice =>
  ask.state.status === "approved" ? ask.state.choice : defaultChoice(ask);

/** The name of what the Ask acts on, for one line of text. */
export const targetName = (ask: AskView): string =>
  ask.card?.name ?? (ask.room === null ? "an unknown Room" : `Room ${ask.room.name}`);

/** The status at `now`: a pending Ask past its expiry shows as expired before the server says so. */
export const statusAt = (ask: AskView, now: number): AskStatus =>
  ask.state.status === "pending" && now >= ask.expiresAt ? "expired" : ask.state.status;

/** The one-line preview of what Approve does. */
export function wirePreview(ask: AskView, choice: Choice): string {
  if (choice.duration === "once") return "Runs this call only. No Wire.";
  const what = choice.opScope === "op" ? ask.op : `full ${ask.level}`;
  const where =
    choice.targetScope === "card"
      ? targetName(ask)
      : ask.room === null
        ? `the Room of ${targetName(ask)}`
        : `Room ${ask.room.name}`;
  const span = choice.duration === "forever" ? "forever" : `for ${DURATIONS[choice.duration].label}`;
  return `${ask.caller.name} gets ${what} on ${where} ${span}`;
}

export const approveInput = (ask: AskView, choice: Choice): AskAnswer => ({
  askId: ask.id,
  answer: "approve",
  ...choice,
});

/** `mm:ss`, or `h:mm:ss` from one hour. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}
