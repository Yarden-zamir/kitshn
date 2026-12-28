// With combined approvals on, a login that signed out opens nothing at the address of kitshn any more, also while
// Cloudflare still accepts its token. One check in the kernel (`admit`) decides that for every route. Other logins of the
// same person go on, and so do connected apps and the logins of Sites.
import { afterEach, expect, vi } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { digest } from "../src/v3/identity/session.ts";
import { controlKey } from "../src/v3/page-control.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { origin, scenario, type Fixture } from "./identity-login.ts";

afterEach(() => void vi.restoreAllMocks());

/** Two logins of the owner, a minute apart, with a token of its own each. */
const logins = async (f: Fixture, browser = false) => ({
  phone: await f.login("owner", browser, 5, Date.now() - 60_000),
  laptop: await f.login("owner", browser, 5, Date.now() - 30_000),
});

scenario(
  "a login that signed out spends no key of a proxy, and another one of the person does",
  async (f) => {
    putCard(f.sql, card("api", { capabilities: { proxy: { baseUrl: "https://api.anthropic.com" } } }));
    const { phone, laptop } = await logins(f);
    const outside = vi.mocked(globalThis.fetch);
    const others = outside.getMockImplementation()!;
    const seen: string[] = [];
    outside.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://api.anthropic.com")) return others(input, init);
      seen.push(url);
      return new Response("answer");
    });
    expect((await phone.post("/proxy/api/v1/things")).status).toBe(200);
    expect((await phone.post("logout")).status).toBe(200);
    expect((await phone.post("/proxy/api/v1/things")).status).toBe(401);
    expect(seen).toHaveLength(1);
    expect((await laptop.post("/proxy/api/v1/things")).status).toBe(200);
    expect(seen).toHaveLength(2);
  },
);

scenario("a login that signed out reaches no Session", async (f) => {
  const { phone, laptop } = await logins(f);
  await phone.post("logout");
  const session = async (login: typeof phone) => (await login.post("/session?pass=none", {})).status;
  expect([await session(phone), await session(laptop)]).toEqual([401, 404]);
});

scenario(
  "a login that signed out stops no public pages, and a stop needs no answer of the kernel",
  async (f) => {
    const at = Math.floor(Date.now() / 1000);
    const token = await accessToken(
      "admin",
      { email: "owner@example.com" },
      { issuedAt: at - 60, expiresAt: at + 300 },
    );
    const id = crypto.randomUUID();
    const { BUCKET } = f.bindings;
    const write = (stopped: boolean) =>
      BUCKET!.put(
        controlKey,
        JSON.stringify({ id, owners: [digest("owner@example.com")], ownersId: id, signedOutAt: 0, stopped }),
      );
    const stop = (kernel = f.bindings.KITSHN) =>
      worker.fetch(
        new Request(`${origin}/stop?stop=${id}`, {
          method: "POST",
          headers: { origin, "cf-access-jwt-assertion": token },
        }),
        { ...f.bindings, KITSHN: kernel },
      );
    const stopped = async () => (await (await BUCKET!.get(controlKey))!.json<{ stopped: boolean }>()).stopped;
    try {
      await write(false);
      f.sql.exec("INSERT INTO auth_signouts VALUES(?,?)", digest(token), Date.now() + 300_000);
      expect([(await stop()).status, await stopped()]).toEqual([403, false]);
      const broken = { loginEnded: () => Promise.reject(new Error("over the daily limit")) };
      const away = { getByName: () => broken } as unknown as typeof f.bindings.KITSHN;
      expect([(await stop(away)).status, await stopped()]).toEqual([200, true]);
      await write(false);
      f.sql.exec("DELETE FROM auth_signouts");
      expect([(await stop()).status, await stopped()]).toEqual([200, true]);
    } finally {
      await BUCKET!.delete(controlKey);
    }
  },
);

scenario("a login has one spelling of its token", async (f) => {
  putCard(f.sql, card("api", { capabilities: { proxy: { baseUrl: "https://api.anthropic.com" } } }));
  const outside = vi.mocked(globalThis.fetch);
  const others = outside.getMockImplementation()!;
  outside.mockImplementation(async (input, init) =>
    (input instanceof Request ? input.url : String(input)).startsWith("https://api.anthropic.com")
      ? new Response("answer")
      : others(input, init),
  );
  const at = Math.floor(Date.now() / 1000);
  const token = await accessToken(
    "admin",
    { email: "owner@example.com" },
    { issuedAt: at - 60, expiresAt: at + 300 },
  );
  f.sql.exec("INSERT INTO auth_signouts VALUES(?,?)", digest(token), Date.now() + 300_000);
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = abc[abc.indexOf(token.at(-1)!) + 1]!;
  const call = async (path: string, spelled: string) =>
    (
      await worker.fetch(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json", "cf-access-jwt-assertion": spelled },
          body: "{}",
        }),
        f.bindings,
      )
    ).status;
  const spelled = { same: token, last: token.slice(0, -1) + last, padded: token + "==" };
  const seen: Record<string, number[]> = {};
  for (const [name, each] of Object.entries(spelled))
    seen[name] = [await call("/proxy/api/v1/things", each), await call("/op/state.read", each)];
  expect(seen).toEqual({ same: [401, 401], last: [401, 401], padded: [401, 401] });
});

scenario("a sign-out closes the open maps of the person, and another login connects again", async (f) => {
  const { phone, laptop } = await logins(f, true);
  const maps = [await phone.listen("/ws"), await laptop.listen("/ws")];
  const closed = maps.map(
    (map) => new Promise<number>((done) => map.addEventListener("close", ({ code }) => done(code))),
  );
  expect((await phone.post("logout")).status).toBe(200);
  expect(await Promise.all(closed)).toEqual([4001, 4001]);
  await expect(phone.listen("/ws")).rejects.toThrow("401");
  (await laptop.listen("/ws")).close();
});
