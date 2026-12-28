// What a yes that lasts gives a new service on its machine: each new version of this one app, and nothing else there.
import { cardTarget, evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, getCard, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { startNeed } from "../src/v3/kernel/app-rights.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { endOnce } from "../src/v3/kernel/preview-access.ts";
import { type Fixture, approval, scenario } from "./two-approvals.ts";

const DAY = 24 * 3_600_000;
const start = (f: Fixture, several = false) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of ["attic", "zoo"]) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    const leaf = { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } };
    putMember(f.sql, leaf as never);
    if (id === "attic") addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
  if (several) {
    const requirements = [approval("jo"), approval("owner")];
    f.grant("kitshn", "jo", { id: "jo-all" });
    f.shareAll([
      { id: "both", targetKind: "room", targetId: "garden", requirements },
      { id: "both2", targetKind: "card", targetId: "attic", requirements },
    ]);
  } else {
    f.grant("garden", "bot", { id: "asks", asks: "owner" });
    f.grant("attic", "bot", { id: "asks-attic", targetKind: "card", asks: "owner" });
  }
  f.changed();
};
const app = (f: Fixture, cardId = "web") =>
  f.op("bot", "deploy.ensure_card", {
    cardId,
    key: cardId,
    driver: "service",
    hostnames: [],
    suggest: { room: "Garden" },
  });
const may = (f: Fixture, id: string, op: string) => {
  const requirements = [{ ...cardTarget(id as CardId), level: "control", op } as const];
  const call = { caller: "bot" as MemberId, passkey: false, requirements };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
/** Whether the caller may start a version of this app on this machine without asking. */
const starts = (f: Fixture, id = "web", place = "attic") => {
  const need = startNeed(loadGraph(f.sql), "bot" as MemberId, place as CardId, id as CardId, Date.now());
  return may(f, id, "service.publish") && may(f, place, need.op!);
};
const onMachine = (f: Fixture) =>
  f.sql
    .exec("SELECT ops FROM wires WHERE id LIKE '%:app.%'")
    .toArray()
    .map(({ ops }) => ops);

for (const several of [false, true])
  describe(several ? "two approvers" : "one approver", () => {
    const yes = async (f: Fixture, askId: string | undefined) => {
      if (several) await f.approve("jo", askId);
      await f.approve("owner", askId);
    };
    scenario("each new version of this one service runs, and nothing else on the machine", async (f) => {
      start(f, several);
      const { askId } = await app(f);
      const page = (await f.view("owner", askId!))!.effects.join("\n");
      expect(page).toContain("Each new version of this app runs on the machine attic as the user of kitshn");
      expect(page.includes("deploys this app without asking any of you.")).toBe(several);
      await yes(f, askId);
      expect(await app(f)).toMatchObject({ ok: true });
      f.advance(30 * DAY);
      expect(starts(f)).toBe(true);
      // Neither any command there, nor another app, nor another machine.
      expect(
        ["exec.run", "exec.ssh", "events.run", "deploy.start"].filter((op) => may(f, "attic", op)),
      ).toEqual([]);
      expect(starts(f, "web", "zoo")).toBe(false);
      putCard(f.sql, card("other", { roomId: "garden", placeId: "attic" as never }));
      f.changed();
      expect(starts(f, "other")).toBe(false);
    });
    scenario("whoever takes the app back ends that too, also for a later app with this ID", async (f) => {
      start(f, several);
      await yes(f, (await app(f)).askId);
      expect(await app(f)).toMatchObject({ ok: true });
      expect(onMachine(f)).toHaveLength(1);
      expect(await f.op("owner", "wire.delete", { wireId: "w:web:deploy:bot" })).toMatchObject({ ok: true });
      expect(starts(f)).toBe(false);
      await f.settle();
      expect(onMachine(f)).toEqual([]);
      expect(getCard(f.sql, "web")).not.toBeNull();
    });
    scenario("once: one version, and then nothing stays on the machine", async (f) => {
      start(f, several);
      const { askId } = await app(f);
      if (several) await f.approve("jo", askId);
      await f.approveOnce("owner", askId!);
      expect(await app(f)).toMatchObject({ ok: true });
      expect(starts(f)).toBe(true);
      endOnce(f.sql, "web" as CardId, Date.now());
      f.changed();
      expect([starts(f), onMachine(f)]).toEqual([false, []]);
    });
  });
