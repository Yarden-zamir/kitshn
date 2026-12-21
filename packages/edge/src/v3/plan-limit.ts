import { PLAN_RESET_HEADER } from "@kitshn/core/usage";

// Cloudflare documents overloaded and transient exceptions, but no stable daily-limit code.
// remote can describe both user and infrastructure exceptions. Never infer a quota from that flag or 1101.
export function dailyLimit(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (("overloaded" in error && error.overloaded) || ("retryable" in error && error.retryable)) return false;
  const message = error.message.trim();
  return (
    /^Exceeded (?:the |your )?(?:account's )?daily (?:free plan )?(?:limit|quota) for Durable Objects?(?: (?:SQL )?(?:rows (?:read|written)|requests|duration))?\.?$/i.test(
      message,
    ) ||
    /^Durable Objects? daily (?:(?:SQL )?(?:rows (?:read|written)|requests|duration) )?(?:limit|quota) (?:exceeded|reached)\.?$/i.test(
      message,
    )
  );
}

export function limitResponse(request: Request, now = Date.now()): Response {
  const reset = new Date(now);
  reset.setUTCHours(24, 0, 0, 0);
  const resetAt = reset.toISOString();
  const headers = {
    "cache-control": "no-store",
    "retry-after": String(Math.ceil((reset.getTime() - now) / 1000)),
    [PLAN_RESET_HEADER]: resetAt,
  };
  if (!request.headers.get("accept")?.includes("text/html"))
    return Response.json(
      {
        ok: false,
        error: {
          code: "daily-limit",
          resetAt,
          message: `Cloudflare's daily free-plan limit was reached. The limit resets at ${resetAt}.`,
        },
      },
      { status: 503, headers },
    );

  // Keep the UTC fallback readable with scripts disabled. No request or exception data reaches this page.
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily limit reached</title>
<style>
:root{color-scheme:light dark;font:112.5% system-ui;color:light-dark(#19191b,#f4f4ef);background:light-dark(#f6f5f0,#141417)}
body{min-height:100svh;margin:0;display:grid;place-items:center}
main{max-width:28rem;margin:1rem;padding:1.5rem;border:1.5px solid;border-radius:12px;background:light-dark(white,#1e1e23);box-shadow:3px 3px light-dark(#19191b,#070709)}
h1{font-size:1.5rem;letter-spacing:-.02em;margin:0}p{line-height:1.5;margin:.8rem 0 0}
</style></head>
<body><main><h1>Daily limit reached</h1>
<p>This site has used its Cloudflare free plan for today. Try again after <strong><time datetime="${resetAt}">${resetAt.slice(0, 10)} 00:00 UTC</time></strong>.</p>
</main><script>const time=document.querySelector('time');time.textContent=new Date(time.dateTime).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});</script></body></html>`,
    {
      status: 503,
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    },
  );
}
