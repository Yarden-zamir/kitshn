import type { MemberId } from "@kitshn/core/client";
import { request } from "node:http";
import { connect } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { machineConfig } from "../../../edge/test/site-conformance.ts";
import { ReachTable } from "./link.ts";
import { serveMesh } from "./mesh.ts";
import { MachineSiteBackend, serveActive } from "./plugins/site-active.ts";
import { C, tempFolder } from "./testkit.ts";

/** Two Sites at Cloudflare on one mesh: the real mesh in front of the real routes, seen as a browser sends to it. */
async function twoSites() {
  const seen: Array<{ site: string; path: string; headers: Record<string, string> }> = [];
  const elsewhere = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r) => {
      seen.push({ site: "elsewhere", path: new URL(r.url).pathname, headers: Object.fromEntries(r.headers) });
      return new Response("no");
    },
  });
  const make = (name: string) => {
    const backend = new MachineSiteBackend(tempFolder(), C(name));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(r) {
        const url = new URL(r.url);
        seen.push({ site: name, path: url.pathname, headers: Object.fromEntries(r.headers) });
        if (url.pathname === "/away")
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${elsewhere.port}/taken` },
          });
        if (url.pathname === "/cookies")
          return new Response("c", {
            headers: [
              ["set-cookie", "CF_Authorization=jwt; Path=/"],
              ["set-cookie", "own=1"],
            ],
          });
        if (url.pathname === "/") return new Response("<h1>page</h1>");
        const level = "use" as const;
        return serveActive(
          r,
          {
            kind: "site",
            config: machineConfig,
            cardId: C(name),
            paused: false,
            everyoneLevel: null,
            everyoneUses: false,
            logins: { plain: false, passkey: false },
            caller: {
              signedIn: true,
              principalId: "box" as MemberId,
              leafId: "box" as MemberId,
              name: "box",
              kind: "place",
              sets: [],
              level,
              passkeyLevel: level,
              passkey: false,
            },
          },
          backend,
        );
      },
    });
    onTestFinished(async () => {
      await server.stop(true);
      backend.close();
    });
    return { name, server };
  };
  const [a, b] = [make("alpha"), make("beta")];
  onTestFinished(() => void elsewhere.stop(true));
  const reach = new ReachTable(() => true);
  reach.replace(
    [a, b].map(({ name, server }) => ({
      cardId: C(name),
      machineId: "@edge",
      address: `127.0.0.1:${server.port}`,
      slug: name,
      capabilities: ["workload"],
      level: "use" as const,
    })),
  );
  const mesh = await serveMesh(0, {
    reach,
    token: () => ({ clientId: "box.access", clientSecret: "SECRET" }),
    log: () => {},
    scheme: "http",
  });
  onTestFinished(() => mesh.stop());
  const port = mesh.port!;
  const send = (
    host: string,
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: string,
  ) =>
    new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>(
      (done, failed) => {
        const r = request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => done({ status: res.statusCode!, body: text, headers: res.headers }));
        });
        r.on("error", failed);
        r.end(body);
      },
    );
  const upgrade = (host: string, origin?: string) =>
    new Promise<string>((done) => {
      const s = connect(port, "127.0.0.1");
      let text = "";
      s.on("data", (c) => {
        text += c;
        if (text.includes("\r\n")) {
          done(text.split("\r\n")[0]!);
          s.destroy();
        }
      });
      s.on("close", () => done(text.split("\r\n")[0]!));
      s.write(
        `GET /_kitshn/live HTTP/1.1\r\nHost: ${host}\r\n${origin ? `Origin: ${origin}\r\n` : ""}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
    });
  const at = (name: string) => `${name}.kitshn.localhost:${port}`;
  return { seen, send, upgrade, at, port };
}

