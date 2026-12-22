import {
  ACCESS_WINDOW_MS,
  BROWSER_VERIFICATION_METHOD,
  normalizeWireRequirements,
  parseWireRequirements,
  supportsVerification,
  type MemberId,
  type VerificationMethod,
  type WireId,
  type WireRequirement,
  type PolicyWire,
  type Wire,
} from "@kitshn/core/client";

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

export function ageLabel(ms: number) {
  if (ms === 0) return "Every time";
  for (const [unit, size] of [
    ["hour", 3600000],
    ["minute", 60000],
    ["second", 1000],
  ] as const)
    if (ms % size === 0) return ms / size + " " + unit + (ms === size ? "" : "s");
  return ms + " ms";
}

export function methodLabel(id: string) {
  switch (id) {
    case "access-passkey":
      return "Cloudflare · valid passkey session (10 min)";
    case "trusted-device":
      return "Trusted device";
    case BROWSER_VERIFICATION_METHOD:
      return "Browser passkey";
    default:
      return id;
  }
}

export function methodLimit(method: VerificationMethod | undefined, age: number) {
  if (!method) return "Unavailable";
  if (!Number.isSafeInteger(age) || age < 0) return "Choose a valid duration";
  if (supportsVerification({ kind: "verification", methods: [method.id], maxAgeMs: age }, method, age))
    return null;
  if (method.id === "access-passkey")
    return age < ACCESS_WINDOW_MS ? "Requires at least 10 minutes" : "Session bounds unconfirmed";
  return "Cannot verify a single action";
}

export function requirementError(rows: readonly WireRequirement[], identity: IdentitySharing) {
  try {
    if (parseWireRequirements(rows).length !== rows.length) return "Remove duplicate requirements.";
  } catch {
    return "Complete each requirement. Select at least one method or issuer per row.";
  }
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

export function describeRows(
  wire: PolicyWire,
  age: number,
  name: (id: MemberId) => string,
  methods: readonly VerificationMethod[],
) {
  return (
    normalizeWireRequirements(wire)
      .map((row) => {
        switch (row.kind) {
          case "approval":
            return "Approval by " + name(row.memberId);
          case "verification":
            return (
              "Verify caller · " +
              (row.maxAgeMs === null ? "Installation default · " : "") +
              ageLabel(row.maxAgeMs ?? age) +
              " · " +
              row.methods
                .map(
                  (id) =>
                    methodLabel(id) +
                    (methodLimit(
                      methods.find((m) => m.id === id),
                      row.maxAgeMs ?? age,
                    )
                      ? " (unavailable)"
                      : ""),
                )
                .join(" or ")
            );
          case "signed-check":
            return (
              row.predicate +
              " · " +
              row.subject +
              " · " +
              (Object.keys(row.parameters).length ? JSON.stringify(row.parameters) + " · " : "") +
              row.issuers.join(" or ")
            );
        }
      })
      .join(" + ") || "No extra requirements"
  );
}
