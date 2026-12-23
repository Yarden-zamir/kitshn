// After kitshn came back from a copy (`ReturnedCopy` of the core): the calls, what is left to do, and how to take
// somebody out while everything else is still closed.
import {
  KITSHN_ROOM_ID,
  checkK105,
  effectiveAudience,
  hasFullControl,
  isRecord,
  roomTarget,
  type CardId,
  type Graph,
  type MemberId,
  type OpResult,
  type ReturnedCopy,
} from "@kitshn/core/client";
import { probePasskeySession } from "../lib/op.ts";
import { BACKGROUND, callPluginOp, pluginData } from "../lib/plugin-op.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import { callImpact, memberDeleteImpact } from "../rooms/who-model.ts";

export interface WebhookToken {
  readonly url: string;
  readonly token: string;
}

export interface ReturnedSource {
  /** Looks whether the passkey is still fresh, so that the first tap can open its window at once. */
  readonly prepare: () => void;
  /** null: nothing is left. */
  readonly read: () => Promise<ReturnedCopy | null>;
  /** A new token for the webhook of an Action, and the address that takes it. */
  readonly webhookToken: (cardId: CardId, action: string) => Promise<WebhookToken>;
}

const LISTS = ["owners", "members", "machines", "webhooks", "secrets", "sites"] as const;
const isReturned = (value: unknown): value is ReturnedCopy =>
  isRecord(value) &&
  typeof value.madeAt === "number" &&
  typeof value.returnedAt === "number" &&
  typeof value.checked === "boolean" &&
  isRecord(value.from) &&
  LISTS.every((key) => Array.isArray(value[key])) &&
  isRecord(value.addresses) &&
  Array.isArray(value.addresses.unknown);

export const httpReturned: ReturnedSource = {
  prepare: () => void probePasskeySession(),
  async read() {
    const data = pluginData(await callPluginOp("copies.returned", {}, null, BACKGROUND));
    if (!isRecord(data) || (data.returned !== null && !isReturned(data.returned)))
      throw new Error("copies.returned: bad answer");
    return data.returned;
  },
  async webhookToken(cardId, action) {
    const data = pluginData(await callPluginOp("actions.webhook_token", { cardId, action, rotate: true }));
    if (!isRecord(data) || typeof data.token !== "string" || typeof data.path !== "string")
      throw new Error("actions.webhook_token: bad answer");
    return { url: window.location.origin + data.path, token: data.token };
  },
};

/** The number of things that a person has to do after Resume. */
export const leftToDo = (copy: ReturnedCopy): number =>
  copy.machines.filter((machine) => machine.state === "connect-again").length +
  copy.machines.filter((machine) => machine.sshAgain).length +
  copy.webhooks.length +
  copy.secrets.reduce((sum, { keys }) => sum + keys.length, 0) +
  copy.sites.length +
  (copy.combinedApprovals === "on" ? 1 : 0);

/** The two changes that run before Resume. */
export type TakeOutCall = Extract<Call, { readonly name: "member.delete" | "wire.delete" }>;

/** `all`: they lose all access, else only full control. `others`: who loses full control with them. */
export type TakeOut =
  | {
      readonly calls: readonly TakeOutCall[];
      readonly all: boolean;
      readonly others: readonly string[];
    }
  | { readonly refusal: string };

/**
 * How to take a Member out. Deleting them ends all access. A token, a machine and somebody who approves for others
 * cannot go while kitshn is closed, so they lose the Wires that give them full control. A Wire of a group ends for
 * everybody in it.
 */
export function takeOut(
  graph: Graph,
  snapshot: RoomsSnapshot,
  memberId: MemberId,
  now: number,
): TakeOut | null {
  const member = graph.members.get(memberId);
  if (member === undefined || member.kind !== "leaf" || memberId === snapshot.viewer) return null;
  if (member.verifier !== "token") {
    const { block, refusal } = memberDeleteImpact(graph, snapshot, member, now);
    if (block === null && refusal === null)
      return { calls: [{ name: "member.delete", input: { memberId } }], all: true, others: [] };
  }
  const control = (each: Graph) =>
    effectiveAudience(each, roomTarget(KITSHN_ROOM_ID), now).grants.filter(hasFullControl);
  const before = control(graph);
  const wires = new Set(
    before.filter((grant) => grant.leafId === memberId).map((grant) => grant.source.wireId),
  );
  if (wires.size === 0) return null;
  const calls = [...wires].map((wireId): TakeOutCall => ({ name: "wire.delete", input: { wireId } }));
  const { after, refusal } = callImpact(graph, snapshot, calls, [], now);
  if (after === null || refusal !== null) return { refusal: refusal ?? "This cannot change before Resume." };
  const owners = checkK105(after, now);
  if (!owners.ok || !owners.owners.includes(snapshot.viewer))
    return { refusal: "You have full control through the same group. Change the group after Resume." };
  const kept = new Set(control(after).map((grant) => grant.leafId));
  const lost = new Set(before.map((grant) => grant.leafId).filter((id) => id !== memberId && !kept.has(id)));
  return { calls, all: false, others: [...lost].map((id) => graph.members.get(id)?.name ?? id) };
}

/** Runs the calls in order, each with the passkey if kitshn asks for it. The first one that does not run throws. */
export async function sendTakeOut(
  send: (call: TakeOutCall, passkey: boolean) => Promise<OpResult<"member.delete"> | OpResult<"wire.delete">>,
  calls: readonly TakeOutCall[],
): Promise<void> {
  for (const call of calls) {
    let result = await send(call, false);
    if (!result.ok && "error" in result && result.error.code === "passkey") result = await send(call, true);
    if (!result.ok) throw new Error("askId" in result ? "This waits for an approval." : result.error.message);
  }
}
