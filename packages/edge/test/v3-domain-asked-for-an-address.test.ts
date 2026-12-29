// A new address in a domain that its caller may not use: they may do everything else, so one person who may use the domain
// decides about this address. A domain that kitshn does not have yet is in `v3-domains-asked.test.ts`.
import type { CardId } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deleteWire, getCard, putMember, putWire } from "../src/v3/db/store.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { type Answer, type Fixture, FILES, approval, fixture } from "./two-approvals.ts";
import { manifestOf } from "./site.ts";

const ZONE = "zone-example_com";
const inside = (combined: boolean, scenario: (f: Fixture) => Promise<void>) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    f.flags.enabled = combined;
    // The agent controls the Room Garden for good, and nothing else.
    wire(f, "bot-room", { who: "bot" });
    await scenario(f);
  });
const wire = (f: Fixture, id: string, more: object) =>
  putWire(f.sql, {
    id,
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
const mayUse = (f: Fixture, who: string) =>
  wire(f, who + "-zone", { who, targetKind: "card", targetId: ZONE, level: "use" });
const address = (f: Fixture, hostname: string, who = "bot") =>
  f.op(who, "card.set_capability", {
    cardId: "site",
    capability: "workload",
    config: { driver: "site", hostname },
  });
const yes = async (f: Fixture, combined: boolean, who: string, id: string | undefined) => {
  if (combined) return expect(await f.approve(who, id)).toEqual({ accepted: true });
  const { review } = JSON.parse(await (await f.page(who, id!)).text()) as { review?: string };
  const answer = { askId: id, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op(who, "ask.answer", { ...answer, ...(review ? { review } : {}) })).toMatchObject({
    ok: true,
  });
};
const says = async (f: Fixture, combined: boolean, who: string, id: string | undefined) =>
  combined
    ? JSON.stringify((await f.view(who, id!))?.decision ?? null)
    : await (await f.page(who, id!)).text();
const hostOf = (f: Fixture, id: string) => {
  const config = getCard(f.sql, id)?.capabilities.workload?.config;
  return config?.["hostname"] ?? config?.["hostnames"];
};
const asked = { ok: false, askId: expect.any(String) };

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, combined) => {
  it("an owner is asked about the one address, and the yes counts for nothing else", () =>
    inside(combined, async (f) => {
      const request = await address(f, "one.example.com");
      expect(request).toMatchObject(asked);
      expect((await address(f, "one.example.com")).askId).toBe(request.askId);
      const text = await says(f, combined, "owner", request.askId);
      for (const part of ["one.example.com", "may not use the domain example.com", "no other one"])
        expect(text).toContain(part);
      await yes(f, combined, "owner", request.askId);
      expect(await address(f, "one.example.com")).toMatchObject({ ok: true });
      expect(hostOf(f, "site")).toBe("one.example.com");
      // The address stays with the card, and the next one asks again.
      expect(await address(f, "one.example.com")).toMatchObject({ ok: true });
      const other = await address(f, "two.example.com");
      expect(other).toMatchObject(asked);
      expect(other.askId).not.toBe(request.askId);
    }));

  it("the closest person who may use the domain and could make the change decides", () =>
    inside(combined, async (f) => {
      // jo controls the Room. With the domain, jo could do all of it, so no owner is needed.
      mayUse(f, "jo");
      const { askId } = await address(f, "one.example.com");
      await yes(f, combined, "jo", askId);
      expect(await address(f, "one.example.com")).toMatchObject({ ok: true });
    }));

  it("nobody who holds only the domain decides about a card that they do not control", () =>
    inside(combined, async (f) => {
      mayUse(f, "kim");
      const { askId } = await address(f, "one.example.com");
      expect(askId).toBeDefined();
      if (combined) expect(await f.view("kim", askId!)).toBeUndefined();
      await yes(f, combined, "owner", askId);
      expect(await address(f, "one.example.com")).toMatchObject({ ok: true });
    }));

  it("whoever got the domain meanwhile needs no yes, and whoever lost the Room gets nothing", () =>
    inside(combined, async (f) => {
      const first = await address(f, "one.example.com");
      expect(first).toMatchObject(asked);
      mayUse(f, "bot");
      expect(await address(f, "one.example.com")).toMatchObject({ ok: true });
      deleteWire(f.sql, "bot-zone");
      const { askId } = await address(f, "two.example.com");
      await yes(f, combined, "owner", askId);
      deleteWire(f.sql, "bot-room");
      expect((await address(f, "two.example.com")).ok).toBe(false);
      expect(hostOf(f, "site")).toBe("one.example.com");
    }));

  it("a guest, and somebody who lacks more than the domain, ask nobody", () =>
    inside(combined, async (f) => {
      putMember(f.sql, {
        kind: "leaf",
        id: "gus",
        verifier: "person",
        externalId: "gus@example.com",
        body: { name: "gus", guest: true },
      });
      wire(f, "gus-site", { who: "gus", targetKind: "card", targetId: "site" });
      for (const who of ["gus", "kim"]) {
        const answer = await address(f, "one.example.com", who);
        expect(answer.askId, who).toBeUndefined();
        expect(answer.error?.code, who).toBe("refused");
      }
    }));

  it("a deploy of a Compose app and of a Worker asks once and goes on", () =>
    inside(combined, async (f) => {
      f.awake.add("box");
      wire(f, "bot-box", { who: "bot", targetId: "shed" });
      const hosts = { hostnames: ["app.example.com", "new.example.com"] };
      const request = await f.deployApp("a", {}, hosts);
      expect(request).toMatchObject(asked);
      expect(await says(f, combined, "owner", request.askId)).toContain("may not use the domain example.com");
      await yes(f, combined, "owner", request.askId);
      expect(await f.deployApp("a", {}, hosts)).not.toMatchObject(asked);
    }));
});

