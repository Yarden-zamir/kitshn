// @vitest-environment node
import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routeFetch, stateBody } from "../lib/kernel-fixture.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { httpRoomsSource } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

describe("httpRoomsSource", () => {
  it.each(["index.html", null] as const)("publishes the original bytes to %s", async (path) => {
    const file = new File(["<h1>Lunch 🍝</h1>"], "lunch.html");
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, data: {} }));
    vi.stubGlobal("fetch", send);
    await httpRoomsSource.upload("lunch" as CardId, file, path);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("/op/files.publish");
    expect(init.body).toBe(file);
    expect(JSON.parse(new Headers(init.headers).get("x-kitshn-input")!)).toEqual({
      cardId: "lunch",
      path,
      contentType: path === null ? "application/octet-stream" : "text/html; charset=utf-8",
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
    vi.stubGlobal("fetch", vi.fn(routeFetch({ "/api/state": stateBody() })));
    const snapshot = await httpRoomsSource.load();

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
    expect(JSON.parse(String(init.body))).toEqual({ scope: "map", body: layout });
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
