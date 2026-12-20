import { createHmac } from "node:crypto";
import { ASK_BINDING_KEY_BYTES, canonicalJson, RECEIPT_TTL, type MemberId } from "@kitshn/core";
import { changeIdentity, identitySnapshot } from "../db/identity-store.ts";
import { identityEnabled } from "../db/store.ts";
import { IdentityUnavailable, requireValid, type Sessions } from "../identity/session.ts";
import { ASK_TTL_MS, fingerprint } from "../kernel/asks.ts";
import { projectionReady } from "../kernel/external-projection.ts";
import { pauseModeOf } from "../kernel/op.ts";
import { requestAdapter, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { live } from "../requests/evidence.ts";
import { index, type Identity } from "../requests/planning.ts";
import { policyMap } from "./map.ts";
import { current, prepare, viewer, type SharingHooks } from "./policy.ts";
import { checkKeys, decodeProposal, uuid, type Proposal } from "./proposal.ts";

export function sweepSharing(sql: SqlStorage, now: number) {
  sql.exec("DELETE FROM sharing_receipts WHERE expires<=?", now);
}
type RecordRow = {
  owner: string;
  request_id: string;
  binding: string;
  parent: string | null;
  session: string | null;
  proposal: string | null;
  expires: number;
};
type Ticket = {
  proposal: Proposal;
  session: string;
  frozen?: { binding: string; revisionProof: string };
};
type Result = { state: "committed" | "stale" | "pending"; parent?: string; code?: string; resume?: boolean };
const stale: Result = { state: "stale" };
const who = (memberId: MemberId): Identity => ({ memberId, plugin: null, preview: false });
function enabled(s: Sessions, h: SharingHooks) {
  return (
    h.enabled() === true &&
    identityEnabled(s.sql) &&
    h.askKey.byteLength >= ASK_BINDING_KEY_BYTES &&
    !!s.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sharing_receipts'").toArray()
      .length
  );
}
function writable(s: Sessions, h: SharingHooks, now: number) {
  return (
    enabled(s, h) &&
    h.extendedWrites() === true &&
    projectionReady(s.sql, now) &&
    pauseModeOf(s.sql) === "off" &&
    typeof h.changed === "function" &&
    typeof h.stage === "function" &&
    typeof h.allowed === "function" &&
    typeof h.providers === "function"
  );
}
function owner(s: Sessions, h: SharingHooks, member: string) {
  // Includes the current person mapping, membership generation and Access authority.
  const authority = s.keyAuthority(member);
  requireValid(authority);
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
  requireValid(row.proposal && row.session);
  const { proposal, revisionProof } = JSON.parse(row.proposal);
  requireValid(typeof revisionProof === "string");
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
  const active = live(s, session, p.viewer);
  requireValid(writable(s, h, now) && (active || ticket.frozen));
  const before = current(s, h, identitySnapshot(s.sql));
  const subject = owner(s, h, p.viewer);
  // Only a stored review can advance the optimistic write revision. Recompute its
  // exact scope below, without using map evidence from a dead login.
  const edit = ticket.frozen ? { ...p, revision: before.snapshot.revision } : p;
  const { operation, after } = prepare(
    s,
    active ? h : { ...h, mapVerified: () => () => false },
    before,
    edit,
    session,
    now,
    subject,
  );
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
  requireValid(decision?.decision);
  const effects = [
    ...decision.ask.effects,
    ...decision.requirements.map((r) => "Required " + r.kind + " · " + r.label),
  ];
  const reviewKey = decision.ask.scopeDigest;
  const review = {
    proposal: p,
    reviewKey,
    effects,
    // Before reservation only the reviewing login can submit. Then preserve the
    // original review verbatim across an authenticated retry.
    revisionProof: ticket.frozen?.revisionProof ?? fingerprint(subject, [session, p.revision, reviewKey]),
  };
  const binding = fingerprint(subject, review);
  requireValid(!ticket.frozen || ticket.frozen.binding === binding);
  return { before, after, operation, subject, call, review, binding };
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
  if (parent) requireValid(review.reviewKey === parent.scopeDigest);
  requireValid(expected === binding && live(s, ticket.session, p.viewer));
  const receipt = receiptPrefix(s, subject, ticket.session) + binding;
  const { viewer: member, requestId, ...edit } = { ...p, revision: before.snapshot.revision };
  changeIdentity(s.store, edit, {
    extendedWrites: true,
    supported: (w, row) =>
      after.source.input.wires
        .find((v) => v.id === w.id)
        ?.requirements?.some((r) => canonicalJson(r) === canonicalJson(row)) === true,
    authorize: (previous, actual) => {
      const result = current(s, h, actual);
      const sort = (state: typeof result) =>
        [...state.source.input.wires].sort((a, b) => (a.id < b.id ? -1 : 1));
      return (
        previous.revision === before.snapshot.revision &&
        writable(s, h, s.now()) &&
        canonicalJson(sort(result)) === canonicalJson(sort(after)) &&
        result.policy.checkK105(s.now()).ok &&
        h.changed(previous, actual, member) === undefined
      );
    },
  });
  const deadline = s.now() + RECEIPT_TTL;
  if (parent) {
    requireValid(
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
        if (error instanceof IdentityUnavailable) return null;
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
        if (e instanceof IdentityUnavailable) return null;
        throw e;
      }
    },
    reserve: ({ id, origin }) => {
      requireValid(start);
      const { subject, binding, call, review } = plan(s, h, start);
      requireValid(origin.argsHash === call.argsHash);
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
      requireValid(t);
      save(s, h, t, t.frozen.binding, { id, scopeDigest });
      return "confirmed";
    },
  };
}

