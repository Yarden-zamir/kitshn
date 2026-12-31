import {
  canonicalJson,
  kernelOps,
  parseWireRequirements,
  PRIVATE_ROOM_ID,
  type MemberId,
} from "@kitshn/core";
import { Schema } from "effect";
import { importJWK, base64url } from "jose";
import type { TrustSettings } from "../db/identity-store.ts";
import type { StoredPolicyWire } from "../db/store.ts";
import { wellFormed } from "../identity/session.ts";

export interface Proposal {
  readonly viewer: MemberId;
  readonly requestId: string;
  readonly revision: string;
  readonly wires?: readonly ({ readonly id: string; readonly delete: true } | StoredPolicyWire)[];
  readonly trust?: TrustSettings;
}
export type Pin = TrustSettings["providers"][number];
export const uuid = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
function fields(input: unknown, names: string): asserts input is Record<string, unknown> {
  wellFormed(
    input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      Object.keys(input).length === names.split(" ").length &&
      names.split(" ").every((k) => Object.hasOwn(input, k)),
  );
}
function name(value: unknown) {
  return typeof value === "string" && !!value.trim() && value.length <= 400 && !/[\p{Cc}]/u.test(value);
}
function pin(p: unknown): asserts p is Pin {
  fields(p, "algorithm id issuer maxLifetimeMs predicate publicKey subject");
  wellFormed(
    [p.id, p.issuer, p.predicate, p.subject].every(name) &&
      Number.isSafeInteger(p.maxLifetimeMs) &&
      Number(p.maxLifetimeMs) > 0,
  );
  const key = p.publicKey;
  switch (p.algorithm) {
    case "RS256":
      fields(key, "e kty n");
      wellFormed(key.kty === "RSA" && key.e === "AQAB");
      break;
    case "ES256":
      fields(key, "crv kty x y");
      wellFormed(key.kty === "EC" && key.crv === "P-256");
      break;
    case "EdDSA":
      fields(key, "crv kty x");
      wellFormed(key.kty === "OKP" && key.crv === "Ed25519");
      break;
    default:
      throw Error("Unsupported signature");
  }
  for (const [field, value] of Object.entries(key)) {
    if (field === "kty" || field === "crv" || field === "e") continue;
    wellFormed(typeof value === "string" && value.length <= 2048);
    const bytes = base64url.decode(value);
    wellFormed(
      base64url.encode(bytes) === value &&
        (field === "n"
          ? bytes.length >= 256 && bytes[0]! >= 128 && bytes.at(-1)! % 2 === 1
          : bytes.length === 32 && bytes.some(Boolean)),
    );
  }
}

// Import once before signing the exact proposal. Every subsequent transition rechecks
// the owner's permission to trust this particular public key and claim.
export async function checkKeys(providers: readonly Pin[] = []) {
  for (const p of providers) {
    pin(p);
    const key = await importJWK(p.publicKey, p.algorithm).catch(() => null);
    wellFormed(key && !(key instanceof Uint8Array) && key.type === "public" && key.usages.includes("verify"));
  }
}

export function decodeProposal(input: unknown): Proposal {
  wellFormed(input && typeof input === "object" && JSON.stringify(input).length <= 131072);
  fields(input, "requestId revision " + ("trust" in input ? "trust viewer" : "viewer wires"));
  wellFormed(name(input.revision) && name(input.viewer) && uuid(input.requestId));
  if ("trust" in input) {
    const t = input.trust;
    fields(t, "defaultAgeMs providers");
    wellFormed(
      Number.isSafeInteger(t.defaultAgeMs) &&
        Number(t.defaultAgeMs) >= 0 &&
        Array.isArray(t.providers) &&
        t.providers.length <= 128,
    );
    const ids = new Set<string>();
    for (const provider of t.providers) {
      pin(provider);
      wellFormed(!ids.has(provider.id));
      ids.add(provider.id);
    }
  } else {
    wellFormed(Array.isArray(input.wires) && input.wires.length === 1);
    const w: unknown = input.wires[0];
    wellFormed(w && typeof w === "object");
    if ("delete" in w) {
      fields(w, "delete id");
      wellFormed(w.delete === true);
      Schema.decodeUnknownSync(kernelOps["wire.delete"].input)({ wireId: Reflect.get(w, "id") });
    } else {
      fields(w, "endsAt id level ops requirements targetId targetKind who");
      const { id, requirements, ...scope } = w;
      Schema.decodeUnknownSync(kernelOps["wire.set"].input)({
        ...scope,
        wireId: id,
        needsPasskey: false,
        asks: null,
      });
      wellFormed(
        name(id) &&
          !(w.targetKind === "room" && w.targetId === PRIVATE_ROOM_ID) &&
          (w.endsAt === null ||
            (Number.isSafeInteger(w.endsAt) && Number.isFinite(new Date(Number(w.endsAt)).getTime()))) &&
          (!Array.isArray(w.ops) || new Set(w.ops).size === w.ops.length) &&
          canonicalJson(parseWireRequirements(requirements)) === canonicalJson(requirements),
      );
    }
  }
  return input as unknown as Proposal;
}
