// A domain that kitshn does not have yet, with combined approvals and without: asked for alone, and as a part of a new app.
import { type NextStep, utcTime } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { deleteWire, getCard, putWire } from "../src/v3/db/store.ts";
import { makeDefaultShares } from "../src/v3/kernel/default-shares.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { DOMAIN_USE_MS, runtimeZones } from "../src/v3/kernel/infrastructure.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { ACCOUNT, GARDEN, fakeAccount } from "./cloudflare-account.ts";
import { type Answer, type Fixture, TWO, fixture, settings } from "./two-approvals.ts";

Object.assign(settings, {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_ZONE_ID: "c".repeat(32),
});
const HOST = "shop.garden.example";
const ZONE_CARD = "zone-garden_example";
const HOUR = 3_600_000;

/** `combined`: whether combined approvals are on. */
const inside = (
  combined: boolean,
  scenario: (f: Fixture & { cloudflare: ReturnType<typeof fakeAccount>["status"] }) => Promise<void>,
) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    const { status } = fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION);
    f.flags.enabled = combined;
    makeDefaultShares(f.sql, Date.now());
    f.changed();
    await scenario(Object.assign(f, { cloudflare: status }));
  });
const room = (f: Fixture, more: object = {}) =>
  putWire(f.sql, {
    id: "bot-room",
    who: "bot",
    targetKind: "room",
    targetId: "garden",
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ...more,
  });
const wiresOf = (f: Fixture) =>
  [...loadGraph(f.sql).wires.values()].filter(({ targetId }) => targetId === ZONE_CARD);
const app = { key: "shop", driver: "cf-worker", hostnames: [HOST] };
/** The lines that the owner reads. */
const lines = async (f: Fixture, combined: boolean, id: string, who = "owner"): Promise<string> =>
  combined ? JSON.stringify((await f.view(who, id))!.decision) : await (await f.page(who, id)).text();
