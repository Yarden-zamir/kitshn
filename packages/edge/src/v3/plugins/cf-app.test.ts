import { describe, expect, it } from "vitest";
import { CloudflareError } from "./cloudflare.ts";
import { retireApprovedWorker, cfAppPlugin, type CloudflareApi } from "./cf-app.ts";
import { createRegistry } from "./registry.ts";
import { callPlugin, cardId, cardsOf, memoryStart, pluginCard } from "./testkit.ts";
import { FakeWorkers } from "./workers.fixture.ts";

const app = {
  id: "app1",
  capabilities: { workload: { driver: "cf-worker", script: "my-app", hostnames: ["app.example.com"] } },
};

/** A fake Cloudflare API that records each call and answers from `answers` by `METHOD path`. */
function fakeApi(answers: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const api: CloudflareApi = {
    async call<T>(method: string, path: string) {
      calls.push(`${method} ${path}`);
      const answer = answers[`${method} ${path}`];
      if (answer instanceof Error) throw answer;
      return answer as T;
    },
    async upload(path, form) {
      calls.push(`UPLOAD ${path} ${[...form.keys()].join(",")}`);
    },
    async uploadAssets(path, jwt, contentType, body) {
      calls.push(`ASSETS ${path} ${jwt} ${contentType} ${await new Response(body).text()}`);
      return jwt === "last" ? "completion-jwt" : null;
    },
  };
  return { api, calls };
}

const config = (api: CloudflareApi) => ({
  accountId: "acct",
  api,
  askKey: async () => new Uint8Array(32),
  cards: cardsOf(app),
});
const plugin = (api: CloudflareApi) => cfAppPlugin(config(api));
const deploy = { cardId: "app1", module: "export default {}", compatibilityDate: "2026-11-01" };
const HEAD = { sha256: "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4", size: 2 };
const FILE = { path: "/index.html", ...HEAD };
const scripts = "/accounts/acct/workers/scripts";

