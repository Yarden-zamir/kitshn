import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { planReset } from "@kitshn/core/usage";
import { dailyLimit, limitResponse } from "../src/v3/plan-limit.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

const message = "Exceeded the daily limit for Durable Objects rows read.";
const now = Date.parse("2026-12-31T23:59:59.500Z");

it("requires explicit daily Durable Object exhaustion", () => {
  for (const error of [
    new Error("Error 1101"),
    new Error("Exceeded the account's spending cap for Durable Objects"),
    new Error("Durable Object is overloaded. Too many requests queued."),
    new Error("Daily limit exceeded"),
    new Error("Daily limit exceeded for D1"),
    Object.assign(new Error(message), { overloaded: true }),
    Object.assign(new Error(message), { retryable: true }),
  ])
    expect(dailyLimit(error)).toBe(false);
  expect(dailyLimit(Object.assign(new Error(message), { remote: true }))).toBe(true);
  expect(dailyLimit(new Error("Durable Objects daily rows written quota exceeded"))).toBe(true);
});

it("rounds Retry-After up to the next UTC day, including New Year", async () => {
  const response = limitResponse(new Request("https://kit.example.com/connect"), now);
  expect(response.headers.get("retry-after")).toBe("1");
  expect(planReset(response)).toBe(now + 500);
  expect(await response.json()).toMatchObject({
    error: { code: "daily-limit", resetAt: "2027-01-01T00:00:00.000Z" },
  });
});

it("handles an exception crossing the workerd fetch and RPC boundaries without disclosing visitor details", async () => {
  const settings = env as unknown as V3Env;
  const stub = settings.KITSHN.getByName("kitshn");
  await runInDurableObject(stub, (app) => {
    // Fail before either entry point can read data. Keep the actual workerd transports.
    Object.defineProperty(app, "usage", {
      value: {
        run() {
          throw new Error(message);
        },
      },
    });
  });
  await expect(stub.fetch("https://kit.example.com/api/state")).rejects.toMatchObject({
    message,
    remote: true,
  });
  stubAccessCerts();
  const token = await accessToken("admin-aud", { email: "private-user@example.com" });
  const api = await worker.fetch(
    new Request("https://kit.example.com/api/state", {
      headers: { "cf-access-jwt-assertion": token },
    }),
    settings,
  );
  expect(api.status).toBe(503);
  expect(planReset(api)).not.toBeNull();
  const page = await worker.fetch(
    new Request("https://private-host.example.com/private-card", {
      headers: { accept: "text/html" },
    }),
    settings,
  );
  expect(page.status).toBe(503);
  expect(page.headers.get("cache-control")).toBe("no-store");
  const html = await page.text();
  expect(html).toContain("Daily limit reached");
  expect(html).not.toMatch(/private-|example\.com|rows read/);
});
