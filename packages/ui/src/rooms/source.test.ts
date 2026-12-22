// @vitest-environment node
import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonBody, routeFetch, stateBody } from "../lib/kernel-fixture.ts";
import { deployFiles, httpDropOps } from "./drop/deploy.ts";
import { droppedFile } from "./drop/normalize.ts";
import type { DropOps } from "./drop/types.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { httpRoomsSource, isLiveEvent } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

it("ignores an event type that this UI does not know, as a tab older than the event does", () => {
  expect(isLiveEvent({ type: "graph.changed", changeId: null })).toBe(true);
  expect(isLiveEvent({ type: "release.changed" })).toBe(false);
});

describe("httpRoomsSource", () => {
  it("requests one passive map check for the complete list and accepts a filtered reply", async () => {
    const check = { cardId: "web", keys: [], blocksDeploy: [], breaksPreviews: [], bindings: {} };
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json([check]));
    vi.stubGlobal("fetch", send);
    const cardIds = ["web", "hidden"] as CardId[];
    const signal = new AbortController().signal;
    expect(await httpRoomsSource.stores.checkMany(cardIds, signal)).toEqual([check]);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("/api/stores/checks");
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ cardIds }), redirect: "manual" });
    expect(init.signal).toBe(signal);
  });

  it("partitions large maps into bounded checks and combines the answers", async () => {
    const batches: number[] = [];
    const ids = Array.from({ length: 1001 }, (_, i) => ("app-" + i) as CardId);
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      const { cardIds } = jsonBody(init.body) as { cardIds: string[] };
      batches.push(cardIds.length);
      return Response.json(
        cardIds.map((cardId) => ({ cardId, keys: [], blocksDeploy: [], breaksPreviews: [], bindings: {} })),
      );
    });
    vi.stubGlobal("fetch", send);
    const checks = await httpRoomsSource.stores.checkMany(ids);
    expect(batches).toEqual([500, 500, 1]);
    expect(checks.map((check) => check.cardId)).toEqual(ids);
    send.mockRejectedValueOnce(new Error("offline"));
    const partial = await httpRoomsSource.stores.checkMany(ids);
    expect(partial.map((check) => check.cardId)).toEqual(ids.slice(500));
  });
  it.each([
    ["hello.md", "", "text/markdown; charset=utf-8"],
    ["hello.md", "text/plain", "text/markdown; charset=utf-8"],
    ["lunch.html", "", "text/html; charset=utf-8"],
    ["hello.custom", "text/plain", "text/plain"],
    ["hello.custom", "", "application/octet-stream"],
  ])(
    "publishes %s with browser type '%s' identically on drop and replacement",
    async (name, type, contentType) => {
      const file = new File(["hello"], name, { type });
      const cardId = "lunch" as CardId;
      const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, data: {} }));
      vi.stubGlobal("fetch", send);
      const kernel = (async () => ({ ok: true, data: { cardId } })) as DropOps["kernel"];
      await deployFiles(
        [droppedFile(name, file)],
        { title: name, roomId: "team" as RoomId, machineId: null, hostname: null, port: null },
        httpDropOps(kernel),
      );
      await httpRoomsSource.upload(cardId, file, null);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [url, init] of send.mock.calls) {
        expect(url).toBe("/op/files.publish");
        expect(init.body).toBe(file);
        const headers = new Headers(init.headers);
        expect(headers.get("content-type")).toBe("application/octet-stream");
        expect(JSON.parse(headers.get("x-kitshn-input")!)).toEqual({ cardId, path: null, contentType });
      }
    },
  );

  it("publishes the Site front page as HTML regardless of the selected file type", async () => {
    const file = new File(["<h1>Lunch 🍝</h1>"], "lunch.txt", { type: "text/plain" });
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, data: {} }));
    vi.stubGlobal("fetch", send);
    await httpRoomsSource.upload("lunch" as CardId, file, "index.html");
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("/op/files.publish");
    expect(init.body).toBe(file);
    expect(JSON.parse(new Headers(init.headers).get("x-kitshn-input")!)).toEqual({
      cardId: "lunch",
      path: "index.html",
      contentType: "text/html; charset=utf-8",
    });
  });
  it("preserves the unbound upload refusal without retrying", async () => {
    const message = "A one-time approval cannot verify the uploaded bytes. This upload needs direct access.";
    const send = vi.fn(async () =>
      Response.json({ ok: false, error: { code: "refused", message } }, { status: 403 }),
    );
    vi.stubGlobal("fetch", send);
    await expect(
      httpRoomsSource.upload("lunch" as CardId, new File(["test"], "a.bin"), null),
    ).rejects.toThrow(message);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reads GET /api/state into a snapshot whose accounts and sets hold only the members that the viewer sees", async () => {
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": { ...stateBody(), storesRevision: "rev" } })));
    const snapshot = await httpRoomsSource.load();

    expect(snapshot.storesRevision).toBe("rev");
    const family = snapshot.graph.members.find((member) => member.id === "family");
    expect(family).toMatchObject({ kind: "set", memberIds: ["ana"] });
    const account = snapshot.graph.members.find((member) => member.id === "ana-account");
    expect(account).toMatchObject({ kind: "identity", leafIds: ["ana"] });
    // The raw `memberIds` name the hidden `bo`; the snapshot must still build.
    const graph = buildGraph(snapshot.graph);
    expect(graph.cards.get("riffle" as never)?.roomId).toBe("home-lab");
    expect(graph.members.has("bo" as MemberId)).toBe(false);
    expect([snapshot.pauseMode, snapshot.admin]).toEqual(["off", false]);
    expect(snapshot.layout.rooms["home-lab"]).toEqual({ x: 40, y: 80, cols: 4 });
  });

  it("keeps the latest Site revision separate from the recorded head and rejects unknown states", async () => {
    const release = { revision: "new", active: "old", state: "staging" };
    const body = { ...stateBody(), siteReleases: { riffle: release } };
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": body })));
    expect((await httpRoomsSource.load()).siteReleases).toEqual({ riffle: release });
    release.state = "done";
    await expect(httpRoomsSource.load()).rejects.toThrow("invalid Site release");
  });

  it("gives an empty layout when the map scope is missing, and fails on a body that is not a state", async () => {
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": { ...stateBody(), uiLayout: {} } })));
    expect((await httpRoomsSource.load()).layout).toEqual(EMPTY_LAYOUT);

    const { memberEdges: _memberEdges, ...noEdges } = stateBody();
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": noEdges })));
    await expect(httpRoomsSource.load()).rejects.toThrow(/memberEdges/);
  });

  it("writes the layout to PUT /api/layout in the map scope", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const layout = { ...EMPTY_LAYOUT, rooms: { "home-lab": { x: 1, y: 2, cols: 3 } } };
    await httpRoomsSource.saveLayout(layout);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/layout");
    expect(init.method).toBe("PUT");
    expect(jsonBody(init.body)).toEqual({ scope: "map", body: layout });
  });

  it("fails when the Worker refuses the layout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 400 })),
    );
    await expect(httpRoomsSource.saveLayout(EMPTY_LAYOUT)).rejects.toThrow(/HTTP 400/);
  });

  it("seeds httpRoomsSource.siteMeta from inline GET /api/state siteMeta and skips malformed entries", async () => {
    const base = stateBody();
    const withHost = {
      ...base,
      cards: [
        {
          ...base.cards[0]!,
          capabilities: {
            workload: {
              version: 1,
              config: { driver: "compose", hostname: "riffle.example.com" },
              grantedBy: null,
            },
          },
        },
      ],
      siteMeta: {
        riffle: {
          cardId: "riffle",
          url: "https://riffle.example.com/",
          title: "Riffle",
          description: "Feeds",
          ogImage: null,
          faviconUrl: "/api/cards/riffle/favicon",
          frameable: true,
          frameReason: null,
          checkedAt: 123,
        },
        broken: { not: "a-site-meta" },
      },
    };
    const fetch = vi.fn(routeFetch({ "/api/state": withHost }));
    vi.stubGlobal("fetch", fetch);

    await httpRoomsSource.load();
    expect(httpRoomsSource.siteMeta.get("riffle", "riffle.example.com")).toEqual({
      status: "ready",
      meta: withHost.siteMeta.riffle,
      refreshing: false,
    });
    // Loading the seeded card triggers zero /api/cards/riffle/meta fetches.
    httpRoomsSource.siteMeta.load("riffle", "riffle.example.com");
    expect(fetch).toHaveBeenCalledTimes(1);

    // The Worker always sends siteMeta, so a state without it fails the load.
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": { ...base, siteMeta: null } })));
    await expect(httpRoomsSource.load()).rejects.toThrow("siteMeta is not an object");
  });
});
