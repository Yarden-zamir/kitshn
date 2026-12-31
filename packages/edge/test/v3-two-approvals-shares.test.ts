// A share, and the names in a request, when several people decide.
import { expect } from "vitest";
import { APP_OPS } from "../src/v3/oauth/tools.ts";
import { inputs } from "./op-inputs.ts";
import { addMemberEdge, deleteWire, putMember, putWire } from "../src/v3/db/store.ts";
import { DAY, TWO, approval, asks, scenario } from "./two-approvals.ts";

const named = (f: { sql: SqlStorage }, id: string) =>
  putMember(f.sql, {
    kind: "leaf",
    id,
    verifier: "person",
    externalId: id + "@example.com",
    body: { name: id + "@example.com" },
  });

scenario(
  "a request names somebody whose share needs several approvals, as it names everybody else",
  async (f) => {
    putMember(f.sql, {
      kind: "leaf",
      id: "leaf-7",
      verifier: "person",
      externalId: "mia@example.com",
      body: { name: "Mia" },
    });
    f.shareAll([
      { id: "mias", who: "leaf-7", targetKind: "room", targetId: "garden", requirements: TWO },
      { id: "bots", who: "bot", targetKind: "room", targetId: "garden", requirements: [approval("jo")] },
    ]);
    const { askId } = await f.op("bot", "card.create", {
      name: "New",
      roomId: "garden",
      placeId: null,
      capabilities: {},
    });
    const effects = (await f.view("jo", askId!))!.effects.join("\n");
    expect(effects).toContain("Mia can control New");
    expect(effects).not.toContain("leaf-7");
  },
);

scenario("a request of several people names nobody by address to who manages no Members", async (f) => {
  // A guest who became a full Member keeps the address as a name.
  named(f, "zoe");
  named(f, "kim");
  putWire(f.sql, {
    id: "kims",
    targetKind: "room",
    targetId: "garden",
    who: "kim",
    level: "control",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
  });
  f.share([...TWO, approval("kim")], { who: "zoe" });
  const asked = await f.op("zoe", "card.set_tags", { cardId: "app", tags: ["archived"] });
  const view = await f.view("jo", asked.askId!);
  const read = await f.op("zoe", "ask.read", { askId: asked.askId });
  expect(read).toMatchObject({ ok: true });
  expect(JSON.stringify(read)).not.toMatch(/kim@example\.com/);
  const state = await f.op("jo", "state.read", {});
  expect(JSON.stringify(state)).not.toMatch(/(zoe|kim)@example\.com/);
  expect(JSON.stringify(view)).not.toMatch(/(zoe|kim)@example\.com/);
});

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
  for (const { ok, askId, identityRequest } of Object.values(answers))
    expect([ok, askId, identityRequest]).toEqual([false, expect.any(String), true]);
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
  // Only a request from before is of one person and a passkey login alone.
  f.flags.enabled = false;
  const asked = await f.as({ memberId: "kim", passkey: true, passkeyAt: Date.now() }, "wire.share", share);
  f.flags.enabled = true;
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

