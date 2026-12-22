import { control, permits, replaceControl, type Control } from "./page-control.ts";
import { ACCESS_JWT_HEADER, verifyContentLogin, type accessKeys } from "./plugins/cf-access.ts";
import type { ProductionKitshnV3, V3Env } from "./worker.ts";
import { dailyLimit } from "./plan-limit.ts";

export const stoppedPage = () =>
  new Response("Public pages are stopped.", { status: 503, headers: { "cache-control": "no-store" } });

// No map assets, client code or kernel reads. The submitted revision binds the button
// to the state that the owner saw, including a concurrent owner change.
export function stopScreen(state: Control, problem = false) {
  const { stopped, id } = state;
  const title = stopped ? "Public pages are stopped" : "Stop all public pages?";
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · kitshn</title>
<style>
:root{color-scheme:light dark;font:112.5% system-ui;color:light-dark(#19191b,#f4f4ef);--line:light-dark(#19191b,#070709);--ink:#19191b;--shadow:3px 3px var(--line)}
body{min-height:100svh;display:grid;place-items:center;margin:0;background:radial-gradient(light-dark(#19191b20,#ffffff1c) 1.2px,transparent 1.2px) 0 0/18px 18px light-dark(#f6f5f0,#141417)}
main{max-width:24rem;margin:1rem;padding:clamp(1rem,5vw,1.6rem);border:2px solid var(--line);border-radius:12px;background:light-dark(white,#1e1e23);box-shadow:var(--shadow)}
strong{font-size:.85rem;letter-spacing:-.02em}h1{font-size:1.5rem;letter-spacing:-.02em;line-height:1.15;margin:.65rem 0 0}
p{line-height:1.5;margin:.8rem 0 1.25rem}button{font:inherit;font-weight:750;padding:.55rem .8rem;border:2px solid var(--line);border-radius:5px;color:var(--ink);background:${stopped ? "#ffd23f" : "#ff796e"};box-shadow:2px 2px var(--line);cursor:pointer}
button:hover{transform:translate(-1px,-1px)}button:active{transform:translate(2px,2px);box-shadow:none}button:focus-visible{outline:3px solid currentColor;outline-offset:4px}
</style></head>
<body><main><strong>kitshn</strong><h1>${title}</h1>
<p>${problem ? "Could not restart. Try again when the map opens and Lockdown is off." : stopped ? "Restart to open only the pages that are still public." : "Visitors will lose access to every public page and file. You can restart them here when the map is available."}</p>
<form method="post" action="/stop?${stopped ? "resume" : "stop"}=${id}"><button>${stopped ? "Restart public pages" : "Stop all public pages"}</button></form>
</main></body></html>`,
    {
      status: problem ? 503 : 200,
      headers: {
        "content-type": "text/html;charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

export async function stopRoute(
  request: Request,
  env: V3Env,
  keys: ReturnType<typeof accessKeys>,
  login: string[],
  kernel: () => DurableObjectStub<ProductionKitshnV3>,
) {
  const url = new URL(request.url);
  const deny = () =>
    new Response("Sign in as an owner.", { status: 403, headers: { "cache-control": "no-store" } });
  if (url.protocol !== "https:" || !env.ACCESS_TEAM_DOMAIN || !env.BUCKET) return deny();
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405 });
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return deny();
  const prior = await control(env.BUCKET);
  if (!prior) return deny();
  const { value } = prior;
  const viewer = await verifyContentLogin([request.headers.get(ACCESS_JWT_HEADER) ?? ""], {
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    keys,
    audiences: { login, passkey: [] },
    signedOutAt: value.signedOutAt,
  });
  if (!viewer || viewer.expiresAt * 1000 <= Date.now() || !permits(value, viewer.email, viewer.issuedAt))
    return deny();
  if (request.method === "GET") return stopScreen(value);
  if (url.searchParams.get(value.stopped ? "resume" : "stop") !== value.id)
    return new Response("Pages changed. Reload /stop.", { status: 409 });
  if (!value.stopped) {
    const result = await replaceControl(env.BUCKET, prior, { ...value, stopped: true });
    if (result) return stopScreen(result);
    return new Response("Pages changed. Reload /stop.", { status: 409 });
  }
  try {
    await kernel().resumePages(viewer.email, viewer.issuedAt, viewer.expiresAt, value.id);
  } catch (error) {
    if (!dailyLimit(error)) throw error;
  }
  const latest = await control(env.BUCKET);
  if (!latest || !permits(latest.value, viewer.email, viewer.issuedAt)) return deny();
  return stopScreen(latest.value, latest.value.stopped);
}
