import { isUnseenApprover, normalizeWireRequirements, targetKey } from "@kitshn/core";
import { operationReference } from "../kernel/operation-references.ts";
import { PREVIEW_OP } from "../kernel/preview-access.ts";
import type { FrozenAsk } from "../requests/authority.ts";
import { rowId } from "../requests/planning.ts";
import type { sharingAdapter } from "../sharing/adapter.ts";
import { uuid } from "../sharing/proposal.ts";
import { type Sessions, type Session, allow, wellFormed } from "./session.ts";
import type { RequestTransport } from "./transport.ts";

type Snapshot = ReturnType<ReturnType<typeof sharingAdapter>["snapshot"]>;
const DAY = 24 * 3600_000;
/** So often somebody approved the same before, within a week, until the request offers a share. */
const ASKED_BEFORE = 2;

/**
 * The smallest share that answers an open request for a while: this caller, this one card and this one operation, without
 * the approval of the person who gives it. Whom else the request asks, the share still asks. It is only a suggestion:
 * the person gives it as any other share, so kitshn checks there what they may share.
 *
 * A button, a preview or an event may do less than the Member that it calls for, and a share would give that Member more.
 * So only a request of the Member itself gets an offer, and only such requests count, and the previews of a repository: a
 * share for that one operation gives it nothing but previews. Some operations need a right with
 * more than their name, such as `secrets.read.<key>`: a share for the name alone gives nothing.
 */
function offerFor(s: Sessions, actor: Session, requests: RequestTransport, snapshot: Snapshot, id: string) {
  const now = s.now();
  const view = requests.list(actor, [id]).find((each) => each.id === id);
  const row = view?.rows.find(({ actions }) => actions.includes("approve"));
  const asked = operationReference(s.sql, id);
  const spec = (asked?.asItself || asked?.review.op === PREVIEW_OP) && asked?.review.spec;
  if (
    !snapshot.extendedWrites ||
    view?.state !== "pending" ||
    !row ||
    !spec ||
    spec.requirements.length !== 1
  )
    return null;
  const [need] = spec.requirements;
  const [stored] = s.sql
    .exec<{ frozen: string }>("SELECT frozen FROM request_parents WHERE id=?", id)
    .toArray();
  const { op, origin, paths, target } = JSON.parse(stored!.frozen) as FrozenAsk;
  if (need!.op !== op || need!.targetKind !== "card" || targetKey(need!) !== target || paths.length !== 1)
    return null;
  const before = s.sql
    .exec<{ count: number }>(
      `SELECT count(DISTINCT p.id) AS count FROM request_parents p JOIN request_answers a ON a.parent=p.id
        JOIN request_operation_refs o ON o.parent=p.id
          AND (json_extract(o.projection,'$.asItself') OR json_extract(o.projection,'$.review.op')=?)
        WHERE p.closed='consumed' AND p.closed_at>? AND p.caller=? AND json_extract(p.frozen,'$.op')=?
          AND json_extract(p.frozen,'$.target')=? AND json_extract(p.frozen,'$.origin.principal')=?
          AND json_extract(a.decision,'$.leaf')=? AND json_extract(a.decision,'$.action')='approve'`,
      PREVIEW_OP,
      now - 7 * DAY,
      origin.caller,
      op,
      target,
      origin.principal,
      snapshot.viewer,
    )
    .one().count;
  const wire = snapshot.wires.find((each) => each.id === paths[0]);
  if (before < ASKED_BEFORE || !wire) return null;
  const requirements = normalizeWireRequirements(wire).filter((each) => rowId(each) !== row.id);
  // Nobody can save a share with an approver whom they do not see.
  if (requirements.some((each) => each.kind === "approval" && isUnseenApprover(each.memberId))) return null;
  return {
    count: before + 1,
    expiresAt: Math.min(now + DAY, wire.endsAt ?? Infinity),
    scope: {
      who: origin.caller,
      targetKind: need!.targetKind,
      targetId: need!.targetId,
      level: need!.level,
      ops: [op],
      requirements,
    },
  };
}

/** What an open request offers in place of one more approval (`AccessForAWhile.tsx`). */
export async function offer(
  s: Sessions,
  actor: Session,
  requests: RequestTransport,
  { installation, viewer, request, ...rest }: Record<string, unknown>,
) {
  allow(requests.sharing && viewer === actor.member && installation === s.auth.installation, {
    reason: "another-account",
  });
  wellFormed(uuid(request) && Object.keys(rest).length === 0);
  const snapshot = (await requests.sharing(actor, "sharing/snapshot", {})) as Snapshot;
  return { revision: snapshot.revision, offer: offerFor(s, actor, requests, snapshot, request) };
}
