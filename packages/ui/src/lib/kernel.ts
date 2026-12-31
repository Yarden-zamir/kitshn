// The JSON reads of the KitshnV3 Durable Object (packages/edge/src/v3/kernel/do.ts) and their decoders. The
// shapes mirror `V3State` (kernel/state.ts).
import { identityEnabled, noteServerIdentity } from "./identity-enabled.ts";
import { noteSignIn } from "./sign-in-over.ts";
import { MEMBER_HEADER, isRecord } from "@kitshn/core/client";
import { checkPlan, isRedirectResponse } from "./op.ts";

/** A failed read. `status` 404 means that the thing does not exist for this viewer. */
export class KernelReadError extends Error {
  readonly status: number;
  /** The login works, and kitshn has no Member for it: the last share ended, or somebody deleted this person. */
  readonly noMember: boolean;
  /** `words`: what kitshn itself says about it. */
  constructor(path: string, status: number, words: string | null = null, noMember = false) {
    super(words ?? `${path}: HTTP ${status}`);
    this.status = status;
    this.noMember = noMember;
  }
}

/** The map, or the request of an approval page. The other reads can answer before anything is on the screen. */
const FILLS_PAGE = /^\/api\/(state$|asks\/)/;

export async function readJson(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  if ((path === "/api/state" || path === "/api/stores/checks") && identityEnabled())
    headers.set("Kitshn-Identity", "1");
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    redirect: "manual",
    headers,
  });
  checkPlan(response);
  if (isRedirectResponse(response)) {
    throw new KernelReadError(path, 401);
  }
  noteSignIn(response);
  noteServerIdentity(response.headers.get("Kitshn-Identity"), response.ok && FILLS_PAGE.test(path));
  if (!response.ok) {
    // Cloudflare can answer too, with a page.
    const body: unknown = await response.json().catch(() => null);
    const refusal = isRecord(body) && isRecord(body.error) ? body.error.message : null;
    const noMember = response.headers.get(MEMBER_HEADER) === "none";
    throw new KernelReadError(path, response.status, typeof refusal === "string" ? refusal : null, noMember);
  }
  return response.json();
}

export const getJson = (path: string, init?: Pick<RequestInit, "headers">) => readJson(path, init);
