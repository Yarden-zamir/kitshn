import { describe, expect, it } from "vitest";
import { CloudflareError } from "./cloudflare.ts";
import { retireApprovedWorker, cfAppPlugin, type CloudflareApi } from "./cf-app.ts";
import { createRegistry } from "./registry.ts";
import { callPlugin, cardId, cardsOf, pluginCard } from "./testkit.ts";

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

const plugin = (api: CloudflareApi) => cfAppPlugin({ accountId: "acct", api, cards: cardsOf(app) });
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
    "reports only an observed Worker script version (%s)",
    async (scenario) => {
      const version_id = "12345678-aaaa-bbbb-cccc-123456789012";
      const { api, calls } = fakeApi({
        [`GET ${scripts}`]: [{ id: "my-app" }],
        [`GET ${scripts}/my-app/deployments`]: {
          deployments: [{ versions: [{ version_id, percentage: scenario === "split" ? 50 : 100 }] }],
        },
        [`GET ${scripts}/my-app/versions/${version_id}`]:
          scenario === "unavailable"
            ? new Error("offline")
            : { resources: { script: { etag: scenario === "different" ? "other" : "hash" } } },
      });
      const actual = await callPlugin(
        plugin({
          ...api,
          upload: async (path, form) => {
            await api.upload(path, form);
            return "hash";
          },
        }),
        "cf-app.deploy",
        { cardId: "app1", module: "export default {}" },
      );
      expect(actual).toEqual({
        script: "my-app",
        ...(scenario === "matching" ? { observedVersion: version_id } : {}),
      });
      expect(calls.filter((c) => c.startsWith("UPLOAD"))).toHaveLength(1);
    },
  );

  it("deploy uploads the module and turns off the workers.dev address", async () => {
    const { api, calls } = fakeApi({ [`GET ${scripts}`]: [{ id: "my-app" }] });
    const input = { cardId: "app1", module: "export default {}", compatibilityDate: "2026-11-01" };
    expect(await callPlugin(plugin(api), "cf-app.deploy", input)).toEqual({ script: "my-app" });
    expect(calls).toEqual([
      `GET ${scripts}`,
      `UPLOAD ${scripts}/my-app metadata,worker.js`,
      `POST ${scripts}/my-app/subdomain`,
    ]);
  });

  it("a new script goes away again when its workers.dev address stays on", async () => {
    const { api, calls } = fakeApi({
      [`GET ${scripts}`]: [],
      [`POST ${scripts}/my-app/subdomain`]: new CloudflareError(500, "down"),
    });
    const input = { cardId: "app1", module: "export default {}", compatibilityDate: "2026-11-01" };
    await expect(callPlugin(plugin(api), "cf-app.deploy", input)).rejects.toThrow("down");
    expect(calls.at(-1)).toBe(`DELETE ${scripts}/my-app?force=true`);
  });

  it("teardown counts a script that is gone already as torn down", async () => {
    const { api } = fakeApi({ [`DELETE ${scripts}/my-app?force=true`]: new CloudflareError(404, "gone") });
    expect(await callPlugin(plugin(api), "cf-app.teardown", { cardId: "app1" })).toEqual({});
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
    const deployed: Array<{ cardId: string; script: string; hostnames: readonly string[] }> = [];
    const { api, calls } = fakeApi({
      [`POST ${scripts}/kitshn-app-gr52-1-prod/assets-upload-session`]: {
        jwt: "asset-jwt",
        buckets: [["h1"]],
      },
      [`GET ${scripts}`]: [{ id: "kitshn-app-gr52-1-prod" }],
    });
    const p = cfAppPlugin({
      accountId: "acct",
      api,
      cards: cardsOf(staticCard),
      onDeploy: (id, info) => deployed.push({ cardId: id, ...info }),
    });
    const session = await callPlugin(p, "cf-app.assets_session", {
      cardId: "app-gr52-1-prod",
      manifest: { "/index.html": { hash: "0".repeat(32), size: 12 } },
    });
    expect(session).toMatchObject({ jwt: "asset-jwt", buckets: [["h1"]] });
    // A cf-app is custom Worker JS: a deploy with assets and no module is refused.
    await expect(
      callPlugin(p, "cf-app.deploy", { cardId: "app-gr52-1-prod", assets: { jwt: "asset-jwt" } }),
    ).rejects.toMatchObject({ code: "invalid" });
    const res = await callPlugin(p, "cf-app.deploy", {
      cardId: "app-gr52-1-prod",
      module: "export default { fetch: (request, env) => env.ASSETS.fetch(request) };",
      assets: { jwt: "asset-jwt", redirects: "/ /cv.pdf 302" },
      hostnames: ["gr52.example.com", "extra.org"],
    });
    expect(res).toEqual({ script: "kitshn-app-gr52-1-prod" });
    expect(deployed).toEqual([
      {
        cardId: "app-gr52-1-prod",
        script: "kitshn-app-gr52-1-prod",
        hostnames: ["gr52.example.com", "extra.org"],
        named: true,
      },
    ]);
    expect(calls).toContain(`UPLOAD ${scripts}/kitshn-app-gr52-1-prod metadata,worker.js`);
  });

  it("assets_upload forwards one multipart bucket with the session token and answers the completion token", async () => {
    const { api, calls } = fakeApi();
    const body = (text: string) => new Response(text).body!;
    const upload = (jwt: string) =>
      callPlugin(
        plugin(api),
        "cf-app.assets_upload",
        { cardId: "app1", jwt, contentType: "multipart/form-data; boundary=x" },
        { body: body("--x--") },
      );
    expect(await upload("first")).toEqual({ jwt: null });
    expect(await upload("last")).toEqual({ jwt: "completion-jwt" });
    expect(calls).toEqual([
      "ASSETS /accounts/acct/workers/assets/upload?base64=true first multipart/form-data; boundary=x --x--",
      "ASSETS /accounts/acct/workers/assets/upload?base64=true last multipart/form-data; boundary=x --x--",
    ]);
    await expect(
      callPlugin(
        plugin(api),
        "cf-app.assets_upload",
        { cardId: "app1", jwt: "j", contentType: "text/plain" },
        { body: body("x") },
      ),
    ).rejects.toThrow();
  });

  it("assets_upload answers offline when Cloudflare is busy, so the map retries, and invalid on a refusal", async () => {
    for (const [status, code] of [
      [503, "offline"],
      [429, "offline"],
      [401, "invalid"],
    ] as const) {
      const api: CloudflareApi = {
        ...fakeApi().api,
        uploadAssets: async () => {
          throw new CloudflareError(status, "POST failed");
        },
      };
      await expect(
        callPlugin(
          plugin(api),
          "cf-app.assets_upload",
          { cardId: "app1", jwt: "j", contentType: "multipart/form-data; boundary=x" },
          { body: new Response("--x--").body! },
        ),
      ).rejects.toMatchObject({ code, message: expect.stringContaining(`HTTP ${status}`) });
    }
  });

  it("creates KV namespaces via storage and skips crons on preview deploys", async () => {
    const kvMap = new Map<string, string>();
    const { api, calls } = fakeApi({
      [`POST /accounts/acct/storage/kv/namespaces`]: { id: "ns-1" },
      [`GET ${scripts}`]: [{ id: "my-app" }],
    });
    const p = cfAppPlugin({
      accountId: "acct",
      api,
      cards: cardsOf(app),
      kv: {
        get: (id, name) => kvMap.get(`${id}/${name}`) ?? null,
        put: (id, name, ns) => void kvMap.set(`${id}/${name}`, ns),
        list: (id) =>
          [...kvMap.entries()]
            .filter(([k]) => k.startsWith(`${id}/`))
            .map(([k, namespaceId]) => ({ name: k.slice(id.length + 1), namespaceId })),
        removeAll: () => kvMap.clear(),
      },
    });
    expect(await callPlugin(p, "cf-app.storage", { cardId: "app1", kv: ["CACHE"] })).toEqual({
      created: ["CACHE"],
    });
    expect(await callPlugin(p, "cf-app.storage", { cardId: "app1", kv: ["CACHE"] })).toEqual({ created: [] });
    // Preview deploy must not register crons.
    await callPlugin(
      p,
      "cf-app.deploy",
      {
        cardId: "app1",
        module: "export default {}",
        compatibilityDate: "2026-11-01",
        kv: ["CACHE"],
        crons: ["*/5 * * * *"],
      },
      { preview: true },
    );
    expect(calls.some((c) => c.includes("/schedules"))).toBe(false);
    // Prod deploy registers crons.
    await callPlugin(
      p,
      "cf-app.deploy",
      {
        cardId: "app1",
        module: "export default {}",
        compatibilityDate: "2026-11-01",
        kv: ["CACHE"],
        crons: ["*/5 * * * *"],
      },
      { preview: false },
    );
    expect(calls).toContain(`PUT ${scripts}/my-app/schedules`);
  });

  it("gives a preview no schedule, also when a person deploys it", async () => {
    const { api, calls } = fakeApi({ [`GET ${scripts}`]: [{ id: "my-app" }] });
    const links = [{ relation: "preview_of" as const, toCardId: cardId("shop"), config: { pr: 7 } }];
    const p = cfAppPlugin({ accountId: "acct", api, cards: cardsOf({ ...app, links }) });
    await callPlugin(p, "cf-app.deploy", {
      cardId: "app1",
      module: "export default {}",
      compatibilityDate: "2026-11-01",
      crons: ["*/5 * * * *"],
    });
    expect(calls.some((call) => call.includes("/subdomain"))).toBe(true);
    expect(calls.some((call) => call.includes("/schedules"))).toBe(false);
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
