import {
  LEASE_MS,
  type BuildCache,
  type JobId,
  type LocalNetworkMode,
  type PlaceMeshMode,
} from "@kitshn/core/client";
import type { AccessTable, GrantTable } from "./grants.ts";
import type { Policy, PolicyView } from "./protocol.ts";

// Identity projections require a bounded provider observation. Check every transition
// before accepting the first view, while a rejected replacement can still close the lease.
function validProjection(policy: Policy, initial: PolicyView) {
  for (const card of policy.cards)
    for (const entry of card.audiences) {
      if (entry.passkey || (entry.passkeyFor && entry.passkeyAfter !== undefined)) return false;
      const after = entry.passkeyFor?.after ?? entry.passkeyAfter;
      const before = entry.passkeyBefore;
      if (after === undefined && before === undefined) continue;
      if (
        after === undefined ||
        before === undefined ||
        before * 1000 > policy.issuedAt ||
        before * 1000 + LEASE_MS < policy.expiresAt
      )
        return false;
    }
  for (const view of [initial, ...policy.transitions.map(({ value }) => value)])
    for (const table of view.tables) {
      if (!table.public && table.lanPort !== undefined) return false;
      if (table.activeSite && table.public !== (table.activeSite.everyoneLevel !== null)) return false;
      if (table.rows.some((row) => row.needsPasskey && row.verifier !== "person")) return false;
    }
  return true;
}
const CLOCK_SKEW_MS = 5000;

interface Targets {
  readonly grants: Pick<GrantTable, "authority" | "policyTime" | "replace" | "validUntil">;
  readonly cursor?: { read: () => number; write: (revision: number) => void };
  readonly access: Pick<AccessTable, "replace">;
  readonly reach: { authority: () => boolean; replace(peers: PolicyView["peers"]): void };
  readonly close: (ids: readonly JobId[] | null, expired: boolean) => void;
  readonly gateway?:
    { expire(): void; apply(view: PolicyView | null, lease: number): Promise<void> } | undefined;
  readonly sync: () => Promise<void>;
  readonly renewDoors?: () => Promise<void>;
  readonly log: (message: string) => void;
}

/** A single lease spans reconnects. Only an authenticated snapshot can open a protected path. */
export class MachinePolicy {
  #revision = 0;
  #applied: number | undefined;
  // Compare against the Worker deadline even when the local clock clipped it.
  #lastExpiry = 0;
  #next = 0;
  #clockOffset = 0;
  #revoked: readonly JobId[] | null = null;
  #policy: Policy | null = null;
  #view: PolicyView | null = null;
  #timer?: ReturnType<typeof setTimeout>;
  #index = 0;
  #application: Promise<void> = Promise.resolve();
  /** K-701: the loopback mesh mode of the place in the lease, or null when no lease names one. */
  #mesh: PlaceMeshMode | null = null;
  #localNetwork: LocalNetworkMode = "off";
  #buildCache: BuildCache | null | undefined = undefined;

