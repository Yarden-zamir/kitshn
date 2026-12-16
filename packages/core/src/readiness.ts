import type { BuiltinInput, BuiltinOutput } from "./builtin-client.ts";

export type ReadinessCall = BuiltinInput<"state.readiness">["call"];
export type Readiness = BuiltinOutput<"state.readiness">;

export const readinessLabel = {
  ready: "Ready to attempt",
  "needs-input": "Needs input",
  approval: "Approval required",
  passkey: "Passkey required",
  owner: "Owner action needed",
  route: "Route needs attention",
  refused: "Refused",
  unavailable: "Unavailable",
  unknown: "Unknown",
  complete: "Already confirmed",
} satisfies Record<Readiness["decision"], string>;

export function readinessResult(data: unknown): Readiness {
  const answer = data as Partial<Readiness> | null;
  if (
    !answer ||
    typeof answer.decision !== "string" ||
    !Object.hasOwn(readinessLabel, answer.decision) ||
    typeof answer.message !== "string" ||
    (answer.approverId !== undefined && typeof answer.approverId !== "string") ||
    (answer.approverName !== undefined && typeof answer.approverName !== "string") ||
    typeof answer.reason !== "string" ||
    typeof answer.action !== "string" ||
    !Number.isFinite(answer.checkedAt) ||
    !(answer.observedAt === null || Number.isFinite(answer.observedAt)) ||
    !Array.isArray(answer.requirements) ||
    !answer.requirements.every((value) => typeof value === "string") ||
    !Array.isArray(answer.unconfirmed) ||
    !answer.unconfirmed.every((value) => typeof value === "string")
  )
    throw new Error("Readiness could not be verified.");
  return answer as Readiness;
}
