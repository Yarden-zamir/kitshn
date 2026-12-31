import {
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
  | "changesTrust"
  | "partial"
  | "signedChecks"
  | "paused"
  | "wires"
>;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** kitshn answered well, but the page has an older map, or a newer one. The next map settles it. */
export class OtherMap extends Error {}
/** kitshn answered, so the same read again brings nothing else. A person reads this and decides. */
export class AccessAnswer extends Error {}

function decode(data: Record<string, unknown>, map: RoomsSnapshot): Snapshot {
  const { viewer, revision, wires, methods, trust, extendedWrites, manageTrust, changesTrust } = data;
  check(
    viewer === map.viewer &&
      nonempty(revision) &&
      Array.isArray(wires) &&
      typeof extendedWrites === "boolean" &&
      typeof manageTrust === "boolean" &&
      typeof changesTrust === "boolean" &&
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
    changesTrust,
    partial: !map.admin,
    signedChecks: data.signedChecks !== false,
    paused: data.blocked === "paused",
  };
}

function validateReview(
  value: Record<string, unknown>,
): asserts value is Omit<IdentityReview, "proposal"> & typeof value {
  check(
    nonempty(value.reviewKey) &&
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
  }
  private async send(route: string, body: unknown, signal = new AbortController().signal) {
    const { person, expiresAt, ...result } = await this.client.send("sharing/" + route, body, signal);
    this.client.signedIn({ person, expiresAt });
    return result;
  }

  async snapshot(map: RoomsSnapshot, signal: AbortSignal) {
    check(this.client.account.member === map.viewer);
    return decode(await this.send("snapshot", {}, signal), map);
  }

  // Both answers name the map that they read, so they can come in any order. The editor gets a list only if it belongs
  // to this snapshot and to this person.
  access(read: ReadAccess, map: RoomsSnapshot, snapshot: Snapshot): ReadAccess {
    return async (input) => {
      const result = await read(input);
      const fits =
        (result.kind !== "card" && result.kind !== "room") ||
        [...result.wires, ...result.inheritedWires].every((w) => {
          const source = snapshot.wires.get(w.id as WireId);
          // The map does not know what only a passkey showed.
          return matchesSource(w as Wire, source) || (source === undefined && result.people !== undefined);
        });
      if (result.caller === map.viewer && fits) return result;
      // As right after a share of this person: the list has it before the map and the shares of this page do. A change of
      // anything else also gives the map another number, and says nothing about these shares.
      if (result.caller === map.viewer && result.revision !== snapshot.revision)
        throw new OtherMap("The list is about another map");
      throw new AccessAnswer("Access changed. Reopen sharing.");
    };
  }

  editor<S extends Pick<Snapshot, "viewer" | "revision" | "extendedWrites" | "changesTrust">>(
    snapshot: S,
    signal: AbortSignal,
  ): S & Pick<IdentitySharing, "review" | "showAll"> {
    const allowed = (p: Proposal) =>
      check(
        snapshot.extendedWrites &&
          p.viewer === snapshot.viewer &&
          p.viewer === this.client.account.member &&
          (!("trust" in p) || snapshot.changesTrust),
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
        const { viewer, call } = p;
        const body = { viewer, call: { op: call.name, input: call.input } };
        const data = await this.send("review", body, signal);
        validateReview(data);
        return { ...data, proposal: p };
      },
    };
  }
}

/**
 * Sends a change exactly as its person read it. The Worker refuses it when it would do something else by now. It asks for
 * a passkey or an approval by itself, like every other call.
 */
export async function sendReviewed<K extends "wire.set" | "verification.set">({
  proposal: { viewer, call },
  reviewKey,
}: IdentityReview): Promise<OpResult<K>> {
  const name = call.name as K;
  const body = {
    input: call.input,
    reviewedWire: { viewerId: viewer, review: { reviewKey } },
  } as unknown as OpInput<K>;
  const options = { interactive: true, requestId: crypto.randomUUID() };
  const answer = await callOp(name, body, options);
  return isPasskeyRefusal(answer) ? callOp(name, body, { ...options, passkey: true }) : answer;
}
