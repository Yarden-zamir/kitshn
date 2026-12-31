import {
  canonicalJson,
  normalizeWireRequirements,
  type PolicyWire,
  type Wire,
  type WireId,
  type OpInput,
  type OpResult,
  isRecord,
} from "@kitshn/core/client";
import { callOp, isPasskeyRefusal } from "../lib/op.ts";
import { check, type Identity } from "./identity.ts";
import {
  matchesSource,
  type IdentityReview,
  type IdentitySharing,
  type Proposal,
} from "./identity-sharing.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { ReadAccess } from "../rooms/sharing.ts";

type Snapshot = Pick<
  IdentitySharing,
  | "revision"
  | "viewer"
  | "methods"
  | "trust"
  | "extendedWrites"
  | "manageTrust"
  | "partial"
  | "signedChecks"
  | "wires"
>;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** kitshn answered well, but the page has an older map, or a newer one. The next map settles it. */
export class OtherMap extends Error {}

function decode(data: Record<string, unknown>, map: RoomsSnapshot): Snapshot {
  const { viewer, revision, wires, methods, trust, extendedWrites, manageTrust } = data;
  check(
    viewer === map.viewer &&
      nonempty(revision) &&
      Array.isArray(wires) &&
      typeof extendedWrites === "boolean" &&
      typeof manageTrust === "boolean" &&
      isRecord(trust) &&
      Number.isSafeInteger(trust.defaultAgeMs) &&
      Number(trust.defaultAgeMs) >= 0 &&
      Array.isArray(trust.providers) &&
      trust.providers.every(
        (p) =>
          isRecord(p) &&
          [p.id, p.subject, p.predicate, p.issuer].every(nonempty) &&
          Number.isSafeInteger(p.maxLifetimeMs) &&
          Number(p.maxLifetimeMs) > 0 &&
          isRecord(p.publicKey) &&
          ["RS256", "ES256", "EdDSA"].includes(String(p.algorithm)) &&
          Object.values(p.publicKey).every(nonempty),
      ) &&
      Array.isArray(methods) &&
      methods.every(
        (m) =>
          isRecord(m) &&
          nonempty(m.id) &&
          (m.id === "access-passkey"
            ? m.assurance === "access-session" && m.boundsConfirmed === true
            : m.assurance === "verified-time" && typeof m.actionBound === "boolean"),
      ),
  );
  const sources = new Map<WireId, PolicyWire>();
  for (const wire of wires as PolicyWire[]) {
    check(nonempty(wire.id) && !sources.has(wire.id));
    normalizeWireRequirements(wire);
    sources.set(wire.id, wire);
  }
  if (
    sources.size !== map.graph.wires.length ||
    !map.graph.wires.every((w) => matchesSource(w, sources.get(w.id)))
  )
    throw new OtherMap("The map of this page has other shares");
  return {
    viewer: map.viewer,
    revision,
    wires: sources,
    methods,
    trust: trust as unknown as Snapshot["trust"],
    extendedWrites,
    manageTrust,
    partial: !map.admin,
    signedChecks: data.signedChecks !== false,
  };
}

function validateReview(value: unknown, proposal: Proposal): asserts value is IdentityReview {
  check(
    isRecord(value) &&
      nonempty(value.reviewKey) &&
      canonicalJson(value.proposal) === canonicalJson(proposal) &&
      !("blocked" in value) &&
      Array.isArray(value.effects) &&
      value.effects.length &&
      value.effects.every(nonempty),
  );
}

export class SharingClient {
  private readonly client: Identity;
  constructor(client: Identity) {
    this.client = client;
    this.forgetOld();
  }
  /** Until 3.1 the browser kept each share that it had sent. Nothing asks for them any more. */
  private forgetOld() {
    try {
      for (const key of Object.keys(localStorage))
        if (key.startsWith("kitshn.sharing.v1.")) localStorage.removeItem(key);
    } catch {
      // This browser stores nothing, so there is nothing to forget.
    }
  }
  private async send(route: string, body: unknown, signal = new AbortController().signal) {
    // Sharing replies omit person. Recheck the pinned installation and leaf before each call.
    await this.client.refresh(signal);
    const result = await this.client.send("sharing/" + route, body, signal);
    check(result.installation === undefined || result.installation === this.client.account.installation);
    return result;
  }

  async snapshot(map: RoomsSnapshot, signal: AbortSignal) {
    check(this.client.account.member === map.viewer);
    return decode(await this.send("snapshot", {}, signal), map);
  }

  // state.access has no revision. Bracket its projection with the source revision and
  // compare the visible records before handing a lookup to the editor.
  access(read: ReadAccess, map: RoomsSnapshot, snapshot: Snapshot, signal: AbortSignal): ReadAccess {
    return async (input) => {
      const result = await read(input);
      const current = await this.snapshot(map, signal);
      if (
        current.revision !== snapshot.revision ||
        result.caller !== map.viewer ||
        ((result.kind === "card" || result.kind === "room") &&
          ![...result.wires, ...result.inheritedWires].every((w) => {
            const source = current.wires.get(w.id as WireId);
            // The map does not know what only a passkey showed.
            return matchesSource(w as Wire, source) || (source === undefined && result.people !== undefined);
          }))
      )
        throw Error("Access changed. Reopen sharing.");
      return result;
    };
  }

  editor<S extends Pick<Snapshot, "viewer" | "revision" | "extendedWrites" | "manageTrust">>(
    snapshot: S,
    signal: AbortSignal,
  ): S & Pick<IdentitySharing, "review" | "showAll"> {
    const allowed = (p: Proposal) =>
      check(
        snapshot.extendedWrites &&
          p.viewer === snapshot.viewer &&
          p.viewer === this.client.account.member &&
          p.revision === snapshot.revision &&
          (!("trust" in p) || snapshot.manageTrust),
      );
    return {
      ...snapshot,
      showAll: async ({ targetKind, targetId }) => {
        check(snapshot.viewer === this.client.account.member);
        const body = targetKind === "room" ? { roomId: targetId } : { cardId: targetId };
        await this.client.proves("shares", body, signal);
      },
      review: async (p) => {
        allowed(p);
        const data = await this.send("review", p, signal);
        validateReview(data, p);
        return data;
      },
    };
  }
}

/**
 * Sends a change exactly as its person read it. The Worker refuses it when it would do something else by now. It asks for
 * a passkey or an approval by itself, like every other call.
 */
export async function sendReviewed<K extends "wire.set" | "verification.set">(
  name: K,
  input: OpInput<K>,
  { proposal, reviewKey }: IdentityReview,
): Promise<OpResult<K>> {
  const reviewedWire = { viewerId: proposal.viewer, review: { proposal, reviewKey } };
  const body = { input, reviewedWire } as unknown as OpInput<K>;
  const options = { interactive: true, requestId: crypto.randomUUID() };
  const answer = await callOp(name, body, options);
  return isPasskeyRefusal(answer) ? callOp(name, body, { ...options, passkey: true }) : answer;
}
