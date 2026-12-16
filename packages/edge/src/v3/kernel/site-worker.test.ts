import { expect, it, vi } from "vitest";
import { reconcileAddress, siteDomain, siteModule, type Assignment } from "./site-worker.ts";
import type { ReleaseAccount } from "../plugins/cf-app.ts";

const host = "ks-0123456789abcdefabcd.sample.workers.dev";
const id = "a".repeat(32);
const assignment: Assignment = {
  host,
  account: "account",
  tag: "owned",
  state: "reserved",
  desired: "current",
};

it("runs only the fixed module on its assigned origin and discards ambient credentials", async () => {
  const source = siteModule(host, "route");
  const module = await import(/* @vite-ignore */ "data:text/javascript;base64," + btoa(source));
  const forward = vi.fn(() => new Response("ok"));
  const invoke = (url: string, init: RequestInit = {}) =>
    module.default.fetch(new Request("https://" + url, init), { SITE: { fetch: forward } });
  for (const url of [
    "kitshn.sample.workers.dev",
    "preview-" + host,
    "ks-0123456789abcdefabce.sample.workers.dev",
    "v1-" + host,
  ])
    expect(invoke(url).status).toBe(404);
  expect(invoke(host, { method: "POST" }).status).toBe(404);
  expect(invoke(host, { headers: { upgrade: "websocket" } }).status).toBe(404);
  expect(invoke(host, { headers: { "sec-fetch-dest": "serviceworker" } }).status).toBe(404);
  expect(forward).not.toHaveBeenCalled();
  expect(
    invoke(host + "/asset.css", {
      headers: {
        cookie: "sample",
        authorization: "ignored",
        "cf-access-jwt-assertion": "ignored",
        "x-kitshn-assignment": "ignored",
      },
    }).status,
  ).toBe(200);
  expect(forward).toHaveBeenCalledWith("https://" + host + "/asset.css", {
    method: "GET",
    redirect: "manual",
    headers: { "x-kitshn-assignment": "route", accept: "*/*" },
  });
});

it.each(["bad.dot", "-leading", "trailing-", "a".repeat(64), "UPPER", "a/b", ""])(
  "rejects invalid account label %s",
  async (subdomain) => {
    const api = {
      accountId: "account",
      call: vi.fn(async () => ({ subdomain })),
    } as unknown as ReleaseAccount;
    await expect(siteDomain(api)).rejects.toThrow();
  },
);

it("refuses a name collision or a replaced Worker before any writes", async () => {
  const call = vi.fn(async (_method: string, path: string) =>
    path.endsWith("/subdomain")
      ? { subdomain: "sample" }
      : { id, name: host.split(".")[0], tags: ["foreign"] },
  );
  const api = { accountId: "account", call } as unknown as ReleaseAccount;
  await expect(reconcileAddress(api, { ...assignment }, "proof", vi.fn(), vi.fn())).rejects.toThrow(
    /ownership/,
  );
  await expect(
    reconcileAddress(api, { ...assignment, worker: "b".repeat(32) }, "proof", vi.fn(), vi.fn()),
  ).rejects.toThrow(/ownership/);
  expect(call.mock.calls.every(([method]) => method === "GET")).toBe(true);
});
