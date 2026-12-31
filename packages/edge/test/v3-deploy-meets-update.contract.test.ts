// The command line against the real kernel while kitshn updates itself: the answer of a step gets lost, before or after
// the kernel did it, and the step still happens once.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { opClient } from "../../kitshn/src/v3/client.ts";
import { throughUpdate } from "../../kitshn/src/v3/through-update.ts";
import { putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { agent, ana, call, manifestOf, op, seed, type Identity, type Site } from "./site.ts";

type When = "before" | "after";
const WHEN = ["before", "after"] as const;

/** The client of a deploy as `who`. The answer of the first call of `step` gets lost. */
function cli(at: Site, who: Identity, step = "", when: When = "after") {
  const said: string[] = [];
  let cut = false;
  const client = opClient(
    "https://kit.example.com",
    async () => ({}),
    async (url, init) => {
      const lose = !cut && url.pathname === `/op/${step}`;
      cut ||= lose;
      if (lose && when === "before") return new Response(null, { status: 500 });
      const answer = await call(at.object, who, url.pathname, {
        ...init,
        redirect: "manual",
      });
      if (!lose) return answer;
      await answer.text();
      return new Response(null, { status: 500 });
    },
  );
  const io = { err: (line: string) => void said.push(line), sleep: async () => {} };
  return { call: throughUpdate({ client, io }).client.call, said, lost: () => cut };
}
const count = (at: Site, table: string, where = "1=1") =>
  inDb(at.object, (sql) => sql.exec(`SELECT 1 FROM ${table} WHERE ${where}`).toArray().length);
const approve = (at: Site, askId: string) =>
  op(at.object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });

describe.each(WHEN)("an answer that gets lost %s the work", (when) => {
  it.each(["release.deploy", "release.upload", "release.activate"])(
    "leaves one live version of a Site: %s",
    async (step) => {
      const at = await seed();
      const { call: send, lost } = cli(at, ana, step, when);
      const manifest = await manifestOf({ "index.html": "one" });
      const { cardId } = at;
      const staged = await send("release.deploy", { cardId, requestId: "github-1", manifest });
      expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
      const ref = { cardId, revision: (staged as { data: { revision: string } }).data.revision };
      const file = { body: new Blob(["one"]) };
      expect(await send("release.upload", { ...ref, path: "index.html" }, file)).toMatchObject({ ok: true });
      const live = await send("release.activate", { ...ref, manifest });
      expect(live).toMatchObject({ ok: true, data: { revision: ref.revision } });
      expect(lost()).toBe(true);
      expect(await count(at, "site_releases", "current=1")).toBe(1);
      expect(await count(at, "site_releases")).toBe(1);
      expect(await count(at, "changes", `summary='release.deploy ${cardId} ${ref.revision}'`)).toBe(1);
    },
  );

  it("asks one person once for a Worker, and puts one version live", async () => {
    const at = await seed();
    await inDb(at.object, (sql) =>
      putCard(
        sql,
        card("api", {
          placeId: "place-edge",
          roomId: "team",
          capabilities: { workload: { driver: "cf-worker", script: "api", hostnames: [] } },
        }),
      ),
    );
    await runInDurableObject(stub(at.object), (kernel) => kernel.workers.live("api"));
    const plan = { cardId: "api", module: "export default {}" };
    const asking = cli(at, agent, "cf-app.deploy", when);
    const asked = (await asking.call("cf-app.deploy", plan)) as { askId: string };
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(await count(at, "request_parents")).toBe(1);
    expect(await approve(at, asked.askId)).toMatchObject({ ok: true });
    const going = cli(at, agent, "cf-app.deploy", when);
    expect(await going.call("cf-app.deploy", plan)).toMatchObject({
      ok: true,
      data: { script: "api", observedVersion: expect.any(String) },
    });
    expect([asking.lost(), going.lost(), await count(at, "request_parents")]).toEqual([true, true, 1]);
    const { calls } = await runInDurableObject(stub(at.object), (kernel) => ({
      calls: [...kernel.workers.calls],
    }));
    expect(calls.filter((each) => each.startsWith("PUT") && each.includes("scripts/api"))).toHaveLength(1);
  });

  it("asks once for a new app, and makes its card once", async () => {
    const at = await seed();
    const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
    await inDb(at.object, (sql) => {
      putMember(sql, { id: "shop", kind: "leaf", verifier: "repo", externalId: "acme/shop", body: {} });
      putWire(sql, wire("ask-shop", { targetId: "team", who: "shop", asks: "ana" }));
    });
    const app = { key: "app", driver: "site", hostnames: [], suggest: { room: "Team", wires: [] } };
    const asking = cli(at, shop, "deploy.ensure_card", when);
    const asked = (await asking.call("deploy.ensure_card", app)) as { askId: string };
    expect(asked.askId).toEqual(expect.any(String));
    expect([asking.lost(), await count(at, "request_parents")]).toEqual([true, 1]);
    const yes = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await op(at.object, ana, "ask.answer", yes)).toMatchObject({ ok: true });
    const making = cli(at, shop, "deploy.ensure_card", when);
    const made = await making.call("deploy.ensure_card", app);
    // A repeat finds the card that the first call made.
    expect(made).toMatchObject({
      ok: true,
      data: { cardId: "app-shop-777-prod", created: when === "before" },
    });
    expect(making.lost()).toBe(true);
    expect(await count(at, "request_parents")).toBe(1);
  });
});

it("a repeat waits for the first activation, and another login does not", async () => {
  const at = await seed();
  const manifest = await manifestOf({ "index.html": "one" });
  const { data } = await op(at.object, ana, "release.deploy", {
    cardId: at.cardId,
    requestId: "r1",
    manifest,
  });
  const ref = { cardId: at.cardId, revision: data.revision };
  await op(at.object, ana, "release.upload", { ...ref, path: "index.html" }, "one");
  const activate = (input: object = { ...ref, manifest }) => op(at.object, ana, "release.activate", input);
  const [first, again, other] = await Promise.all([activate(), activate(), activate(ref)]);
  for (const each of [first, again])
    expect(each).toMatchObject({ ok: true, data: { revision: ref.revision } });
  // Not the same call.
  expect(other.error?.message).toBe("A release is in progress. Retry the same revision.");
  expect(await count(at, "changes", `summary='release.deploy ${at.cardId} ${ref.revision}'`)).toBe(1);
});
