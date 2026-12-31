import {
  canonicalJson,
  normalizeWireRequirements,
  type PolicyWire,
  type Wire,
  type WireId,
  isRecord,
} from "@kitshn/core/client";
import { check, type Identity, Refusal, refusedIn, SignedOut } from "./identity.ts";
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
/** kitshn answered, so the same read again brings nothing else. A person reads this and decides. */
export class AccessAnswer extends Error {}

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

type Outcome = Awaited<ReturnType<IdentitySharing["commit"]>>;
export interface Receipt {
  id: string;
  state: "checking" | "unknown" | "waiting" | "resume" | "ready" | "saving" | "committed" | "stale";
  parent?: string;
  effects?: readonly string[];
  expires?: number;
}

function validateReview(value: unknown, proposal: Proposal): asserts value is IdentityReview {
  check(
    isRecord(value) &&
      nonempty(value.reviewKey) &&
      nonempty(value.revisionProof) &&
      canonicalJson(value.proposal) === canonicalJson(proposal) &&
      !("blocked" in value) &&
      Array.isArray(value.effects) &&
      value.effects.length &&
      value.effects.every(nonempty),
  );
}

// Keep the proposal and a digest, never proofs or names from the effects.
// The server checks the complete review again against the original session on retry.
async function digest(review: IdentityReview) {
  const bytes = new TextEncoder().encode(canonicalJson(review));
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))));
}

export class SharingClient {
  private readonly client: Identity;
  private readonly prefix: string;
  private receipts: Receipt[] = [];
  private listeners = new Set<() => void>();
  private readonly changed: () => void;
  constructor(client: Identity, changed: () => void) {
    this.client = client;
    const { installation, member } = client.account;
    this.prefix = "kitshn.sharing.v1." + JSON.stringify([installation, member]) + ".";
    this.changed = changed;
  }

  list = () => this.receipts;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update(item: Receipt) {
    this.receipts = [...this.receipts.filter((r) => r.id !== item.id), item];
    this.listeners.forEach((fn) => fn());
  }
  dismiss(id: string) {
    this.receipts = this.receipts.filter((r) => r.id !== id);
    this.listeners.forEach((fn) => fn());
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
        throw new AccessAnswer("Access changed. Reopen sharing.");
      return result;
    };
  }

  editor<S extends Pick<Snapshot, "viewer" | "revision" | "extendedWrites" | "manageTrust">>(
    snapshot: S,
    signal: AbortSignal,
  ): S & Pick<IdentitySharing, "review" | "commit" | "status" | "showAll"> {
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
      commit: async (review) => {
        signal.throwIfAborted();
        allowed(review.proposal);
        validateReview(review, review.proposal);
        const id = review.proposal.requestId;
        try {
          // Persist before dispatch. One key per request keeps simultaneous tabs independent.
          const entry = { proposal: review.proposal, digest: await digest(review) };
          signal.throwIfAborted();
          check(!localStorage.getItem(this.prefix + id));
          localStorage.setItem(this.prefix + id, JSON.stringify(entry));
        } catch (cause) {
          throw new RecoveryUnavailable("Recovery unavailable", { cause });
        }
        return this.commit(review);
      },
      status: this.status,
    };
  }

  private async commit(review: IdentityReview): Promise<Outcome> {
    const id = review.proposal.requestId;
    this.update({ id, state: "saving" });
    try {
      const result = await this.send("commit", review);
      const state = await this.apply(id, result);
      this.client.invalidate();
      const refused = refusedIn(result);
      if (state === "stale" && refused) throw refused;
      return state;
    } catch (error) {
      // A signed out login says nothing about what arrived before it.
      if (error instanceof Refusal && !(error instanceof SignedOut)) {
        this.end(id, "stale");
        throw error;
      }
      this.update({ id, state: "unknown" });
      if (error instanceof SignedOut) throw error;
      return "pending";
    }
  }

  /** The write is over, so nothing recovers it later. */
  private end(id: string, state: "committed" | "stale") {
    this.update({ id, state });
    try {
      localStorage.removeItem(this.prefix + id);
    } catch {
      /* A cleanup failure cannot undo a receipt. */
    }
  }

  private async apply(id: string, result: Record<string, unknown>): Promise<Outcome> {
    const { state, parent } = result;
    if (state === "committed" || state === "stale") {
      this.end(id, state);
      this.changed();
      return state;
    }
    check(state === "pending" && nonempty(parent));
    const request = (await this.client.load(parent)).requests.find((r) => r.id === parent);
    check(
      request &&
        request.caller === this.client.account.member &&
        request.expiresAt > Date.now() &&
        (request.state === "ready" || request.state === "pending"),
    );
    this.update({
      id,
      parent,
      state: result.resume === true ? "resume" : request.state === "ready" ? "ready" : "waiting",
      effects: request.effects,
      expires: Math.min(
        request.expiresAt,
        ...request.rows.flatMap((row) => (row.answered && row.validUntil !== null ? [row.validUntil] : [])),
      ),
    });
    return "pending";
  }
  status = async (id: string): Promise<Outcome> => {
    const prior = this.receipts.find((r) => r.id === id);
    if (prior?.state === "saving" || prior?.state === "checking") return "pending";
    if (prior?.state === "committed" || prior?.state === "stale") return prior.state;
    this.update({ id, state: "checking" });
    try {
      return await this.apply(id, await this.send("status", { requestId: id }));
    } catch {
      this.update({ id, state: "unknown" });
      return "pending";
    }
  };
  recover = () => {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(this.prefix)) continue;
        const id = key.slice(this.prefix.length);
        if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) void this.status(id);
      }
    } catch {
      // Storage-denied browsers can read, but cannot dispatch an unrecoverable change.
    }
  };
  /** false: a read failed before the change went out, so nothing was sent and another try is safe. */
  async retry(id: string, map: RoomsSnapshot): Promise<boolean> {
    const ready = () =>
      this.receipts.some(
        (r) => r.id === id && (r.state === "resume" || r.state === "ready") && r.expires! > Date.now(),
      );
    const reviewed = ready();
    await this.status(id);
    if (!reviewed || !ready()) return this.receipts.find((r) => r.id === id)?.state !== "unknown";
    this.update({ id, state: "checking" });
    let went = false;
    try {
      const stored: { proposal: Proposal; digest: string } = JSON.parse(
        localStorage.getItem(this.prefix + id) ?? "null",
      );
      const p = stored.proposal;
      check(p.requestId === id && p.viewer === map.viewer);
      const signal = new AbortController().signal;
      const current = await this.snapshot(map, signal);
      // Only an already reserved parent may outlive an unrelated map edit.
      // The authority recomputes its scope. Require an identical complete review.
      check(
        current.extendedWrites && current.viewer === p.viewer && (!("trust" in p) || current.manageTrust),
      );
      const fresh = await this.send("review", p, signal);
      validateReview(fresh, p);
      if ((await digest(fresh)) !== stored.digest) {
        await this.apply(id, { state: "stale" });
        return true;
      }
      went = true;
      await this.commit(fresh);
    } catch {
      this.update({ id, state: "unknown" });
    }
    return went;
  }
}

export class RecoveryUnavailable extends Error {}
