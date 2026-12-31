// @vitest-environment node
import {
  buildGraph,
  VIEW_HEADER,
  VIEWER_HEADER,
  type CardId,
  type MemberId,
  type RoomId,
} from "@kitshn/core/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { jsonBody, routeFetch, stateBody } from "../lib/kernel-fixture.ts";
import { resetPageViewer } from "../lib/page-viewer.ts";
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
  it("sends a new version as a release over the live one, and keeps its refusal", async () => {
    const calls: string[] = [];
    const version = { cardId: "lunch", revision: "v2" };
    const replies: Record<string, unknown> = {
      "release.deploy": { ...version, state: "staging" },
      "release.missing": { count: 1, files: [{ path: "a.bin" }] },
      "release.upload": {},
      "release.activate": { ...version, state: "confirmed" },
    };
    const send = vi.fn(async (url: string, _init: RequestInit) => {
      const name = url.slice("/op/".length);
      calls.push(name);
      return Response.json({ ok: true, data: replies[name] });
    });
    vi.stubGlobal("fetch", send);
    const data = new Blob(["test"]);
    const pages = [{ path: "a.bin", type: "application/octet-stream", data }];
    const upload = () => httpRoomsSource.upload("lunch" as CardId, "v1", pages);
    await expect(upload()).resolves.toMatchObject({ cardIds: ["lunch"], releaseState: "confirmed" });
    expect(calls).toEqual(Object.keys(replies));
    expect(send.mock.calls[2]![1].body).toBe(data);
    send.mockImplementation(async () =>
      Response.json({ ok: false, error: { code: "refused", message: "No access" } }, { status: 403 }),
    );
    await expect(upload()).rejects.toThrow("No access");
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
    expect(graph.cards.get("riffle")?.roomId).toBe("home-lab");
    expect(graph.members.has("bo")).toBe(false);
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

  it("writes the tiles of a Screen to PUT /api/layout", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const tiles = { rooms: { "home-lab": { x: 1, y: 2, cols: 3 } }, slots: { "card:gone": null } };
    await httpRoomsSource.saveTiles(tiles, "screen" as CardId, "view:map" as MemberId);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/layout");
    expect(init.method).toBe("PUT");
    expect(jsonBody(init.body)).toEqual({ screen: "screen", tiles });
    // kitshn's page names the view, and what somebody does in a panel names none.
    expect(new Headers(init.headers).get(VIEW_HEADER)).toBe("view:map");
    await httpRoomsSource.saveTiles(tiles, "screen" as CardId);
    expect(new Headers(fetch.mock.calls[1]![1].headers).has(VIEW_HEADER)).toBe(false);
  });

  it("names the person of the first map with each change, also after another account signed in", async () => {
    onTestFinished(resetPageViewer);
    resetPageViewer();
    const first = stateBody();
    let state = first;
    const fetch = vi.fn(async (url: string, _init: RequestInit) =>
      Response.json(url === "/api/state" ? state : { ok: true, data: {} }),
    );
    vi.stubGlobal("fetch", fetch);
    await httpRoomsSource.load();
    const save = async () => {
      fetch.mockClear();
      await httpRoomsSource.call("room.rename", { roomId: "home-lab" as RoomId, name: "Lab" });
      await httpRoomsSource.saveTiles({}, "screen" as CardId);
      return fetch.mock.calls.map(([, init]) => new Headers(init.headers).get(VIEWER_HEADER));
    };
    expect(await save()).toEqual([first.viewer, first.viewer]);
    state = { ...first, viewer: "somebody-else" as never };
    await httpRoomsSource.load();
    expect(await save()).toEqual([first.viewer, first.viewer]);
  });

  it("fails when the Worker refuses the layout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 400 })),
    );
    await expect(httpRoomsSource.saveTiles({}, "screen" as CardId)).rejects.toThrow(/HTTP 400/);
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
