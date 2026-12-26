// A share when several people decide, and when one of them approves.
import { expect } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { scenario } from "./two-approvals.ts";

scenario("what a share by several people needs", async (f) => {
  const share = {
    targetKind: "card",
    targetId: "app",
    who: [{ memberId: "kim" }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const { who: _, ...wire } = share;
  const answers = {
    share: await f.op("bot", "wire.share", share),
    set: await f.op("bot", "wire.set", { ...wire, wireId: null, who: "kim" }),
  };
  for (const { ok, askId } of Object.values(answers)) expect([ok, askId]).toEqual([false, undefined]);
  expect(answers.share.error?.message).toContain("Ask an owner to share this.");
  expect(answers.set.error?.message).toContain("Make this change in the map.");
  // One approver, with combined approvals on, works as without them.
  putWire(f.sql, {
    id: "one",
    targetKind: "card",
    targetId: "app",
    who: "bot",
    level: "control",
    ops: null,
    asks: "owner",
    needsPasskey: false,
    endsAt: null,
  });
  const one = await f.op("bot", "wire.share", share);
  const done = await f.op("owner", "ask.answer", {
    askId: one.askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
  expect(done).toMatchObject({ ok: true });
  const read = await f.op("bot", "ask.read", { askId: one.askId });
  expect(read.data?.nextAction).toEqual({ kind: "done" });
});

scenario("decides at the approval whether it makes the share, and says it when it does not", async (f) => {
  // kim may share only with a passkey login of the last minutes, which can be over by the time of the answer.
  putWire(f.sql, {
    id: "kims",
    targetKind: "card",
    targetId: "app",
    who: "kim",
    level: "control",
    ops: null,
    asks: "owner",
    needsPasskey: true,
    endsAt: null,
  });
  const share = {
    targetKind: "card",
    targetId: "app",
    who: [{ memberId: "bot" }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const asked = await f.as({ memberId: "kim", passkey: true, passkeyAt: Date.now() }, "wire.share", share);
  expect(asked.askId).toBeTruthy();
  // As a request from before combined approvals were turned on: its page promised that the approval makes the share.
  f.sql.exec("UPDATE asks SET spec=json_set(spec,'$.applies',json('true')) WHERE id=?", asked.askId!);
  const before = f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"];
  expect(
    await f.op("owner", "ask.answer", {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    }),
  ).toMatchObject({ ok: true });
  expect(f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"]).toBe(before);
  const read = await f.op("kim", "ask.read", { askId: asked.askId });
  expect(read.data).toMatchObject({ state: "approved", nextAction: { kind: "retryExact" } });
  expect(
    await f.as({ memberId: "kim", passkey: true, passkeyAt: Date.now() }, "wire.share", share),
  ).toMatchObject({ ok: true });
});
