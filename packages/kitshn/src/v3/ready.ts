import {
  readinessLabel,
  readinessOperations,
  readinessResult,
  RELEASE_TAG,
  REQUEST_ID,
  type Readiness,
  type ReadinessCall,
} from "@kitshn/core/client";
import { contentType } from "@kitshn/core/media";
import { grantInput, parseAccess, type AccessFlags } from "./access.ts";
import { fail, usage } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { EXIT, safeText, type CliIo } from "./common.ts";
import { discoverySupport, supportsPassive } from "./discover.ts";
import { shellQuote } from "./help.ts";
import type { McpTarget } from "./tool.ts";

function proposal(op: string, cardId: string, flags: AccessFlags, value?: string): ReadinessCall {
  switch (op) {
    case "wire.set": {
      if (!value) return usage("Choose a Member ID for the proposed Wire.");
      const grant = parseAccess(["grant", cardId, value], flags);
      if (grant.kind !== "grant") return usage("Choose the proposed grant conditions.");
      return {
        op,
        input: grantInput(
          grant,
          (id) => id,
          (id) => id,
        ),
      };
    }
    case "files.publish":
      return { op, input: { cardId, ...(value && { path: value, contentType: contentType(value) }) } };
    case "exec.forward":
      if (value !== undefined && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535))
        return usage("Choose a TCP port from 1 to 65535.");
      return { op, input: { cardId, ...(value && { port: Number(value) }) } };
    case "release.activate":
      if (value !== undefined && !RELEASE_TAG.test(value)) return usage("Choose a valid release revision.");
      return { op, input: { cardId, ...(value && { revision: value }) } };
    default:
      if (value !== undefined)
        return usage("This check takes only a target ID. Never include command contents or credentials.");
      return op === "wire.delete" ? { op, input: { wireId: cardId } } : { op, input: { cardId } };
  }
}

export function listReadiness(io: CliIo, json = false) {
  io.out(
    json ? JSON.stringify(readinessOperations) : "Checks in this CLI · " + readinessOperations.join(", "),
  );
  return EXIT.ok;
}

export async function ready(
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  args: readonly string[],
  flags: AccessFlags & { json?: boolean },
) {
  const { json } = flags;
  const [op, id, value] = args;
  if (!op || !id) return usage("Choose an exact target ID. Use kitshn ls to find it.");
  const call = proposal(op, id, flags, value);
  const origin = new URL(mcp.server).origin;
  const map = origin + "/";
  const card = op !== "wire.delete" && REQUEST_ID.test(id) ? id : null;
  const target = card ? map + "#card/" + encodeURIComponent(card) : map;
  let answer: Readiness;
  let accessAvailable: boolean;
  try {
    const catalog = await discoverySupport(mcp);
    if (!supportsPassive(catalog, "state.readiness")) {
      const message = "This server does not advertise a passive readiness check.";
      io.out(
        json
          ? JSON.stringify({
              decision: "unknown",
              reason: "unsupported",
              message,
              action: "stop",
              requirements: [],
              checkedAt: null,
              observedAt: null,
              unconfirmed: [],
            })
          : "Unknown · " + message + "\nMap · " + map,
      );
      return EXIT.failed;
    }
    accessAvailable = catalog.passive && supportsPassive(catalog, "state.access");
    // An error on the passive endpoint says nothing about the proposal's proof or approval policy.
    const result = await client.call("state.readiness", { _passive: true, call });
    if (!result.ok)
      return fail(
        "askId" in result
          ? "Unexpected approval request during a passive check."
          : "Readiness could not be checked. " + safeText(result.error.message),
      );
    answer = readinessResult(result.data);
  } catch (error) {
    if (!json) io.err((card ? "Card · " : "Map · ") + target);
    throw error;
  }
  const success = answer.decision === "ready" || answer.decision === "complete";
  if (json) io.out(JSON.stringify(answer, null, 2));
  else {
    io.out(readinessLabel[answer.decision] + " · " + safeText(answer.message));
    const server = " --server " + shellQuote(origin);
    if (!success) {
      if (answer.decision === "unavailable" || answer.action === "review-storage" || !card)
        io.out("Map · " + map);
      else if (op === "release.activate" && answer.action !== "review-access")
        io.out("Activity · " + map + "#activity/" + encodeURIComponent(card));
      else io.out("Card · " + target);
      if (answer.action === "check-route" && card && (op === "exec.run" || op === "exec.forward"))
        io.out("Check from this device · kitshn connection " + card + server);
      if (answer.reason === "missing-access" && card && accessAvailable)
        io.out("Review access · kitshn access " + card + server);
      if (answer.decision === "passkey") io.out("Sign in · kitshn login --passkey" + server);
    }
    if (answer.approverName && answer.approverName !== answer.approverId)
      io.out("Approver · " + safeText(answer.approverName));
    if (answer.requirements.length) io.out("Requirements · " + safeText(answer.requirements.join(", ")));
    if (answer.unconfirmed.length) io.out("Unconfirmed · " + safeText(answer.unconfirmed.join(", ")));
    io.out(
      "Checked " +
        new Date(answer.checkedAt).toISOString() +
        (answer.observedAt === null ? "" : " · Route observed " + new Date(answer.observedAt).toISOString()),
    );
  }
  return success ? EXIT.ok : EXIT.failed;
}