describe("cf-app", () => {
  it("logs_live returns the direct Cloudflare tail WebSocket URL", async () => {
    const { api, calls } = fakeApi({
      [`POST ${scripts}/my-app/tails`]: { id: "tail1", url: "wss://tail.developers.workers.dev/tail1" },
    });
    expect(await callPlugin(plugin(api), "cf-app.logs_live", { cardId: "app1" })).toEqual({
      tailId: "tail1",
      url: "wss://tail.developers.workers.dev/tail1",
    });
    expect(calls).toEqual([`POST ${scripts}/my-app/tails`]);
  });

  it.each(["matching", "different", "split", "unavailable"])(
    "reports only an observed Worker version of this deploy (%s)",
    async (scenario) => {
      const workers = new FakeWorkers();
      const upload = workers.upload;
      const api: CloudflareApi = {
        upload: async (path, form) => {
          await upload(path, form);
          if (scenario === "different") workers.live("my-app", "job-2");
          if (scenario === "unavailable") workers.fail = { at: "/versions/" };
        },
        uploadAssets: workers.uploadAssets,
        call: async <T>(...args: Parameters<CloudflareApi["call"]>) => {
          const answer = await workers.call<T>(...args);
          if (scenario !== "split" || !args[1].endsWith("/deployments")) return answer;
          const { deployments } = answer as { deployments: { versions: object[] }[] };
          return { deployments: [{ id: "d", versions: [...deployments[0]!.versions, {}] }] } as T;
        },
      };
      expect(await callPlugin(plugin(api), "cf-app.deploy", deploy)).toEqual({
        script: "my-app",
        ...(scenario === "matching" ? { observedVersion: workers.scripts.get("my-app")!.version } : {}),
      });
      expect(workers.uploads).toHaveLength(1);
    },
  );

  it("deploy uploads the module with the tag of its Job and turns off the workers.dev address", async () => {
    const workers = new FakeWorkers();
    await callPlugin(plugin(workers), "cf-app.deploy", deploy);
    expect(workers.calls.filter((each) => !each.startsWith("GET"))).toEqual([
      `PUT ${scripts}/my-app`,
      `POST ${scripts}/my-app/subdomain`,
    ]);
    expect(workers.scripts.get("my-app")).toMatchObject({ tag: "job-1", module: "export default {}" });
  });

  it.each([
    ["a secret with the name of a binding", { durableObjects: { CACHE: "Cache" }, secrets: { CACHE: "x" } }],
    ["a secret with a bad name", { secrets: { "bad-name": "x" } }],
    ["a file of headers that is too large", { assets: { files: [FILE], headers: "x".repeat(100_001) } }],
  ])("refuses %s before anybody is asked", async (_, more) => {
    const workers = new FakeWorkers();
    await expect(callPlugin(plugin(workers), "cf-app.deploy", { ...deploy, ...more })).rejects.toMatchObject({
      code: "invalid",
    });
    expect(workers.calls).toEqual([]);
  });

  it("teardown counts a script that is gone already as torn down", async () => {
    const { api } = fakeApi({ [`DELETE ${scripts}/my-app?force=true`]: new CloudflareError(404, "gone") });
    expect(await callPlugin(plugin(api), "cf-app.teardown", { cardId: "app1" })).toEqual({});
  });

  it("teardown keeps the storage once the access ended, and the same call goes on later", async () => {
    const { api, calls } = fakeApi();
    const ids = new Map([
      ["CACHE", "ns-1"],
      ["PAGES", "ns-2"],
    ]);
    const kv = {
      get: (_: unknown, name: string) => ids.get(name) ?? null,
      put: () => {},
      list: () => [...ids].map(([name, namespaceId]) => ({ name, namespaceId })),
      removeAll: () => ids.clear(),
    };
    const teardown = (allowed: () => boolean) =>
      callPlugin(
        cfAppPlugin({ ...config(api), kv }),
        "cf-app.teardown",
        { cardId: "app1" },
        { authorized: allowed },
      );
    const deleted = () =>
      calls.filter((call) => call.includes("/namespaces/")).map((call) => call.split("/").at(-1));
    // It ends while the first storage goes.
    await expect(teardown(() => deleted().length === 0)).rejects.toThrow("before it was done");
    expect(deleted()).toEqual(["ns-1"]);
    expect(ids.size).toBe(2);
    await teardown(() => true);
    expect(deleted()).toEqual(["ns-1", "ns-1", "ns-2"]);
    expect(ids.size).toBe(0);
  });

  it("exposes each hostname as a worker exposure and records deploys as jobs", () => {
    const registry = createRegistry([plugin(fakeApi().api)]);
    expect(registry.exposuresOf(pluginCard({ ...app, id: cardId("app1") }))).toEqual([
      { hostname: "app.example.com", target: { kind: "worker", script: "my-app" }, offlineFallback: false },
    ]);
    expect(registry.ops.get("cf-app.deploy")?.op.job).toBe("deploy");
  });

  it("deploys a legacy site.static card as a Worker with assets and upgrades it via onDeploy", async () => {
    const staticCard = {
      id: "app-gr52-1-prod",
      name: "gr52",
      capabilities: { "external:kitshn2": { type: "site.static" } },
    };
    const deployed: unknown[] = [];
    const workers = new FakeWorkers();
    const p = cfAppPlugin({
      ...config(workers),
      cards: cardsOf(staticCard),
      onDeploy: (id, info) => deployed.push({ cardId: id, ...info }),
    });
    const input = {
      cardId: "app-gr52-1-prod",
      assets: { files: [FILE], redirects: "/ /cv.pdf 302" },
      hostnames: ["gr52.example.com", "extra.org"],
    };
    // A cf-app is custom Worker JS: a deploy with assets and no module is refused.
    await expect(callPlugin(p, "cf-app.deploy", input)).rejects.toMatchObject({ code: "invalid" });
    const start = memoryStart();
    const send = () => callPlugin(p, "cf-app.deploy", { ...input, module: "export default {}" }, { start });
    expect(await send()).toEqual({ script: "kitshn-app-gr52-1-prod", upload: [["/index.html"]] });
    expect(deployed).toEqual([]);
    const body = new Response(`${JSON.stringify({ ...HEAD, type: "text/html; charset=utf-8" })}\nhi`).body!;
    const upload = { cardId: input.cardId };
    expect(await callPlugin(p, "cf-app.assets_upload", upload, { start, body })).toEqual({ done: true });
    expect(await send()).toMatchObject({ script: "kitshn-app-gr52-1-prod" });
    expect(deployed).toEqual([
      {
        cardId: "app-gr52-1-prod",
        script: "kitshn-app-gr52-1-prod",
        hostnames: ["gr52.example.com", "extra.org"],
        named: true,
        version: expect.any(String),
      },
    ]);
    expect(workers.scripts.get("kitshn-app-gr52-1-prod")!.metadata).toMatchObject({
      assets: { config: { _redirects: "/ /cv.pdf 302" } },
    });
  });

  it("assets_upload answers offline when Cloudflare is busy, so the CLI retries, and invalid on a refusal", async () => {
    for (const [status, code] of [
      [503, "offline"],
      [429, "offline"],
      [401, "invalid"],
    ] as const) {
      const workers = new FakeWorkers();
      workers.fail = { at: "/assets/upload", status };
      const start = memoryStart();
      start.keepUpload("session", false);
      const body = new Response("").body ?? new Blob([]).stream();
      await expect(
        callPlugin(plugin(workers), "cf-app.assets_upload", { cardId: "app1" }, { body, start }),
      ).rejects.toMatchObject({ code, message: expect.stringContaining(`HTTP ${status}`) });
    }
  });

  it("makes each KV store once, and gives a preview no schedule, whoever deploys it", async () => {
    const kv = new Map<string, string>();
    const workers = new FakeWorkers();
    const links = [{ relation: "preview_of" as const, toCardId: cardId("shop"), config: { pr: 7 } }];
    const store = {
      get: (id: string, name: string) => kv.get(`${id}/${name}`) ?? null,
      put: (id: string, name: string, ns: string) => void kv.set(`${id}/${name}`, ns),
      list: () => [],
      removeAll: () => kv.clear(),
    };
    const input = { ...deploy, kv: ["CACHE"], crons: ["*/5 * * * *"] };
    const schedules = () => workers.calls.filter((each) => each.endsWith("/schedules")).length;
    const app1 = cfAppPlugin({ ...config(workers), kv: store });
    await callPlugin(app1, "cf-app.deploy", input, { preview: true });
    const preview = cfAppPlugin({ ...config(workers), kv: store, cards: cardsOf({ ...app, links }) });
    await callPlugin(preview, "cf-app.deploy", input);
    expect(schedules()).toBe(0);
    await callPlugin(app1, "cf-app.deploy", input);
    expect(schedules()).toBe(1);
    expect(workers.calls.filter((each) => each.endsWith("/namespaces"))).toHaveLength(1);
  });
});

