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

/** Where the Ask stands. `by` names the approver, so a race shows who answered first. */
export type AskState =
  | { readonly status: "pending" }
  | {
      readonly status: "approved";
      readonly by: string;
      readonly duration: Duration;
      /** The Wire that a timed or permanent approval made; null for `once` and after a revoke. */
      readonly wire: { readonly id: WireId; readonly endsAt: number | null } | null;
    }
  | { readonly status: "denied"; readonly by: string }
  | { readonly status: "expired" };

export type AskStatus = AskState["status"];

export interface AskView {
  readonly id: AskId;
  readonly caller: { readonly id: MemberId; readonly name: string; readonly verifier: Verifier };
  readonly card: { readonly id: CardId; readonly name: string };
  readonly room: { readonly id: RoomId; readonly name: string };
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

export const initialChoice = (ask: AskView): Choice => ({
  duration: ask.requested,
  targetScope: "card",
  opScope: "op",
});

/** The status at `now`: a pending Ask past its expiry shows as expired before the server says so. */
export const statusAt = (ask: AskView, now: number): AskStatus =>
  ask.state.status === "pending" && now >= ask.expiresAt ? "expired" : ask.state.status;

/** The one-line preview of what Approve does. */
export function wirePreview(ask: AskView, choice: Choice): string {
  if (choice.duration === "once") return `Once: runs this call only. No Wire.`;
  const what = choice.opScope === "op" ? ask.op : `full ${ask.level}`;
  const where = choice.targetScope === "card" ? ask.card.name : `Room ${ask.room.name}`;
  const span = choice.duration === "forever" ? "forever" : `for ${DURATIONS[choice.duration].label}`;
  return `Wire: ${ask.caller.name} gets ${what} on ${where} ${span}`;
}

export const approveInput = (ask: AskView, choice: Choice): AskAnswer => ({
  askId: ask.id,
  answer: "approve",
  ...choice,
});

/** `mm:ss`, or `h:mm:ss` from one hour. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}
