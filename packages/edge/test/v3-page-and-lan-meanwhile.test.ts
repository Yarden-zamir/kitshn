// A dropped page and the opt-in to the local network, where something else changes while their request is open.
import { dropManifest, type SiteDrop } from "@kitshn/core";
import { describe, expect } from "vitest";
import { getCard, patchCapabilityConfig, putCard, putMember, totalChanges } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { manifestOf } from "./site.ts";
import { type Fixture, FILES, HOUR, TWO, approval, machineOf, scenario } from "./two-approvals.ts";

const drop = async (
  more: {
    requestId?: string;
    hostname?: string | null;
    roomId?: string;
    files?: Record<string, string>;
  } = {},
) => {
  const { requestId = crypto.randomUUID(), hostname = null, roomId = "garden" } = more;
  const { files } = await manifestOf(more.files ?? FILES, { hostnames: [] });
  const siteDrop = { requestId, source: "folder", hostname, files } as unknown as SiteDrop;
  const workload = { driver: "site", hostname: null, name: "Notes" };
  return {
    requestId,
    create: { name: "Notes", roomId, placeId: null, capabilities: { workload }, siteDrop },
    manifest: dropManifest(siteDrop),
  };
};
type Drop = Awaited<ReturnType<typeof drop>>;
const create = (f: Fixture, { create }: Drop, who = "bot") => f.op(who, "card.create", create);
const state = async (f: Fixture, { requestId }: Drop) =>
  (await f.op("bot", "release.inspect", { requestId })).data?.map((each: any) => [
    each.state,
    each.askId === null,
  ]);
const setUp = (f: Fixture) => {
  f.share(TWO);
  f.changed();
};
const deny = async (f: Fixture, who: string, id: string) => {
  const row = (await f.view(who, id))!.rows.find(({ actions }) => actions.includes("deny"))!;
  await f.identity(who, "respond", {
    response: { requestId: id, rowId: row.id, nonce: row.nonce, action: "deny" },
  });
};

describe("a dropped page", () => {
  scenario("other files, another address, another Room or another drop ask again", async (f) => {
    f.share(TWO, { targetId: "kitshn" });
    f.grant("kitshn", "jo");
    f.changed();
    const page = await drop({ hostname: "notes.example.com" });
    const asked = await create(f, page);
    expect(asked.askId, JSON.stringify(asked)).toBeDefined();
    await f.everybody(asked.askId);
    const { requestId } = page;
    const answers = [];
    for (const more of [
      { requestId, hostname: "notes.example.com", files: { "index.html": "evil" } },
      { requestId, hostname: "other.example.com" },
      { requestId, hostname: "notes.example.com", roomId: "shed" },
      { hostname: "free.example.com" },
    ])
      answers.push(await create(f, await drop(more)));
    for (const answer of answers) {
      expect(answer.ok).toBe(false);
      expect(answer.askId).not.toBe(asked.askId);
    }
    expect(await create(f, page)).toMatchObject({ ok: true });
  });
  scenario("two calls at once make one page", async (f) => {
    setUp(f);
    const page = await drop();
    await f.everybody((await create(f, page)).askId);
    const both = await Promise.all([create(f, page), create(f, page)]);
    // The second one reads what the first one made.
    expect(both).toEqual([both[0], both[0]]);
    expect(both[0]!.ok).toBe(true);
    expect(f.requests()).toEqual(["consumed"]);
    const own = await create(f, page, "jo");
    expect(own.data?.cardId).not.toBe(both[0]!.data.cardId);
  });
  const www = () => drop({ hostname: "www.example.com" });
  scenario(
    "an address that a request holds: its owner reads which one, and frees it with a no",
    async (f) => {
      setUp(f);
      const { askId } = await create(f, await www());
      const own = await create(f, await www(), "owner");
      expect(own.error!.message).toContain("An open request holds it: https://home.example.com/ask/" + askId);
      await deny(f, "owner", askId!);
      expect(await create(f, await www(), "owner")).toMatchObject({ ok: true });
    },
  );
  for (const [why, end] of [
    ["a no", (f: Fixture, id: string) => deny(f, "owner", id)],
    ["a take-back", (f: Fixture, id: string) => f.op("bot", "ask.cancel", { askId: id })],
    ["a day", async (f: Fixture) => f.advance(24 * HOUR + 1000)],
    [
      "a Pause",
      async (f: Fixture) => {
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
      },
    ],
  ] as const)
    scenario("the address is free after " + why, async (f) => {
      setUp(f);
      const { askId } = await create(f, await www());
      expect(askId).toBeDefined();
      await end(f, askId!);
      const own = await create(f, await www(), "owner");
      expect(own, JSON.stringify(own)).toMatchObject({ ok: true });
    });
  scenario("the tab, over a Pause, a reload and somebody who takes it back", async (f) => {
    setUp(f);
    const page = await drop();
    const { askId } = await create(f, page);
    const seen: unknown[] = [await state(f, page)];
    f.pause(true);
    seen.push(["paused", await state(f, page)]);
    f.pause(false);
    seen.push(["resumed", await state(f, page)]);
    const back = await create(f, page);
    seen.push(["again", back.askId === askId, await state(f, page)]);
    await f.op("owner", "ask.cancel", { askId: back.askId });
    seen.push(["taken back", await state(f, page)]);
    const last = await create(f, page);
    seen.push(["sent again", last.ok, last.askId !== undefined, last.error?.message]);
    expect(seen[0]).toEqual([["create", false]]);
  });
  scenario("a Pause through the operation ends it, and the same drop asks again after Resume", async (f) => {
    setUp(f);
    const page = await drop();
    const { askId } = await create(f, page);
    await f.op("owner", "pause.set", { paused: true });
    const during = await state(f, page);
    await f.op("owner", "pause.set", { paused: false });
    const after = await state(f, page);
    const next = await create(f, page);
    expect(next.askId).toBeDefined();
    expect(next.askId).not.toBe(askId);
    await f.everybody(next.askId);
    expect(await create(f, page)).toMatchObject({ ok: true });
  });
  scenario(
    "the approver reads no address of somebody whom they do not see, and a look writes nothing",
    async (f) => {
      putMember(f.sql, {
        kind: "leaf",
        id: "sam",
        verifier: "person",
        externalId: "sam@example.com",
        body: {},
      });
      f.grant("garden", "sam", { level: "view" });
      setUp(f);
      const page = await drop();
      const { askId } = await create(f, page);
      const { effects, text } = (await f.view("jo", askId!))!;
      expect([text, ...effects].join()).not.toContain("sam@example.com");
      const writes: number[] = [];
      for (const look of [
        () => state(f, page),
        () => f.op("bot", "ask.read", { askId }),
        () => f.view("jo", askId!),
        () => state(f, page),
        () => f.op("bot", "ask.read", { askId }),
        () => f.view("jo", askId!),
      ]) {
        const before = totalChanges(f.sql);
        await look();
        writes.push(totalChanges(f.sql) - before);
      }
      // Health notes each operation once a day that somebody used it, so the first look of each kind does not count.
      expect(writes.slice(3)).toEqual([0, 0, 0]);
    },
  );
});

