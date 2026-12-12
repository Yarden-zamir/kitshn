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
export function passkeyEvidence(apps: readonly unknown[], now: number) {
  const proofs = new Map<string, number>();
  for (const entry of apps) {
    const parsed = passkeyApp(entry);
    if (parsed._tag === "None") continue;
    const app = parsed.value;
    const policy = app.policies[0];
    if (
      !app.id ||
      !app.aud ||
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
  private loading = false;
  private validUntil = -Infinity;

  constructor(
    private readonly list: () => Promise<readonly unknown[]>,
    private readonly publish: (read: Promise<boolean>) => void,
  ) {}

  invalidate() {
    this.proofs.clear();
    this.checkedAt = -Infinity;
  }

  after(host: PasskeyHost, now: number) {
    const age = now - this.checkedAt;
    if (!this.loading && (age < 0 || age >= LEASE_MS / 2)) {
      this.loading = true;
      this.checkedAt = now;
      const read = this.list()
        .then(
          (apps) => passkeyEvidence(apps, now),
          () => new Map<string, number>(),
        )
        .then((proofs) => {
          this.loading = false;
          if (this.checkedAt !== now) return true;
          const changed =
            proofs.size !== this.proofs.size ||
            [...proofs].some(([key, after]) => this.proofs.get(key) !== after);
          this.proofs = proofs;
          this.validUntil = now + LEASE_MS;
          return changed;
        });
      this.publish(read);
    }
    if (age < 0 || now >= this.validUntil) this.proofs.clear();
    const name = ACCESS_NAME_PREFIX + host.cardId + " people-passkey";
    return this.proofs.get(JSON.stringify([host.id, host.aud, host.domain, host.policyId, name]));
  }
}
