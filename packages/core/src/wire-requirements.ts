import { canonicalJson } from "./canonical.ts";
import { AT_PAGE, type Asks, type MemberId } from "./model.ts";

export const ACCESS_WINDOW_MS = 600_000;
export const INITIAL_VERIFICATION_AGE_MS = ACCESS_WINDOW_MS;
export const VERIFICATION_AGES_MS = [0, 60_000, ACCESS_WINDOW_MS, 3_600_000, 32_400_000, 86_400_000] as const;
export const BROWSER_VERIFICATION_METHOD = "browser-webauthn";
export const DEFAULT_VERIFICATION_METHODS = ["access-passkey", "trusted-device"] as const;

export type ApprovalRow = {
  readonly kind: "approval";
  readonly memberId: MemberId;
  /** The person behind the request may give this approval, from a login of their own. */
  readonly self: boolean;
};
/** The person at the page has to confirm the change (`AT_PAGE`). It names nobody, so it takes the place of no approval. */
export type PageRow = { readonly kind: "page" };
export type VerificationRow = {
  readonly kind: "verification";
  readonly methods: readonly string[];
  /** null follows installation settings. Zero requires a fresh one-use action proof. */
  readonly maxAgeMs: number | null;
};
export type SignedCheckRow = {
  readonly kind: "signed-check";
  readonly predicate: string;
  readonly subject: string;
  readonly parameters: Readonly<Record<string, string>>;
  readonly issuers: readonly string[];
};
export type WireRequirement = ApprovalRow | PageRow | VerificationRow | SignedCheckRow;
/** What a request can wait for. It waits for people, and no page waits with it. */
export type RequestRow = Exclude<WireRequirement, PageRow>;
export type WireConditions =
  | {
      readonly asks: Asks;
      readonly needsPasskey: boolean;
      /** `self` of the approval. Without it, true. */
      readonly self?: false;
      readonly requirements?: never;
    }
  | {
      readonly requirements: readonly WireRequirement[];
      readonly asks?: never;
      readonly needsPasskey?: never;
    };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid Wire requirements");
}
function record(value: unknown): asserts value is Record<string, unknown> {
  requireValid(
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype,
  );
}
function name(value: unknown): string {
  requireValid(typeof value === "string" && /^[^\s\p{Cc}]{1,400}$/u.test(value));
  return value;
}
function names(value: unknown): string[] {
  requireValid(Array.isArray(value) && value.length > 0 && value.length <= 32);
  return [...new Set(Array.from(value, name))].sort();
}
function age(value: unknown): number {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function parseRow(value: unknown): WireRequirement {
  record(value);
  const kind = value.kind;
  if (kind === "approval") {
    // A row from before the choice has no `self`, and allowed it.
    const { self = true } = value;
    requireValid(Object.keys(value).length === ("self" in value ? 3 : 2) && typeof self === "boolean");
    return { kind, memberId: name(value.memberId) as MemberId, self };
  }
  if (kind === "page") {
    requireValid(Object.keys(value).length === 1);
    return { kind };
  }
  if (kind === "verification") {
    requireValid(Object.keys(value).length === 3);
    return {
      kind,
      methods: names(value.methods),
      maxAgeMs: value.maxAgeMs === null ? null : age(value.maxAgeMs),
    };
  }
  requireValid(kind === "signed-check" && Object.keys(value).length === 5);
  const parameters = value.parameters;
  record(parameters);
  const keys = Object.keys(parameters).sort();
  requireValid(keys.length <= 32);
  return {
    kind,
    predicate: name(value.predicate),
    subject: name(value.subject),
    issuers: names(value.issuers),
    parameters: Object.fromEntries(
      keys.map((key) => {
        const v = parameters[key];
        requireValid(typeof v === "string" && v.length <= 1024);
        return [name(key), v];
      }),
    ),
  };
}

/** Canonical keys are scoped to one exact operation and effect digest by the request owner. */
export const requirementKey = (row: WireRequirement) => canonicalJson(parseRow(row));

export function unionRequirements<R extends WireRequirement>(rows: readonly R[]): R[] {
  const parsed = Array.from(rows, parseRow);
  // One approver gives one approval, so where two rows differ the stricter one counts.
  const strict = new Set(
    parsed.flatMap((row) => (row.kind === "approval" && !row.self ? [row.memberId] : [])),
  );
  const merged = parsed.map((row) =>
    row.kind === "approval" && strict.has(row.memberId) ? { ...row, self: false } : row,
  );
  // Only `self` changed, so each row keeps its kind.
  const unique = new Map(merged.map((row) => [canonicalJson(row), row as R]));
  return [...unique.keys()].sort().map((key) => unique.get(key)!);
}
export function parseWireRequirements(input: unknown): WireRequirement[] {
  requireValid(Array.isArray(input) && input.length <= 32);
  return unionRequirements(input as WireRequirement[]);
}

export function normalizeWireRequirements(wire: WireConditions): WireRequirement[] {
  if ("requirements" in wire) {
    requireValid(!("asks" in wire || "needsPasskey" in wire));
    return parseWireRequirements(wire.requirements);
  }
  requireValid(typeof wire.needsPasskey === "boolean");
  const rows: WireRequirement[] = [];
  if (wire.asks === AT_PAGE) rows.push({ kind: "page" });
  else if (wire.asks !== null)
    rows.push({ kind: "approval", memberId: name(wire.asks) as MemberId, self: wire.self !== false });
  if (wire.needsPasskey)
    rows.push({ kind: "verification", methods: [...DEFAULT_VERIFICATION_METHODS], maxAgeMs: null });
  return rows;
}

/** Whom these rows ask, for a reader that shows one: the first Member, else the person at the page. */
export const firstAsked = (rows: readonly WireRequirement[]): Asks =>
  rows.find((row) => row.kind === "approval")?.memberId ??
  (rows.some((row) => row.kind === "page") ? AT_PAGE : null);

/** Somebody else changed access after the person read what their change does. The page reads it again by itself. */
export const CHANGED_SINCE_READ = "Access changed meanwhile. Read again what this change does.";

/** Each Member who has to approve. */
export const approversIn = (wire: WireConditions): MemberId[] =>
  normalizeWireRequirements(wire).flatMap((row) => (row.kind === "approval" ? [row.memberId] : []));

/** The share as a map shows it. With `requirements`, `asks` and `needsPasskey` only describe them. */
export function describedConditions(wire: WireConditions): {
  readonly asks: Asks;
  readonly needsPasskey: boolean;
  readonly requirements?: readonly WireRequirement[];
} {
  if (wire.requirements === undefined) return { asks: wire.asks, needsPasskey: wire.needsPasskey };
  const requirements = normalizeWireRequirements(wire);
  const needsPasskey = requirements.some((row) => row.kind === "verification");
  return { asks: firstAsked(requirements), needsPasskey, requirements };
}

/** The conditions that the columns of a plain Wire can hold. The person at the page is no Member, so not that one. */
export function legacyConditions(wire: WireConditions) {
  const rows = normalizeWireRequirements(wire);
  const legacy = {
    asks: rows.find((row) => row.kind === "approval")?.memberId ?? null,
    needsPasskey: rows.some((row) => row.kind === "verification"),
  };
  return canonicalJson(normalizeWireRequirements(legacy)) === canonicalJson(rows) ? legacy : null;
}

/** The conditions that `wire.set` can write: at most one approver, who can be the person at the page, and a passkey. */
export function writtenConditions(wire: WireConditions) {
  const rows = normalizeWireRequirements(wire);
  const plain = {
    asks: firstAsked(rows),
    needsPasskey: rows.some((row) => row.kind === "verification"),
  };
  return canonicalJson(normalizeWireRequirements(plain)) === canonicalJson(rows) ? plain : null;
}

/** Run against the current record inside the write transaction. A null revision denotes creation. */
export function checkWireWrite(
  current: { conditions: WireConditions; revision: string } | null,
  next: WireConditions,
  options: {
    extendedWrites?: boolean;
    expectedRevision?: string | null;
    /** Validate the proposed recipient, enabled methods and trust on each affected route. */
    supported?: (row: WireRequirement) => boolean;
  } = {},
) {
  const rows = normalizeWireRequirements(next);
  const revision = current?.revision ?? null;
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
    throw new Error("Stale Wire");
  if ("requirements" in next) {
    if (!options.extendedWrites || options.expectedRevision !== revision)
      throw new Error("Extended Wire write disabled or missing revision");
    if (rows.some((row) => !options.supported?.(row))) throw new Error("Unsupported Wire requirement");
  } else if (current && !legacyConditions(current.conditions))
    throw new Error("Legacy edit would erase requirements");
  return rows;
}

export type VerificationMethod =
  | { readonly id: "access-passkey"; readonly assurance: "access-session"; readonly boundsConfirmed: boolean }
  | { readonly id: string; readonly assurance: "verified-time"; readonly actionBound: boolean };

export function supportsVerification(row: VerificationRow, method: VerificationMethod, defaultAgeMs: number) {
  const window = age(row.maxAgeMs ?? defaultAgeMs);
  if (!row.methods.includes(method.id)) return false;
  if (method.id === "access-passkey")
    return method.assurance === "access-session" && method.boundsConfirmed && window >= ACCESS_WINDOW_MS;
  return method.assurance === "verified-time" && (window > 0 || method.actionBound);
}

/**
 * The conditions that the ordinary kernel can enforce in full: one approver, who can be the person at the page, and a login of the passkey app. Null means
 * that it cannot (a second approver, a signed check, another method or a shorter window), so the Wire must grant it
 * nothing. The result is never weaker than the Wire.
 */
export function ordinaryConditions(wire: WireConditions, defaultAgeMs: number) {
  const access = { id: "access-passkey", assurance: "access-session", boundsConfirmed: true } as const;
  let asks: Asks = null;
  let self = true;
  let needsPasskey = false;
  for (const row of normalizeWireRequirements(wire)) {
    if (row.kind === "approval" && asks === null) ({ memberId: asks, self } = row);
    else if (row.kind === "page" && asks === null) asks = AT_PAGE;
    else if (row.kind === "verification" && supportsVerification(row, access, defaultAgeMs))
      needsPasskey = true;
    else return null;
  }
  return { asks, needsPasskey, ...(self ? {} : { self }) };
}

/** Augmenting paths allow an earlier choice to move when a later row has only one candidate. */
export function distinctAssignment<T>(choices: readonly (readonly T[])[]): boolean {
  const owners = new Map<T, number>();
  function assign(i: number, seen: Set<T>): boolean {
    for (const option of choices[i]!) {
      if (seen.has(option)) continue;
      seen.add(option);
      const old = owners.get(option);
      if (old === undefined || assign(old, seen)) {
        owners.set(option, i);
        return true;
      }
    }
    return false;
  }
  return choices.every((_, i) => assign(i, new Set()));
}

function preserves(held: WireRequirement, next: WireRequirement) {
  switch (held.kind) {
    case "approval":
      return next.kind === held.kind && held.memberId === next.memberId && (held.self || !next.self);
    case "page":
      return next.kind === held.kind;
    case "signed-check":
      return (
        next.kind === held.kind &&
        held.predicate === next.predicate &&
        held.subject === next.subject &&
        canonicalJson(held.parameters) === canonicalJson(next.parameters) &&
        next.issuers.every((id) => held.issuers.includes(id))
      );
    case "verification":
      return (
        next.kind === held.kind &&
        next.methods.every((id) => held.methods.includes(id)) &&
        (held.maxAgeMs === next.maxAgeMs ||
          next.maxAgeMs === 0 ||
          (held.maxAgeMs !== null && next.maxAgeMs !== null && next.maxAgeMs <= held.maxAgeMs))
      );
  }
}

export function preservesRequirements(
  held: WireConditions,
  proposed: WireConditions,
  verifiedForDelegation: (row: VerificationRow) => boolean = () => false,
) {
  const next = normalizeWireRequirements(proposed);
  return distinctAssignment(
    normalizeWireRequirements(held)
      .filter((row) => row.kind !== "verification" || !verifiedForDelegation(row))
      .map((row) => next.filter((candidate) => preserves(row, candidate))),
  );
}
