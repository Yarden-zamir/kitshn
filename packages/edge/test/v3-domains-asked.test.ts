// A domain that kitshn does not have yet, with combined approvals and without: asked for alone, and as a part of a new app.
import { KITSHN_ROOM_ID, type NextStep } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getCard, putWire } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { DOMAIN_USE_MS, runtimeZones } from "../src/v3/kernel/infrastructure.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { ACCOUNT, GARDEN, fakeAccount } from "./cloudflare-account.ts";
import { type Answer, type Fixture, approval, fixture, settings } from "./two-approvals.ts";

Object.assign(settings, {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_ZONE_ID: "c".repeat(32),
});
const HOST = "shop.garden.example";
const ZONE_CARD = "zone-garden_example";

/** `combined`: whether combined approvals are on. */
const inside = (
  combined: boolean,
  scenario: (f: Fixture & { cloudflare: ReturnType<typeof fakeAccount>["status"] }) => Promise<void>,
) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    const { status } = fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION);
    f.flags.enabled = combined;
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
const lines = async (f: Fixture, combined: boolean, id: string): Promise<string> =>
  combined ? JSON.stringify((await f.view("owner", id))!.decision) : await (await f.page("owner", id)).text();
const yes = async (f: Fixture, combined: boolean, id: string) => {
  if (combined) return expect(await f.approve("owner", id)).toEqual({ accepted: true });
  const { review } = JSON.parse(await (await f.page("owner", id)).text()) as { review?: string };
  const answer = { askId: id, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", { ...answer, ...(review ? { review } : {}) })).toMatchObject({
    ok: true,
  });
};
const needs = (answer: Answer) => (answer.error as { needs?: NextStep } | undefined)?.needs;

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, combined) => {
  it("an agent with no share asks one owner for a domain alone, and gets it for a day", () =>
    inside(combined, async (f) => {
      const input = { hostname: HOST };
      const asked = await f.op("bot", "domains.add", input);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      const text = await lines(f, combined, asked.askId!);
      for (const part of ["Add the domain garden.example", HOST, "one day after the domain is added"])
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

  it("an owner deploys to a new domain without any question, and the answer names the domain", () =>
    inside(combined, async (f) => {
      expect((await f.op("owner", "deploy.ensure_card", { ...app, cardId: "shop" })).data).toMatchObject({
        created: true,
        domains: [GARDEN.name],
      });
    }));

  it("a new app whose domain is not at Cloudflare asks nobody, and says what a person has to do", () =>
    inside(combined, async (f) => {
      f.cloudflare.zones = [];
      const answer = await f.run("1", undefined, { name: "deploy.ensure_card", input: app });
      expect(answer.askId).toBeUndefined();
      expect(needs(answer)).toMatchObject({
        what: expect.stringContaining("Buy one"),
        next: expect.any(String),
      });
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

it("an approved share of several people decides instead of an owner alone", () =>
  inside(true, async (f) => {
    f.share([approval("owner")], {
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      level: "control",
      ops: ["domains.add"],
    });
    const { askId } = await f.op("bot", "domains.add", { name: GARDEN.name });
    const text = await lines(f, true, askId!);
    expect(text).not.toContain("no share lets whoever asks do this");
    await yes(f, true, askId!);
    expect((await f.op("bot", "domains.add", { name: GARDEN.name })).ok).toBe(true);
  }));
