import { createHmac } from "node:crypto";
import {
  ASK_BINDING_KEY_BYTES,
  canonicalJson,
  isRecord,
  RECEIPT_TTL,
  type MemberId,
  type Refusal,
} from "@kitshn/core";
import { changeIdentity, identitySnapshot } from "../db/identity-store.ts";
import { identityEnabled } from "../db/store.ts";
import { allow, decoded, type Sessions, Refused, steady, wellFormed } from "../identity/session.ts";
import { ASK_TTL_MS, fingerprint } from "../kernel/asks.ts";
import { projectionReady } from "../kernel/external-projection.ts";
import { pauseModeOf } from "../kernel/op.ts";
import { requestAdapter, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { live } from "../requests/evidence.ts";
import { decisionReasons, index, type Identity } from "../requests/planning.ts";
import { policyMap } from "./map.ts";
import { current, prepare, viewer, type SharingHooks } from "./policy.ts";
import { checkKeys, decodeProposal, uuid, type Proposal } from "./proposal.ts";

export function sweepSharing(sql: SqlStorage, now: number) {
  sql.exec("DELETE FROM sharing_receipts WHERE expires<=?", now);
}
type RecordRow = {
  owner: string;
  binding: string;
  parent: string | null;
  session: string | null;
  proposal: string | null;
  expires: number;
};
type Ticket = {
  proposal: Proposal;
  session: string;
  /** Only looks what the review says now, for a call that has its own login. It writes nothing. */
  compares?: true;
  frozen?: { binding: string; revisionProof: string };
};
type Result = {
  state: "committed" | "stale" | "pending";
  parent?: string;
  resume?: boolean;
  refusal?: Refusal;
};
const stale: Result = { state: "stale" };
const who = (memberId: MemberId): Identity => ({ memberId, plugin: null, preview: false });
function enabled(s: Sessions, h: SharingHooks) {
  // migrateV3 verifies the private receipt table on activation and every wake.
  return h.enabled() === true && identityEnabled(s.sql) && h.askKey.byteLength >= ASK_BINDING_KEY_BYTES;
}
/** Why this kitshn takes no change of sharing now, or null. */
function blocked(s: Sessions, h: SharingHooks, now: number): "switched-off" | "starting" | "paused" | null {
  if (!enabled(s, h) || h.extendedWrites() !== true) return "switched-off";
  if (!projectionReady(s.sql, now)) return "starting";
  return pauseModeOf(s.sql) === "off" ? null : "paused";
}
function owner(s: Sessions, h: SharingHooks, member: string) {
  // Includes the current person mapping, membership generation and Access authority.
  const authority = s.keyAuthority(member);
  allow(authority, { reason: "signed-out" });
  return createHmac("sha256", h.askKey)
    .update(canonicalJson(["sharing", s.auth.installation, s.auth.origin, member, authority]))
    .digest("hex");
}
// A renewed assertion on the same client handle can recover a lost reply.
function receiptPrefix(s: Sessions, subject: string, session: string) {
  return fingerprint(subject, ["receipt", s.live(session).handle_hash]) + ".";
}
function record(s: Sessions, id: string, subject: string) {
  return s.sql
    .exec<RecordRow>("SELECT * FROM sharing_receipts WHERE owner=? AND request_id=?", subject, id)
    .toArray()[0];
}
function stored(row: RecordRow) {
  steady(row.proposal && row.session);
  const { proposal, revisionProof } = JSON.parse(row.proposal);
  steady(typeof revisionProof === "string");
  return {
    proposal: decodeProposal(proposal),
    session: row.session,
    frozen: { binding: row.binding, revisionProof },
  };
}
function pending(s: Sessions, parent: string) {
  const row = s.sql.exec<RecordRow>("SELECT * FROM sharing_receipts WHERE parent=?", parent).toArray()[0];
  if (!row?.proposal || !row.session || row.expires <= s.now()) return null;
  return { ...stored(row), subject: row.owner };
}

function plan(s: Sessions, h: SharingHooks, ticket: Ticket) {
  const { proposal: p, session } = ticket;
  const now = s.now();
  const active = ticket.compares === true || live(s, session, p.viewer);
  const reason = blocked(s, h, now);
  allow(reason === null, { reason: reason! });
  allow(active || ticket.frozen, { reason: "signed-out" });
  const before = current(s, h, identitySnapshot(s.sql));
  const subject = owner(s, h, p.viewer);
  // Only a stored review can advance the optimistic write revision. Recompute its
  // exact scope below, without using map evidence from a dead login.
  const edit = ticket.frozen ? { ...p, revision: before.snapshot.revision } : p;
  const { operation, after } = prepare(s, h, before, edit, now, subject, session);
  // K-1714. The global revision is a separate storage precondition.
  const { revision: _, ...input } = p;
  const { op, text } = operation.spec;
  const old = before.snapshot.wires.find((w) => w.id === p.wires?.[0]?.id) ?? null;
  const argsHash = createHmac("sha256", h.askKey)
    .update(text + "\n" + canonicalJson({ subject, input, old }))
    .digest("hex");
  const call = { op, argsHash };
  const source = index(before.source, s.auth.trustVersion());
  const origin = source.origin(who(p.viewer), s.auth.installation, call);
  const decision = source.plan({ origin, op, id: p.requestId }, operation, now);
  allow(decision, { reason: "changed" });
  allow(decision.decision, {
    reason: decision.refused === "missing" ? "needs-control" : decisionReasons[decision.refused!],
  });
  const { kinds, effects: said } = operation.spec;
  const shown = said.filter((_, at) => kinds[at] !== "detail");
  const effects = [...shown, ...decision.requirements.map((r) => "Required " + r.kind + " · " + r.label)];
  // What stands behind each line: the names that it only counts, or its exact terms.
  const details: Record<string, string> = {};
  let last = -1;
  for (const [at, text] of said.entries()) {
    if (kinds[at] !== "detail") last += 1;
    if (kinds[at] !== "detail" || last < 0) continue;
    // Names stand below their sentence here, so it is not said a second time.
    const sentence = shown[last]!.replace(/\.$/, "") + ": ";
    const behind = text.startsWith(sentence) ? text.slice(sentence.length) : text;
    details[last] = details[last] === undefined ? behind : details[last] + "\n" + behind;
  }
  const reviewKey = decision.ask.scopeDigest;
  const review = {
    proposal: p,
    reviewKey,
    effects,
    ...(Object.keys(details).length === 0 ? {} : { details }),
    // Before reservation only the reviewing login can submit. Then preserve the
    // original review verbatim across an authenticated retry.
    revisionProof: ticket.frozen?.revisionProof ?? fingerprint(subject, [session, p.revision, reviewKey]),
  };
  const binding = fingerprint(subject, review);
  allow(!ticket.frozen || ticket.frozen.binding === binding, { reason: "changed" });
  return { before, after, operation, subject, call, review, binding };
}

/**
 * Whether a review still says what its reader saw, with all that it binds: who is in a group, who can open something and
 * who approves. The ordinary call for a share names the review, and the map can change until it arrives.
 */
export function readsSame(
  s: Sessions,
  h: SharingHooks,
  member: MemberId,
  read: unknown,
  session: string | null,
): boolean {
  if (!isRecord(read)) return false;
  try {
    const { revision } = identitySnapshot(s.sql);
    const proposal = { ...decodeProposal(read["proposal"]), revision };
    const now = plan(s, h, { proposal, session: session ?? "", compares: true });
    return proposal.viewer === member && now.review.reviewKey === read["reviewKey"];
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

function save(
  s: Sessions,
  h: SharingHooks,
  ticket: Ticket,
  expected: string,
  parent: { id: string; scopeDigest: string } | null,
) {
  const { proposal: p } = ticket;
  const { subject, binding, before, after, review } = plan(s, h, ticket);
  if (parent) steady(review.reviewKey === parent.scopeDigest);
  allow(live(s, ticket.session, p.viewer), { reason: "signed-out" });
  allow(expected === binding, { reason: "changed" });
  const receipt = receiptPrefix(s, subject, ticket.session) + binding;
  const { viewer: member, requestId, ...edit } = { ...p, revision: before.snapshot.revision };
  changeIdentity(s.store, edit.trust ? { ...edit, trust: after.snapshot.trust } : edit, {
    extendedWrites: true,
    supported: (w, row) =>
      after.source.input.wires
        .find((v) => v.id === w.id)
        ?.requirements?.some((r) => canonicalJson(r) === canonicalJson(row)) === true,
    authorize: (previous, actual) => {
      const result = current(s, h, actual);
      const sorted = (state: typeof result) =>
        state.source.input.wires.toSorted((a, b) => (a.id < b.id ? -1 : 1));
      return (
        previous.revision === before.snapshot.revision &&
        blocked(s, h, s.now()) === null &&
        canonicalJson(sorted(result)) === canonicalJson(sorted(after)) &&
        result.checkK105(s.now()).ok &&
        h.changed(previous, actual, member) === undefined
      );
    },
  });
  const deadline = s.now() + RECEIPT_TTL;
  if (parent) {
    steady(
      s.sql
        .exec(
          "UPDATE sharing_receipts SET proposal=NULL,session=NULL,binding=?,expires=? WHERE owner=? AND request_id=? AND binding=? AND parent=? AND proposal IS NOT NULL RETURNING request_id",
          receipt,
          deadline,
          subject,
          requestId,
          binding,
          parent.id,
        )
        .one().request_id === requestId,
    );
  } else
    s.sql.exec(
      "INSERT INTO sharing_receipts(owner,request_id,binding,expires) VALUES(?,?,?,?)",
      subject,
      requestId,
      receipt,
      deadline,
    );
}

// Route only parents belonging to sharing here. The installation's multiplexer
// owns other operations, global request maintenance and the delivery outbox.
export function sharingKernel(s: Sessions, h: SharingHooks, start?: Ticket): Kernel {
  return {
    enabled: () => enabled(s, h),
    ...(h.browser ? { browser: h.browser } : {}),
    source: () => current(s, h, identitySnapshot(s.sql)).source,
    stage: (change) => h.stage(change),
    identity: ({ id }) => {
      const t = pending(s, id);
      if (!t) return null;
      try {
        return owner(s, h, t.proposal.viewer) === t.subject ? who(t.proposal.viewer) : null;
      } catch (error) {
        if (error instanceof Refused) return null;
        throw error;
      }
    },
    operation: ({ id, op, origin }) => {
      const ticket = pending(s, id) ?? start;
      if (!ticket) return null;
      try {
        const result = plan(s, h, ticket);
        return result.call.op === op &&
          result.call.argsHash === origin.argsHash &&
          ticket.proposal.viewer === origin.caller
          ? result.operation
          : null;
      } catch (e) {
        if (e instanceof Refused) return null;
        throw e;
      }
    },
    reserve: ({ id, origin }) => {
      steady(start);
      const { subject, binding, call, review } = plan(s, h, start);
      steady(origin.argsHash === call.argsHash);
      s.sql.exec(
        "INSERT INTO sharing_receipts VALUES(?,?,?,?,?,?,?)",
        subject,
        start.proposal.requestId,
        binding,
        id,
        start.session,
        JSON.stringify({ proposal: start.proposal, revisionProof: review.revisionProof }),
        s.now() + ASK_TTL_MS,
      );
      return undefined;
    },
    commit: ({ id, scopeDigest }) => {
      const t = pending(s, id);
      steady(t);
      save(s, h, t, t.frozen.binding, { id, scopeDigest });
      return "confirmed";
    },
  };
}

export function sharingAdapter(s: Sessions, h: SharingHooks, auth: Authenticated) {
  const { identity, login } = auth;
  const member = identity.memberId;
  function authenticate() {
    allow(enabled(s, h), { reason: "switched-off" });
    allow(
      login &&
        identity.plugin === null &&
        identity.preview === false &&
        !identity.siteButton &&
        !identity.cause &&
        !identity.oidcRepoId &&
        live(s, login.sessionRef, member),
      { reason: "signed-out" },
    );
    return login.sessionRef;
  }
  function snapshot() {
    authenticate();
    const now = s.now();
    const state = current(s, h, identitySnapshot(s.sql));
    const map = policyMap(state.snapshot, member, now, state.source.input);
    const manageTrust = viewer(state, member, now);
    const { revision: _, ...trust } = state.snapshot.trust;
    return {
      viewer: member,
      revision: state.snapshot.revision,
      trust: map.admin && manageTrust ? trust : { ...trust, providers: [] },
      wires: map.sources,
      methods: state.source.settings.methods(member),
      extendedWrites: (manageTrust || map.canEdit) && blocked(s, h, now) === null,
      /** Why nobody can change sharing now, or null. */
      blocked: blocked(s, h, now),
      manageTrust,
      signedChecks: h.signedChecks !== false,
    };
  }
  async function review(input: unknown) {
    const session = authenticate();
    const proposal = decoded(() => decodeProposal(structuredClone(input)));
    allow(proposal.viewer === member, { reason: "another-account" });
    await checkKeys(proposal);
    authenticate();
    const prior = record(s, proposal.requestId, owner(s, h, member));
    const ticket: Ticket = { proposal, session };
    if (prior?.proposal && prior.expires > s.now() && resumable(prior, session))
      ticket.frozen = stored(prior).frozen;
    return plan(s, h, ticket).review;
  }
  function resumable(row: RecordRow, session: string) {
    return row.session && (row.session === session || !live(s, row.session, member));
  }
  function status(id: unknown): Result {
    const session = authenticate();
    wellFormed(uuid(id));
    return receipt(record(s, id, owner(s, h, member)), session);
  }
  function receipt(row: RecordRow | undefined, session: string, binding?: string): Result {
    if (!row || row.expires <= s.now()) return stale;
    if (!row.proposal) {
      const prefix = receiptPrefix(s, row.owner, session);
      const matches =
        binding === undefined ? row.binding.startsWith(prefix) : row.binding === prefix + binding;
      return matches ? { state: "committed" } : stale;
    }
    const parent = row.parent;
    if (!parent || (binding !== undefined && row.binding !== binding) || !resumable(row, session))
      return stale;
    const active = s.sql
      .exec("SELECT 1 FROM request_parents WHERE id=? AND closed IS NULL AND expires_at>?", parent, s.now())
      .toArray().length;
    return active ? { state: "pending", parent, ...(row.session !== session && { resume: true }) } : stale;
  }
  function commit(input: unknown): Result {
    const session = authenticate();
    wellFormed(input && typeof input === "object" && "proposal" in input);
    const proposal = decoded(() => decodeProposal(input.proposal));
    allow(proposal.viewer === member, { reason: "another-account" });
    const ticket: Ticket = { proposal, session };
    return s.store.transactionSync(() => {
      const subject = owner(s, h, member);
      const binding = fingerprint(subject, input);
      const prior = record(s, proposal.requestId, subject);
      if (prior) {
        const existing = receipt(prior, session, binding);
        if (existing.state !== "pending") return existing;
        ticket.frozen = stored(prior).frozen;
      }
      let fresh;
      try {
        fresh = plan(s, h, ticket);
      } catch (e) {
        if (e instanceof Refused) return { ...stale, refusal: e.refusal };
        throw e;
      }
      if (fresh.binding !== binding) return { ...stale, refusal: { reason: "changed" } };
      if (prior && prior.session !== session) {
        // The lifecycle independently retires the ended attempt, rotates its nonces
        // and binds the new login in this same transaction.
        steady(
          s.sql.exec(
            "UPDATE sharing_receipts SET session=? WHERE owner=? AND request_id=? AND session=? AND binding=?",
            session,
            subject,
            proposal.requestId,
            prior.session,
            binding,
          ).rowsWritten === 1,
        );
      }
      const adapter = requestAdapter(s, sharingKernel(s, h, ticket), { identity: who(member), login });
      const response = adapter.start(fresh.call, prior?.parent ?? undefined);
      if (response.state === "often") return { ...stale, refusal: response.refusal };
      if (response.state === "direct") {
        steady(!prior);
        save(s, h, ticket, fresh.binding, null);
        return { state: "committed" };
      }
      if (response.state === "ready") adapter.take(response.id);
      if (response.state === "ready" || response.state === "consumed") return { state: "committed" };
      if (response.state === "pending") return { state: "pending", parent: response.id };
      return stale;
    });
  }
  return { snapshot, review, commit, status };
}

/** Called after identity transport authenticates the exact origin and login. */
export async function sharingRoute(
  s: Sessions,
  h: SharingHooks,
  auth: Authenticated,
  path: string,
  body: unknown,
) {
  const api = sharingAdapter(s, h, auth);
  switch (path) {
    case "sharing/snapshot":
      wellFormed(canonicalJson(body) === "{}");
      return api.snapshot();
    case "sharing/review":
      return api.review(body);
    case "sharing/commit":
      return api.commit(body);
    case "sharing/status":
      wellFormed(body && typeof body === "object" && "requestId" in body && Object.keys(body).length === 1);
      return api.status(body.requestId);
    default:
      throw new Refused({ reason: "malformed" });
  }
}
