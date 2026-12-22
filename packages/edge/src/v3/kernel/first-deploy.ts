// A first deploy asks again when an approver changed an earlier request for the same app and that answer no longer
// counts. A caller with lasting access would otherwise deploy the suggestion that the approver changed (#721).
import {
  asTarget,
  callerLeaves,
  canonicalJson,
  covers,
  effectiveAudience,
  isRestrictedVerifier,
  leavesOf,
  line,
  showValue,
  type AskLine,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { decodeSpec, type AskSpec } from "./asks.ts";
import { defaultWires, suggestedWires } from "./suggest.ts";

/** How each text of a first deploy starts. It names the card, so it finds every request for the same app. */
export const firstDeployText = (op: string, cardId: CardId) => `${op} ${cardId}: create `;

export interface FirstDeploy {
  readonly cardId: CardId;
  /** Where the card goes when no approver chooses. null: nowhere yet. */
  readonly placeId: CardId | null;
}

export interface ChangedAnswer {
  readonly approver: MemberId;
  /** Why the request comes again, for the approver. */
  readonly line: AskLine;
}

/**
 * The newest approval that a deploy without it would not repeat. A used, replaced or withdrawn one counts too: it still
 * says what its approver wanted for this app. A changed recipe or release makes another request, so the exact input does
 * not matter here.
 */
export function changedAnswer(
  sql: SqlStorage,
  { caller, op }: { readonly caller: MemberId; readonly op: string },
  first: FirstDeploy,
): ChangedAnswer | null {
  const text = firstDeployText(op, first.cardId);
  const rows = sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ?
         AND substr(json_extract(spec, '$.text'), 1, ?) = ? ORDER BY created_at DESC, rowid DESC`,
      caller,
      op,
      text.length,
      text,
    )
    .toArray();
  for (const { id } of rows) {
    const ask = store.getAsk(sql, id)!;
    const changes = changesOf(decodeSpec(ask.spec), first.placeId);
    if (changes.length > 0)
      return {
        approver: ask.approver as MemberId,
        line: line.change(
          `An earlier approval ${changes.join(" and ")}. It no longer counts, so choose again.`,
        ),
      };
  }
  return null;
}

/** What the approver decided that a deploy without the answer could do in another way. */
function changesOf({ deploy, answer }: AskSpec, placeId: CardId | null): string[] {
  if (!deploy || !answer) return [];
  const changes: string[] = [];
  const suggested = deploy.wires.filter((wire) => suggestedWires([wire]).length > 0);
  const approved = answer.wires ?? defaultWires(deploy.wires);
  const people = new Set(approved.map((wire) => canonicalJson(wire.who)));
  const without = suggested.filter((wire) => !people.has(canonicalJson(suggestedWires([wire])[0]!.who)));
  const sorted = (wires: readonly unknown[]) => canonicalJson(wires.map(canonicalJson).sort());
  if (without.length > 0) {
    const names = without.slice(0, 3).map((wire) => `${showValue(wire.label)} (${wire.level})`);
    changes.push(
      `left out ${names.join(", ")}${without.length > names.length ? ` and ${without.length - names.length} more` : ""}`,
    );
  } else if (sorted(approved) !== sorted(suggestedWires(deploy.wires))) changes.push("changed the shares");
  // A new Room needs more than the access of most callers, so without the answer the card may go to another one.
  const { room } = answer;
  if (deploy.missingRoom !== null || (room && !("roomId" in room && room.roomId === deploy.roomId)))
    changes.push("chose the Room");
  if (answer.choice != null && answer.choice !== placeId) changes.push("chose the machine");
  return changes;
}

/**
 * Who answers a caller that already holds the access: an approver that its Wires name now, the earlier one first. null:
 * no person is left to answer.
 */
export function approverAgain(
  graph: Graph,
  { memberId, passkey }: { readonly memberId: MemberId; readonly passkey: boolean },
  requirements: readonly Requirement[],
  earlier: MemberId,
  now: number,
): MemberId | null {
  const leaves = callerLeaves(graph, memberId);
  const named = requirements
    .map((need) =>
      effectiveAudience(graph, asTarget(need), now).grants.flatMap((grant) =>
        grant.asks !== null && leaves.has(grant.leafId) && covers(grant, need, passkey) ? [grant.asks] : [],
      ),
    )
    .filter((approvers) => approvers.length > 0);
  const common = (named[0] ?? []).filter((id) => named.every((approvers) => approvers.includes(id)));
  const order = common.includes(earlier) ? [earlier] : [...common, earlier];
  const answers = (id: MemberId) =>
    [...leavesOf(graph, id)].some((leaf) => {
      const member = graph.members.get(leaf);
      return member?.kind === "leaf" && !isRestrictedVerifier(member.verifier);
    });
  return order.find(answers) ?? null;
}