const yes = async (f: Fixture, combined: boolean, id: string, who = "owner") => {
  if (combined) return expect(await f.approve(who, id)).toEqual({ accepted: true });
  const { review } = JSON.parse(await (await f.page(who, id)).text()) as { review?: string };
  const answer = { askId: id, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op(who, "ask.answer", { ...answer, ...(review ? { review } : {}) })).toMatchObject({
    ok: true,
  });
};
const needs = (answer: Answer) => (answer.error as { needs?: NextStep } | undefined)?.needs;

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, combined) => {
  it("an agent asks an owner for a domain by the default share, and gets it for a day", () =>
    inside(combined, async (f) => {
      const input = { hostname: HOST };
      const asked = await f.op("bot", "domains.add", input);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      const text = await lines(f, combined, asked.askId!);
      for (const part of [
        "nothing here publishes at garden.example",
        HOST,
        "They may use every free address of this domain, not only the one they named. An address that they take stays.",
      ])
        expect(text).toContain(part);
      // Whoever only controls a Room does not decide about the domains of all of kitshn.
      if (combined) expect(await f.view("jo", asked.askId!)).toBeUndefined();
      await yes(f, combined, asked.askId!);
      const added = await f.op("bot", "domains.add", input);
      expect(added.data).toMatchObject({ name: GARDEN.name });
      expect(runtimeZones(f.sql)).toEqual([{ name: GARDEN.name, id: GARDEN.id }]);
      expect(wiresOf(f)).toMatchObject([{ who: "bot", level: "use" }]);
      expect(wiresOf(f)[0]!.endsAt! - Date.now()).toBeLessThanOrEqual(DOMAIN_USE_MS);
    }));

  it("a new app of a repository asks once for the app and its domain, and no share is made for the domain", () =>
    inside(combined, async (f) => {
      const run = () => f.run("1", undefined, { name: "deploy.ensure_card", input: app });
      const asked = await run();
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      const text = await lines(f, combined, asked.askId!);
      expect(text).toContain(`Adds the new domain garden.example to this kitshn, for ${HOST}.`);
      expect(text).toContain(HOST);
      expect(text).not.toContain("one day after");
      expect(runtimeZones(f.sql)).toEqual([]);
      await yes(f, combined, asked.askId!);
      const made = await run();
      expect(made.data).toMatchObject({ created: true, domains: [GARDEN.name] });
      expect(runtimeZones(f.sql)).toHaveLength(1);
      expect(getCard(f.sql, made.data.cardId)?.capabilities.workload?.config).toMatchObject({
        hostnames: [HOST],
      });
      expect(wiresOf(f)).toEqual([]);
      // Its next deploy keeps the address, and another one in the domain needs a yes again.
      expect((await run()).data).toMatchObject({ created: false });
    }));

  it("an agent who needs no approval for the app gets the call that asks for the domain, and goes on after it", () =>
    inside(combined, async (f) => {
      room(f);
      const deploy = () =>
        f.op("bot", "deploy.ensure_card", { ...app, cardId: "shop", suggest: { room: "Garden" } });
      const refused = await deploy();
      expect(refused.error?.code).toBe("refused");
      expect(needs(refused)).toMatchObject({
        what: expect.stringContaining(HOST),
        where: expect.stringMatching(/^https:/),
        call: { op: "domains.add", input: { hostname: HOST } },
      });
      const { op, input } = needs(refused)!.call!;
      const { askId } = await f.op("bot", op, input);
      await yes(f, combined, askId!);
      expect((await f.op("bot", op, input)).ok).toBe(true);
      expect((await deploy()).data).toMatchObject({ created: true });
    }));

  it.each([
    ["an hour", HOUR, HOUR],
    ["no end", null, DOMAIN_USE_MS],
  ])(
    "a yes of somebody whose right has %s gives no more than that, and the page says it",
    (_right, has, gives) =>
      inside(combined, async (f) => {
        const now = Date.now();
        for (const { id, who } of loadGraph(f.sql).wires.values())
          if (who === "all:members") deleteWire(f.sql, id);
        const edge = { targetKind: "card", targetId: "place-edge", ops: ["domains.add"] } as const;
        const endsAt = has && now + has;
        room(f, { ...edge, id: "jo-adds", who: "jo", endsAt });
        room(f, { ...edge, id: "bot-asks", asks: "jo" });
        // The end of a share that has nothing to do with it changes nothing.
        room(f, { id: "kim-room", who: "kim", endsAt: now + HOUR / 2 });
        room(f, { ...edge, id: "kim-edge", who: "kim", endsAt: now + HOUR / 2 });
        f.changed();
        const add = () => f.op("bot", "domains.add", { hostname: HOST });
        const { askId } = await add();
        const text = await lines(f, combined, askId!, "jo");
        expect(text).toContain("every free address of this domain");
        if (endsAt)
          expect(text).toContain(`ends on ${utcTime(endsAt)}. With their yes, the use ends then too.`);
        else expect(text).not.toContain("With their yes");
        await yes(f, combined, askId!, "jo");
        const until = (has ? now : Date.now()) + gives;
        expect((await add()).data).toMatchObject({ state: "added", until });
        expect(wiresOf(f)).toMatchObject([{ who: "bot", endsAt: until }]);
      }),
  );

  it("a use ends with the share that asked for it", () =>
    inside(combined, async (f) => {
      const endsAt = Date.now() + HOUR;
      for (const wire of loadGraph(f.sql).wires.values())
        if (wire.who === "all:members") putWire(f.sql, { ...wire, endsAt });
      f.changed();
      const add = () => f.op("bot", "domains.add", { hostname: HOST });
      const { askId } = await add();
      expect(await lines(f, combined, askId!)).toContain(
        `ends on ${utcTime(endsAt)}, and the use ends then too`,
      );
      await yes(f, combined, askId!);
      expect((await add()).data).toMatchObject({ until: endsAt });
    }));

  it("a yes for the bucket counts that came after the owner turned R2 on, and only the owner read about it", () =>
    inside(combined, async (f) => {
      Object.assign(f.cloudflare, { error: 400, bound: true });
      const create = () => f.op("bot", "storage.create_bucket", {});
      const asked = await create();
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(JSON.stringify(asked)).not.toMatch(/R2|cloudflare/i);
      const text = await lines(f, combined, asked.askId!);
      for (const part of ["kitshn cannot create the bucket yet", "Cloudflare R2 can cost money"])
        expect(text).toContain(part);
      f.cloudflare.error = 0;
      await yes(f, combined, asked.askId!);
      expect((await create()).data).toMatchObject({ state: "created" });
    }));

  it("a first deploy from a computer asks once for the app and its domain", () =>
    inside(combined, async (f) => {
      room(f, { asks: "owner" });
      const input = { ...app, claim: { repo: "acme/shop" }, suggest: { room: "Garden" } };
      const deploy = () => f.op("bot", "deploy.ensure_card", input);
      const { askId } = await deploy();
      const text = await lines(f, combined, askId!);
      for (const part of [GARDEN.name, "kitshn did not check that"]) expect(text).toContain(part);
      await yes(f, combined, askId!);
      const { data } = await deploy();
      expect(data).toMatchObject({ created: true, domains: [GARDEN.name] });
      expect(runtimeZones(f.sql).map(({ name }) => name)).toContain(GARDEN.name);
      expect(getCard(f.sql, data.cardId)).toMatchObject({ roomId: "garden" });
    }));

  it("and where its share needs no yes for the app, it gets the call that asks for the domain", () =>
    inside(combined, async (f) => {
      room(f);
      const input = { ...app, claim: { repo: "acme/shop" }, suggest: { room: "Garden" } };
      const deploy = () => f.op("bot", "deploy.ensure_card", input);
      const call = needs(await deploy())?.call;
      expect(call).toEqual({ op: "domains.add", input: { hostname: HOST } });
      const { askId } = await f.op("bot", call!.op, call!.input);
      await yes(f, combined, askId!);
      expect((await f.op("bot", call!.op, call!.input)).ok).toBe(true);
      expect((await deploy()).data).toMatchObject({ created: true });
    }));

  it("reads the same for a domain that kitshn has and one that it does not, whoever approves the app", async () => {
    const names = ["hidden.example", GARDEN.name, "nothing.example"];
    for (const share of ["jo", "owner", "no share of the Room", "no share for a domain either"]) {
      const told = new Set<string>();
      for (const name of names)
        await inside(combined, async (f) => {
          const hidden = { ...GARDEN, name: names[0]!, id: "d".repeat(32) };
          f.cloudflare.zones = [GARDEN, hidden];
          expect((await f.op("owner", "domains.add", { name: hidden.name })).ok).toBe(true);
          if (share === "jo" || share === "owner") room(f, { asks: share });
          if (share === "no share for a domain either")
            for (const { id, who } of loadGraph(f.sql).wires.values())
              if (who === "all:members") deleteWire(f.sql, id);
          f.changed();
          const input = { ...app, hostnames: ["shop." + name], claim: { repo: "acme.co/shop" } };
          const answer = await f.op("bot", "deploy.ensure_card", { ...input, suggest: { room: "Garden" } });
          const own = answer.askId && (await f.op("bot", "ask.read", { askId: answer.askId })).data;
          const said = JSON.stringify([answer, own])
            .replaceAll(name, "NAME")
            .replaceAll(/\d{13}/g, "TIME");
          told.add(answer.askId ? said.replaceAll(answer.askId, "ID") : said);
        });
      expect([...told], share).toHaveLength(1);
    }
  });

  it("goes on where whoever approves the app may not give its new domain", () =>
    inside(combined, async (f) => {
      room(f, { asks: "jo" });
      const deploy = () =>
        f.op("bot", "deploy.ensure_card", { ...app, cardId: "shop", suggest: { room: "Garden" } });
      if (combined) {
        const first = await deploy();
        // An owner can give both, so one yes is enough.
        expect(await lines(f, combined, first.askId!)).toContain(GARDEN.name);
        await yes(f, combined, first.askId!);
        expect((await deploy()).data).toMatchObject({ created: true, domains: [GARDEN.name] });
        return;
      }
      const input = { hostname: HOST };
      const { askId } = await f.op("bot", "domains.add", input);
      await yes(f, combined, askId!);
      expect((await f.op("bot", "domains.add", input)).ok).toBe(true);
      const second = await deploy();
      expect(await lines(f, combined, second.askId!, "jo")).toContain(HOST);
    }));

  it("an owner deploys to a new domain without any question, and the answer names the domain", () =>
    inside(combined, async (f) => {
      expect((await f.op("owner", "deploy.ensure_card", { ...app, cardId: "shop" })).data).toMatchObject({
        created: true,
        domains: [GARDEN.name],
      });
    }));

  it("a new app whose domain is not at Cloudflare asks too, and only the owner reads what is missing", () =>
    inside(combined, async (f) => {
      f.cloudflare.zones = [];
      const run = () => f.run("1", undefined, { name: "deploy.ensure_card", input: app });
      const { askId } = await run();
      expect(await lines(f, combined, askId!)).toContain(
        "kitshn cannot add the domain of shop.garden.example yet",
      );
      await yes(f, combined, askId!);
      // The yes is not used up, and the run says what a person has to do.
      const answer = await run();
      expect(needs(answer)).toMatchObject({
        what: expect.stringContaining("Buy one"),
        next: expect.any(String),
      });
      expect(runtimeZones(f.sql)).toEqual([]);
    }));

  it("a domain that a Worker took between the request and the yes is not added", () =>
    inside(combined, async (f) => {
      const { askId } = await f.op("bot", "domains.add", { hostname: HOST });
      f.cloudflare.routes = ["*.garden.example/*"];
      vi.setSystemTime(Date.now() + 61_000);
      await yes(f, combined, askId!);
      const answer = await f.op("bot", "domains.add", { hostname: HOST });
      expect(answer.ok).toBe(false);
      expect(runtimeZones(f.sql)).toEqual([]);
    }));
});

