import { describe, expect, it } from "vitest";
import { CloudflareError } from "../../worker/cloudflare.ts";
import { cfAppPlugin, type CloudflareApi } from "./cf-app.ts";
import { createRegistry } from "./registry.ts";
import { callPlugin, cardId, cardsOf } from "./testkit.ts";

const app = { id: "app1", kind: "cf-app", body: { script: "my-app", hostnames: ["app.example.com"] } };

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
    expect(registry.exposuresOf({ ...app, id: cardId("app1") })).toEqual([
      { hostname: "app.example.com", target: { kind: "worker", script: "my-app" }, offlineFallback: false },
    ]);
    expect(registry.ops.get("cf-app.deploy")?.op.job).toBe("deploy");
  });
});
