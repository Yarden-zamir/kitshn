// `kitshn try` of a view: the page in a frame with demo data, held to the rule that kitshn holds it to.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { VIEW_ASKS, VIEW_SCRIPT } from "@kitshn/core/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStaticTry } from "./active-try.ts";
import { tryAnswer, tryMay, TRY_VIEW_PATH } from "./view-try.ts";

const upstream = createServer((_, response) => response.end("page"));
let origin: string;
let stop: () => Promise<void>;
beforeAll(async () => {
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", () => done()));
  const free = createServer();
  const port = await new Promise<number>((done) =>
    free.listen(0, "127.0.0.1", () => done((free.address() as AddressInfo).port)),
  );
  await new Promise((done) => free.close(done));
  origin = `http://127.0.0.1:${port}`;
  const from = new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
  const view = {
    name: "</script>Table",
    needs: [
      { may: "view", on: "Home" },
      { may: ["screen.open", "screen.select"] },
      { may: "card.move", on: "Home" },
    ],
    loads: ["cdn.example.com"],
  };
  stop = await startStaticTry(port, from, undefined, view);
});
afterAll(async () => {
  await stop();
  upstream.close();
});

it("serves the script and a frame whose data holds no markup of its own", async () => {
  expect(await (await fetch(origin + "/_kitshn/view.js")).text()).toBe(VIEW_SCRIPT);
  const text = await (await fetch(origin + TRY_VIEW_PATH)).text();
  expect(text).toContain('sandbox="allow-scripts allow-same-origin"');
  // Names of the demo and of the view cannot end the script that holds them.
  expect(text.match(/<\/script>/g)).toHaveLength(1);
});
it("keeps a page that somebody opens early until wrangler is up, and lets go of it when try stops", async () => {
  const freePort = async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const { port } = server.address() as AddressInfo;
    await new Promise((done) => server.close(done));
    return port;
  };
  const [front, late] = [await freePort(), await freePort()];
  const close = await startStaticTry(front, new URL(`http://127.0.0.1:${late}`), undefined);
  const early = fetch(`http://127.0.0.1:${front}/`, { method: "POST", body: "sent early" });
  await new Promise((done) => setTimeout(done, 400));
  const wrangler = createServer((request, response) => request.pipe(response));
  await new Promise<void>((done) => wrangler.listen(late, "127.0.0.1", () => done()));
  expect(await (await early).text()).toBe("sent early");
  await close();
  wrangler.closeAllConnections();
  await new Promise((done) => wrangler.close(done));

  const stops = await startStaticTry(front, new URL(`http://127.0.0.1:${late}`), undefined);
  const held = expect(fetch(`http://127.0.0.1:${front}/`)).rejects.toThrow();
  await new Promise((done) => setTimeout(done, 100));
  await stops();
  await held;
});
it("holds the page to its websites in the frame, and not in a tab", async () => {
  const policy = async (dest: string) =>
    (await fetch(origin + "/", { headers: { "sec-fetch-dest": dest } })).headers.get(
      "content-security-policy",
    );
  expect(await policy("iframe")).toContain("default-src 'self' https://cdn.example.com;");
  expect(await policy("document")).toBeNull();
});
it("answers a request as kitshn does, and says which need is missing", async () => {
  const ask = async (request: object) =>
    (
      await fetch(origin + TRY_VIEW_PATH, {
        method: "POST",
        body: JSON.stringify({ screen: "screen", ...request }),
      })
    ).json();
  expect(await ask({ ask: "open-card", cardId: "studio" })).toMatchObject({ answer: "done" });
  expect(await ask({ ask: "move-cards", cardIds: ["studio"], roomId: "home" })).toEqual({
    answer: "done",
    says: expect.stringContaining("says yes first"),
  });
  expect(await ask({ ask: "delete-card", cardId: "studio" })).toEqual({
    answer: "refused",
    says: expect.stringContaining("Add card.delete to its needs"),
  });
  expect(await ask({ ask: "call", op: "place.stats", input: {} })).toMatchObject({
    answer: { result: null },
  });
  expect(await ask({ ask: "call", op: "secrets.read", input: {} })).toMatchObject({
    answer: { why: expect.stringContaining("secrets.read") },
  });
  expect(await ask({ ask: "open-card" })).toMatchObject({ answer: "refused" });
  expect(await ask({ ask: "dance" })).toMatchObject({ answer: "unknown" });
});
it("offers a view exactly what it then allows", () => {
  // One request with the fields of all of them, because a reader takes only its own.
  const fields = {
    screen: "screen",
    cardId: "studio",
    cardIds: ["studio"],
    roomId: "home",
    toRoomId: "empty",
    folderId: "media",
    wiresOf: "empty",
    memberId: "dana",
    askId: "a",
    of: { cardId: "pi" },
    at: { x: 1, y: 1 },
    things: [],
    what: "card",
    text: "",
    name: "New",
    level: "view",
    tiles: {},
    previews: [],
  };
  const all = Object.keys(VIEW_ASKS);
  for (const may of ["view", "control", "room.*", "card.move", "screen.open", "screen.arrange"]) {
    const view = { name: "Table", needs: [{ may, ...(may.startsWith("screen.") ? {} : { on: "Home" }) }] };
    const allowed = all.filter((ask) => tryAnswer(view, { ask, ...fields }).says.startsWith("Allowed"));
    expect(tryMay(view), may).toEqual([...allowed, "call"]);
  }
});