it("a yes counts that came after the owner added the domain at Cloudflare", () =>
  inside(true, async (f) => {
    f.cloudflare.zones = [];
    const { askId } = await f.op("bot", "domains.add", { hostname: HOST });
    expect(await lines(f, true, askId!)).toContain("Do it here, and approve after that");
    f.cloudflare.zones = [GARDEN];
    vi.setSystemTime(Date.now() + 61_000);
    await yes(f, true, askId!);
    expect((await f.op("bot", "domains.add", { hostname: HOST })).data).toMatchObject({ state: "added" });
  }));

it("whoever asks reads the same for every name, also on their own page", () =>
  inside(true, async (f) => {
    const told = new Set<string>();
    for (const name of ["garden.example", "nothing.example"]) {
      const asked = await f.op("bot", "domains.add", { hostname: "app." + name });
      const { data } = await f.op("bot", "ask.read", { askId: asked.askId });
      told.add(
        JSON.stringify([asked, data])
          .replaceAll(asked.askId!, "ID")
          .replaceAll(name, "NAME")
          .replaceAll(/\d{13}/g, "TIME"),
      );
    }
    expect([...told]).toHaveLength(1);
  }));

it.each([true, false])("the page of the bucket says only what is true of it, there: %s", (there) =>
  inside(true, async (f) => {
    Object.assign(f.cloudflare, { exists: there, bound: true });
    const { askId } = await f.op("bot", "storage.create_bucket", {});
    const { decision } = (await f.view("owner", askId!))!;
    const text = JSON.stringify(decision!.lines);
    expect(text.includes("nothing changes")).toBe(there);
    // The bucket can go away before the run, so what it costs stands on both.
    expect(text).toContain("can cost money");
    expect(text.includes("Free each month")).toBe(!there);
    expect(text.includes("The bucket is empty")).toBe(!there);
    expect(decision!.undo).toEqual(there ? "nothing" : { lost: expect.stringContaining("at Cloudflare") });
    // Somebody makes the bucket by hand before the yes: it still counts.
    f.cloudflare.exists = true;
    vi.setSystemTime(Date.now() + 61_000);
    await yes(f, true, askId!);
    expect((await f.op("bot", "storage.create_bucket", {})).data).toMatchObject({ state: "already" });
  }),
);

