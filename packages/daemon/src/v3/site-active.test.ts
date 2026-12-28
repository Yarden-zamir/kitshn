import { Database } from "bun:sqlite";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { EVERYONE_MEMBER_ID, type MemberId } from "@kitshn/core/client";
import {
  checkScript,
  machineConfig,
  testConfig,
  scenarios,
  checkSite,
  checkDiskQuotas,
  checkCompoundIndexes,
} from "../../../edge/test/site-conformance.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { serveMesh } from "./mesh.ts";
import { MachineSiteBackend, serveActive, visitOf, visitorRequest } from "./plugins/site-active.ts";
import { C, tempFolder } from "./testkit.ts";

describe("the request of a visitor", () => {
  const seen = (headers: Record<string, string>) =>
    visitorRequest(
      new Request("http://localhost/_kitshn/data/asks", {
        method: "POST",
        body: "hello",
        headers: { host: "board.home.example", ...headers },
      }),
    );

  it("carries the address that the proxy of this machine saw, so each visitor has limits of their own", async () => {
    const request = seen({ "x-forwarded-for": "192.168.1.20" });
    expect(request.headers.get("cf-connecting-ip")).toBe("192.168.1.20");
    expect([request.url, request.method, await request.text()]).toEqual([
      "http://board.home.example/_kitshn/data/asks",
      "POST",
      "hello",
    ]);
  });

  it("keeps the address that Cloudflare names, and names none by itself", () => {
    const cloudflare = { "cf-connecting-ip": "192.0.2.1", "x-forwarded-for": "127.0.0.1" };
    expect(seen(cloudflare).headers.get("cf-connecting-ip")).toBe("192.0.2.1");
    expect(seen({}).headers.has("cf-connecting-ip")).toBe(false);
  });
});

describe("Bun Active Site", () => {
  it("upgrades quota accounting and rolls back a failed import", async () => {
    const directory = tempFolder();
    await checkDiskQuotas(async () => new MachineSiteBackend(directory, C("board")));
  });

  it("returns the same pages with and without a compound index across value types", () => {
    checkCompoundIndexes(new MachineSiteBackend(tempFolder(), C("board")).data);
  });

  it("shows the parts of older values below level 100 as text, at each start, and patches beside them", () => {
    const folder = tempFolder();
    const lists = (levels: number, inside = "") => "[".repeat(levels) + inside + "]".repeat(levels);
    const first = new MachineSiteBackend(folder, C("board"));
    first.close();
    // As a version from before the limit stored them.
    const db = new Database(join(folder, "site.db"));
    const add = db.prepare("INSERT INTO rows VALUES('notes',?,?,1,NULL,?,1,'r0')");
    for (let n = 0; n < 600; n++) add.run("deep" + n, `{"m":${lists(1500)},"n":${n}}`, n);
    add.run("kept", `{"old":${lists(400)},"n":-1}`, 1000);
    db.prepare("INSERT INTO kv VALUES('shared','state',?,1,1,NULL,'r0')").run(`{"old":${lists(400)},"n":1}`);
    db.close();

    const backend = new MachineSiteBackend(folder, C("board"));
    onTestFinished(() => backend.close());
    const { data } = backend;
    expect(data.deep).toBe(false);
    const list = (n: number) =>
      data.listRows({
        collection: "notes",
        scope: "all",
        principalId: null,
        where: [{ field: "n", value: n }],
        sort: { by: { field: "n" }, dir: "asc" },
        indexes: ["n"],
        limit: 10,
        cursor: null,
      });
    const text = JSON.parse(lists(99, JSON.stringify(lists(1401)))) as unknown;
    expect(list(599)).toMatchObject({ rows: [{ id: "deep599", data: { m: text, n: 599 } }] });
    expect(list(-1)).toMatchObject({ rows: [{ id: "kept", version: 1 }] });
    const patch = { kind: "patch", patch: { n: 7 } } as const;
    expect(
      data.write({ scope: "shared", key: "state", change: patch, ifMatch: null, by: null }),
    ).toMatchObject({
      ok: true,
      entry: { value: { old: JSON.parse(lists(400)), n: 7 } },
    });
    const guard = { caller: { level: "control", principalId: null }, allow: "use", read: "view" } as const;
    expect(
      data.writeRow({
        collection: "notes",
        change: { ...patch, id: "kept" },
        guard,
        indexes: ["n"],
        ifMatch: null,
      }),
    ).toMatchObject({ ok: true, row: { data: { n: 7 } } });
  });

  it.each(scenarios)("applies the shared policy to $identity", async (scenario) => {
    const cardId = C("demo");
    const backend = new MachineSiteBackend(tempFolder(), cardId);
    const { identity, level } = scenario;
    const anonymous = identity === "anonymous";
    const leafId = anonymous ? EVERYONE_MEMBER_ID : (identity as MemberId);
    const origin = "https://board.example.com";
    try {
      await checkSite(scenario, (path, init) =>
        serveActive(
          new Request(origin + path, {
            ...init,
            headers: { ...Object.fromEntries(new Headers(init.headers)), origin },
          }),
          {
            kind: "site",
            config: testConfig,
            cardId,
            paused: false,
            everyoneLevel: anonymous ? "view" : null,
            everyoneUses: false,
            logins: { plain: true, passkey: false },
            caller: {
              signedIn: !anonymous,
              principalId: anonymous ? null : leafId,
              leafId,
              name: null,
              kind: anonymous ? "everyone" : "person",
              sets: [],
              level,
              passkeyLevel: level,
              passkey: false,
            },
          },
          backend,
        ),
      );
    } finally {
      backend.close();
    }
  });
});