/** The next ones need a request that lasts for some steps, which only combined approvals have. */
describe("steps that belong together", () => {
  it("a Site with a new address asks once for its files and goes live", () =>
    inside(true, async (f) => {
      const manifest = await manifestOf(FILES, { hostnames: ["blog.example.com"] });
      const deploy = (): Promise<Answer> => f.op("bot", "release.deploy", { cardId: "site", manifest });
      const request = await deploy();
      expect(request).toMatchObject(asked);
      expect(await says(f, true, "owner", request.askId)).toContain("may not use the domain example.com");
      await yes(f, true, "owner", request.askId);
      const { data } = await deploy();
      for (const [path, text] of Object.entries(FILES))
        expect(
          await f.op("bot", "release.upload", { cardId: "site", revision: data.revision, path }, text),
        ).toMatchObject({
          ok: true,
        });
      expect(
        await f.op("bot", "release.activate", { cardId: "site", revision: data.revision, manifest }),
      ).toMatchObject({ ok: true });
    }));

  it("a new app in a Room that its deployer controls asks once for its addresses", () =>
    inside(true, async (f) => {
      const app = {
        cardId: "shop-app",
        key: "shop",
        driver: "cf-worker",
        hostnames: ["shop.example.com"],
        suggest: { room: "Garden" },
      };
      const request = await f.op("bot", "deploy.ensure_card", app);
      expect(request).toMatchObject(asked);
      expect(await says(f, true, "owner", request.askId)).toContain("may not use the domain example.com");
      await yes(f, true, "owner", request.askId);
      expect((await f.op("bot", "deploy.ensure_card", app)).data).toMatchObject({ created: true });
      expect(hostOf(f, "shop-app")).toEqual(["shop.example.com"]);
    }));

  it.each(["an address", "a Site", "a new app"])(
    "a share that names somebody for the domain comes before an owner: %s",
    (what) =>
      inside(true, async (f) => {
        const hostnames = ["one.example.com"];
        const manifest = await manifestOf(FILES, { hostnames });
        const app = {
          cardId: "shop-app",
          key: "shop",
          driver: "cf-worker",
          hostnames,
          suggest: { room: "Garden" },
        };
        const call = () =>
          what === "an address"
            ? address(f, hostnames[0]!)
            : what === "a Site"
              ? f.op("bot", "release.deploy", { cardId: "site", manifest })
              : f.op("bot", "deploy.ensure_card", app);
        const before = await call();
        expect(before).toMatchObject(asked);
        f.share([approval("jo"), approval("kim")], {
          targetKind: "card",
          targetId: ZONE as CardId,
          level: "use",
          ops: null,
        });
        for (const who of ["jo", "kim"]) mayUse(f, who);
        // The request to an owner ended with that.
        expect((await f.op("bot", "ask.read", { askId: before.askId })).data?.state).not.toBe("pending");
        const { askId, error } = await call();
        expect(error).toBeUndefined();
        expect(askId).toBeDefined();
        expect(askId).not.toBe(before.askId);
        for (const who of ["jo", "kim"]) {
          expect(await says(f, true, who, askId)).not.toContain("may not use the domain");
          expect(await f.approve(who, askId)).toEqual({ accepted: true });
        }
        expect((await call()).ok).toBe(true);
      }),
  );
});