it("the page of the bucket names its cost also before kitshn looked at Cloudflare", () =>
  inside(true, async (f) => {
    f.cloudflare.error = 503;
    const { askId } = await f.op("bot", "storage.create_bucket", {});
    const { decision } = (await f.view("owner", askId!))!;
    const text = JSON.stringify(decision!.lines);
    for (const part of ["kitshn cannot create the bucket yet", "Free each month"])
      expect(text).toContain(part);
  }));

it("what is wrong with a domain comes first, in words of kitshn without quotation marks", () =>
  inside(true, async (f) => {
    const { askId } = await f.op("bot", "domains.add", { hostname: "app.nothing.example" });
    const { decision } = (await f.view("owner", askId!))!;
    expect(decision!.lines[0]!.text).toMatch(
      /^kitshn cannot add the domain of app\.nothing\.example yet\. The /,
    );
    expect(decision!.lines.map(({ text }) => text)).toContainEqual(
      expect.stringMatching(/: https:\/\/dash[^"]+$/),
    );
  }));

it("whoever asks for the storage reads the same in every state of it, also on their own page", async () => {
  const told = new Map<string, Set<string>>();
  for (const state of [{}, { exists: true, bound: true }, { error: 400 }, { error: 403 }, { error: 503 }])
    await inside(true, async (f) => {
      Object.assign(f.cloudflare, state);
      for (const op of ["storage.check", "storage.create_bucket", "storage.test"]) {
        const asked = await f.op("bot", op, {});
        expect(asked.askId, op).toEqual(expect.any(String));
        const { data } = await f.op("bot", "ask.read", { askId: asked.askId });
        const said = JSON.stringify([asked, data]).replaceAll(asked.askId!, "ID");
        told.set(op, (told.get(op) ?? new Set()).add(said.replaceAll(/\d{13}/g, "TIME")));
      }
    });
  expect([...told.values()].map(({ size }) => size)).toEqual([1, 1, 1]);
});

it("with several approvers, the use ends with the right that ends first", () =>
  inside(true, async (f) => {
    const endsAt = Date.now() + HOUR;
    for (const { id, who } of loadGraph(f.sql).wires.values())
      if (who === "all:members") deleteWire(f.sql, id);
    const edge = { targetKind: "card", targetId: "place-edge", ops: ["domains.add"] } as const;
    room(f, { ...edge, id: "jo-adds", who: "jo", endsAt });
    f.shareAll([{ ...edge, id: "both", requirements: TWO }]);
    const add = () => f.op("bot", "domains.add", { hostname: HOST });
    const { askId } = await add();
    for (const who of ["owner", "jo"]) {
      expect(await lines(f, true, askId!, who)).toContain(`ends on ${utcTime(endsAt)}`);
      await f.approve(who, askId!);
    }
    expect((await add()).data).toMatchObject({ state: "added", until: endsAt });
  }));
