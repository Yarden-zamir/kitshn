// What the Worker answers for a call that is in its object when an update replaces the object.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import realWorker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

describe("the Worker while its object starts again", () => {
  const settings = env as unknown as V3Env;
  /** A call that is in the object when an update replaces it. */
  async function during(headers: Record<string, string>) {
    stubAccessCerts();
    const token = await accessToken("admin-aud", { email: "owner@example.com" });
    const kernel = settings.KITSHN.getByName("kitshn");
    let held = false;
    await runInDurableObject(kernel, (instance) => {
      instance["personOp"] = () => {
        held = true;
        return new Promise(() => {});
      };
    });
    const answer = realWorker.fetch(
      new Request("https://kit.example.com/op/ask.read", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": token, "content-type": "application/json", ...headers },
        body: JSON.stringify({ askId: "missing" }),
      }),
      settings,
    );
    // No promise of an object settles in another one.
    await vi.waitUntil(() => held);
    await runInDurableObject(kernel, (_, state) => state.abort("Its code was updated.")).catch(() => {});
    return answer;
  }

  it("says so to a program, in no words that an op result could hold", async () => {
    const answer = await during({});
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(answer.headers.get("content-type")).toContain("text/plain");
    expect(await answer.text()).toContain("kitshn starts again");
  });

  const answers = (host: string, error: Error) =>
    realWorker.fetch(
      new Request(`https://${host}/api/asks/one`, {
        headers: { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      }),
      {
        ...settings,
        DEV_IDENTITY: undefined,
        KITSHN_IMPORT: "waits",
        KITSHN: { getByName: () => ({ importStatus: () => Promise.reject(error) }) },
      } as unknown as V3Env,
    );
  const broken = (more: object) => Object.assign(new Error("It broke."), more);

  it.each([{ durableObjectReset: true }, { retryable: true }])(
    "shows a person a page after %o",
    async (more) => {
      const page = await answers("kit.example.com", broken(more));
      expect([page.status, page.headers.get("retry-after")]).toEqual([503, "5"]);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toContain("kitshn starts again");
    },
  );

  it("passes every other error on, and any error of a Site, whose pages send a change again after a 503", async () => {
    for (const more of [{}, { retryable: true, overloaded: true }])
      await expect(answers("kit.example.com", broken(more))).rejects.toThrow("It broke.");
    await expect(answers("report.example.com", broken({ durableObjectReset: true }))).rejects.toThrow(
      "It broke.",
    );
  });
});
