// A hostname's Access audience survives policy edits. Only recent provider evidence can
// distinguish tokens issued while the entire host required a passkey from older sessions.
import { Schema } from "effect";
import { LEASE_MS } from "@kitshn/core";
import { ACCESS_NAME_PREFIX } from "../reconcile/plan.ts";

const passkeyApp = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    domain: Schema.String,
    aud: Schema.String,
    updated_at: Schema.String,
    policies: Schema.Tuple([
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        updated_at: Schema.String,
        decision: Schema.Literal("allow"),
        mfa_config: Schema.Struct({
          mfa_disabled: Schema.Literal(false),
          allowed_authenticators: Schema.Array(Schema.Literals(["biometrics", "security_key"])),
        }),
      }),
    ]),
  }),
);

export type PasskeyHost = {
  readonly cardId: string;
  readonly domain: string;
  readonly id: string;
  readonly aud: string;
  readonly policyId: string;
};

/** Match each provider identity, not just the hostname or the policy that we planned. */
function passkeyEvidence(apps: readonly unknown[], now: number) {
  const proofs = new Map<string, number>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of apps) {
    if (entry && typeof entry === "object" && "aud" in entry && typeof entry.aud === "string") {
      if (seen.has(entry.aud)) duplicates.add(entry.aud);
      seen.add(entry.aud);
    }
  }
  for (const entry of apps) {
    const parsed = passkeyApp(entry);
    if (parsed._tag === "None") continue;
    const app = parsed.value;
    const policy = app.policies[0];
    if (
      !app.id ||
      !app.aud ||
      duplicates.has(app.aud) ||
      !policy.id ||
      !app.domain ||
      app.domain.includes("/") ||
      app.name !== ACCESS_NAME_PREFIX + app.domain ||
      !policy.mfa_config.allowed_authenticators.length
    )
      continue;
    const updated = Math.max(Date.parse(app.updated_at), Date.parse(policy.updated_at));
    if (!(updated > 0 && updated <= now)) continue;
    proofs.set(
      JSON.stringify([app.id, app.aud, app.domain, policy.id, policy.name]),
      Math.floor(updated / 1000),
    );
  }
  return proofs;
}

/** Refresh on policy pushes. Never block delivery of a revocation on the provider. */
export class MachinePasskeys {
  private proofs = new Map<string, number>();
  private checkedAt = -Infinity;
  pending: Promise<boolean> | undefined;
  private observedAt = -Infinity;

  constructor(
    private readonly list: () => Promise<readonly unknown[]>,
    private readonly publish: (read: Promise<boolean>) => void,
  ) {}

  graphChanged() {
    // These intervals prove past logins only. Recheck the provider, but let cardAccess
    // decide immediately which exact applications still qualify under the new graph.
    this.checkedAt = -Infinity;
  }

  // A verified person token can be newer than our last observation. Coalesce across machines.
  recheck(now: number) {
    if (!this.pending && Math.floor(now / 1000) > Math.floor(this.checkedAt / 1000))
      this.checkedAt = -Infinity;
  }

  interval(host: PasskeyHost, now: number) {
    const age = now - this.checkedAt;
    if (!this.pending && (age < 0 || age >= LEASE_MS / 2)) {
      this.checkedAt = now;
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<readonly unknown[]>((resolve) => {
        timer = setTimeout(() => resolve([]), 4000);
      });
      const read = Promise.race([this.list(), timeout])
        .then(
          (apps) => passkeyEvidence(apps, now),
          () => new Map<string, number>(),
        )
        .then((proofs) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (this.checkedAt !== now) return true;
          const changed = proofs.size > 0 || this.proofs.size > 0;
          this.proofs = proofs;
          this.observedAt = now;
          return changed;
        });
      this.pending = read;
      this.publish(read);
    }
    if (age < 0 || now < this.observedAt) this.proofs.clear();
    const name = ACCESS_NAME_PREFIX + host.cardId + " people-passkey";
    const after = this.proofs.get(JSON.stringify([host.id, host.aud, host.domain, host.policyId, name]));
    const before = Math.floor(this.observedAt / 1000);
    return after === undefined || before * 1000 + LEASE_MS <= now + 15000 ? null : { after, before };
  }
}