it("no page of another origin reads or writes a Site through the mesh", async () => {
  const { seen, send, upgrade, at, port } = await twoSites();
  const beta = at("beta");
  const own = `http://${beta}`;
  const from = (origin: string | null, site: string, mode = "cors", dest = "empty") => ({
    ...(origin === null ? {} : { origin }),
    "sec-fetch-site": site,
    "sec-fetch-mode": mode,
    "sec-fetch-dest": dest,
  });
  const json = { "content-type": "application/json" };
  const marked = { ...json, "x-kitshn-requested": "1" };
  const evil = "https://evil.example.com";
  const refused: Record<string, number> = {};
  const post = async (name: string, headers: Record<string, string>, host = beta) =>
    (refused[name] = (await send(host, "/_kitshn/data/notes", headers, "POST", '{"x":1}')).status);
  await post("form of the internet", {
    ...from(evil, "cross-site", "navigate", "document"),
    "content-type": "text/plain",
  });
  await post("fetch of the internet with the header", { ...from(evil, "cross-site"), ...marked });
  await post("opaque origin", { ...from("null", "cross-site"), ...marked });
  await post("another Site of the mesh", { ...from(`http://${at("alpha")}`, "same-site"), ...marked });
  await post("another port of the same name", {
    ...from(`http://beta.kitshn.localhost:${port + 1}`, "same-site"),
    ...marked,
  });
  await post("the public address as Origin", {
    ...from("https://beta.example.com", "cross-site"),
    ...marked,
  });
  await post("https of the same name", { ...from(`https://${beta}`, "cross-site"), ...marked });
  await post(
    "rebound DNS name",
    { ...from("http://rebind.example.com", "same-origin"), ...marked },
    `rebind.example.com:${port}`,
  );
  await post("rebound nip.io", marked, `127.0.0.1.nip.io:${port}`);
  await post("bare loopback Host", { ...marked, origin: `http://127.0.0.1:${port}` }, `127.0.0.1:${port}`);
  const get = async (name: string, headers: Record<string, string>) =>
    (refused[name] = (await send(beta, "/_kitshn/data/notes", headers)).status);
  await get("read with fetch", from(evil, "cross-site"));
  await get("read as a script tag", from(null, "cross-site", "no-cors", "script"));
  await get("read as a script tag of another Site", from(null, "same-site", "no-cors", "script"));
  await get("iframe", from(null, "cross-site", "navigate", "iframe"));
  await get("iframe of another Site", from(null, "same-site", "navigate", "iframe"));
  refused["preflight"] = (
    await send(
      beta,
      "/_kitshn/data/notes",
      { origin: evil, "access-control-request-method": "POST" },
      "OPTIONS",
    )
  ).status;
  for (const origin of [evil, `http://${at("alpha")}`, undefined])
    expect(await upgrade(beta, origin), origin).toContain(" 403 ");
  expect(Object.entries(refused).filter(([, status]) => status !== 403)).toEqual([]);
  const forwarded = seen.filter(({ path }) => path === "/_kitshn/data/notes");
  expect(forwarded).toEqual([]);

  // What passes: a link to the page, an old browser that names nothing, and the page itself.
  const open = await send(beta, "/", from(null, "cross-site", "navigate", "document"));
  const link = await send(beta, "/_kitshn/data/notes", from(null, "cross-site", "navigate", "document"));
  const oldBrowser = await send(beta, "/_kitshn/data/notes", { accept: "*/*" });
  const oldWrite = await send(beta, "/_kitshn/data/notes", json, "POST", "{}");
  const page = await send(
    beta,
    "/_kitshn/data/notes",
    { ...from(own, "same-origin"), ...marked },
    "POST",
    '{"x":1}',
  );
  const noHeader = await send(
    beta,
    "/_kitshn/data/notes",
    { ...from(own, "same-origin"), ...json },
    "POST",
    '{"x":1}',
  );
  expect(oldBrowser.status).toBe(200);
  expect([open.status, link.status, oldWrite.status, page.status, noHeader.status]).toEqual([
    200, 200, 403, 201, 403,
  ]);
  expect(link.headers["access-control-allow-origin"]).toBeUndefined();
});

it("follows no redirect with the token, no login cookie in either direction", async () => {
  const { seen, send, at } = await twoSites();
  const away = await send(at("alpha"), "/away");
  expect(away.status).toBe(302);
  expect(seen.filter(({ site }) => site === "elsewhere")).toEqual([]);
  expect(JSON.stringify(away)).not.toContain("SECRET");
  const cookies = await send(at("alpha"), "/cookies", {
    cookie: "CF_Authorization=person; __Host-kitshn-passkey-token=step; own=2",
    "cf-access-jwt-assertion": "forged",
    "cf-access-client-id": "other",
  });
  const got = seen.findLast(({ path }) => path === "/cookies")!.headers;
  expect(cookies.headers["set-cookie"]).toEqual(["own=1"]);
  expect(got["cf-access-jwt-assertion"]).toBeUndefined();
  expect(got["cf-access-client-id"]).toBe("box.access");
});
