// @vitest-environment node
import { expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { repair } = await import(
  /* @vite-ignore */ pathToFileURL(resolve("src/panels/repair-storage.mjs")).href
);
const account = "a".repeat(32);
const plan = {
  account,
  host: "kitshn.sample.workers.dev",
  operation: crypto.randomUUID(),
  previous: crypto.randomUUID(),
  expires: Date.now() + 300000,
};
const next = crypto.randomUUID();
const fixture = () => {
  const initial = {
    id: plan.previous,
    number: 1,
    env: {
      KITSHN_HOST: { text: plan.host },
      CLOUDFLARE_ACCOUNT_ID: { text: account },
      ASSETS: { type: "assets" },
      KITSHN: { class_name: "Kitshn" },
      SITE_DO: { class_name: "SiteDO" },
      CLOUDFLARE_API_TOKEN: { type: "secret_text" },
      EXTRA: { type: "secret_text" },
      OTHER: { text: "kept" },
    },
    main_module: "worker.js",
    modules: [{ name: "worker.js", content: "original" }],
    assets: { config: { run_worker_first: true } },
    compatibility_flags: ["nodejs_compat"],
    exports: { Kitshn: { storage: "sqlite" } },
  };
  const status = {
    active: plan.previous,
    latest: plan.previous,
    lose: "",
    writes: [] as string[],
    drift: false,
    concurrent: false,
  };
  let staged = initial;
  const send = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (init.method === "GET") {
      if (path.endsWith("/deployments"))
        return ok({ deployments: [{ versions: [{ percentage: 100, version_id: status.active }] }] });
      if (path.endsWith("/versions")) return ok({ items: [{ id: status.latest }] });
      if (path.endsWith(plan.previous)) return ok(initial);
      if (path.endsWith(next)) return ok(staged);
    }
    const payload = JSON.parse(String(init.body));
    if (init.method === "PATCH" && path.endsWith("/versions/latest")) {
      status.writes.push("stage");
      staged = {
        ...initial,
        id: next,
        number: 2,
        env: { ...initial.env, ...payload.env },
        annotations: payload.annotations,
        ...(status.drift ? { modules: [] } : {}),
      } as typeof initial;
      status.latest = next;
      if (status.concurrent) status.active = crypto.randomUUID();
      if (status.lose === "stage") throw new Error();
      return ok({ id: next });
    }
    if (init.method === "POST" && path.endsWith("/deployments")) {
      status.writes.push("activate");
      status.active = payload.versions[0].version_id;
      if (status.lose === "activate") throw new Error();
      return ok({});
    }
    throw new Error("Unexpected call");
  };
  const report = vi.fn();
  return { status, report, run: () => repair(plan, "fixture", send, report) };
};

it.each(["stage", "activate"])(
  "recovers after a lost %s response with no duplicate effects",
  async (loss) => {
    const { status, run, report } = fixture();
    status.lose = loss;
    await expect(run()).rejects.toThrow("did not answer");
    await run();
    await run();
    expect(status.active).toBe(next);
    expect(status.writes).toEqual(["stage", "activate"]);
    expect(report).toHaveBeenLastCalledWith("BUCKET already points to kitshn. No changes.");
  },
);
it.each(["drift", "concurrent"] as const)("stops before deployment on %s", async (key) => {
  const { status, run } = fixture();
  status[key] = true;
  await expect(run()).rejects.toThrow();
  expect(status.writes).toEqual(["stage"]);
});