export function sharingAdapter(s: Sessions, h: SharingHooks, auth: Authenticated) {
  const { identity, login } = auth;
  const member = identity.memberId;
  function authenticate() {
    requireValid(
      enabled(s, h) &&
        login &&
        identity.plugin === null &&
        identity.preview === false &&
        !identity.siteButton &&
        !identity.cause &&
        !identity.oidcRepoId &&
        live(s, login.sessionRef, member),
    );
    return login.sessionRef;
  }
  function snapshot() {
    const session = authenticate(),
      now = s.now();
    const state = current(s, h, identitySnapshot(s.sql));
    const map = policyMap(state.snapshot, member, now);
    const manageTrust = map.admin && viewer(state, h, member, session, now);
    const { revision: _, ...trust } = state.snapshot.trust;
    return {
      viewer: member,
      revision: state.snapshot.revision,
      trust: map.admin ? trust : { ...trust, providers: [] },
      wires: map.sources,
      methods: state.source.settings.methods(member),
      extendedWrites: map.admin && writable(s, h, now),
      manageTrust,
    };
  }
  async function review(input: unknown) {
    const session = authenticate();
    const proposal = decodeProposal(structuredClone(input));
    requireValid(proposal.viewer === member);
    await checkKeys(proposal);
    authenticate();
    const prior = record(s, proposal.requestId, owner(s, h, member));
    if (
      prior?.proposal &&
      prior.expires > s.now() &&
      (prior.session === session || !live(s, prior.session!, member))
    ) {
      const { frozen } = stored(prior);
      return plan(s, h, { proposal, session, frozen }).review;
    }
    return plan(s, h, { proposal, session }).review;
  }
  function status(id: unknown): Result {
    const session = authenticate();
    requireValid(uuid(id));
    const subject = owner(s, h, member);
    const row = record(s, id, subject);
    if (!row || row.expires <= s.now()) return stale;
    if (!row.proposal)
      return row.binding.startsWith(receiptPrefix(s, subject, session)) ? { state: "committed" } : stale;
    if (row.session !== session) {
      if (!row.session || live(s, row.session, member)) return stale;
      const prior = pendingStatus(row);
      return prior.state === "pending" ? { ...prior, resume: true } : prior;
    }
    return pendingStatus(row);
  }
  function pendingStatus(row: RecordRow): Result {
    const parent = row.parent!;
    const active = s.sql
      .exec("SELECT 1 FROM request_parents WHERE id=? AND closed IS NULL AND expires_at>?", parent, s.now())
      .toArray().length;
    return active ? { state: "pending", parent } : stale;
  }
  function commit(input: unknown): Result {
    const session = authenticate();
    requireValid(input && typeof input === "object" && "proposal" in input);
    const proposal = decodeProposal(input.proposal);
    requireValid(proposal.viewer === member);
    const ticket: Ticket = { proposal, session };
    return s.store.transactionSync(() => {
      const subject = owner(s, h, member);
      const binding = fingerprint(subject, input);
      const prior = record(s, proposal.requestId, subject);
      if (prior) {
        if (prior.expires <= s.now()) return stale;
        if (!prior.proposal)
          return prior.binding === receiptPrefix(s, subject, session) + binding
            ? { state: "committed" }
            : stale;
        if (prior.binding !== binding || pendingStatus(prior).state !== "pending") return stale;
        if (prior.session !== session && live(s, prior.session!, member)) return stale;
        ticket.frozen = stored(prior).frozen;
      }
      let fresh;
      try {
        fresh = plan(s, h, ticket);
      } catch (e) {
        if (e instanceof IdentityUnavailable) return stale;
        throw e;
      }
      if (fresh.binding !== binding) return stale;
      if (prior && prior.session !== session) {
        // The lifecycle independently retires the ended attempt, rotates its nonces
        // and binds the new login in this same transaction.
        requireValid(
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
      if (response.state === "direct") {
        requireValid(!prior);
        save(s, h, ticket, fresh.binding, null);
        return { state: "committed" };
      }
      if (response.state === "consumed") return { state: "committed" };
      if (response.state === "pending" || response.state === "ready")
        return { state: "pending", parent: response.id, ...(response.code ? { code: response.code } : {}) };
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
      requireValid(canonicalJson(body) === "{}");
      return api.snapshot();
    case "sharing/review":
      return api.review(body);
    case "sharing/commit":
      return api.commit(body);
    case "sharing/status":
      requireValid(body && typeof body === "object" && "requestId" in body && Object.keys(body).length === 1);
      return api.status(body.requestId);
    default:
      throw new IdentityUnavailable();
  }
}
