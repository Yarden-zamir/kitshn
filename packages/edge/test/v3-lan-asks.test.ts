// An app that exists opts in to the local network only. Undo cannot take that back, so one request says it, whether it
// asks one person or several.
import type { JsonObject } from "@kitshn/core";
import { describe, expect } from "vitest";
import { getCard, patchCapabilityConfig } from "../src/v3/db/store.ts";
import { type Fixture, TWO, approval, machineOf, scenario } from "./two-approvals.ts";

const optIn = (f: Fixture, more: object = {}, who = "bot") =>
  f.op(who, "deploy.ensure_card", {
    cardId: "app",
    key: "app",
    driver: "compose",
    hostnames: ["app.example.com"],
    ingress: "lan",
    ...more,
  });
const ingress = (f: Fixture) => getCard(f.sql, "app")!.capabilities.workload!.config["ingress"];
const sees = async (f: Fixture, id: string) => {
  const all: string[] = [];
  for (const who of ["owner", "jo", "kim"])
    if ((await f.view(who, id))?.rows.some(({ actions }) => actions.includes("approve"))) all.push(who);
  return all;
};

for (const [way, requirements] of [
  ["one approver", [approval("owner")]],
  ["several", TWO],
] as const)
  describe(way, () => {
    const setUp = (f: Fixture) => {
      machineOf(f);
      f.share(requirements);
      f.changed();
    };
    scenario("asks once, says what goes, and runs once", async (f) => {
      setUp(f);
      const asked = await optIn(f);
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
      expect((await optIn(f)).askId).toBe(asked.askId);
      const { decision, effects, text } = (await f.view("owner", asked.askId!))!;
      expect(text).toBe("Serve app only on the network of box");
      expect(effects).toContain(
        "Cloudflare stops serving it. Its DNS records, its sign-in and its tunnel routes go.",
      );
      expect(decision).toMatchObject({
        undo: { lost: expect.stringContaining("Undo cannot remove LAN ingress") },
        access: "none",
      });
      expect(ingress(f)).toBeUndefined();
      await f.everybody(asked.askId);
      expect(await optIn(f)).toMatchObject({ ok: true, data: { created: false, ingress: "lan" } });
      expect(ingress(f)).toBe("lan");
      expect(f.requests()).toEqual(["consumed"]);
      // It is so already, and asks nobody again for that.
      await optIn(f);
      expect(ingress(f)).toBe("lan");
    });
    scenario("says that an open LAN port reaches further than the network", async (f) => {
      setUp(f);
      patchCapabilityConfig(f.sql, "app" as never, "workload", (config: JsonObject) => ({
        ...config,
        lanPort: 8080,
      }));
      const { askId } = await optIn(f);
      expect((await f.view("owner", askId!))!.effects.join("\n")).toContain("including public addresses");
    });
    for (const [why, change] of Object.entries({
      "the machine has another computer": (f: Fixture) => machineOf(f, "other.access"),
      "the share is gone": (f: Fixture) => f.unshare(),
      "the app changed": (f: Fixture) =>
        patchCapabilityConfig(f.sql, "app" as never, "workload", (config: JsonObject) => ({
          ...config,
          lanPort: 8080,
        })),
    }))
      scenario(`changes nothing on approvals from before ${why}`, async (f) => {
        setUp(f);
        await f.everybody((await optIn(f)).askId);
        change(f);
        f.changed();
        expect((await optIn(f)).ok).toBe(false);
        expect(ingress(f)).toBeUndefined();
      });
    scenario("the approver of the app lends the machine", async (f) => {
      machineOf(f);
      f.share(requirements, { targetKind: "card", targetId: "app" });
      f.changed();
      const { askId } = await optIn(f);
      expect(await sees(f, askId!)).toEqual(way === "several" ? ["owner", "jo"] : ["owner"]);
      await f.everybody(askId);
      expect(await optIn(f)).toMatchObject({ ok: true });
    });
    scenario("asks nobody where no approver can give the machine", async (f) => {
      setUp(f);
      f.unshare();
      f.share([approval("kim")], { targetKind: "card", targetId: "app" });
      f.grant("app", "kim", { targetKind: "card" });
      f.changed();
      const answer = await optIn(f);
      expect([answer.ok, answer.askId]).toEqual([false, undefined]);
    });
  });

scenario("one who can give both is enough, whoever else a share asks", async (f) => {
  machineOf(f);
  f.unshare();
  f.grant("app", "bot", { targetKind: "card", asks: "kim" });
  f.grant("app", "kim", { targetKind: "card" });
  f.grant("box", "bot", { targetKind: "card", asks: "owner" });
  f.changed();
  const { askId } = await optIn(f);
  expect(await sees(f, askId!)).toEqual(["owner"]);
  const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
  expect(await optIn(f)).toMatchObject({ ok: true });
});

scenario("a request from before combined approvals were on goes on in the old way", async (f) => {
  machineOf(f);
  f.share([approval("owner")]);
  f.changed();
  f.flags.enabled = false;
  const { askId } = await optIn(f);
  f.flags.enabled = true;
  expect((await optIn(f)).askId).toBe(askId);
  const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
  expect(await optIn(f)).toMatchObject({ ok: true });
  expect(f.requests()).toEqual([]);
});