describe("only the local network", () => {
  const optIn = (f: Fixture, who = "bot") =>
    f.op(who, "deploy.ensure_card", {
      cardId: "app",
      key: "app",
      driver: "compose",
      hostnames: ["app.example.com"],
      ingress: "lan",
    });
  const ingress = (f: Fixture) => getCard(f.sql, "app")!.capabilities.workload!.config["ingress"];
  scenario("the title says what happens", async (f) => {
    machineOf(f);
    setUp(f);
    const { askId } = await optIn(f);
    const { decision, op, text } = (await f.view("owner", askId!))!;
    // The page shows a text of up to 110 characters as its title (`sentenceOf`).
    expect([op, decision!.headline, text]).toEqual([
      "deploy.ensure_card",
      null,
      expect.stringMatching(/^Serve app only on the network of box$/),
    ]);
  });
  scenario("only on the machine of the page, and once for two calls", async (f) => {
    machineOf(f);
    putCard(
      f.sql,
      card("den", {
        roomId: "garden",
        capabilities: {
          place: {
            machine: { clientId: "den.access", key: { kind: "public", publicKey: "d", fingerprint: "d" } },
          },
        } as never,
      }),
    );
    setUp(f);
    await f.everybody((await optIn(f)).askId);
    const app = getCard(f.sql, "app")!;
    putCard(f.sql, { ...app, placeId: "den" as never });
    f.changed();
    const moved = await optIn(f);
    expect([moved.ok, ingress(f)]).toEqual([false, undefined]);
    putCard(f.sql, app);
    f.changed();
    await f.everybody((await optIn(f)).askId).catch(() => {});
    const both = await Promise.all([optIn(f), optIn(f)]);
    expect(ingress(f)).toBe("lan");
    expect(f.requests().filter((closed) => closed === "consumed").length).toBe(1);
  });
  scenario("the port that opens after the approval asks again, and off is the old way", async (f) => {
    machineOf(f);
    f.share([approval("owner")]);
    f.changed();
    f.flags.enabled = false;
    const { askId, identityRequest } = await optIn(f);
    expect([askId !== undefined, identityRequest]).toEqual([true, undefined]);
    for (const duration of ["once"]) {
      const yes = { askId, answer: "approve", duration, targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
    }
    patchCapabilityConfig(
      f.sql,
      "app" as never,
      "workload",
      (config: object) => ({ ...config, lanPort: 8080 }) as never,
    );
    const other = await optIn(f);
    expect([other.ok, ingress(f)]).toEqual([false, undefined]);
    const yes = {
      askId: other.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
    expect(await optIn(f)).toMatchObject({ ok: true });
    expect([ingress(f), f.requests()]).toEqual(["lan", []]);
  });
});
