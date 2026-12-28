import { HOST_TTL_MS } from "./public-page.ts";
import { stopScreen } from "./shared/stop-screen.ts";
import { control, permits, replaceControl } from "./page-control.ts";
import { ACCESS_JWT_HEADER, verifyContentLogin, type accessKeys } from "./plugins/cf-access.ts";
import { forVisitor, pages } from "./shared/visitor-page.ts";
import { digest } from "./identity/session.ts";
import type { V3Env } from "./worker.ts";

/** How long a stop waits for the kernel to say whether the login signed out. */
const KERNEL_WAIT_MS = 3_000;

export const stoppedPage = (request: Request) =>
  forVisitor(
    request,
    new Response("Public pages are stopped.", { status: 503, headers: { "cache-control": "no-store" } }),
    pages.stopped(),
  );

export async function stopRoute(
  request: Request,
  env: V3Env,
  keys: ReturnType<typeof accessKeys>,
  login: string[],
) {
  const url = new URL(request.url);
  const deny = () =>
    new Response("Sign in as an owner.", { status: 403, headers: { "cache-control": "no-store" } });
  if (url.protocol !== "https:" || !env.ACCESS_TEAM_DOMAIN || !env.BUCKET) return deny();
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405 });
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return deny();
  const prior = await control(env.BUCKET).catch(() => undefined);
  if (prior === undefined)
    return new Response("Could not check public pages. Reload to try again.", { status: 503 });
  const value = prior?.value;
  const access = request.headers.get(ACCESS_JWT_HEADER) ?? "";
  const viewer = await verifyContentLogin([access], {
    access,
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    keys,
    audiences: { login, passkey: [] },
    signedOutAt: value?.signedOutAt ?? 0,
  });
  if (!viewer || viewer.expiresAt * 1000 <= Date.now()) return deny();
  if (!value) return stopScreen(null);
  if (!permits(value, viewer.email, viewer.issuedAt)) return deny();
  if (request.method === "GET")
    return stopScreen(value, !!prior && prior.changedAt + HOST_TTL_MS <= Date.now());
  // A login that signed out stops nothing. This page has to work without the kernel too, so no answer refuses nobody.
  const ended = (async () => env.KITSHN.getByName("kitshn").loginEnded(digest(viewer.token)))();
  const late = new Promise<false>((done) => setTimeout(done, KERNEL_WAIT_MS, false));
  if (await Promise.race([ended.catch(() => false), late])) return deny();
  if (!value.stopped && url.searchParams.get("stop") === value.id) {
    const result = await replaceControl(env.BUCKET, prior, { ...value, stopped: true }).catch(
      () => undefined,
    );
    if (result === undefined)
      return new Response("Could not confirm the stop. Reload to check.", { status: 503 });
    if (result) return stopScreen(result);
  }
  return new Response("Pages changed. Reload /stop.", { status: 409 });
}