describe("approved Worker cleanup", () => {
  const worker = {
    kind: "cf-worker" as const,
    accountId: "acct",
    script: "my-app",
    deployment: "version1",
    namespaces: [{ name: "CACHE", namespaceId: "ns-old" }],
  };
  const path = scripts + "/my-app";
  const inventory = (initial: string) => {
    const ids = new Map([
      ["CACHE", initial],
      ["FRESH", "ns-later"],
    ]);
    return {
      ids,
      get: (_: unknown, name: string) => ids.get(name) ?? null,
      put: () => {},
      list: () => {
        throw new Error("Never enumerate at deletion time.");
      },
      removeAll: () => {
        throw new Error("Never remove all.");
      },
      removeExact: (_: unknown, name: string, id: string) => {
        if (ids.get(name) === id) ids.delete(name);
      },
    };
  };
  it("refuses a reused script before deleting anything", async () => {
    const { api, calls } = fakeApi({
      ["GET " + path + "/deployments"]: { deployments: [{ id: "version2" }] },
    });
    await expect(
      retireApprovedWorker(
        { ...api, accountId: "acct" },
        inventory("ns-old"),
        cardId("app1"),
        worker,
        () => {},
      ),
    ).rejects.toThrow("deployment changed");
    expect(calls).toEqual(["GET " + path + "/deployments"]);
  });
  it("recovers lost deletes without touching new names or replacement namespace ids", async () => {
    const { api, calls } = fakeApi({
      ["GET " + path + "/deployments"]: new CloudflareError(404, "gone"),
      "DELETE /accounts/acct/storage/kv/namespaces/ns-old": new CloudflareError(404, "gone"),
    });
    const kv = inventory("ns-old");
    const retire = () =>
      retireApprovedWorker({ ...api, accountId: "acct" }, kv, cardId("app1"), worker, () => {});
    await retire();
    await retire();
    expect([...kv.ids]).toEqual([["FRESH", "ns-later"]]);
    kv.ids.set("CACHE", "ns-different");
    await expect(retire()).rejects.toThrow("storage changed");
    expect(calls.filter((c) => c.startsWith("DELETE"))).toEqual([
      "DELETE /accounts/acct/storage/kv/namespaces/ns-old",
    ]);
    expect(kv.ids.get("CACHE")).toBe("ns-different");
  });
});
