import {
  methodLimit,
  parseWireRequirements,
  type MemberId,
  type VerificationMethod,
  type WireId,
  type WireRequirement,
  type PolicyWire,
  type Target,
  type Wire,
  refusalSentence,
  writtenConditions,
} from "@kitshn/core/client";
import type { Call } from "../rooms/source.ts";

export { ageLabel, methodLabel, methodLimit } from "@kitshn/core/client";

// Public fields of the storage contract. The UI never takes private JWK material.
export interface CheckProvider {
  readonly id: string;
  readonly issuer: string;
  readonly predicate: string;
  readonly subject: string;
  readonly maxLifetimeMs: number;
  readonly algorithm: "ES256" | "RS256" | "EdDSA";
  readonly publicKey: Readonly<Record<string, string>>;
}
export interface Trust {
  readonly defaultAgeMs: number;
  readonly providers: readonly CheckProvider[];
}

export type IdentityEdit =
  | {
      wires: readonly [
        (PolicyWire & { requirements: readonly WireRequirement[] }) | { id: WireId; delete: true },
      ];
    }
  | { trust: Trust };
export type Proposal = IdentityEdit & { revision: string; viewer: MemberId; requestId: string };
export interface IdentityReview {
  readonly proposal: Proposal;
  readonly reviewKey: string;
  /** Authority-computed changes including affected descendants, external omissions and proof needs. */
  readonly effects: readonly string[];
  /** By the place of an effect: the names that it only counts, or its exact terms. */
  readonly details?: Readonly<Record<string, string>>;
  readonly blocked?: string;
}
export interface IdentitySharing {
  readonly viewer: MemberId;
  readonly revision: string;
  /** Complete visible source records paired with the state.access projection at this revision. */
  readonly wires: ReadonlyMap<WireId, PolicyWire>;
  readonly trust: Trust;
  readonly methods: readonly VerificationMethod[];
  readonly extendedWrites: boolean;
  readonly manageTrust: boolean;
  readonly partial: boolean;
  /** false: this kitshn has no provider that answers a signed check. */
  readonly signedChecks?: boolean;
  /** Takes a passkey, so that the next read of this Room or card with `proved` shows all shares there. */
  showAll?(target: Target): Promise<void>;
  review(proposal: Proposal): Promise<IdentityReview>;
  /** Recheck the exact review and proof at consumption. Resolve only after a durable receipt. */
  commit(review: IdentityReview): Promise<"committed" | "stale" | "pending">;
  /** Read-only reconciliation after a lost reply. */
  status(requestId: string): Promise<"committed" | "stale" | "pending">;
}

export function matchesSource(wire: Wire, source?: PolicyWire) {
  return (
    source &&
    source.who === wire.who &&
    source.id === wire.id &&
    source.targetKind === wire.targetKind &&
    source.targetId === wire.targetId &&
    source.level === wire.level &&
    source.endsAt === wire.endsAt &&
    JSON.stringify(source.ops) === JSON.stringify(wire.ops) &&
    ("requirements" in source || (source.asks === wire.asks && source.needsPasskey === wire.needsPasskey))
  );
}

/**
 * The ordinary call for this edit, which asks for a passkey or an approval by itself like every other change. null: the
 * settings for sharing, which have no call of their own yet.
 */
export function ordinaryCall(edit: IdentityEdit, before: PolicyWire | undefined): Call | null {
  if ("trust" in edit) return null;
  const [wire] = edit.wires;
  if ("delete" in wire) return { name: "wire.delete", input: { wireId: wire.id } };
  const conditions = writtenConditions({ requirements: wire.requirements });
  const { id, requirements, ...scope } = wire;
  // Named in full where the plain fields cannot say them, or could not say those of the share that this one replaces.
  const plain = conditions !== null && (!before || writtenConditions(before) !== null);
  const input = { ...scope, ...(plain ? conditions : { requirements }), wireId: before ? id : null };
  return { name: "wire.set", input } as Call;
}

export function requirementError(rows: readonly WireRequirement[], identity: IdentitySharing) {
  try {
    if (parseWireRequirements(rows).length !== rows.length) return "Remove duplicate requirements.";
  } catch {
    return "Complete each requirement. Select at least one method or issuer per row.";
  }
  if (rows.some(({ kind }) => kind === "page") && rows.some(({ kind }) => kind === "approval"))
    return refusalSentence({ reason: "page-and-member" });
  for (const row of rows) {
    if (
      row.kind === "verification" &&
      !row.methods.some(
        (id) =>
          !methodLimit(
            identity.methods.find((m) => m.id === id),
            row.maxAgeMs ?? identity.trust.defaultAgeMs,
          ),
      )
    )
      return "Select a method that supports this duration.";
    if (
      row.kind === "signed-check" &&
      row.issuers.some(
        (id) =>
          !identity.trust.providers.some(
            (p) => p.id === id && p.subject === row.subject && p.predicate === row.predicate,
          ),
      )
    )
      return "Remove unavailable issuers or replace this check.";
  }
  return null;
}
