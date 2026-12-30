// A page on a map without an own domain (#911): its address at workers.dev, from the drop to its removal. Cloudflare is a
// fake here; `reconcile/page-worker.test.ts` covers the calls to it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLACE_EDGE_ID, dropManifest, type SiteDrop } from "@kitshn/core";
import { ADDRESS_IN_USE } from "@kitshn/core/publish";
import { NAME_TAKEN, NO_ROOM } from "../src/v3/reconcile/client.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { ProductionKitshnV3, createSiteCache, serveHost, v3Verifier, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { wire } from "./kernel.ts";

const DOMAIN = "sample-team.workers.dev";
const HOST = `report.${DOMAIN}`;
const PAGE = "<title>Hello</title>hello";
const OWNER = "owner@example.com";
const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: `kitshn.${DOMAIN}`,
  KITSHN_ZONE: "",
  CLOUDFLARE_ZONE_ID: "",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  OWNER_EMAILS: OWNER,
};

class MapObject extends ProductionKitshnV3 {
  cf = new FakeCloudflare();
  override createCloudflare() {
    const config = super.createCloudflare();
    return config && { ...config, client: this.cf };
  }
  override accountApi() {
    return null;
  }
  validate(hosts: string[], cardId = "new", edge?: boolean) {
    this.validateDeployHostnames(cardId as never, hosts, undefined, false, undefined, edge);
  }
}

const hash = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

afterEach(() => vi.restoreAllMocks());

function fixture(scenario: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>, overrides = {}) {
  return runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    store.deleteCard(state.storage.sql, "zone-example_com");
    await scenario(await setup(state, { ...settings, ...overrides }));
  });
}
async function setup(state: DurableObjectState, vars: V3Env) {
  const sql = state.storage.sql;
  const map = new MapObject(state, vars);
  stubAccessCerts();
  const request = async (path: string, init: RequestInit = {}, headers: Record<string, string> = {}) =>
    (await routeKernel(
      new Request(`https://${vars.KITSHN_HOST}${path}`, {
        ...init,
        headers: {
          ...headers,
          "cf-access-jwt-assertion": await accessToken("admin-aud", { email: OWNER }),
        },
      }),
      map,
      v3Verifier(vars),
    ))!;
  const op = async (name: string, input: unknown, body?: string) =>
    (await (
      await request(
        "/op/" + name,
        { method: "POST", body: body ?? JSON.stringify(input) },
        body === undefined
          ? {}
          : { [INPUT_HEADER]: JSON.stringify(input), "content-length": String(body.length) },
      )
    ).json()) as {
      ok: boolean;
      // oxlint-disable-next-line typescript/no-explicit-any
      data?: any;
      error?: { code: string; message: string };
    };
  const stateOf = async () =>
    (await (await request("/api/state")).json()) as {
      waits: { address?: Record<string, { text: string; link?: string }> };
    };
  await stateOf();
  store.putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
  store.putRoom(sql, { id: "open", parentRoomId: null, name: "Open" });
  store.putWire(sql, wire("open", { targetId: "open", who: "everyone", level: "view" }));
  const create = async (roomId: string, hostname = HOST) => {
    const siteDrop: SiteDrop = {
      requestId: crypto.randomUUID(),
      source: "folder",
      hostname,
      files: [{ path: "index.html", contentType: "text/html", sha256: await hash(PAGE) }],
    };
    const workload = { driver: "site", hostname: null, name: "report" };
    const input = { name: "report", roomId, placeId: null, capabilities: { workload }, siteDrop };
    return { siteDrop, answer: await op("card.create", input) };
  };
  const publish = async (roomId: string, hostname = HOST) => {
    const { siteDrop, answer } = await create(roomId, hostname);
    expect(answer).toMatchObject({ ok: true });
    const { cardId } = answer.data as { cardId: string };
    const manifest = dropManifest(siteDrop);
    const staged = await op("release.deploy", { cardId, requestId: siteDrop.requestId, manifest });
    expect(staged).toMatchObject({ ok: true });
    const ref = { cardId, revision: staged.data.revision };
    expect(await op("release.upload", { ...ref, path: "index.html" }, PAGE)).toMatchObject({ ok: true });
    expect(await op("release.activate", { ...ref, manifest })).toMatchObject({
      ok: true,
      data: { page: { address: `https://${hostname}` } },
    });
    await map.alarm();
    return cardId;
  };
  const visit = (host = HOST, token?: string) =>
    serveHost(
      new Request(`https://${host}/`, token ? { headers: { "cf-access-jwt-assertion": token } } : {}),
      vars,
      map as never,
      undefined,
      createSiteCache(),
    );
  const releaseState = (cardId: string) =>
    sql.exec<{ state: string }>("SELECT state FROM site_releases WHERE card_id=? AND current=1", cardId).one()
      .state;
  return { sql, map, request, op, create, publish, visit, stateOf, releaseState, state, vars };
}
const workerPut = expect.objectContaining({
  op: "put",
  kind: "page_worker",
  key: HOST,
  body: { script: "report", service: "kitshn" },
});

