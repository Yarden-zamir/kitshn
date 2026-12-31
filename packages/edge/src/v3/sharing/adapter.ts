// The review of the map: what a share or the settings for verification change, before the person sends the ordinary call.
// It writes nothing. The call names the review, and `readsSame` compares it once more.
import { createHmac } from "node:crypto";
import {
  ASK_BINDING_KEY_BYTES,
  canonicalJson,
  isRecord,
  normalizeWireRequirements,
  targetKey,
  type MemberId,
  type OpInput,
  type PolicyWire,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { identityEnabled } from "../db/store.ts";
import { allow, decoded, type Sessions, Refused, wellFormed } from "../identity/session.ts";
import { projectionReady } from "../kernel/external-projection.ts";
import { pauseModeOf } from "../kernel/op.ts";
import type { Authenticated } from "../requests/adapter.ts";
import { live } from "../requests/evidence.ts";
import { decisionReasons, index, type Instead } from "../requests/planning.ts";
import { loadGraph } from "../kernel/graph.ts";
import { holdsKitshn } from "../kernel/gives.ts";
import { oneDecides } from "../kernel/operation-requests.ts";
import { policyMap } from "./map.ts";
import { current, mayChangeTrust, prepare, viewer, type SharingHooks } from "./policy.ts";
import { easesTrust, sameTrust, trustAfter } from "./trust.ts";
import { checkKeys, decodeProposal, type Proposal } from "./proposal.ts";

const names = new Intl.ListFormat("en", { type: "conjunction" });
function enabled(s: Sessions, h: SharingHooks) {
  return h.enabled() === true && identityEnabled(s.sql) && h.askKey.byteLength >= ASK_BINDING_KEY_BYTES;
}
/** Why this kitshn takes no change of sharing now, or null. */
function blocked(s: Sessions, h: SharingHooks, now: number): "switched-off" | "starting" | "paused" | null {
  if (!enabled(s, h) || h.extendedWrites() !== true) return "switched-off";
  if (!projectionReady(s.sql, now)) return "starting";
  return pauseModeOf(s.sql) === "off" ? null : "paused";
}

export type Reviewed = { readonly op: string; readonly input: unknown };
/** Whether the call does what the review says, and not something else. */
function sameChange({ proposal, before, after }: ReturnType<typeof plan>, { op, input }: Reviewed) {
  if (proposal.trust)
    return (
      op === "verification.set" &&
      sameTrust(after.trust, trustAfter(before.trust, input as OpInput<"verification.set">))
    );
  const [wire] = proposal.wires ?? [];
  if (!wire) return false;
  if ("delete" in wire) return op === "wire.delete" && (input as OpInput<"wire.delete">).wireId === wire.id;
  if (op !== "wire.set") return false;
  const { wireId, ...sent } = input as OpInput<"wire.set">;
  // A new share gets its ID from the call, so the review has one of its own.
  const there = before.wires.some(({ id }) => id === wire.id) ? wire.id : null;
  const terms = (each: PolicyWire) =>
    canonicalJson([
      each.who,
      targetKey(each),
      each.level,
      each.endsAt,
      each.ops && [...each.ops].sort(),
      normalizeWireRequirements(each),
    ]);
  return wireId === there && terms(toPolicyWire(wire)) === terms({ ...sent, id: wire.id } as PolicyWire);
}

/** What `proposal` changes, for the person who reads it. `session`: their login, whose passkey can show them more. */
function plan(s: Sessions, h: SharingHooks, proposal: Proposal, session: string | null) {
  const now = s.now();
  const reason = blocked(s, h, now);
  allow(reason === null, { reason: reason! });
  const before = current(s, h, identitySnapshot(s.sql));
  // Includes the current person mapping, membership generation and Access authority.
  const authority = s.keyAuthority(proposal.viewer);
  allow(authority, { reason: "signed-out" });
  const digest = (...parts: unknown[]) =>
    createHmac("sha256", h.askKey).update(canonicalJson(parts)).digest("hex");
  const { installation, origin: address } = s.auth;
  const subject = digest("sharing", installation, address, proposal.viewer, authority);
  const { operation, after } = prepare(s, h, before, proposal, now, subject, session);
  // K-1714. The global revision is a separate precondition.
  const { revision: _, ...input } = proposal;
  const { op, text } = operation.spec;
  const old = before.snapshot.wires.find((wire) => wire.id === proposal.wires?.[0]?.id) ?? null;
  const source = index(before.source, s.auth.trustVersion());
  const who = { memberId: proposal.viewer, plugin: null, preview: false };
  const origin = source.origin(who, installation, { op, argsHash: digest(text, subject, input, old) });
  const look = (as: typeof operation) => source.plan({ origin, op, id: proposal.requestId }, as, now);
  const whoGives = () => {
    const { requirements } = operation.spec;
    const readers = (gives?: typeof operation.requestedWire, instead?: Instead) =>
      source.readers(proposal.viewer, requirements, now, undefined, gives, instead);
    const named = look({ ...operation, approversGive: true });
    const all = readers();
    if (named?.decision || !all || !oneDecides(all, loadGraph(s.sql), proposal.viewer, requirements, now))
      return named;
    const owner = source
      .owners(now)
      .find((id) => readers(operation.requestedWire, { who: id })?.length === 1);
    return owner ? look({ ...operation, approversGive: true, instead: { who: owner } }) : named;
  };
  let decision = look(operation);
  // As in `wire.set`: a new share can give more than its sender holds, or more easily. Then whoever approves it gives it,
  // and an owner in the place of one person who holds too little for that.
  const ofShare =
    !old && operation.requestedWire && decision?.refused && decision.refused !== "missing"
      ? whoGives()
      : null;
  // As in `verification.set`: who makes conditions easier holds all of kitshn, or an owner decides.
  const ofTrust = () => {
    const how = proposal.trust && decision?.decision;
    if (!how || !easesTrust(before.snapshot.trust, after.snapshot.trust)) return null;
    const approvers = how.rows.flatMap((row) =>
      row.kind === "approval" ? [...(how.eligible.get(row.memberId) ?? [])] : [],
    );
    const behind = [proposal.viewer, ...approvers].map((memberId) => ({
      memberId,
      passkey: true,
      said: true,
    }));
    if (holdsKitshn(loadGraph(s.sql), behind, now)) return null;
    const asked = source.owners(now).map((who) => look({ ...operation, instead: { who, only: true } }));
    return asked.find((each) => each?.decision) ?? null;
  };
  const asks = ofShare ?? ofTrust();
  const deciders = asks ? (asks.requirements ?? []).filter(({ kind }) => kind === "approval") : [];
  if (asks && deciders.length > 0) decision = asks;
  allow(decision, { reason: "changed" });
  allow(decision.decision, {
    reason: decision.refused === "missing" ? "needs-control" : decisionReasons[decision.refused!],
  });
  const { kinds, effects: said } = operation.spec;
  const shown = said.filter((_, at) => kinds[at] !== "detail");
  const lead =
    deciders.length > 0
      ? [
          `You do not hold all of this yourself, or you hold it only under more conditions. So you propose it, and ${names.format(deciders.map(({ label }) => label))} ${deciders.length > 1 ? "decide" : "decides"}.`,
        ]
      : [];
  const required = decision.requirements.map((r) => "Required " + r.kind + " · " + r.label);
  const effects = [...lead, ...shown, ...required];
  // What stands behind each line: the names that it only counts, or its exact terms.
  const details: Record<string, string> = {};
  let last = -1;
  for (const [at, text] of said.entries()) {
    if (kinds[at] !== "detail") last += 1;
    if (kinds[at] !== "detail" || last < 0) continue;
    // Names stand below their sentence here, so it is not said a second time.
    const sentence = shown[last]!.replace(/\.$/, "") + ": ";
    const behind = text.startsWith(sentence) ? text.slice(sentence.length) : text;
    const line = lead.length + last;
    details[line] = details[line] === undefined ? behind : details[line] + "\n" + behind;
  }
  return {
    proposal,
    reviewKey: decision.ask.scopeDigest,
    effects,
    ...(Object.keys(details).length === 0 ? {} : { details }),
    before: before.snapshot,
    after: after.snapshot,
  };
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
  call: Reviewed,
): boolean {
  if (!isRecord(read)) return false;
  try {
    const { revision } = identitySnapshot(s.sql);
    const now = plan(s, h, { ...decodeProposal(read["proposal"]), revision }, session);
    return now.proposal.viewer === member && now.reviewKey === read["reviewKey"] && sameChange(now, call);
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

/** Called after identity transport authenticates the exact origin and login. */
export async function sharingRoute(
  s: Sessions,
  h: SharingHooks,
  { identity, login }: Authenticated,
  path: string,
  body: unknown,
) {
  const member = identity.memberId;
  const authenticate = () => {
    allow(enabled(s, h), { reason: "switched-off" });
    allow(login && live(s, login.sessionRef, member), { reason: "signed-out" });
  };
  authenticate();
  if (path === "sharing/snapshot") {
    wellFormed(canonicalJson(body) === "{}");
    return snapshot(s, h, member);
  }
  wellFormed(path === "sharing/review");
  const proposal = decoded(() => decodeProposal(structuredClone(body)));
  allow(proposal.viewer === member, { reason: "another-account" });
  await checkKeys(proposal.trust?.providers);
  authenticate();
  const { reviewKey, effects, details } = plan(s, h, proposal, login!.sessionRef);
  // Only a page or a command line from before 3.1 looks at `revisionProof`. It needs one to get to its clear refusal.
  return { proposal, reviewKey, effects, ...(details && { details }), revisionProof: "none" };
}
export function snapshot(s: Sessions, h: SharingHooks, member: MemberId) {
  const now = s.now();
  const state = current(s, h, identitySnapshot(s.sql));
  const map = policyMap(state.snapshot, member, now, state.source.input);
  const manageTrust = viewer(state, member, now);
  const changesTrust = mayChangeTrust(state, member, now);
  const { revision: _, ...trust } = state.snapshot.trust;
  return {
    viewer: member,
    revision: state.snapshot.revision,
    trust: map.admin && manageTrust ? trust : { ...trust, providers: [] },
    wires: map.sources,
    methods: state.source.settings.methods(member),
    extendedWrites: (changesTrust || map.canEdit) && blocked(s, h, now) === null,
    /** Why nobody can change sharing now, or null. */
    blocked: blocked(s, h, now),
    /** An owner. */
    manageTrust,
    /** May change the settings for verification, or ask for it. */
    changesTrust,
    signedChecks: h.signedChecks !== false,
  };
}
