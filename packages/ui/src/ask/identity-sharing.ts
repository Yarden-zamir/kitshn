import {
  methodLimit,
  parseWireRequirements,
  type MemberId,
  type VerificationMethod,
  type WireId,
  type WireRequirement,
  canonicalJson,
  type OpInput,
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

export interface ShareEdit {
  wires: readonly [
    (PolicyWire & { requirements: readonly WireRequirement[] }) | { id: WireId; delete: true },
  ];
}
export type IdentityEdit = ShareEdit | { trust: Trust };
/** A change with the call for it, which goes to the review and then out as it is. */
export type Proposal = IdentityEdit & { revision: string; viewer: MemberId; call: Call };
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
  /** kitshn is paused, so it only takes shares away. */
  readonly paused?: boolean;
  /** An owner. */
  readonly manageTrust: boolean;
  /** May change the settings for verification, or ask for it. */
  readonly changesTrust: boolean;
  readonly partial: boolean;
  /** false: this kitshn has no provider that answers a signed check. */
  readonly signedChecks?: boolean;
  /** Takes a passkey, so that the next read of this Room or card with `proved` shows all shares there. */
  showAll?(target: Target): Promise<void>;
  review(proposal: Proposal): Promise<IdentityReview>;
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

/** The call for a change of the settings for verification: only what is another than before. */
export function trustCall(trust: Trust, before: Trust) {
  const same = (one: CheckProvider, other: CheckProvider) => canonicalJson(one) === canonicalJson(other);
  const added = trust.providers.filter((each) => !before.providers.some((other) => same(each, other)));
  const gone = before.providers.filter(({ id }) => !trust.providers.some((each) => each.id === id));
  return {
    ...(trust.defaultAgeMs !== before.defaultAgeMs && { defaultAgeMs: trust.defaultAgeMs }),
    ...(added.length > 0 && { trust: added }),
    ...(gone.length > 0 && { remove: gone.map(({ id }) => id) }),
  } satisfies OpInput<"verification.set">;
}

/** The ordinary call for this share, which asks for a passkey or an approval by itself like every other change. */
export function ordinaryCall({ wires: [wire] }: ShareEdit, before: PolicyWire | undefined): Call {
  if ("delete" in wire) return { name: "wire.delete", input: { wireId: wire.id } };
  const conditions = writtenConditions({ requirements: wire.requirements });
  const { id, requirements, ...scope } = wire;
  // Named in full where the plain fields cannot say them, or could not say those of the share that this one replaces.
  const plain = conditions !== null && (!before || writtenConditions(before) !== null);
  const input = { ...scope, ...(plain ? conditions : { requirements }), wireId: before ? id : null };
  return { name: "wire.set", input } as Call;
}

/** The call for what somebody edits, on the access that they see. */
export const callOf = (
  edit: IdentityEdit,
  { trust, wires }: Pick<IdentitySharing, "trust" | "wires">,
): Call =>
  "trust" in edit
    ? ({ name: "verification.set", input: trustCall(edit.trust, trust) } as Call)
    : ordinaryCall(edit, wires.get(edit.wires[0].id));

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
