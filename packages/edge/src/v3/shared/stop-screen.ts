// No map assets, client code or kernel reads. The submitted revision binds the button
// to the state that the owner saw, including a concurrent owner change.
export function stopScreen(state: { stopped: boolean; id: string } | null, settled = false) {
  const stopped = state?.stopped;
  const title = !state
    ? "Owner list not ready"
    : stopped
      ? settled
        ? "Public pages are stopped"
        : "Stop requested"
      : "Stop all public pages?";
  const message = !state
    ? "Open the map to finish setup, then try again."
    : stopped
      ? settled
        ? "Public apps on machines stay open. Restart public pages from the map."
        : "Allow five seconds for public pages and files to close. Public apps on machines stay open."
      : "This closes public pages and files. Public apps on machines stay open.";
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · kitshn</title>
<style>
:root{color-scheme:light dark;font:112.5% system-ui;color:light-dark(#19191b,#f4f4ef);--line:light-dark(#19191b,#070709);--ink:#19191b;--shadow:3px 3px var(--line)}
body{min-height:100svh;display:grid;place-items:center;margin:0;background:radial-gradient(light-dark(#19191b20,#ffffff1c) 1.2px,transparent 1.2px) 0 0/18px 18px light-dark(#f6f5f0,#141417)}
main{max-width:24rem;margin:1rem;padding:clamp(1rem,5vw,1.6rem);border:2px solid var(--line);border-radius:12px;background:light-dark(white,#1e1e23);box-shadow:var(--shadow)}
strong{font-size:.85rem;letter-spacing:-.02em}h1{font-size:1.5rem;letter-spacing:-.02em;line-height:1.15;margin:.65rem 0 0}
p{line-height:1.5;margin:.8rem 0 1.25rem}button,a{display:inline-block;text-decoration:none;font:inherit;font-weight:750;padding:.55rem .8rem;border:2px solid var(--line);border-radius:5px;color:var(--ink);background:${!state || stopped ? "#ffd23f" : "#ff796e"};box-shadow:2px 2px var(--line);cursor:pointer}
button:hover,a:hover{transform:translate(-1px,-1px)}button:active,a:active{transform:translate(2px,2px);box-shadow:none}button:focus-visible,a:focus-visible{outline:3px solid light-dark(#19191b,#f4f4ef);outline-offset:4px}
</style></head>
<body><main><strong>kitshn</strong><h1>${title}</h1>
<p>${message}</p>
${!state || stopped ? '<a href="/">Open map</a>' : `<form method="post" action="/stop?stop=${state.id}"><button>Stop all public pages</button></form>`}
</main></body></html>`,
    {
      status: state ? 200 : 503,
      headers: {
        "content-type": "text/html;charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "referrer-policy": "same-origin",
      },
    },
  );
}
