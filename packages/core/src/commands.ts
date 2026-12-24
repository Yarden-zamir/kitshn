import type { OpName } from "./ops.ts";
import type { AskId } from "./model.ts";
import { receiptOperations } from "./receipts.generated.ts";

/** The changes of the map that a page sends with its verified login, so they can ask for a verification too. */
export const identityMapOperations = [
  "room.rename",
  "card.set_tags",
  "card.set_data",
  "card.stage_icon",
] as const satisfies readonly OpName[];

/** The changes of the map that can ask several people. */
export const mapOperations = [
  ...identityMapOperations,
  "card.create",
  "card.move",
  "card.delete",
  "card.set_place",
  "card.set_capability",
  "card.remove_capability",
  "place.set_ingress",
  "place.set_mesh",
  "room.create",
  "room.move",
  "room.turn_into_room",
  "room.delete",
  "organize.createRoomAndMove",
  "change.undo",
] as const satisfies readonly OpName[];

/** The deploys, whose approvals name the exact files, and the first step of a new app, which only makes it. */
export const deployOperations = [
  "release.deploy",
  "cf-app.deploy",
  "deploy.start",
  "deploy.ensure_card",
] as const;

/** Every operation that can ask for combined approvals. Sharing and the verification settings have a review of their own. */
export const combinedOperations = [
  ...mapOperations,
  ...deployOperations,
  "wire.set",
  "wire.delete",
  "identity.trust",
] as const;

export const hasCommandReceipt = (name: string) => name.startsWith("action.") || receiptOperations.has(name);

/** Reuse the same id only when recovering the same intention. */
export const REQUEST_HEADER = "x-kitshn-request-id";
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const RECEIPT_TTL = 7 * 24 * 60 * 60 * 1000;

/** An atomic map intention also carries its id in MCP and demo inputs. */
export function requestIdOf(name: string, input: unknown, supplied?: string): string {
  if (
    name === "organize.createRoomAndMove" &&
    typeof input === "object" &&
    input !== null &&
    "requestId" in input &&
    typeof input.requestId === "string"
  )
    return input.requestId;
  if (
    name === "card.create" &&
    input &&
    typeof input === "object" &&
    "siteDrop" in input &&
    input.siteDrop &&
    typeof input.siteDrop === "object" &&
    "requestId" in input.siteDrop &&
    typeof input.siteDrop.requestId === "string"
  )
    return input.siteDrop.requestId;
  return supplied ?? crypto.randomUUID();
}

export const ASK_RECOVERY_LIMIT = "Save the Ask link. This request ID cannot recover it.";

/** Recovery is a read. A missing receipt does not prove that the operation failed. */
export async function recoverCommand(
  name: string,
  requestId: string,
  lookup: () => Promise<{ readonly ok: boolean; readonly data?: unknown }>,
) {
  const status = await lookup().catch(() => null);
  const receipt = status?.ok ? status.data : null;
  if (
    typeof receipt === "object" &&
    receipt !== null &&
    "op" in receipt &&
    receipt.op === name &&
    "outcome" in receipt
  ) {
    if (
      receipt.outcome === "ask" &&
      "askId" in receipt &&
      typeof receipt.askId === "string" &&
      REQUEST_ID.test(receipt.askId)
    )
      return { ok: false as const, askId: receipt.askId as AskId };
    if (receipt.outcome === "confirmed" && "result" in receipt) {
      if (receipt.result === null)
        return {
          confirmedWithoutResult: `${name} was confirmed. The result cannot be recovered. Do not repeat the command. Request ID ${requestId}.`,
        };
      return { ok: true as const, data: receipt.result };
    }
  }
  return `No reply for ${name}. Check command.status with requestId ${requestId} and verify the target before retrying.`;
}