describe("a Site at Cloudflare on the loopback mesh", () => {
  /** The mesh of this machine in front of the routes of a Site. Access stands between them, and only checks the token. */
  async function siteOnMesh(slow = 0) {
    const cardId = C("board");
    const backend = new MachineSiteBackend(tempFolder(), cardId);
    const reach = new ReachTable(() => true);
    const site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const { headers } = request;
        if (
          headers.get("cf-access-client-id") !== "box.access" ||
          headers.get("cf-access-client-secret") !== "s"
        )
          return new Response("no login", { status: 403 });
        await Bun.sleep(slow);
        return serveActive(
          request,
          {
            kind: "site",
            config: machineConfig,
            cardId,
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
              level: "use",
              passkeyLevel: "use",
              passkey: false,
            },
          },
          backend,
        );
      },
    });
    // As the Worker sends it (`EDGE_SITE`): no machine is behind this peer.
    reach.replace([
      {
        cardId,
        machineId: "@edge",
        address: `127.0.0.1:${site.port}`,
        capabilities: ["workload"],
        level: "use",
      },
    ]);
    const mesh = await serveMesh(0, {
      reach,
      token: () => ({ clientId: "box.access", clientSecret: "s" }),
      log: () => {},
      scheme: "http",
      silentMs: 20,
      // What the daemon says of a name with no session host.
      through: async () => "unsure",
    });
    onTestFinished(async () => {
      mesh.stop();
      await site.stop(true);
      backend.close();
    });
    return { origin: `http://board.kitshn.localhost:${mesh.port}`, port: mesh.port, reach };
  }
  /** Not every system resolves `*.localhost`, so the call goes to the port with the name as its Host. */
  const sender =
    ({ port, origin }: Awaited<ReturnType<typeof siteOnMesh>>) =>
    (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init.headers)), host: new URL(origin).host },
      });

  it("takes everything that a script on the machine reads and writes", async () => {
    const mesh = await siteOnMesh();
    await checkScript("box", mesh.origin, sender(mesh));
  });

  it("reports the visitor on a private Site served by the calling machine", async () => {
    const cardId = C("board");
    const grants = new GrantTable();
    grants.replace(
      [
        {
          cardId,
          public: false,
          rows: [
            {
              leafId: "box" as MemberId,
              verifier: "place",
              externalId: "box",
              level: "use",
              needsPasskey: false,
            },
          ],
          activeSite: { config: machineConfig, everyoneLevel: null, paused: false },
        },
      ],
      "local",
      [{ placeId: C("box"), clientId: "box.access" }],
    );
    const backend = new MachineSiteBackend(tempFolder(), cardId);
    const path = tempFolder() + "/site.sock";
    const local = Bun.serve({
      unix: path,
      async fetch(request) {
        const found = await visitOf(grants, new AccessTable(), cardId, machineConfig, request);
        if (!found) return new Response("No active Site", { status: 404 });
        return serveActive(request, found.visit, backend);
      },
    });
    const reach = new ReachTable(() => true);
    reach.replace([{ cardId, machineId: "box", address: "board.example.com", level: "use", local: true }]);
    const mesh = await serveMesh(0, {
      reach,
      token: () => ({ clientId: "box.access", clientSecret: "s" }),
      log: () => {},
      localTargets: () => ({ kind: "unix", path }),
    });
    onTestFinished(async () => {
      mesh.stop();
      await local.stop(true);
      backend.close();
    });
    const origin = "http://board.kitshn.localhost:" + mesh.port;
    const me = await sender({ port: mesh.port, origin, reach })("/_kitshn/me");
    expect(await me.json()).toMatchObject({ signedIn: false, kind: "everyone", level: null });
  });

  it("forwards a script upload with the length supplied by the HTTP client", async () => {
    const mesh = await siteOnMesh();
    const response = await sender(mesh)("/_kitshn/uploads?filename=report.txt", {
      method: "POST",
      headers: { origin: mesh.origin, "x-kitshn-requested": "1", "content-type": "text/plain" },
      body: "hello",
    });
    expect([response.status, await response.text()]).toEqual([201, expect.any(String)]);
  });

  it("waits for a slow answer, and refuses the next request once the share ended", async () => {
    const mesh = await siteOnMesh(300);
    const send = sender(mesh);
    expect((await send("/_kitshn/me")).status).toBe(200);
    mesh.reach.replace([]);
    expect((await send("/_kitshn/me")).status).toBe(403);
  });
});
