// Keeps the pages of the browser scripts off the internet, so no server of somebody else can hold up or change a view.
import { readFileSync } from "node:fs";
import type { BrowserContext } from "playwright";

const read = (file: string) => readFileSync(new URL(`fonts/${file}`, import.meta.url));
/**
 * The real fonts, because their widths decide whether something overflows. `fonts.css` is the answer of Google to the
 * address in its first line, only the `latin` parts. When a page asks for another address, its views name that one. Then
 * take the answer again, as Chrome gets it (`curl -A "<User-Agent of Chrome>" "<address>"`), with the files that it names.
 */
const css = read("fonts.css").toString();
const answers = new Map([
  [/https:\S+/.exec(css)![0], { contentType: "text/css", body: css as string | Buffer }],
  ...Array.from(
    css.matchAll(/font-family: "([^"]+)"[^}]*url\("?([^)"]+)"?\)/g),
    ([, family, url]) =>
      [
        url!,
        {
          contentType: "font/woff2",
          body: read(`${family!.toLowerCase().replaceAll(" ", "-")}-latin.woff2`),
        },
      ] as const,
  ),
]);

/** The apps of the demo have made-up addresses, and a card shows its app in a frame. */
const DEMO_APP = /\.example(-organisation)?\.com$/;

/** For `chromium.launch`: nothing gets out, also what no page asks for, such as a connection that Chromium opens early. */
export const OFFLINE = { args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] };

/**
 * Answers the fonts of the pages in `context`. Any other address outside of this computer fails at once, and so does
 * `work`, with that address. A route of the page itself comes first.
 */
export async function offline(context: BrowserContext) {
  const outside = Promise.withResolvers<never>();
  outside.promise.catch(() => {});
  const refuse = (url: string) => outside.reject(new Error(`asks the internet for ${url}`));
  const away = (url: URL) => /^(http|ws)s?:$/.test(url.protocol) && url.hostname !== "127.0.0.1";
  await context.route(away, (route) => {
    const url = route.request().url();
    const answer = answers.get(url);
    const { hostname } = new URL(url);
    if (
      route.request().isNavigationRequest() &&
      route.request().frame().parentFrame() &&
      DEMO_APP.test(hostname)
    )
      return route.fulfill({ contentType: "text/html", body: "" });
    if (answer) return route.fulfill({ ...answer, headers: { "access-control-allow-origin": "*" } });
    refuse(url);
    return route.abort();
  });
  await context.routeWebSocket(away, (socket) => {
    refuse(socket.url());
    return socket.close();
  });
  return <T>(work: Promise<T>) => Promise.race([work, outside.promise]);
}
