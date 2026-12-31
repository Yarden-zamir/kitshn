// The review of the map: what a share or the settings for verification change, before the person sends the ordinary call.
// It writes nothing. The call names the review, and `readsSame` compares it once more.
import { createHmac } from "node:crypto";
import {
  ASK_BINDING_KEY_BYTES,
  canonicalJson,
  decodeOpInput,
  isRecord,
  normalizeWireRequirements,
  type MemberId,
  type OpInput,
} from "@kitshn/core";
import { identitySnapshot } from "../db/identity-store.ts";
import type { StoredPolicyWire } from "../db/store.ts";
import { allow, decoded, type Sessions, Refused, wellFormed } from "../identity/session.ts";
import { pauseModeOf } from "../kernel/op.ts";
import type { Authenticated } from "../requests/adapter.ts";
import { live } from "../requests/evidence.ts";
import type { Whom } from "../kernel/operation-requests.ts";
import { policyMap } from "./map.ts";
import { current, mayChangeTrust, prepare, viewer, type SharingHooks } from "./policy.ts";
import { trustAfter } from "./trust.ts";
import { checkKeys, type Pin, type Proposal } from "./proposal.ts";

const names = new Intl.ListFormat("en", { type: "conjunction" });
function enabled(h: SharingHooks) {
  return h.enabled() === true && h.askKey.byteLength >= ASK_BINDING_KEY_BYTES;
}
/** Why this kitshn takes no change of sharing now, or null. During a Pause it still takes a share away. */
function blocked(s: Sessions, h: SharingHooks): "switched-off" | "paused" | null {
  if (!enabled(h) || h.extendedWrites() !== true) return "switched-off";
  return pauseModeOf(s.sql) === "off" ? null : "paused";
}

export type Reviewed = { readonly op: string; readonly input: unknown };
/** The calls that somebody can review before they send them. */
const REVIEWED = ["wire.set", "wire.delete", "verification.set"] as const;
type Op = (typeof REVIEWED)[number];
export type ReviewedCall = { [K in Op]: { readonly op: K; readonly input: OpInput<K> } }[Op];
const decodeCall = ({ op, input }: Reviewed): ReviewedCall => {
  const name = REVIEWED.find((each) => each === op);
  wellFormed(name);
  return { op: name, input: decodeOpInput(name, input) } as ReviewedCall;
};

/** Stands for a new share, which gets its ID from the call. */
const NEW = "00000000-0000-4000-8000-000000000000";
/** What this call changes on the map as it is. */
function changeOf({ snapshot }: ReturnType<typeof current>, call: ReviewedCall): Omit<Proposal, "viewer"> {
  if (call.op === "wire.delete") return { wires: [{ id: call.input.wireId, delete: true }] };
  if (call.op === "verification.set") {
    const { trust = [], remove = [] } = call.input;
    const issuers = { added: trust as unknown as readonly Pin[], gone: remove };
    return { trust: trustAfter(snapshot.trust, call.input), issuers };
  }
  const { wireId, asks: _, needsPasskey: __, ...scope } = call.input;
  allow(wireId === null || snapshot.wires.some(({ id }) => id === wireId), { reason: "share-gone" });
  const requirements = normalizeWireRequirements(call.input);
  return { wires: [{ ...scope, id: wireId ?? NEW, requirements } as StoredPolicyWire] };
}

/** `whomAsked` for the person who reads the review. */
export type Looks = (call: ReviewedCall) => Promise<Whom>;

/** What `call` changes, for the person who reads it. `session`: their login, whose passkey can show them more. */
function plan(s: Sessions, h: SharingHooks, viewer: MemberId, call: ReviewedCall, session: string | null) {
  const now = s.now();
  const reason = blocked(s, h);
  allow(reason === null || (reason === "paused" && call.op === "wire.delete"), { reason: reason! });
  const before = current(s, h, identitySnapshot(s.sql));
  const proposal = { viewer, ...changeOf(before, call) };
  // Includes the current person mapping, membership generation and Access authority.
  const authority = s.keyAuthority(viewer);
  allow(authority, { reason: "signed-out" });
  const { effects: said, kinds, bound } = prepare(s, h, before, proposal, now, session);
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
  const { installation, origin } = s.auth;
  const old = before.snapshot.wires.find((wire) => wire.id === proposal.wires?.[0]?.id) ?? null;
  return {
    reviewKey: createHmac("sha256", h.askKey)
      .update(canonicalJson(["sharing", installation, origin, authority, call, old, bound]))
      .digest("hex"),
    shown,
    details,
  };
}

/**
 * Whether a review still says what its reader saw, with all that it binds: who is in a group that gets something, who can
 * open something and which people or groups approve, but not who is in a group that approves. The ordinary call for a share names the review, and the map can change until it arrives.
 */
export function readsSame(
  s: Sessions,
  h: SharingHooks,
  member: MemberId,
  read: unknown,
  session: string | null,
  call: Reviewed,
): boolean {
  try {
    return isRecord(read) && plan(s, h, member, decodeCall(call), session).reviewKey === read["reviewKey"];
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
  looks?: Looks,
) {
  const member = identity.memberId;
  const authenticate = () => {
    allow(enabled(h), { reason: "switched-off" });
    allow(login && live(s, login.sessionRef, member), { reason: "signed-out" });
  };
  authenticate();
  if (path === "sharing/snapshot") {
    wellFormed(canonicalJson(body) === "{}");
    return snapshot(s, h, member);
  }
  wellFormed(path === "sharing/review");
  // Until 3.2 a page and a command line sent what they change in a form of its own.
  allow(isRecord(body) && !("wires" in body || "trust" in body), { reason: "older-program" });
  wellFormed(isRecord(body["call"]) && Object.keys(body).length === 2);
  const call = decoded(() => decodeCall(body["call"] as unknown as Reviewed));
  allow(body["viewer"] === member, { reason: "another-account" });
  if (call.op === "verification.set") await checkKeys(call.input.trust as readonly Pin[] | undefined);
  authenticate();
  wellFormed(looks);
  const planned = plan(s, h, member, call, login!.sessionRef);
  const asked = await looks(call);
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
    reviewKey: planned.reviewKey,
    effects: [...lead, ...planned.shown, ...required],
    ...(details.length > 0 && { details: Object.fromEntries(details) as Record<string, string> }),
  };
}
export function snapshot(s: Sessions, h: SharingHooks, member: MemberId) {
  const now = s.now();
  const state = current(s, h, identitySnapshot(s.sql));
  const map = policyMap(state.snapshot, member, now, state.source.input);
  const manageTrust = viewer(state, member, now);
  const changesTrust = mayChangeTrust(state, member, now);
  const reason = blocked(s, h);
  const { revision: _, ...trust } = state.snapshot.trust;
  return {
    viewer: member,
    revision: state.snapshot.revision,
    trust: map.admin && manageTrust ? trust : { ...trust, providers: [] },
    wires: map.sources,
    methods: state.source.settings.methods(member),
    /** During a Pause only to take a share away. */
    extendedWrites: (changesTrust || map.canEdit) && (reason === null || reason === "paused"),
    /** Why nobody can change sharing now, or null. */
    blocked: reason,
    /** An owner. */
    manageTrust,
    /** May change the settings for verification, or ask for it. */
    changesTrust,
    signedChecks: h.signedChecks !== false,
  };
}
