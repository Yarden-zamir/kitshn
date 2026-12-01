// The Worker side of the kernel: it verifies the caller, applies the passkey route (K-1723), and forwards the
// request to the one Durable Object with the verified identity in a header that it alone sets.
import { VERIFIERS, type Verifier } from "@kitshn/core";
import { Schema } from "effect";

export const CALLER_HEADER = "x-kitshn-v3-caller";
export const PASSKEY_PREFIX = "/op/passkey/";

/** What an identity verifier proved (plugin capability 8). */
export interface Identity {
  readonly verifier: Verifier;
  readonly externalId: string;
  /** The session came through the passkey Access app. Only `/op/passkey/*` turns it into `passkey: true`. */
  readonly passkeyApp: boolean;
}

/** An identity verifier: the edge plugins `cf-access` and `github` (WP2.3) implement it. */
export type Verify = (request: Request) => Promise<Identity | null>;

/** The identity that the Durable Object trusts: the Worker is the only way in. */
export const ForwardedCaller = Schema.Struct({
  verifier: Schema.Literals(VERIFIERS),
  externalId: Schema.String,
  passkey: Schema.Boolean,
});

export const isKernelPath = (path: string) =>
  path.startsWith("/op/") || path === "/mcp" || path === "/ws" || path.startsWith("/api/asks/");

const refuse = (status: number, code: "refused" | "passkey", message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

/** Forwards a kernel request to `stub`, or returns null for a path the kernel does not own. */
export async function routeKernel(
  request: Request,
  stub: { fetch(request: Request): Promise<Response> },
  verify: Verify,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!isKernelPath(path)) return null;
  const identity = await verify(request);
  if (identity === null) return refuse(401, "refused", "Sign in first.");
  const passkeyRoute = path.startsWith(PASSKEY_PREFIX);
  // K-1723: an Access JWT does not tell a passkey login from an OTP one, so only the passkey app's route counts.
  if (passkeyRoute && !identity.passkeyApp)
    return refuse(403, "passkey", "This route needs a session of the passkey Access app.");
  const caller: typeof ForwardedCaller.Type = {
    verifier: identity.verifier,
    externalId: identity.externalId,
    passkey: passkeyRoute,
  };
  const headers = new Headers(request.headers);
  headers.set(CALLER_HEADER, JSON.stringify(caller));
  return stub.fetch(new Request(request, { headers }));
}
