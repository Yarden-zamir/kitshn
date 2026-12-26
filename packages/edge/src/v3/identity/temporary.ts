import {
  type MemberId,
  canonicalJson,
  describeOperations,
  isUnseenApprover,
  normalizeWireRequirements,
  opPatternCovers,
  targetKey,
  type PolicyWire,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { graphEntities } from "../kernel/graph.ts";
import { isMapOperation, operationReference } from "../kernel/operation-references.ts";
import type { FrozenAsk } from "../requests/authority.ts";
import { index, rowId } from "../requests/planning.ts";
import type { sharingAdapter } from "../sharing/adapter.ts";
import { uuid } from "../sharing/proposal.ts";
import { digest, type Sessions, type Session, allow, steady, wellFormed } from "./session.ts";
import type { RequestTransport } from "./transport.ts";

type Snapshot = ReturnType<ReturnType<typeof sharingAdapter>["snapshot"]>;
type Share = (path: string, body: unknown) => Promise<unknown>;
const hour = 3600000;
const label = (w: PolicyWire, defaultAgeMs: number) =>
  [w.who, targetKey(w), w.level, describeOperations(w, defaultAgeMs)].join(" · ");

// Only count distinct consumed parents. Bound reads even when the inbox is invalidated often.
// History can suggest an edit, never supply authority or proof for it.
function suggestions(s: Sessions, snapshot: Snapshot, now: number) {
  const history = s.sql
    .exec<{ frozen: string; row_id: string }>(
      `WITH recent AS (SELECT id,frozen,closed FROM request_parents WHERE closed_at>? AND closed_at<=?
 ORDER BY closed_at DESC LIMIT 128)
 SELECT p.frozen,a.row_id FROM recent p JOIN request_receipts c ON c.parent=p.id
 JOIN request_operation_refs o ON o.parent=p.id JOIN request_answers a ON a.parent=p.id
 WHERE p.closed='consumed' AND json_extract(a.decision,'$.leaf')=? AND json_extract(a.decision,'$.action')='approve'`,
      now - 24 * hour,
      now,
      snapshot.viewer,
    )
    .toArray();
  if (history.length < 2) return [];
  const rows = identitySnapshot(s.sql);
  steady(rows.revision === snapshot.revision);
  // The real rows: the page has a placeholder for each approver whom the person does not see.
  const shown = new Map(snapshot.wires.map((wire) => [wire.id, wire]));
  const wires = rows.wires.map(toPolicyWire).filter(({ id }) => shown.has(id));
  const source = index(
    {
      input: { ...graphEntities(rows), wires },
      settings: { defaultAgeMs: snapshot.trust.defaultAgeMs, methods: () => [] },
      providers: () => [],
    },
    s.auth.trustVersion(),
  );
  const groups = new Map<string, { wire: PolicyWire; op: string; count: number; approval: string }>();
  const seen = new Set<string>();
  for (const record of history) {
    const ask = JSON.parse(record.frozen) as FrozenAsk;
    const { op, paths, origin, target } = ask;
    if (
      seen.has(ask.id) ||
      paths.length !== 1 ||
      !isMapOperation(op) ||
      origin.installation !== s.auth.installation
    )
      continue;
    // A Room Wire also reaches descendants. A set may gain new leaves.
    // Require a direct Card path so neither can enlarge the reviewed exception.
    const wire = wires.find((w) => w.id === paths[0]);
    if (
      !wire ||
      wire.targetKind !== "card" ||
      wire.who !== origin.caller ||
      wire.who === snapshot.viewer ||
      wire.level !== "control" ||
      targetKey(wire) !== target ||
      (wire.endsAt !== null && wire.endsAt <= now) ||
      (wire.ops && !wire.ops.some((p) => opPatternCovers(p, op)))
    )
      continue;
    const approval = normalizeWireRequirements(wire).find(
      (r) => r.kind === "approval" && rowId(r) === record.row_id,
    );
    if (!approval || !source.actor(wire.who)) continue;
    const current = source.origin({ memberId: wire.who, plugin: null, preview: false }, s.auth.installation, {
      op,
      argsHash: origin.argsHash,
    });
    if (current.identity !== origin.identity || current.principal !== origin.principal) continue;
    seen.add(ask.id);
    const id = digest(canonicalJson([wire.id, op, record.row_id]));
    const group = groups.get(id) ?? { wire, op, count: 0, approval: record.row_id };
    group.count++;
    groups.set(id, group);
  }
  return [...groups].flatMap(([id, { wire, op, count, approval }]) => {
    if (count < 2) return [];
    // Nobody can save a share with an approver whom they do not see.
    if (
      normalizeWireRequirements(shown.get(wire.id)!).some(
        (r) => r.kind === "approval" && isUnseenApprover(r.memberId),
      )
    )
      return [];
    const scope = {
      who: wire.who,
      targetKind: wire.targetKind,
      targetId: wire.targetId,
      level: wire.level,
      ops: [op],
      requirements: normalizeWireRequirements(wire).filter((r) => rowId(r) !== approval),
    };
    if (
      wires.some(
        (w) =>
          w.who === wire.who &&
          targetKey(w) === targetKey(wire) &&
          w.level === wire.level &&
          (w.endsAt === null || w.endsAt > now) &&
          (!w.ops || w.ops.some((p) => opPatternCovers(p, op))) &&
          canonicalJson(normalizeWireRequirements(w)) === canonicalJson(scope.requirements),
      )
    )
      return [];
    return [
      {
        id,
        count,
        label: label({ ...wire, ops: [op] }, snapshot.trust.defaultAgeMs),
        expiresAt: Math.min(now + hour, wire.endsAt ?? Infinity),
        scope,
      },
    ];
  });
}

/** So often somebody approved the same before, within a day, until the request offers a share. */
const ASKED_BEFORE = 2;
/**
 * The smallest share that answers an open request for a while: this caller, this one card and this one operation, without
 * the approval of the person who gives it. Whom else the request asks, the share still asks. null: it offers none.
 */
function offerFor(s: Sessions, actor: Session, requests: RequestTransport, snapshot: Snapshot, id: string) {
  const now = s.now();
  const view = requests.list(actor, id).find((each) => each.id === id);
  const row = view?.rows.find(({ actions }) => actions.includes("approve"));
  const spec = operationReference(s.sql, id)?.review.spec;
  if (view?.state !== "pending" || !row || spec?.requirements.length !== 1) return null;
  const [need] = spec.requirements;
  const [stored] = s.sql
    .exec<{ frozen: string }>("SELECT frozen FROM request_parents WHERE id=?", id)
    .toArray();
  const { op, origin, paths, target } = JSON.parse(stored!.frozen) as FrozenAsk;
  if (need!.targetKind !== "card" || targetKey(need!) !== target || paths.length !== 1) return null;
  const before = s.sql
    .exec<{ count: number }>(
      `SELECT count(DISTINCT p.id) AS count FROM request_parents p JOIN request_answers a ON a.parent=p.id
        JOIN request_rows r ON r.parent=p.id
        WHERE p.closed='consumed' AND p.closed_at>? AND p.caller=? AND json_extract(p.frozen,'$.op')=?
          AND json_extract(p.frozen,'$.target')=? AND json_extract(p.frozen,'$.origin.principal')=?
          AND json_extract(a.decision,'$.leaf')=? AND json_extract(a.decision,'$.action')='approve'`,
      now - 24 * hour,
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
    id: digest(canonicalJson(["offer", id, row.id])),
    count: before + 1,
    label: label({ ...wire, who: origin.caller as MemberId, ops: [op] }, snapshot.trust.defaultAgeMs),
    expiresAt: Math.min(now + 24 * hour, wire.endsAt ?? Infinity),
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

async function choices(s: Sessions, actor: Session, share: Share) {
  const snapshot = (await share("sharing/snapshot", {})) as Snapshot;
  steady(snapshot.viewer === actor.member);
  const now = s.now();
  const grants = snapshot.wires.flatMap((w) =>
    w.endsAt !== null && w.endsAt > now
      ? [{ id: w.id, label: label(w, snapshot.trust.defaultAgeMs), expiresAt: w.endsAt }]
      : [],
  );
  return { snapshot, grants, suggested: snapshot.extendedWrites ? suggestions(s, snapshot, now) : [] };
}

export async function temporary(
  s: Sessions,
  actor: Session,
  requests: RequestTransport,
  body: Record<string, unknown>,
) {
  const share: Share = (path, input) => requests.sharing!(actor, path, input);
  const { action, requestId, revision, id, endsAt, request } = body;
  allow(requests.sharing && body.viewer === actor.member && body.installation === s.auth.installation, {
    reason: "another-account",
  });
  const fields = ["action", "installation", "viewer"];
  if (action !== "list" && action !== "offer") fields.push("requestId");
  if (action === "review" || action === "commit") fields.push("id", "revision", "endsAt");
  if (action === "commit") fields.push("binding");
  // The open request that offers the share.
  if (action === "offer" || request !== undefined) fields.push("request");
  wellFormed(
    typeof action === "string" &&
      ["list", "offer", "status", "review", "commit"].includes(action) &&
      (request === undefined || uuid(request)) &&
      Object.keys(body).length === fields.length &&
      fields.every((k) => Object.hasOwn(body, k)),
  );
  if (action === "status") {
    wellFormed(uuid(requestId));
    const result = (await share("sharing/status", { requestId })) as { state: string; parent?: string };
    if (result.state !== "pending") return result;
    const parent = requests.list(actor, result.parent).find((r) => r.id === result.parent);
    return {
      ...result,
      ready: parent?.caller === actor.member && parent.state === "ready" && parent.expiresAt > s.now(),
    };
  }
  const { snapshot, grants, suggested: repeated } = await choices(s, actor, share);
  const offered =
    typeof request === "string" && snapshot.extendedWrites
      ? offerFor(s, actor, requests, snapshot, request)
      : null;
  const suggested = request === undefined ? repeated : offered ? [offered] : [];
  if (action === "offer") {
    const { scope: _, ...offer } = offered ?? { scope: null };
    return { revision: snapshot.revision, offer: offered && offer };
  }
  if (action === "list")
    return {
      revision: snapshot.revision,
      writable: snapshot.extendedWrites,
      grants,
      suggestions: suggested.map(({ id, count, label, expiresAt }) => ({ id, count, label, expiresAt })),
    };
  wellFormed(uuid(requestId) && typeof id === "string");
  allow(snapshot.blocked === null, { reason: snapshot.blocked! });
  allow(snapshot.extendedWrites, { reason: "needs-control" });
  allow(revision === snapshot.revision, { reason: "changed" });
  const offer = suggested.find((item) => item.id === id);
  let edit;
  if (endsAt === null) {
    allow(
      grants.some((g) => g.id === id),
      { reason: "share-gone" },
    );
    edit = { id, delete: true };
  } else {
    allow(
      offer &&
        typeof endsAt === "number" &&
        endsAt > s.now() &&
        endsAt <= offer.expiresAt &&
        !snapshot.wires.some((w) => w.id === requestId),
      { reason: "suggestion-gone" },
    );
    edit = { ...offer.scope, id: requestId, endsAt };
  }
  const proposal = { viewer: actor.member, revision, requestId, wires: [edit] };
  const review = (await share("sharing/review", proposal)) as {
    effects: string[];
    proposal: unknown;
    revisionProof: string;
    reviewKey: string;
  };
  steady(
    review.revisionProof &&
      review.reviewKey &&
      canonicalJson(review.proposal) === canonicalJson(proposal) &&
      review.effects.length,
  );
  const binding = digest(canonicalJson(review));
  if (action === "review") return { binding, effects: review.effects };
  allow(action === "commit" && body.binding === binding, { reason: "changed" });
  return share("sharing/commit", review);
}
