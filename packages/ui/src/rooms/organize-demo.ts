import {
  buildGraph,
  canonicalJson,
  checkK105,
  evaluateRule,
  holdsGrant,
  organizeGrants,
  organizeEffects,
  organizeApprover,
  organizeRequirements,
  organizeText,
  type OpResult,
  type RoomId,
  type ChangeId,
} from "@kitshn/core/client";
import type { Call, RoomsSnapshot } from "./source.ts";
import { organizedGraph } from "./organize.ts";

type Command = Extract<Call, { name: "organize.createRoomAndMove" }>;
type Result = OpResult<Command["name"]>;

/** A demo map has one viewer. Keep its receipts and one-shot consents for the life of that map. */
export function demoOrganizer() {
  const done = new Map<string, { input: string; result: Result }>();
  const approved = new Set<string>();
  return (
    snapshot: RoomsSnapshot,
    call: Command,
    passkey: boolean,
    ask: (text: string, approver: string, approve: () => void) => Result,
    commit: (next: RoomsSnapshot, roomId: RoomId) => ChangeId,
  ): Result => {
    const { input } = call;
    const key = canonicalJson(input);
    const prior = done.get(input.requestId);
    if (prior)
      return prior.input === key
        ? prior.result
        : { ok: false, error: { code: "invalid", message: "This request id belongs to another change." } };
    const graph = buildGraph(snapshot.graph);
    const now = Date.now();
    try {
      const plan = organizeEffects(graph, input, now);
      const requirements = organizeRequirements(graph, input);
      const grants = organizeGrants(input);
      const check = (proof: boolean) => {
        if (!grants.every((wire) => holdsGrant(graph, snapshot.viewer, proof, wire, now))) return null;
        return evaluateRule(graph, { caller: snapshot.viewer, passkey: proof, requirements }, now);
      };
      const verdict = check(passkey);
      if (!verdict || verdict.verdict === "refuse") {
        const retry = !passkey && check(true);
        return retry && retry.verdict !== "refuse"
          ? { ok: false, error: { code: "passkey", message: "This change needs your passkey." } }
          : { ok: false, error: { code: "refused", message: "You lack access for this change." } };
      }
      const consent = canonicalJson({ input, plan });
      if (verdict.verdict === "ask" && !approved.delete(consent)) {
        const approver = organizeApprover(verdict.pending);
        if (!approver)
          return {
            ok: false,
            error: { code: "refused", message: "No approver covers every part of this change." },
          };
        return ask(organizeText(plan), graph.members.get(approver)?.name ?? approver, () =>
          approved.add(consent),
        );
      }
      const roomId = crypto.randomUUID() as RoomId;
      const next = organizedGraph(snapshot.graph, plan, roomId);
      if (!checkK105(buildGraph(next), now).ok)
        return { ok: false, error: { code: "k105", message: "This change locks the owner out." } };
      const changeId = commit({ ...snapshot, graph: next }, roomId);
      const result = { ok: true, data: { roomId, changeId } } as const;
      done.set(input.requestId, { input: key, result });
      return result;
    } catch (error) {
      return {
        ok: false,
        error: { code: "invalid", message: error instanceof Error ? error.message : String(error) },
      };
    }
  };
}
