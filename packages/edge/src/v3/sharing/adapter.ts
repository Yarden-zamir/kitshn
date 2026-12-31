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
import type { Whom } from "../kernel/operation-requests.ts";
import { policyMap } from "./map.ts";
import { current, mayChangeTrust, prepare, viewer, type SharingHooks } from "./policy.ts";
import { sameTrust, trustAfter } from "./trust.ts";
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

/** The ordinary call for what somebody reviews. */
function callFor({ proposal, before, after }: ReturnType<typeof plan>): Reviewed {
  if (proposal.trust) {
    const now = after.trust.providers;
    const had = new Set(before.trust.providers.map((each) => canonicalJson(each)));
    const input = {
      defaultAgeMs: after.trust.defaultAgeMs,
      trust: now.filter((each) => !had.has(canonicalJson(each))),
      remove: before.trust.providers.flatMap(({ id }) => (now.some((each) => each.id === id) ? [] : [id])),
    };
    return { op: "verification.set", input };
  }
  const wire = proposal.wires![0]!;
  if ("delete" in wire) return { op: "wire.delete", input: { wireId: wire.id } };
  const { id, ...terms } = toPolicyWire(wire);
  return {
    op: "wire.set",
    input: { ...terms, wireId: before.wires.some((each) => each.id === id) ? id : null },
  };
}

/** Whom the call asks, as `dispatch` runs it up to its decision. */
export type Looks = (op: string, input: unknown) => Promise<Whom>;
/** The key of a review has two parts: what the change does, and whom the call asks for it. */
const HALF = 32;
const digestOf = ({ askKey }: SharingHooks, ...parts: unknown[]) =>
  createHmac("sha256", askKey).update(canonicalJson(parts)).digest("hex").slice(0, HALF);
const askedKey = (h: SharingHooks, member: MemberId, { rows, who }: Whom) =>
  digestOf(h, "asked", member, rows, who);

/** What `proposal` changes, for the person who reads it. `session`: their login, whose passkey can show them more. */
function plan(s: Sessions, h: SharingHooks, proposal: Proposal, session: string | null) {
  const now = s.now();
  const reason = blocked(s, h, now);
  allow(reason === null, { reason: reason! });
  const before = current(s, h, identitySnapshot(s.sql));
  // Includes the current person mapping, membership generation and Access authority.
  const authority = s.keyAuthority(proposal.viewer);
  allow(authority, { reason: "signed-out" });
  const { effects: said, kinds, bound, after } = prepare(s, h, before, proposal, now, session);
  const shown = said.filter((_, at) => kinds[at] !== "detail");
  // What stands behind each line: the names that it only counts, or its exact terms.
  const details: string[] = [];
  let last = -1;
  for (const [at, text] of said.entries()) {
    if (kinds[at] !== "detail") last += 1;
    if (kinds[at] !== "detail" || last < 0) continue;
    // Names stand below their sentence here, so it is not said a second time.
    const sentence = shown[last]!.replace(/\.$/, "") + ": ";
    const behind = text.startsWith(sentence) ? text.slice(sentence.length) : text;
    details[last] = details[last] === undefined ? behind : details[last] + "\n" + behind;
  }
  // The revision of the map is a separate precondition.
  const { revision: _, ...input } = proposal;
  const { installation, origin } = s.auth;
  const old = before.snapshot.wires.find((wire) => wire.id === proposal.wires?.[0]?.id) ?? null;
  return {
    proposal,
    does: digestOf(h, "sharing", installation, origin, authority, input, old, bound),
    shown,
    details,
    before: before.snapshot,
    after: after.snapshot,
  };
}

const keyOf = (read: Record<string, unknown>) => String(read["reviewKey"]);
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
    return now.proposal.viewer === member && keyOf(read).startsWith(now.does) && sameChange(now, call);
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

/** Whether the call asks whom its review named. */
export const asksSame = (h: SharingHooks, member: MemberId, read: unknown, asked: Whom): boolean =>
  isRecord(read) && keyOf(read).slice(HALF) === askedKey(h, member, asked);

/** Called after identity transport authenticates the exact origin and login. */
export async function sharingRoute(
  s: Sessions,
  h: SharingHooks,
  { identity, login }: Authenticated,
  path: string,
  body: unknown,
  looks?: Looks,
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
  wellFormed(looks);
  const planned = plan(s, h, proposal, login!.sessionRef);
  const { op, input } = callFor(planned);
  const asked = await looks(op, input);
  const givers = asked.rows.flatMap(({ kind, label }) => (kind === "approval" ? [label] : []));
  const lead =
    asked.proposes && givers.length > 0
      ? [
          `You do not hold all of this yourself, or you hold it only under more conditions. So you propose it, and ${names.format(givers)} ${givers.length > 1 ? "decide" : "decides"}.`,
        ]
      : [];
  const required = asked.rows.map(({ kind, label }) => `Required ${kind} · ${label}`);
  const details = planned.details.flatMap((text, at) => (text ? [[lead.length + at, text]] : []));
  return {
    proposal,
    reviewKey: planned.does + askedKey(h, member, asked),
    effects: [...lead, ...planned.shown, ...required],
    ...(details.length > 0 && { details: Object.fromEntries(details) as Record<string, string> }),
    // Only a page or a command line from before 3.1 looks at it. It needs one to get to its clear refusal.
    revisionProof: "none",
  };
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
