import {
  readinessLabel,
  readinessOperations,
  readinessResult,
  RELEASE_TAG,
  type ReadinessCall,
} from "@kitshn/core/client";
import { contentType } from "@kitshn/core/media";
import { usage } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { callData, EXIT, safeText, type CliIo } from "./common.ts";
import { discoverySupport, supportsPassive } from "./discover.ts";
import type { McpTarget } from "./tool.ts";

function proposal(op: string, cardId: string, value?: string): ReadinessCall {
  switch (op) {
    case "wire.set":
      if (!value) return usage("Choose a Member ID for a new view Wire.");
      return {
        op,
        input: {
          targetKind: "card",
          targetId: cardId,
          wireId: null,
          who: value,
          level: "view",
          ops: null,
          asks: null,
          endsAt: null,
          needsPasskey: false,
        },
      };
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
  json = false,
) {
  const [op, id, value] = args;
  if (!op || !id) return usage("Choose an exact target ID. Use kitshn ls to find it.");
  const call = proposal(op, id, value);
  const catalog = await discoverySupport(mcp);
  if (!supportsPassive(catalog, "state.readiness")) {
    const message = catalog.passive
      ? "This server has no readiness check. Use kitshn show to inspect visible targets."
      : "This server does not advertise passive discovery.";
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
        : "Unknown · " + message,
    );
    return EXIT.ok;
  }
  const answer = readinessResult(await callData(client, "state.readiness", { _passive: true, call }));
  if (json) io.out(JSON.stringify(answer, null, 2));
  else {
    io.out(readinessLabel[answer.decision] + " · " + safeText(answer.message));
    if (answer.action === "check-route") io.out("Check from this device · kitshn connection <machine>");
    if (answer.action === "review-storage") io.out("Owner · Settings → Infrastructure → Site storage");
    if (answer.approverId) io.out("Approver · " + safeText(answer.approverId));
    if (answer.requirements.length) io.out("Requirements · " + safeText(answer.requirements.join(", ")));
    if (answer.unconfirmed.length) io.out("Unconfirmed · " + safeText(answer.unconfirmed.join(", ")));
    io.out(
      "Checked " +
        new Date(answer.checkedAt).toISOString() +
        (answer.observedAt === null ? "" : " · Route observed " + new Date(answer.observedAt).toISOString()),
    );
  }
  return EXIT.ok;
}
