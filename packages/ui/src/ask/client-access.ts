import type { OpInput, OpOutput, OpResult } from "@kitshn/core/client";
import { callOp } from "../lib/op.ts";
import { sendProved, startProof, takeProof } from "./proof.ts";

export type Selection = Omit<OpInput<"client.preview">, "connectionId">;
export type Review = OpOutput<"client.review">;
export type Preview = OpOutput<"client.preview">;
export type RevokeCard = OpInput<"client.revoke">["cardId"];

export const durations = {
  "1d": "1 day",
  "7d": "7 days",
  "30d": "30 days",
  forever: "Until revoked",
} satisfies Record<Selection["duration"], string>;

function data<K extends "client.review" | "client.preview">(result: OpResult<K>): OpOutput<K> {
  if (result.ok) return result.data;
  throw new Error("error" in result ? result.error.message : "Unexpected approval request.");
}

export async function reviewAccess(connectionId: string, signal?: AbortSignal) {
  const review = data<"client.review">(
    await callOp("client.review", { connectionId }, signal ? { signal } : {}),
  );
  if (
    review.connectionId !== connectionId ||
    !["pending", "waiting", "approved", "denied", "expired", "revoked"].includes(review.state)
  )
    throw new Error("Invalid app access review.");
  return review;
}

export async function previewAccess(connectionId: string, selection: Selection, signal?: AbortSignal) {
  return data<"client.preview">(
    await callOp("client.preview", { ...selection, connectionId }, signal ? { signal } : {}),
  );
}

export type Action =
  { kind: "grant"; selection: Selection; preview: Preview } | { kind: "revoke"; cardId: RevokeCard };

// The return URL can contain private OAuth data. Only store the fields that identify the reviewed effects.
function context(review: Review) {
  return JSON.stringify([
    review.connectionId,
    review.state,
    review.clientName,
    review.redirectHost,
    review.entryName,
    review.modes,
    review.targets,
    review.op,
    review.cardIds,
    review.endsAt,
    review.expiresAt,
    review.askId,
  ]);
}

export function takeIntent(review: Review): Action | null {
  const action = takeProof(context(review)) as Action | null;
  if (!action) return null;
  if (
    action.kind === "revoke" &&
    (review.state === "approved"
      ? action.cardId === null || review.cardIds.includes(action.cardId)
      : (review.state === "pending" || review.state === "waiting") && action.cardId === null)
  )
    return action;
  if (action.kind === "grant" && review.state === "pending" && !review.paused) {
    const { op, duration, cardIds } = action.selection;
    if (
      Object.hasOwn(durations, duration) &&
      review.modes.some((m) => m.op === op) &&
      cardIds.length &&
      cardIds.every((id) => review.targets.some((t) => t.cardId === id))
    )
      return action;
  }
  return null;
}

export async function changeAccess(review: Review, action: Action, resumed: boolean) {
  const { connectionId } = review;
  if (resumed && action.kind === "grant") {
    const fresh = await previewAccess(connectionId, action.selection);
    if (
      fresh.decision === "refuse" ||
      fresh.review !== action.preview.review ||
      fresh.decision !== action.preview.decision ||
      fresh.approver !== action.preview.approver
    )
      throw new Error("The approval rules changed. Review your choices again.");
  }
  const result = await sendProved(
    async (passkey) =>
      action.kind === "grant"
        ? callOp(
            "client.grant",
            { ...action.selection, connectionId, review: action.preview.review ?? "" },
            { passkey },
          )
        : callOp("client.revoke", { connectionId, cardId: action.cardId }, { passkey }),
    { passkey: action.kind === "grant" && action.preview.needsPasskey, resumed },
    () => startProof("client", connectionId, context(review), action),
  );
  if (!result) return false;
  if (!result.ok) {
    if ("askId" in result && action.kind === "grant") return true;
    throw new Error("error" in result ? result.error.message : "Could not confirm revocation.");
  }
  if ("decision" in result.data && result.data.decision === "refuse") throw new Error(result.data.reason);
  return true;
}