  constructor(
    private readonly targets: Targets,
    private readonly wall = Date.now,
    private readonly elapsed = () => performance.now(),
  ) {
    this.#revision = targets.cursor?.read() ?? 0;
    if (!Number.isSafeInteger(this.#revision)) throw new Error("Invalid saved policy revision.");
    const check = () => this.fresh();
    targets.grants.authority = check;
    targets.grants.policyTime = () => {
      this.fresh();
      // Kernel timeouts take whole milliseconds. Round the remaining lifetime down.
      return Math.ceil(this.#now());
    };
    targets.reach.authority = check;
  }

  // A backwards clock adjustment cannot buy time. Wall time also catches a system suspended past expiry.
  #now() {
    return Math.max(this.wall(), this.#clockOffset + this.elapsed());
  }

  /** On wake a request can arrive before a delayed timer. Advance before every admission too. */
  fresh(): boolean {
    if (this.#policy !== null && this.#now() >= this.#next) this.#advance();
    return this.#policy !== null;
  }

  /**
   * K-701: the loopback mesh mode that the lease of this place asks for now (`place.mesh`), or null when no lease named
   * one. Local `KITSHN_MESH_PORT=off` wins over it (daemon.ts).
   */
  mesh(): PlaceMeshMode | null {
    this.fresh();
    return this.#mesh;
  }

  /** Whether the lease lets this machine take Sessions on its local network. Without a lease it takes none. */
  localNetwork(): LocalNetworkMode {
    return this.fresh() ? this.#localNetwork : "off";
  }

  /** What the card says about the build cache; null when nobody set it, undefined before kitshn said anything. */
  buildCache(): BuildCache | null | undefined {
    this.fresh();
    return this.#buildCache;
  }

  allowsSession(id: JobId | null) {
    return this.fresh() && this.#revoked !== null && (id === null || !this.#revoked.includes(id));
  }

  appliedRevision() {
    return this.fresh() ? this.#applied : undefined;
  }

  /** A renewal proves the existing projection is still current. Never revive an expired
   * lease or extend a local gateway deadline or a pending client/Wire transition. */
  extend(revision: number, expiresAt: number) {
    const now = this.#now();
    const deadline = Math.min(expiresAt, Math.floor(now + LEASE_MS));
    if (
      !this.fresh() ||
      !this.#policy ||
      this.#policy.identityProjection ||
      this.#applied !== revision ||
      this.#policy.revision !== revision ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= this.#lastExpiry ||
      deadline <= this.#policy.expiresAt ||
      expiresAt > now + LEASE_MS + CLOCK_SKEW_MS ||
      this.#policy.transitions.length ||
      this.#next !== this.#policy.expiresAt ||
      this.#view?.tables.some(
        (t) =>
          t.gatewayRoutes?.length ||
          t.clientGrants?.grants.some((g) => g.endsAt !== null && g.endsAt <= expiresAt),
      )
    )
      return false;
    // Elapsed time can pause during sleep. Anchor it again so a later wall-clock
    // adjustment cannot buy back time that passed before this renewal.
    this.#clockOffset = Math.max(this.#clockOffset, now - this.elapsed());
    this.#lastExpiry = expiresAt;
    const renewed = { ...this.#policy, expiresAt: deadline };
    this.#policy = renewed;
    this.#next = deadline;
    this.targets.grants.validUntil = deadline;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#advance(), Math.ceil(deadline - now));
    this.#timer.unref?.();
    // nft timeouts are independent of the JS timer. The plugin serializes writes
    // with full policy changes and reads the live grants when its turn arrives.
    void this.targets.renewDoors?.().catch(() => {
      if (this.#policy !== renewed) return;
      this.#applied = undefined;
      this.targets.log("Port rules did not renew. The next refresh requests a full policy.");
    });
    return true;
  }

  async apply(policy: Policy, view: PolicyView): Promise<boolean> {
    const { revision, issuedAt, expiresAt, transitions } = policy;
    if (revision <= this.#revision) return false;
    this.#revision = revision;
    this.#applied = undefined;
    try {
      this.targets.cursor?.write(revision);
    } catch {
      this.clear();
      this.targets.log("Cannot save the policy revision. Protected access stays closed.");
      return false;
    }
    const now = this.wall();
    if (
      (policy.identityProjection && !validProjection(policy, view)) ||
      issuedAt > now + CLOCK_SKEW_MS ||
      expiresAt <= now ||
      expiresAt <= issuedAt ||
      expiresAt - issuedAt > LEASE_MS ||
      transitions.some(({ at }, i) => at <= (transitions[i - 1]?.at ?? issuedAt) || at >= expiresAt)
    ) {
      this.clear();
      return false;
    }
    // A delayed callback after suspend must close the old streams before a fresh lease can open any new ones.
    this.fresh();
    this.#clockOffset = Math.max(issuedAt, now) - this.elapsed();
    this.#policy = policy;
    this.#lastExpiry = expiresAt;
    this.#index = 0;
    this.#advance(view);
    while (this.#policy === policy) {
      const application = this.#application;
      try {
        await application;
      } catch {
        // The next refresh will retry the local changes. Keep /connect available for repair and update.
        return false;
      }
      if (this.fresh() && this.#policy === policy && application === this.#application) {
        this.#applied = revision;
        return true;
      }
    }
    return false;
  }

  #advance(initial?: PolicyView) {
    clearTimeout(this.#timer);
    const policy = this.#policy;
    const now = this.#now();
    if (!policy) return this.clear();
    // After suspend, an unobserved transition may have revoked even an unlimited route.
    if (policy.expiresAt <= now) return this.#clear(this.#index === policy.transitions.length);
    let view = initial;
    while (this.#index < policy.transitions.length && policy.transitions[this.#index]!.at <= now)
      view = policy.transitions[this.#index++]!.value;
    const deadline = policy.transitions[this.#index]?.at ?? policy.expiresAt;
    this.#next = deadline;
    const current = view ?? this.#view;
    if (!current) return this.clear();
    // The Worker projects Wire transitions across machines. Enforce each client's own end too, even if
    // the link drops and no transition names that time. Leave unrelated ports on their original deadline.
    const tables = current.tables.map((table) => {
      if (!table.clientGrants) return table;
      const grants = table.clientGrants.grants.filter(({ endsAt }) => {
        if (endsAt === null) return true;
        if (endsAt <= now) return false;
        this.#next = Math.min(this.#next, endsAt);
        return true;
      });
      return { ...table, clientGrants: { ...table.clientGrants, grants } };
    });
    this.#view = { ...current, tables };
    // A transition names the mode at its time; a view with none keeps the mode of the lease.
    this.#mesh = current.mesh ?? policy.mesh ?? null;
    this.#localNetwork = current.localNetwork ?? policy.localNetwork ?? "off";
    const buildCache = current.buildCache ?? policy.buildCache;
    if (buildCache !== undefined) this.#buildCache = buildCache === "default" ? null : buildCache;
    this.#timer = setTimeout(() => this.#advance(), Math.ceil(this.#next - now));
    this.#timer.unref?.();
    const { grants, access, reach, close } = this.targets;
    if (view) {
      if (new Set(tables.map((table) => table.cardId)).size !== tables.length) {
        this.clear();
        this.targets.log("Duplicate card in machine policy. Protected access stays closed.");
        return;
      }
      access.replace(policy.teamDomain, policy.cards);
      reach.replace(view.peers);
    }
    grants.replace(
      tables,
      String(policy.revision),
      current.places,
      deadline,
      policy.issuedAt,
      policy.revision,
    );
    if (!view) return;
    this.#revoked = view.revoked;
    if (view.revoked === null || view.revoked.length > 0) close(view.revoked, false);
    this.#sync(this.targets.gateway?.apply(view, policy.expiresAt));
  }

  clear() {
    this.#clear(false);
  }

  #clear(expired: boolean) {
    clearTimeout(this.#timer);
    this.#policy = null;
    this.#applied = undefined;
    this.#view = null;
    this.#mesh = null;
    const { grants, access, reach, close } = this.targets;
    access.replace(null, []);
    reach.replace([]);
    grants.replace([], "", [], 0);
    close(null, true);
    if (expired) this.targets.gateway?.expire();
    this.#sync(expired ? undefined : this.targets.gateway?.apply(null, 0));
  }

  #sync(gateway?: Promise<void>) {
    this.#application = gateway
      ? Promise.all([gateway, this.targets.sync()]).then(() => {})
      : this.targets.sync();
    void this.#application.catch(() =>
      this.targets.log("Machine policy did not apply. The next refresh retries it."),
    );
  }
}