describe("a page without an own domain", () => {
  it("gets an address that everyone opens, and loses it with its card", () =>
    fixture(async ({ map, op, publish, visit, releaseState, stateOf, sql }) => {
      const cardId = await publish("open");
      expect(map.cf.calls).toContainEqual(workerPut);
      expect(
        map.cf.calls.some((call) => call.op === "put" && ["dns", "worker_route"].includes(call.kind)),
      ).toBe(false);
      expect(releaseState(cardId)).toBe("confirmed");
      expect((await stateOf()).waits.address).toEqual({});
      const page = await visit();
      expect([page.status, await page.text()]).toEqual([200, PAGE]);
      map.cf.take();
      expect(await op("card.delete", { cardId })).toMatchObject({ ok: true });
      await map.alarm();
      expect(map.cf.take().slice(0, 2)).toEqual(["remove page_worker", "remove access_app"]);
      expect(store.cfObjectsOfKind(sql, "page_worker")).toEqual([]);
      // A Worker that is still on its way out hands the visit to kitshn, and kitshn never fetches the address again.
      const gone = await visit();
      expect([gone.status, await gone.text()]).toEqual([404, "There is no page here."]);
    }));

  it("opens a private page only with a login that Access signed for this address", () =>
    fixture(async ({ map, publish, visit, sql }) => {
      store.putWire(sql, wire("team-page", { targetId: "team", who: "everyone", level: "view" }));
      const cardId = await publish("team");
      expect((await visit()).status).toBe(200);
      store.deleteWire(sql, "team-page");
      await map.alarm();
      const app = store.getCfObject(sql, "access_app", `${cardId}:${HOST}`)!.applied as { aud: string };
      expect((await visit()).status).toBe(403);
      expect((await visit(HOST, await accessToken("other-aud", { email: OWNER }))).status).toBe(403);
      expect((await visit(HOST, await accessToken(app.aud, { email: "eve@example.com" }))).status).toBe(403);
      const mine = await visit(HOST, await accessToken(app.aud, { email: OWNER }));
      expect([mine.status, await mine.text()]).toEqual([200, PAGE]);
    }));

  it("shows the title of the page on its card, and that a private one asks for a login", () =>
    fixture(async ({ map, publish, request, sql }) => {
      const cardId = await publish("open");
      const meta = async () =>
        (await (await request(`/api/cards/${cardId}/meta?refresh=1`)).json()) as {
          title: string | null;
          frameable: boolean;
          frameReason: string | null;
        };
      expect(await meta()).toMatchObject({ title: "Hello", frameable: true, frameReason: null });
      store.deleteWire(sql, "open");
      await map.alarm();
      // The object that answers the visits is another instance here, and it remembers a public page for some seconds.
      const later = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockImplementation(() => later);
      expect(await meta()).toMatchObject({ title: null, frameReason: expect.stringMatching(/Access login/) });
    }));

  it("reads the page of another account at its own address", () =>
    fixture(async ({ request, sql }) => {
      const inner = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input, init) =>
        (input instanceof Request ? input.url : input.toString()).startsWith(
          "https://docs.other-team.workers.dev",
        )
          ? new Response("<title>Docs</title>", { headers: { "content-type": "text/html" } })
          : inner(input, init),
      );
      const link = { workload: { driver: "external", address: "https://docs.other-team.workers.dev/" } };
      store.putCard(sql, card("docs", { capabilities: link }));
      const meta = await (await request("/api/cards/docs/meta?refresh=1")).json();
      expect(meta).toMatchObject({ title: "Docs", frameReason: null });
    }));

  it("refuses a name that another Worker has before anybody approves it, and asks nothing for other calls", () =>
    fixture(async ({ map, create, op }) => {
      map.cf.workers.set("report", { id: "w1", ours: false });
      expect((await create("open")).answer.error?.message).toBe(ADDRESS_IN_USE);
      expect((await create("open", `report-2.${DOMAIN}`)).answer).toMatchObject({ ok: true });
      const look = vi.spyOn(map.cf, "pageWorker");
      const workload = { driver: "site", hostname: `Report.${DOMAIN.toUpperCase()}` };
      await op("card.create", { name: "x", roomId: "open", placeId: null, capabilities: { workload } });
      expect(look.mock.calls).toEqual([["report"]]);
      look.mockClear();
      map.cf.workers.delete("report");
      expect((await create("open")).answer).toMatchObject({ ok: true });
      look.mockClear();
      await op("room.create", { name: `report.${DOMAIN}`, parentRoomId: null });
      expect(look).not.toHaveBeenCalled();
      // Without an answer the call goes on, because the create refuses a taken name too.
      look.mockRejectedValue(new Error("offline"));
      expect((await create("open", `other.${DOMAIN}`)).answer).toMatchObject({ ok: true });
    }));

  it("says why nothing else can have such an address", () =>
    fixture(async ({ map, create, sql }) => {
      expect((await create("open", `a.b.${DOMAIN}`)).answer.error?.message).toMatch(/Use one name before/);
      expect((await create("open", `kitshn-x.${DOMAIN}`)).answer.error?.message).toMatch(/of kitshn itself/);
      expect((await create("open", DOMAIN)).answer.ok).toBe(false);
      store.putCard(sql, card("shop", { capabilities: { workload: { driver: "cf-worker" } } }));
      expect(() => map.validate([HOST], "shop")).toThrow(/needs a domain of yours/);
      expect(() => map.validate([HOST], "shop", true)).not.toThrow();
      store.putCard(sql, card("nas", { capabilities: { place: {} } }));
      store.putCard(sql, card("blog", { placeId: "nas", capabilities: { workload: { driver: "site" } } }));
      expect(() => map.validate([HOST], "blog")).toThrow(/needs a domain of yours/);
      store.putCard(
        sql,
        card("edge", { placeId: PLACE_EDGE_ID, capabilities: { workload: { driver: "site" } } }),
      );
      expect(() => map.validate([HOST], "edge")).not.toThrow();
    }));

  it("moves no page between Cloudflare and a machine with such an address, and plans none that slipped in", () =>
    fixture(async ({ map, op, sql }) => {
      const site = (hostname: string) => ({ workload: { driver: "site", hostname } });
      store.putCard(
        sql,
        card("attic", { roomId: "team", capabilities: { place: { lanCards: ["here", "there"] } } }),
      );
      store.putCard(sql, card("here", { roomId: "team", placeId: PLACE_EDGE_ID, capabilities: site(HOST) }));
      store.putCard(
        sql,
        card("there", { roomId: "team", placeId: "attic", capabilities: site(`a.b.${DOMAIN}`) }),
      );
      const move = async (cardId: string, placeId: string) =>
        (await op("card.set_place", { cardId, placeId })).error?.message;
      expect(await move("here", "attic")).toMatch(/needs a domain of yours/);
      expect(await move("there", PLACE_EDGE_ID)).toMatch(/Use one name before/);
      for (const [id, host] of [
        ["deep", `a.c.${DOMAIN}`],
        ["own", `kitshn-x.${DOMAIN}`],
        ["bare", DOMAIN],
      ] as const)
        store.putCard(sql, card(id, { roomId: "team", placeId: PLACE_EDGE_ID, capabilities: site(host) }));
      await map.alarm();
      expect(store.cfObjectsOfKind(sql, "page_worker").map(({ key }) => key)).toEqual([HOST]);
    }));

  it("refuses a preview of an app, and takes one of a page", () =>
    fixture(async ({ op, sql }) => {
      store.putCard(
        sql,
        card("shop", { roomId: "team", capabilities: { workload: { driver: "cf-worker" } } }),
      );
      store.putCard(
        sql,
        card("blog", {
          roomId: "team",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site" } },
        }),
      );
      const preview = (cardId: string, hostname: string) =>
        op("deploy.preview_ensure", { cardId, pr: 1, hostname });
      expect((await preview("shop", `pr-1-shop.${DOMAIN}`)).error?.message).toMatch(
        /needs a domain of yours/,
      );
      expect(await preview("blog", `pr-1-blog.${DOMAIN}`)).toMatchObject({ ok: true });
    }));

  it("says on the card what keeps the address closed", () =>
    fixture(async ({ map, publish, stateOf, sql }) => {
      map.cf.accessApps = [
        {
          id: "all",
          name: "Everything",
          // The client puts this where Cloudflare sends none (client.test.ts).
          domain: "",
          aud: "x",
          destinations: [{ type: "all_workers" }],
          policies: [{ decision: "allow" }],
        } as never,
      ];
      const cardId = await publish("open");
      const address = (await stateOf()).waits.address?.[cardId];
      expect(address?.text).toMatch(/can ask for a login: Access protects all Workers/);
      expect(address?.link).toMatch(/^https:\/\/dash\.cloudflare\.com\//);
      // In a lockdown nobody may open it, so the note would be wrong.
      store.putMeta(sql, "pause_mode", "lockdown");
      expect((await stateOf()).waits.address).toEqual({});
      store.deleteMeta(sql, "pause_mode");
      const row = store.getCfObject(sql, "page_worker", HOST)!;
      const refuse = (message: string) =>
        store.putCfObject(sql, { ...row, error: JSON.stringify({ message, attempts: 1, refused: true }) });
      for (const text of [NO_ROOM, NAME_TAKEN]) {
        refuse(text);
        expect((await stateOf()).waits.address).toEqual({ [cardId]: { text } });
      }
      // The words of Cloudflare name the account. Only Health has them, for owners.
      refuse("POST /accounts/0123/workers/workers failed (403): 10000: Authentication error");
      expect(JSON.stringify((await stateOf()).waits)).not.toContain("0123");
    }));

  it("keeps the domain while a page uses it, also when the map has another address", () =>
    fixture(async ({ publish, state, vars }) => {
      const cardId = await publish("open");
      const moved = new MapObject(state, {
        ...vars,
        KITSHN_HOST: "kitshn.example.com",
        KITSHN_ZONE: "example.com",
        CLOUDFLARE_ZONE_ID: "zone",
      });
      expect(() => moved.validate([HOST], cardId, true)).not.toThrow();
      store.deleteCard(state.storage.sql, cardId as never);
      await moved.alarm();
      const later = new MapObject(state, {
        ...vars,
        KITSHN_HOST: "kitshn.example.com",
        KITSHN_ZONE: "example.com",
        CLOUDFLARE_ZONE_ID: "zone",
      });
      expect(() => later.validate([HOST], cardId, true)).toThrow(/^You may not use the domain of/);
    }));
});

it("changes nothing for a map on an own domain", () =>
  fixture(
    async ({ map, create, publish, stateOf }) => {
      const look = vi.spyOn(map.cf, "pageWorker");
      await publish("open", "report.example.com");
      expect(map.cf.calls.map((call) => ("kind" in call ? call.kind : call.op))).not.toContain("page_worker");
      expect((await create("open")).answer.ok).toBe(false);
      expect(look).not.toHaveBeenCalled();
      expect((await stateOf()).waits).not.toHaveProperty("address");
    },
    { KITSHN_HOST: "kitshn.example.com", KITSHN_ZONE: "example.com", CLOUDFLARE_ZONE_ID: "zone" },
  ));
