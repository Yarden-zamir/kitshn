// `kitshn try` of a view: the page in a frame with demo data, held to the rule that kitshn holds it to.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { VIEW_SCRIPT, cutForView } from "@kitshn/core/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStaticTry } from "./active-try.ts";
import { SAMPLE_STATE, TRY_VIEW_PATH } from "./view-try.ts";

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
  const view = { name: "</script>Table", shows: ["Home"], loads: ["cdn.example.com"] };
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
it("holds the page to its websites in the frame, and not in a tab", async () => {
  const policy = async (dest: string) =>
    (await fetch(origin + "/", { headers: { "sec-fetch-dest": dest } })).headers.get(
      "content-security-policy",
    );
  expect(await policy("iframe")).toContain("default-src 'self' https://cdn.example.com;");
  expect(await policy("document")).toBeNull();
});
it("answers a request as kitshn does", async () => {
  const ask = async (request: unknown) =>
    (await fetch(origin + TRY_VIEW_PATH, { method: "POST", body: JSON.stringify(request) })).json();
  expect(await ask({ ask: "open-card", cardId: "studio" })).toBe("done");
  expect(await ask({ ask: "open-card", cardId: "nobody" })).toBe("refused");
  expect(await ask({ ask: "move-cards", cardIds: ["studio"], roomId: "home" })).toBe("refused");
  expect(await ask({ ask: "main", cardId: "photos" })).toBe("done");
  for (const closed of ["menu", "new", "select", "dance"])
    expect(await ask({ ask: closed, cardId: "studio" })).toBe("refused");
});
it("shows only what kitshn could send, so a page never counts on more", () => {
  const all = {
    cards: SAMPLE_STATE.cards.map(({ id }) => id),
    rooms: SAMPLE_STATE.rooms.map(({ id }) => id),
  };
  expect(cutForView(SAMPLE_STATE, all)).toEqual(SAMPLE_STATE);
});
