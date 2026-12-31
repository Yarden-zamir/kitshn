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
import { decisionReasons, index } from "../requests/planning.ts";
import { policyMap } from "./map.ts";
import { current, prepare, viewer, type SharingHooks } from "./policy.ts";
import { sameTrust, trustAfter } from "./trust.ts";
import { checkKeys, decodeProposal, type Proposal } from "./proposal.ts";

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
  const decision = source.plan({ origin, op, id: proposal.requestId }, operation, now);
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
