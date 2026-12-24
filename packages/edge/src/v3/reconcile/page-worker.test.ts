// The Worker behind the address of a page without an own domain (#911): the real client and engine on an account in memory.
import type { CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { NAME_TAKEN, NO_ROOM, cloudflareClient, type Api } from "./client.ts";
import { CfApiError, reconcile } from "./engine.ts";
import { MemoryStore, T0, exposure, plan, wire, world } from "./testkit.ts";

const HOST = "report.sample.workers.dev";
const MINUTE = 60_000;
interface Worker {
  id: string;
  name: string;
  tags: string[];
  live: unknown;
}

/** One account. `lose`: the call works, and its answer gets lost. `refuse`: the call does nothing. */
function account(installation = "one") {
  const workers = new Map<string, Worker>();
  const access = new Map<string, unknown>();
  const log: string[] = [];
  let next = 0;
  let faults: { match: RegExp; status: number; done: boolean }[] = [];
  const find = (key: string) =>
    workers.get(key) ?? [...workers.values()].find((worker) => worker.name === key) ?? null;
  const add = (name: string, tags: string[]) => {
    const worker: Worker = { id: `worker-${++next}`, name, tags, live: null };
    workers.set(worker.id, worker);
    return worker;
  };
  const run = (method: string, path: string, body: Record<string, unknown>): unknown => {
    // The records and routes of an own domain.
    if (path.startsWith("/zones/")) return { id: `zone-object-${++next}` };
    const [, kind, key, versions] = /\/(workers\/workers|access\/\w+)(?:\/([^/?]+))?(\/versions)?/.exec(
      path,
    )!;
    if (kind !== "workers/workers") {
      if (path.includes("identity_providers"))
        return {
          result: [{ id: "pin", type: "onetimepin" }],
          result_info: { page: 1, per_page: 50, count: 1, total_count: 1 },
        };
      if (path.endsWith("/revoke_tokens")) return {};
      if (method === "GET") return access.get(key!);
      if (method === "DELETE") return access.delete(key!);
      const twin = [...access.values()].some(
        (each) => "domain" in body && (each as { domain?: unknown }).domain === body["domain"],
      );
      if (key === undefined && twin) throw new CfApiError(400, "application_already_exists");
      const id = key ?? `access-${++next}`;
      const object = { ...body, id, aud: "aud-" + id };
      access.set(id, object);
      return object;
    }
    if (key === undefined) {
      if (find(body["name"] as string)) throw new CfApiError(409, "already exists");
      return add(body["name"] as string, body["tags"] as string[]);
    }
    const worker = find(key);
    if (!worker) throw new CfApiError(404, "not found");
    if (versions) worker.live = body;
    if (method === "DELETE") workers.delete(worker.id);
    return worker;
  };
  const api: Api = async <T>(method: string, path: string, body?: unknown) => {
    const call = `${method} ${path.replace("/accounts/acct/", "")}`;
    log.push(call);
    const fault = faults.find((each) => each.match.test(call));
    if (fault && !fault.done) throw new CfApiError(fault.status, `fault ${fault.status}`);
    const answer = run(method, path, (body ?? {}) as Record<string, unknown>);
    if (fault) throw new CfApiError(fault.status, "lost");
    return answer as T;
  };
  return {
    workers,
    access,
    log,
    add,
    named: (name: string) => find(name),
    lose: (match: RegExp) => faults.push({ match, status: 0, done: true }),
    refuse: (match: RegExp, status: number) => faults.push({ match, status, done: false }),
    heal: () => (faults = []),
    clientOf: (id: string) => cloudflareClient(api, "acct", () => id),
    client: cloudflareClient(api, "acct", () => installation),
  };
}

function setup() {
  const cf = account();
  const store = new MemoryStore();
  const page = { ...exposure({ kind: "r2" }, HOST), zoneId: "included" };
  const run = ({ at = 0, open = true, there = true, maxCalls = 40 } = {}, from = store) => {
    const graph = world([wire("a", { card: "site" }, "alice")], {
      publicSite: open,
      site: { workload: { driver: "site", hostname: HOST } },
    });
    return reconcile({
      desired: plan(graph, there ? [page] : [], T0).objects,
      store: from,
      client: cf.client,
      now: T0 + at * MINUTE,
      maxCalls,
    });
  };
  const error = () =>
    JSON.parse(store.get("page_worker", HOST)?.error ?? "null") as { message: string } | null;
  return { cf, store, run, error };
}
const workerCalls = (log: string[]) => log.filter((call) => call.includes("workers/"));

describe("the Worker of a page", () => {
  it("comes after the login of its address, stays through new versions and goes before that login", async () => {
    const { cf, run } = setup();
    expect((await run()).settled).toBe(true);
    const create = cf.log.indexOf("POST workers/workers");
    expect(cf.log.findIndex((call) => call === "POST access/apps")).toBeLessThan(create);
    expect(cf.named("report")).toMatchObject({
      tags: ["kitshn-page", "kitshn-one"],
      live: { bindings: [{ type: "service", name: "KITSHN", service: "kitshn" }] },
    });
    cf.log.length = 0;
    expect((await run()).settled).toBe(true);
    // Closing the page changes its login only.
    await run({ open: false });
    expect(workerCalls(cf.log)).toEqual([]);
    cf.log.length = 0;
    await run({ there: false });
    expect(cf.log[0]).toMatch(/^DELETE workers\/workers\/worker-/);
    expect(cf.log[1]).toMatch(/^DELETE access\/apps\//);
    expect([cf.workers.size, cf.access.size]).toEqual([0, 0]);
  });

  it("hands the whole request to kitshn, with the login that Access signed", async () => {
    const { cf, run } = setup();
    await run();
    const { modules } = cf.named("report")!.live as { modules: [{ content_base64: string }] };
    const code = await import(/* @vite-ignore */ "data:text/javascript;base64," + modules[0].content_base64);
    const request = new Request(`https://${HOST}/a?b=1`, {
      headers: { "cf-access-jwt-assertion": "signed" },
    });
    const KITSHN = { fetch: (given: Request) => given };
    expect(code.default.fetch(request, { KITSHN })).toBe(request);
  });

  it("is never made while the login of its address fails, and keeps that login while it cannot go", async () => {
    const { cf, run } = setup();
    cf.refuse(/access\/apps/, 403);
    await run();
    expect(cf.workers.size).toBe(0);
    cf.heal();
    await run({ at: 61 });
    expect(cf.workers.size).toBe(1);
    cf.refuse(/^DELETE workers/, 500);
    await run({ at: 62, there: false });
    expect([cf.workers.size, cf.log.some((call) => call.startsWith("DELETE access"))]).toEqual([1, false]);
    cf.heal();
    await run({ at: 64, there: false });
    expect([cf.workers.size, cf.access.size]).toEqual([0, 0]);
  });

  it("is not the page of another kitshn in the same account", async () => {
    const { cf, run } = setup();
    await run();
    expect(await cf.client.pageWorker("report")).toMatchObject({ ours: true });
    expect(await cf.clientOf("two").pageWorker("report")).toMatchObject({ ours: false });
    const page = { kind: "page_worker", key: HOST, body: { script: "report", service: "kitshn" } } as const;
    await expect(cf.clientOf("two").put(page, null)).rejects.toMatchObject({ message: NAME_TAKEN });
  });

  it.each([
    ["its creation", /^POST workers\/workers$/],
    ["its code", /versions/],
  ])("finds its own Worker again when the answer to %s got lost", async (_, step) => {
    const { cf, run, error } = setup();
    cf.lose(step);
    expect((await run()).settled).toBe(false);
    const { id } = cf.named("report")!;
    cf.heal();
    expect((await run({ at: 2 })).settled).toBe(true);
    expect(cf.named("report")).toMatchObject({ id, live: { main_module: "page.js" } });
    expect([cf.workers.size, error()]).toEqual([1, null]);
  });

  it.each([
    ["lost", 0, true],
    ["refused", 400, false],
  ])("leaves nothing behind when the page goes after a half made Worker (%s)", async (_, status, done) => {
    const { cf, store, run } = setup();
    if (done) cf.lose(/^POST workers\/workers$/);
    else cf.refuse(/versions/, status);
    await run();
    expect(cf.workers.size).toBe(1);
    cf.heal();
    // Its login stays as long as the Worker can be there.
    cf.refuse(/^GET workers/, 503);
    await run({ at: 1, there: false });
    expect(cf.access.size).toBeGreaterThan(0);
    cf.heal();
    await run({ at: 3, there: false });
    expect([cf.workers.size, cf.access.size, store.rows.size]).toEqual([0, 0, 0]);
  });

  it("goes on after a restart that forgot what the run before did", async () => {
    const { cf, store, run } = setup();
    // The rows are written at the end of a run, so a stop in the middle keeps none of them.
    await run({}, new MemoryStore());
    const { id } = cf.named("report")!;
    cf.access.clear();
    expect((await run()).settled).toBe(true);
    expect(cf.named("report")?.id).toBe(id);
    expect(store.get("page_worker", HOST)?.applied).toMatchObject({ id });
  });

  it("starts nothing that the calls of a run cannot finish", async () => {
    const made: number[] = [];
    for (let maxCalls = 1; maxCalls <= 12; maxCalls++) {
      const { cf, run } = setup();
      await run({ maxCalls });
      const worker = cf.named("report");
      if (!worker) continue;
      made.push(maxCalls);
      expect(worker.live).not.toBeNull();
    }
    // Some budgets stop before it, and the first one that makes it also finishes it.
    expect(made[0]).toBeGreaterThan(1);
    expect(made).toHaveLength(13 - made[0]!);
  });

  it("never touches another Worker of that name", async () => {
    const { cf, run, error } = setup();
    const other = cf.add("report", ["my-shop"]);
    other.live = "mine";
    expect(await cf.client.pageWorker("report")).toEqual({ id: other.id, ours: false });
    await run();
    expect(error()?.message).toBe(NAME_TAKEN);
    await run({ at: 1, there: false });
    expect(cf.named("report")).toEqual({ id: other.id, name: "report", tags: ["my-shop"], live: "mine" });
    expect(cf.log.filter((call) => /(DELETE|versions).*worker/.test(call))).toEqual([]);
  });

  it("never touches a Worker that took the name while an answer was lost, or after somebody deleted the page's", async () => {
    const lost = setup();
    lost.cf.refuse(/^POST workers\/workers$/, 0);
    await lost.run();
    lost.cf.heal();
    lost.cf.add("report", []).live = "mine";
    await lost.run({ at: 1, there: false });
    expect(lost.cf.named("report")?.live).toBe("mine");
    expect(lost.store.rows.size).toBe(0);

    const { cf, store, run, error } = setup();
    await run();
    cf.workers.clear();
    cf.add("report", []).live = "mine";
    // A copy that came back makes kitshn write each object again.
    const row = store.get("page_worker", HOST)!;
    store.put({ ...row, error: JSON.stringify({ message: "again", attempts: 0, unclear: true }) });
    await run({ at: 1 });
    expect(error()?.message).toBe(NAME_TAKEN);
    await run({ at: 2, there: false });
    expect(cf.named("report")?.live).toBe("mine");
  });

  it("says in one sentence that the account is full", async () => {
    const { cf, run, error } = setup();
    cf.refuse(/^POST workers\/workers$/, 403);
    await run();
    // A missing permission is something else.
    expect(error()?.message).toBe("fault 403");
    const full = cloudflareClient(async () => {
      throw new CfApiError(400, "POST x failed (400): 10037: too many Workers");
    }, "acct");
    await expect(
      full.put({ kind: "page_worker", key: HOST, body: { script: "report", service: "kitshn" } }, null),
    ).rejects.toMatchObject({ status: 403, message: NO_ROOM });
  });
});

it.each([
  ["included", HOST],
  ["own", "report.example.com"],
])("gives a reused address in the %s domain the login of its new card at once", async (_, host) => {
  const cf = account();
  const store = new MemoryStore();
  const site = { workload: { driver: "site", hostname: host } };
  const run = (cardId: "site" | "next", at: number, there = true) => {
    const graph = world([wire("b", { card: "next" }, "bob")], {
      publicSite: true,
      site: site,
      cards: [{ id: "next", capabilities: site }],
    });
    const page = { ...exposure({ kind: "r2" }, host), cardId: cardId as CardId };
    return reconcile({
      desired: plan(graph, there ? [page] : [], T0).objects,
      store,
      client: cf.client,
      now: T0 + at * MINUTE,
    });
  };
  await run("site", 0);
  const before = store.get("access_app", `site:${host}`)!.applied as { id: string; aud: string };
  cf.log.length = 0;
  // The first card went and the second one took its address before kitshn told Cloudflare.
  expect((await run("next", 1)).settled).toBe(true);
  expect(store.get("access_app", `site:${host}`)).toBeNull();
  // The same application, so the address never stands without one, and nobody keeps a login from before.
  expect(store.get("access_app", `next:${host}`)?.applied).toMatchObject({
    ...before,
    body: { domain: host },
  });
  expect(cf.log).toContain(`POST access/apps/${before.id}/revoke_tokens`);
  const bob = [...cf.access].find(([, each]) => JSON.stringify(each).includes("bob@example.com"))!;
  expect(cf.access.get(before.id)).toMatchObject({ policies: [{ id: bob[0] }] });
  expect(cf.access.size).toBe(2);
  await run("next", 2, false);
  expect([cf.access.size, store.rows.size]).toEqual([0, 0]);
});

it("leaves the plan of an own domain as it was", () => {
  const graph = world([], { publicSite: true, site: { workload: { driver: "site" } } });
  const kinds = plan(graph, [exposure({ kind: "r2" })]).objects.map(({ kind }) => kind);
  expect(kinds).toEqual(["access_policy", "access_app", "dns", "worker_route"]);
});