scenario("a request of an app says who asks, and ends with its connection", async (f) => {
  putMember(f.sql, { kind: "leaf", id: "client", verifier: "oauth", externalId: "client", body: {} });
  f.sql.exec(
    `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, member_id, granted_by, state, generation, refresh_hash, renewed_at, created_at, expires_at)
     VALUES ('connection', 'client', 'App', 'app.example', 'client', 'owner', 'connected', 1, ?, 1, 1, ?)`,
    "b".repeat(64),
    Date.now() + 86_400_000,
  );
  f.share([...TWO], { who: "client" });
  const wire = {
    targetKind: "card",
    targetId: "app",
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const calls: Record<string, readonly object[]> = {
    "state.read": [{}],
    "ask.read": [{ askId: "none" }],
    "wire.share": [
      { ...wire, who: [{ memberId: "kim" }] },
      { ...wire, who: [{ create: { verifier: "person", externalId: "x@y.example" } }] },
    ],
    "wire.set": [
      { ...wire, wireId: null, who: "kim" },
      { ...wire, wireId: null, who: "client", level: "control" },
    ],
  };
  // One more call of an app needs a look here: its request has to do both too.
  expect(Object.keys(calls).sort()).toEqual([...APP_OPS].sort());
  for (const [op, inputs] of Object.entries(calls))
    for (const input of inputs) await f.as({ memberId: "client" }, op, input);
  const asked = () =>
    f.sql
      .exec<{ id: string }>("SELECT id FROM request_parents ORDER BY id")
      .toArray()
      .map(({ id }) => id);
  const open = asked();
  expect(open).toHaveLength(4);
  for (const id of open) {
    const app = { host: "app.example", by: "owner", you: true, ends: true };
    expect((await f.view("owner", id))?.app).toEqual(app);
    // jo may not end it.
    expect((await f.view("jo", id))?.app).toMatchObject({ host: "app.example", you: false, ends: false });
    await f.approve("owner", id);
  }
  expect(await f.op("owner", "oauth.disconnect", { memberId: "client" })).toMatchObject({ ok: true });
  const shares = f.sql.exec("SELECT id FROM wires ORDER BY id").toArray();
  for (const id of open) {
    expect((await f.view("jo", id))?.state ?? "stale").toBe("stale");
    await f.approve("jo", id).catch(() => {});
  }
  await f.settle();
  expect(f.sql.exec("SELECT id FROM wires ORDER BY id").toArray()).toEqual(shares);
});

scenario("every page of several people hides the address in the name of the caller", async (f) => {
  named(f, "zoe");
  f.share(TWO, { who: "zoe" });
  putWire(f.sql, {
    id: "m-shed",
    targetKind: "room",
    targetId: "shed",
    who: "jo",
    level: "control",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
  });
  const found: Record<string, string> = {};
  let asked = 0;
  for (const [name, input] of Object.entries(inputs)) {
    for (const cardId of ["app", "site", "api", "box"]) {
      const body = JSON.parse(
        JSON.stringify(input).replaceAll('"c1"', `"${cardId}"`).replaceAll('"m1"', '"box"'),
      ) as object;
      const answer = await f.op("zoe", name, "cardId" in body ? { ...body, cardId } : body).catch(() => null);
      if (!answer?.askId) continue;
      asked++;
      const view = JSON.stringify(await f.view("jo", answer.askId)) ?? "";
      const at = view.indexOf("zoe@example.com");
      if (at >= 0) found[name] = view.slice(Math.max(0, at - 90), at + 40);
    }
  }
  expect(asked).toBeGreaterThan(5);
  expect(found).toEqual({});
});

const intranet = { kind: "email", email: "dana@intranet" };
const newApp = { key: "shop", cardId: "shop", driver: "cf-worker", hostnames: [], envSummary: [] };
for (const [name, input] of [
  [
    "deploy.ensure_card",
    { ...newApp, suggest: { room: "garden", wires: [{ who: intranet, level: "view" }] } },
  ],
  [
    "member.set",
    { memberId: null, kind: "leaf", name: "Dana", verifier: "person", externalId: "dana@intranet" },
  ],
] as const)
  scenario(`an address without a dot hides for all the days after ${name}`, async (f) => {
    f.shareAll([
      { id: "share", targetId: "garden", requirements: TWO },
      { id: "top", targetId: "kitshn", ops: ["member.set"], requirements: TWO },
    ]);
    f.grant("kitshn", "jo", { id: "jos", ops: ["member.set"] });
    const asked = await f.op("bot", name, input);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const reads = async () =>
      JSON.stringify([
        await f.view("jo", asked.askId!),
        (await f.op("jo", "ask.read", { askId: asked.askId })).data ?? null,
      ]);
    expect(await reads()).toContain("dana@intranet");
    // Whoever answered still reads the lines, also when they manage no Members any more.
    await f.approve("jo", asked.askId);
    await f.op("bot", "ask.cancel", { askId: asked.askId });
    deleteWire(f.sql, "jos");
    for (const days of [0, 8]) {
      f.sql.exec("UPDATE request_parents SET closed_at=closed_at-?", days * DAY);
      if (days > 0) await f.site().alarm();
      expect(f.sql.exec("SELECT id FROM past_requests").toArray().length).toBe(days > 0 ? 1 : 0);
      expect(await reads()).toContain("somebody");
      expect(await reads()).not.toContain("intranet");
    }
  });

scenario("whoever may only delete Members reads no address where an account ends", async (f) => {
  putMember(f.sql, { kind: "identity", id: "both", body: { name: "Both" } });
  for (const id of ["owner", "jo"]) addMemberEdge(f.sql, "both", id);
  f.grant("kitshn", "kim", { id: "kims", ops: ["member.delete"] });
  f.grant("kitshn", "bot", { id: "bots", ops: ["member.delete"], asks: "kim" });
  const asked = await f.op("bot", "member.delete", { memberId: "both" });
  expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
  const page = JSON.stringify(await f.view("kim", asked.askId!));
  expect(page).toContain("then count as two people");
  expect(page).not.toContain("@");
});

scenario("a typed address hides from the approver once the request is over", async (f) => {
  f.share([approval("jo"), approval("owner")], { who: "bot" });
  const asked = await f.op("bot", "card.set_data", { cardId: "app", notes: "Call dana@example.com" });
  const waits = JSON.stringify(await f.view("jo", asked.askId!));
  const read = async () => JSON.stringify(await f.op("jo", "ask.read", { askId: asked.askId }));
  expect(await read()).toContain("dana@example.com");
  await f.op("bot", "ask.cancel", { askId: asked.askId });
  const over = JSON.stringify(await f.view("jo", asked.askId!));
  expect(await read()).toContain('"ok":true');
  expect(await read()).not.toContain("dana@example.com");
  expect(waits).toContain("dana@example.com");
  expect(over ?? "").not.toContain("dana@example.com");
});
