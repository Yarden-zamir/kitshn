import { operationSet } from "./builtin-client.ts";
import type { OpName } from "./ops.ts";
import type { AskId } from "./model.ts";
import { readOperations, receiptOperations } from "./receipts.generated.ts";

/** The changes of the map that can ask several people. */
export const mapOperations = [
  "room.rename",
  "card.look",
  "card.look_end",
  "card.set_tags",
  "card.set_data",
  "card.stage_icon",
  "card.create",
  "card.move",
  "card.delete",
  "card.set_place",
  "card.set_capability",
  "card.remove_capability",
  "member.set",
  "member.delete",
  "place.set_mesh",
  "place.set_local_network",
  "place.set_build_cache",
  "room.create",
  "room.move",
  "room.turn_into_room",
  "room.delete",
  "organize.createRoomAndMove",
  "change.undo",
  "pause.set",
  "verification.set",
  "wire.share",
  "wire.set",
  "wire.delete",
] as const satisfies readonly OpName[];

/** The deploys, whose approvals name the exact files, and the first step of a new app, which only makes it. */
export const deployOperations = [
  "release.deploy",
  "cf-app.deploy",
  "deploy.start",
  "deploy.ensure_card",
] as const;

export const hasCommandReceipt = (name: string) => name.startsWith("action.") || receiptOperations.has(name);

/** The reads of a machine and of keys are in no list, because an approval can stand before them. */
export const isRead = (name: string) => readOperations.has(name) || /\.(read|inject|logs|status)$/.test(name);

/** Their answer is a secret or a Session that only one place can use, so only whoever waits there may send them. */
const ANSWERS_ONCE = operationSet("github.mint_token");
export const answersOnce = (name: string) => ANSWERS_ONCE.has(name);

/** What ends the message of a machine that did not answer a read. Whoever follows a log does it by itself. */
export const READ_AGAIN = "You can try the same again.";

/** Reuse the same id only when recovering the same intention. */
/** Where Cloudflare Access signs somebody out, of every app behind it. */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";
/**
 * On a refusal, `ended`: somebody signed this sign-in at Cloudflare out here. kitshn never takes it again, and Cloudflare
 * hands it out until it runs out, so only a sign-out there helps.
 */
export const SIGN_IN_HEADER = "Kitshn-Sign-In";
export const REQUEST_HEADER = "x-kitshn-request-id";
/** `none` on a refusal: kitshn knows the login, and no Member holds it. */
export const MEMBER_HEADER = "Kitshn-Member";
/** What program calls: `cli/<version>` or `desktop/<version>`. A web page sends none. */
export const CLIENT_HEADER = "Kitshn-Client";
/** Raise it when kitshn needs something of these programs that an older one lacks. Health then names the older ones. */
export const CLIENT_VERSION = 3;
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
