// A first deploy asks again when an approver changed an earlier request for the same app and that answer no longer
// counts. A caller with lasting access would otherwise deploy the suggestion that the approver changed (#721).
import {
  asTarget,
  EVERYONE_MEMBER_ID,
  callerLeaves,
  canUsePasskey,
  canonicalJson,
  covers,
  effectiveAudience,
  evaluateAnswer,
  isRestrictedVerifier,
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
  /** What each machine needs that an approver can choose. Missing: the app runs on the edge. */
  readonly machines?: readonly Requirement[];
}

export interface ChangedAnswer {
  readonly approver: MemberId;
  /** Why the request comes again, for the approver. */
  readonly line: AskLine;
}

/**
 * An approval that a deploy without it would not repeat. The newest answer decides for each suggestion, so an approver
 * can take a change back, and an approval for another recipe says nothing about this one. A used or replaced approval
 * counts too: it still says what its approver wanted. A new release makes another request, so the exact input does not
 * matter here.
 */
export function changedAnswer(
  sql: SqlStorage,
  { caller, op }: { readonly caller: MemberId; readonly op: string },
  first: FirstDeploy,
): ChangedAnswer | null {
  const text = firstDeployText(op, first.cardId);
  const approvals = sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ?
         AND substr(json_extract(spec, '$.text'), 1, ?) = ?
       ORDER BY coalesce(json_extract(spec, '$.answer.at'), created_at) DESC, rowid DESC`,
      caller,
      op,
      text.length,
      text,
    )
    .toArray();
  const decided = new Set<string>();
  for (const { id } of approvals) {
    const ask = store.getAsk(sql, id)!;
    const spec = decodeSpec(ask.spec);
    const { deploy, placeCriteria } = spec;
    const suggestion = canonicalJson([
      deploy?.roomId,
      deploy?.missingRoom,
      sorted(suggestedWires(deploy?.wires ?? [])),
      placeCriteria,
    ]);
    if (decided.has(suggestion)) continue;
    const changes = changesOf(spec, first.placeId);
    if (changes.length > 0)
      return {
        approver: ask.approver as MemberId,
        line: line.change(
          `An earlier approval ${changes.join(" and ")}. It no longer counts, so choose again.`,
        ),
      };
    // A withdrawn approval allows nothing, so it does not take an older change back.
    if (!spec.revoked) decided.add(suggestion);
  }
  return null;
}

/** The shares themselves, whatever their order in the recipe. */
const sorted = (wires: readonly unknown[]) => canonicalJson(wires.map(canonicalJson).sort());

/** What the approver decided that a deploy without the answer could do in another way. */
function changesOf({ deploy, answer }: AskSpec, placeId: CardId | null): string[] {
  if (!deploy || !answer) return [];
  const changes: string[] = [];
  const suggested = deploy.wires.filter((wire) => suggestedWires([wire]).length > 0);
  const approved = answer.wires ?? defaultWires(deploy.wires);
  const people = new Set(approved.map((wire) => canonicalJson(wire.who)));
  const without = suggested.filter((wire) => !people.has(canonicalJson(suggestedWires([wire])[0]!.who)));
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
 * Who answers a caller that already holds the access: an approver that its Wires name now, the earlier one first. Only
 * one with somebody who can approve the call at this moment, by the rule that judges the answer. null: nobody can.
 */
export function approverAgain(
  graph: Graph,
  { memberId, passkey }: { readonly memberId: MemberId; readonly passkey: boolean },
  requirements: readonly Requirement[],
  { earlier, machines }: { readonly earlier: MemberId; readonly machines: FirstDeploy["machines"] },
  now: number,
): MemberId | null {
  const leaves = callerLeaves(graph, memberId);
  const named = requirements.flatMap((need) =>
    effectiveAudience(graph, asTarget(need), now).grants.flatMap((grant) =>
      grant.asks !== null && leaves.has(grant.leafId) && covers(grant, need, passkey) ? [grant.asks] : [],
    ),
  );
  const people = [...graph.members.values()].filter(
    (member) =>
      member.kind === "leaf" && member.id !== EVERYONE_MEMBER_ID && !isRestrictedVerifier(member.verifier),
  );
  const calls = machines ? machines.map((machine) => [...requirements, machine]) : [requirements];
  const canApprove = (approverId: MemberId) =>
    people.some((person) =>
      calls.some(
        (call) =>
          evaluateAnswer(
            graph,
            {
              approver: person.id,
              passkey: person.kind === "leaf" && canUsePasskey(person.verifier),
              ask: { caller: memberId, approverId, requirements: call },
              grant: null,
            },
            now,
          ).verdict === "run",
      ),
    );
  const order = named.includes(earlier) ? [earlier, ...named] : [...named, earlier];
  return [...new Set(order)].find(canApprove) ?? null;
}
