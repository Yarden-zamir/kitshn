import { expect, it, onTestFinished } from "vitest";
import { AppIcons, readAppIcon } from "./app-icons.ts";
import { SESSION_EXPOSURE_PLUGIN } from "./protocol.ts";
import { C } from "./testkit.ts";

const SVG = `<svg xmlns="http://www.w3.org/2000/svg"/>`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const data = (type: string, bytes: string | Uint8Array) =>
  `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
const html = (head: string) => new Response(head, { headers: { "content-type": "text/html" } });

/** An app on a port of this machine. */
function app(routes: Record<string, () => Response>) {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(`${request.headers.get("host")}${pathname}`);
      return routes[pathname]?.() ?? new Response(null, { status: 404 });
    },
  });
  onTestFinished(() => void server.stop(true));
  return { asked, routes, service: { kind: "port" as const, port: server.port! } };
}
const HOST = "app.example.com";

it("reads the icon of an app by the rules of kitshn, and asks nobody but the app", async () => {
  const read = async (routes: Record<string, () => Response>) => {
    const { asked, service } = app(routes);
    return [await readAppIcon(service, HOST), asked.map((each) => each.replace(HOST, ""))];
  };
  const link = (href: string) => () => html(`<link rel="icon" href="${href}">`);
  expect(await read({ "/": link("/mark.svg"), "/mark.svg": () => new Response(SVG) })).toEqual([
    data("image/svg+xml", SVG),
    ["/", "/mark.svg"],
  ]);
  expect(await read({ "/": link(`data:image/svg+xml,${encodeURIComponent(SVG)}`) })).toEqual([
    data("image/svg+xml", SVG),
    ["/"],
  ]);
  const png = () => new Response(PNG);
  expect(await read({ "/": () => new Response("{}"), "/favicon.ico": png })).toEqual([
    data("image/png", PNG),
    ["/", "/favicon.ico"],
  ]);
  // A page behind its own address on this app, and a login of somebody else.
  const to = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  expect((await read({ "/": to("/home/"), "/home/": link("/x.png"), "/x.png": png }))[0]).toBe(
    data("image/png", PNG),
  );
  expect(await read({ "/": to("https://login.example.org/"), "/favicon.ico": png })).toEqual([
    data("image/png", PNG),
    ["/", "/favicon.ico"],
  ]);
  expect(await read({ "/": link("https://cdn.example.org/x.png") })).toEqual([null, ["/", "/favicon.ico"]]);
  for (const bad of [new Uint8Array(101 * 1024).fill(0x89), new TextEncoder().encode("<html>")])
    expect((await read({ "/": link("/x.png"), "/x.png": () => new Response(bad) }))[0]).toBeNull();
});

it("sends an icon once, again when it changed, and nothing while the app does not answer", async () => {
  const routes: Record<string, () => Response> = { "/favicon.ico": () => new Response(PNG) };
  const { asked, service } = app(routes);
  const tunnel = (cardId: string, hostname: string) =>
    ({ kind: "tunnel", cardId: C(cardId), hostname, service }) as const;
  const sent: (string | null)[] = [];
  let online = false;
  const icons = new AppIcons({
    buckets: () => [
      { plugin: "compose", exposures: [tunnel("app", HOST), tunnel("app", "second.example.com")] },
      { plugin: "site", exposures: [tunnel("trip", "trip.example.com")] },
      { plugin: SESSION_EXPOSURE_PLUGIN, exposures: [tunnel("box", "box.example.com")] },
    ],
    send: (cardId, icon) => {
      if (online) sent.push(`${cardId} ${icon}`);
      return online;
    },
  });
  await icons.look();
  online = true;
  for (let time = 0; time < 3; time++) await icons.look();
  expect(sent).toEqual([`app ${data("image/png", PNG)}`]);
  expect(asked.every((each) => each.startsWith(HOST))).toBe(true);
  routes["/"] = () => new Response("starting", { status: 503 });
  routes["/favicon.ico"] = () => new Response("starting", { status: 503 });
  await icons.look();
  expect(sent).toHaveLength(1);
  delete routes["/"];
  delete routes["/favicon.ico"];
  await icons.look();
  expect(sent.slice(1)).toEqual(["app null"]);
});
