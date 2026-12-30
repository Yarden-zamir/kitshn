// After kitshn came back from a copy (`ReturnedCopy` of the core): the calls, what is left to do, and how to take
// somebody out while everything else is still closed.
import {
  askedMember,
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
  type ReturnedMember,
} from "@kitshn/core/client";
import { probePasskeySession } from "../lib/op.ts";
import { BACKGROUND, PluginOpRefused, callPluginOp, pluginData } from "../lib/plugin-op.ts";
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
  typeof value.keySeen === "boolean" &&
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
  (copy.keySeen ? 0 : 1) +
  (copy.combinedApprovals === "on" ? 1 : 0);

/** The three changes that take somebody out before Resume. */
export type TakeOutCall =
  | Extract<Call, { readonly name: "member.delete" | "wire.delete" }>
  | { readonly name: "device.revoke"; readonly input: { readonly memberId: MemberId } };

export type TakeOut =
  | {
      /** None: they are out already. */
      readonly calls: readonly TakeOutCall[];
      /** They lose all access, else only full control. */
      readonly all: boolean;
      /** Who loses full control with them, through the same group. */
      readonly others: readonly string[];
      /** Who then needs an approval each time, through the same group. */
      readonly asks: readonly string[];
      /** They approve requests of others, and still can. */
      readonly approves: boolean;
    }
  | { readonly refusal: string };

/** kitshn said no, for a reason that another try does not change. */
export class TakeOutRefused extends Error {}

/**
 * How to take a Member out of the present map. Whoever can go as a whole loses all access: a token by its revoke,
 * anybody else by a delete. A machine and somebody who approves for others cannot, so they lose the Wires that give
 * them full control. A Wire of a group ends for everybody in it. `whole: false`: kitshn refused the first way.
 */
export function takeOut(
  graph: Graph,
  snapshot: RoomsSnapshot,
  { memberId, name, fullControl }: ReturnedMember,
  now: number,
  whole = true,
): TakeOut {
  const later = { refusal: "This can only change after Resume." };
  const full = (calls: readonly TakeOutCall[]) => ({
    calls,
    all: true,
    others: [],
    asks: [],
    approves: false,
  });
  const member = graph.members.get(memberId);
  if (member === undefined) return full([]);
  if (member.kind !== "leaf" || memberId === snapshot.viewer) return later;
  if (whole) {
    const { block, refusal } = memberDeleteImpact(graph, snapshot, member, now);
    if (block === null && refusal === null)
      return full([
        { name: member.verifier === "token" ? "device.revoke" : "member.delete", input: { memberId } },
      ]);
  }
  const approves = [...graph.wires.values()].some(({ asks: whom }) => {
    const asks = askedMember(whom);
    return asks === memberId || (asks !== null && graph.leavesOf.get(asks)?.has(memberId) === true);
  });
  const control = (each: Graph) =>
    effectiveAudience(each, roomTarget(KITSHN_ROOM_ID), now).grants.filter(hasFullControl);
  const before = control(graph);
  const wires = new Set(
    before.filter((grant) => grant.leafId === memberId).map((grant) => grant.source.wireId),
  );
  if (wires.size === 0) {
    if (fullControl !== "no") return { calls: [], all: false, others: [], asks: [], approves };
    return approves ? { refusal: `${name} approves requests for others. Change that after Resume.` } : later;
  }
  const calls = [...wires].map((wireId): TakeOutCall => ({ name: "wire.delete", input: { wireId } }));
  const { after, refusal } = callImpact(
    graph,
    snapshot,
    calls.filter((call) => call.name !== "device.revoke"),
    [],
    now,
  );
  if (after === null || refusal !== null) return { refusal: refusal ?? later.refusal };
  const owners = checkK105(after, now);
  if (!owners.ok || !owners.owners.includes(snapshot.viewer))
    return { refusal: "You have full control through the same group. Change the group after Resume." };
  const direct = (grants: ReturnType<typeof control>) =>
    new Set(grants.filter((grant) => grant.asks === null).map((grant) => grant.leafId));
  const nameOf = (id: MemberId) => graph.members.get(id)?.name ?? id;
  const kept = control(after);
  const any = new Set(kept.map((grant) => grant.leafId));
  const still = direct(kept);
  const rest = (ids: Iterable<MemberId>, lost: (id: MemberId) => boolean) =>
    [...new Set(ids)].filter((id) => id !== memberId && lost(id)).map(nameOf);
  return {
    calls,
    all: false,
    others: rest(
      before.map((grant) => grant.leafId),
      (id) => !any.has(id),
    ),
    asks: rest(direct(before), (id) => any.has(id) && !still.has(id)),
    approves,
  };
}

/**
 * Runs the calls in order, each with the passkey if kitshn asks for it. The first one that does not run throws. What is
 * gone already counts as done, because an earlier try can have taken it away without an answer.
 */
export async function sendTakeOut(
  send: (
    call: Exclude<TakeOutCall, { readonly name: "device.revoke" }>,
    passkey: boolean,
  ) => Promise<OpResult<"member.delete"> | OpResult<"wire.delete">>,
  revoke: (memberId: MemberId) => Promise<unknown>,
  calls: readonly TakeOutCall[],
): Promise<void> {
  for (const call of calls) {
    if (call.name === "device.revoke") {
      try {
        await revoke(call.input.memberId);
      } catch (error) {
        if (!(error instanceof PluginOpRefused) || error.locked || error.code === null) throw error;
        if (error.code !== "not-found") throw new TakeOutRefused(error.message);
      }
      continue;
    }
    let result = await send(call, false);
    if (!result.ok && "error" in result && result.error.code === "passkey") result = await send(call, true);
    if (result.ok) continue;
    if ("askId" in result) throw new Error("This waits for an approval.");
    if (result.error.code === "passkey") throw new Error(result.error.message);
    if (result.error.code !== "not-found") throw new TakeOutRefused(result.error.message);
  }
}
