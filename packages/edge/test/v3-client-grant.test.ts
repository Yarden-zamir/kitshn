// An app on a machine asks for a connection (`client.propose`), and people approve it. T3 Code reads `client.status`
// (`apps/server/src/fork/kitshn/KitshnMcp.ts`): these words and fields are its contract, and any other word is an error there.
import { describe, expect, vi } from "vitest";
import { deletePluginKv, getCard, putCard, putMember, putPluginKv } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { clientGrants } from "../src/v3/kernel/client-grants.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Answer, type Fixture, HOUR, TWO, approval, kimVerifies, scenario } from "./two-approvals.ts";

const WORDS = ["pending", "approved", "denied", "expired", "revoked"];
const MODE = { op: "studio.mcp.full_access", label: "Full access", description: "Can run commands" };
const plugin = (f: Fixture, op: string, input: object) =>
  f.as({ memberId: "studio", plugin: { name: "studio", placeId: "box" } }, op, input) as Promise<any>;
const begin = async (f: Fixture, requirements: readonly object[]) => {
  f.unshare();
  putCard(
    f.sql,
    card("home", { roomId: "garden", placeId: "box", capabilities: { "external:studio": {} } as never }),
  );
  putMember(f.sql, { id: "studio", kind: "leaf", verifier: "place", externalId: "box", body: {} } as never);
  const exposures = [{ cardId: "home", hostname: "studio.example.com", service: { kind: "port", port: 80 } }];
  putPluginKv(
    f.sql,
    DAEMON_EXPOSURES_KIND,
    "box/studio",
    new TextEncoder().encode(JSON.stringify(exposures)).buffer as ArrayBuffer,
  );
  f.grant("home", "kim", { id: "sees", targetKind: "card", level: "view" });
  if (requirements.length === 1 && "memberId" in requirements[0]!)
    f.grant("garden", "kim", { id: "asks", asks: (requirements[0] as { memberId: string }).memberId });
  else f.shareAll([{ id: "asks", who: "kim", targetId: "garden", targetKind: "room", requirements }]);
  f.changed();
  const ref = { connectionId: crypto.randomUUID(), cardId: "home" };
  const proposed = await plugin(f, "client.propose", {
    ...ref,
    initiatorId: "kim",
    clientName: "Orbit",
    redirectHost: "orbit.example",
    returnHost: "studio.example.com",
    returnPath: "/continue",
    modes: [{ ...MODE, level: "control" }],
  });
  expect(proposed, JSON.stringify(proposed)).toEqual({
    ok: true,
    data: { url: "https://home.example.com/ask/client-" + ref.connectionId },
  });
  const choice = { connectionId: ref.connectionId, cardIds: ["home"], op: MODE.op, duration: "7d" };
  return {
    ref,
    choice,
    grant: async () => {
      const seen = await f.op("kim", "client.preview", choice);
      expect(seen, JSON.stringify(seen)).toMatchObject({ ok: true, data: { decision: "ask" } });
      const sent = await f.op("kim", "client.grant", { ...choice, review: seen.data.review });
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true });
      return sent;
    },
    askId: async () =>
      (await f.op("kim", "client.review", { connectionId: ref.connectionId })).data.askId as string,
    /** What the page of the person who asked reads about the end. */
    end: async () => {
      const { data } = await f.op("kim", "client.review", { connectionId: ref.connectionId });
      return [data.state, data.endedBy, data.returnUrl];
    },
    back: "https://studio.example.com/continue?connectionId=" + ref.connectionId,
    status: async () => {
      const { data } = await plugin(f, "client.status", ref);
      expect(WORDS).toContain(data.state);
      expect(data.url).toBe("https://home.example.com/ask/client-" + ref.connectionId);
      return data;
    },
    grants: () => [...clientGrants(f.sql, loadGraph(f.sql), "box" as never, Date.now()).values()].flat(),
  };
};
const NOTHING = { memberId: null, op: null, endsAt: null, cardIds: [] };

describe("one approver", () => {
  const requirements = [approval("owner")];
  const all = async (f: Fixture, askId: string) => {
    // Nobody says yes in the millisecond of the request.
    f.advance(90_000);
    for (const { memberId } of requirements) await f.approve(memberId, askId);
    await f.settle();
  };
  scenario("the last approval connects it, and the app reads what it got", async (f) => {
    const app = await begin(f, requirements);
    expect(await app.grant()).toMatchObject({ ok: true, data: { decision: "ask" } });
    expect(await app.status()).toMatchObject({ state: "pending", ...NOTHING });
    const askId = await app.askId();
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
    const { effects, decision } = (await f.view("owner", askId))!;
    expect(effects.join("\n")).toContain("Full access · control limited to " + MODE.op);
    expect(effects.join("\n")).toMatch(/The app waits until \d\d:\d\d UTC/);
    expect(decision?.headline).toContain("Orbit");
    expect(app.grants()).toEqual([]);
    await all(f, askId);
    const status = await app.status();
    expect(status).toMatchObject({
      state: "approved",
      op: MODE.op,
      cardIds: ["home"],
      memberId: expect.any(String),
      endsAt: expect.any(Number),
    });
    expect(app.grants()).toMatchObject([{ memberId: status.memberId, cardId: "home", op: MODE.op }]);
    expect(f.requests()).toEqual(["consumed"]);
    expect(await plugin(f, "client.disconnect", app.ref)).toMatchObject({ ok: true, data: { ok: true } });
    expect(await app.status()).toMatchObject({ state: "revoked", ...NOTHING });
    expect(app.grants()).toEqual([]);
  });
  scenario(
    'the machine gets the grant with the approval, so "approved" never stands without it',
    async (f) => {
      const app = await begin(f, requirements);
      await app.grant();
      const askId = await app.askId();
      /** What each push after the approval holds for this machine. */
      const pushed: unknown[][] = [];
      vi.spyOn(ConnectBridge.prototype, "pushGrants").mockImplementation(
        async () => void pushed.push(app.grants()),
      );
      await f.approve("owner", askId);
      const read = async () => [(await app.status()).state, app.grants().length];
      expect([
        ["pending", 0],
        ["approved", 1],
      ]).toContainEqual(await read());
      await f.settle();
      expect(await read()).toEqual(["approved", 1]);
      expect(pushed.at(-1)).toMatchObject([{ connectionId: app.ref.connectionId, op: MODE.op }]);
      // A machine that was offline gets its table when it comes back, and the grant is still in it then.
      f.advance(24 * HOUR);
      expect(await read()).toEqual(["approved", 1]);
    },
  );
  scenario("a no is a no", async (f) => {
    const app = await begin(f, requirements);
    await app.grant();
    await f.op("owner", "ask.answer", { askId: await app.askId(), answer: "deny" });
    expect(await app.status()).toMatchObject({ state: "denied", ...NOTHING });
  });
  scenario("the app stops waiting, and its request ends", async (f) => {
    const app = await begin(f, requirements);
    await app.grant();
    const askId = await app.askId();
    expect(await plugin(f, "client.disconnect", app.ref)).toMatchObject({ ok: true, data: { ok: true } });
    expect(await app.status()).toMatchObject({ state: "denied" });
    await all(f, askId).catch(() => {});
    expect(app.grants()).toEqual([]);
    expect(f.requests()).toEqual(["stale"]);
  });
  for (const [why, change] of [
    ["ten minutes are over", (f: Fixture) => f.advance(11 * 60_000)],
    [
      "the card has another name",
      (f: Fixture) => putCard(f.sql, { ...getCard(f.sql, "home")!, name: "Other" }),
    ],
    ["the one who asked lost their access", (f: Fixture) => f.sql.exec("DELETE FROM wires WHERE id='sees'")],
    ["a Pause began", (f: Fixture) => f.pause(true)],
  ] as const)
    scenario(`connects nothing after ${why}`, async (f) => {
      const app = await begin(f, requirements);
      await app.grant();
      const askId = await app.askId();
      change(f);
      f.changed();
      await all(f, askId).catch(() => {});
      expect(app.grants()).toEqual([]);
      // At once, not only when its ten minutes are over. A Pause ends the request itself.
      expect(await app.status()).toMatchObject({ state: "expired", ...NOTHING });
      f.advance(HOUR);
      expect(await app.status()).toMatchObject({ state: "expired", ...NOTHING });
    });
});

describe("who ended it", () => {
  const asked = async (f: Fixture) => {
    const app = await begin(f, [approval("owner")]);
    await app.grant();
    return app;
  };
  const denied = async (app: Awaited<ReturnType<typeof begin>>) => {
    const status = await app.status();
    expect(status).toMatchObject({ state: "denied", ...NOTHING });
    // The app tells it apart in no way.
    expect(status).not.toHaveProperty("endedBy");
    expect(app.grants()).toEqual([]);
  };
  const cancel = (f: Fixture, app: Awaited<ReturnType<typeof begin>>) =>
    f.op("kim", "client.revoke", { connectionId: app.ref.connectionId, cardId: null });
  scenario("the approver says no, and a cancellation after that changes nothing", async (f) => {
    const app = await asked(f);
    await f.op("owner", "ask.answer", { askId: await app.askId(), answer: "deny" });
    expect(await app.end()).toEqual(["denied", undefined, app.back]);
    expect(await cancel(f, app)).toMatchObject({ ok: true });
    expect(await app.end()).toEqual(["denied", undefined, app.back]);
    await denied(app);
  });
  scenario("the person cancels on the page of the connection, also twice", async (f) => {
    const app = await asked(f);
    expect(await cancel(f, app)).toMatchObject({ ok: true });
    expect(await cancel(f, app)).toMatchObject({ ok: true });
    expect(await app.end()).toEqual(["denied", "you", app.back]);
    await denied(app);
  });
  scenario("the person cancels in their list of requests", async (f) => {
    const app = await asked(f);
    expect(await f.op("kim", "ask.cancel", { askId: await app.askId() })).toMatchObject({ ok: true });
    expect(await app.end()).toEqual(["denied", "you", app.back]);
    await denied(app);
  });
  scenario("the person says no before they ask anybody", async (f) => {
    const app = await begin(f, [approval("owner")]);
    expect(await cancel(f, app)).toMatchObject({ ok: true });
    expect(await app.end()).toEqual(["denied", "you", app.back]);
    await denied(app);
  });
  scenario("the app gives up, so nothing leads back to it", async (f) => {
    const app = await asked(f);
    await plugin(f, "client.disconnect", app.ref);
    expect(await app.end()).toEqual(["denied", "app", null]);
    await denied(app);
  });
  scenario("nothing leads back after its time", async (f) => {
    const late = await asked(f);
    await cancel(f, late);
    f.advance(11 * 60_000);
    expect(await late.end()).toEqual(["denied", "you", null]);
  });
  scenario("nothing leads back to an address that the app no longer has", async (f) => {
    const app = await asked(f);
    await cancel(f, app);
    deletePluginKv(f.sql, DAEMON_EXPOSURES_KIND, "box/studio");
    f.changed();
    expect(await app.end()).toEqual(["denied", "you", null]);
  });
});

scenario("a request that nobody can approve for them still ends with their no", async (f) => {
  const app = await begin(f, TWO);
  await f.op("kim", "client.revoke", { connectionId: app.ref.connectionId, cardId: null });
  expect(await app.end()).toEqual(["denied", "you", app.back]);
});
scenario("a share that needs several approvals reaches no connection, and nobody is asked", async (f) => {
  const app = await begin(f, TWO);
  const { targets } = (await f.op("kim", "client.review", { connectionId: app.ref.connectionId })).data;
  expect(targets).toEqual([]);
  expect(await f.op("kim", "client.preview", app.choice)).toMatchObject({
    error: { code: "refused", message: expect.stringContaining("An owner can connect it") },
  });
  expect(f.requests()).toEqual([]);
});

describe("a share that needs a passkey besides the approval", () => {
  const start = async (f: Fixture) => {
    const app = await begin(f, [approval("owner")]);
    f.grant("garden", "kim", { id: "asks", asks: "owner", needsPasskey: true });
    f.changed();
    const { data } = await f.op("kim", "client.preview", app.choice);
    expect(data).toMatchObject({ decision: "ask", needsPasskey: true });
    return { ...app, input: { ...app.choice, review: data.review } };
  };
  scenario("connects after the approval and the passkey of the login that asked", async (f) => {
    const app = await start(f);
    const sent: Answer = await f.own("kim", "client.grant", app.input);
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true });
    const askId = await app.askId();
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
    await f.approve("owner", askId);
    await f.settle();
    expect(app.grants()).toEqual([]);
    expect(await app.status()).toMatchObject({ state: "pending", ...NOTHING });
    await kimVerifies(f, askId);
    await f.settle();
    expect(await app.status()).toMatchObject({ state: "approved", cardIds: ["home"] });
    expect(app.grants()).toHaveLength(1);
  });
  scenario("connects nothing for a login that is signed out", async (f) => {
    const app = await start(f);
    await f.own("kim", "client.grant", app.input);
    const askId = await app.askId();
    await f.approve("owner", askId);
    f.newLogin("kim");
    f.advance(2000);
    await f.identity("kim", "disown", { requestId: askId });
    await f.settle();
    await kimVerifies(f, askId).catch(() => {});
    await f.settle();
    expect(app.grants()).toEqual([]);
    expect((await app.status()).state).not.toBe("approved");
  });
  scenario("asks for the passkey first where the call has no login", async (f) => {
    const app = await start(f);
    expect(await f.op("kim", "client.grant", app.input)).toMatchObject({ error: { code: "passkey" } });
    expect(f.requests()).toEqual([]);
  });
});

describe("whoever connects an app holds what it gets, or their approver does", () => {
  const start = async (f: Fixture, ops: readonly string[] | null) => {
    const app = await begin(f, [approval("owner")]);
    f.shareAll([
      { id: "asks", delete: true },
      { id: "z-asks", who: "kim", targetId: "garden", ops, requirements: [approval("owner")] },
      {
        id: "a-proves",
        who: "kim",
        targetId: "garden",
        ops: ["client.grant"],
        requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }],
      },
    ] as never);
    f.changed();
    const { data } = await f.own("kim", "client.preview", app.choice);
    const sent = await f.own("kim", "client.grant", { ...app.choice, review: data.review });
    expect(sent, JSON.stringify([data, sent])).toMatchObject({ ok: true });
    return { ...app, askId: await app.askId() };
  };
  for (const ops of [null, ["client.grant"]])
    scenario(`an owner is asked for an app beside a share for: ${ops?.join() ?? "all"}`, async (f) => {
      const app = await start(f, ops);
      const { rows } = (await f.view("kim", app.askId))!;
      expect(rows.map(({ kind, label }) => [kind, label])).toEqual([["approval", "owner"]]);
      expect(app.grants()).toEqual([]);
      await f.approve("owner", app.askId);
      await f.settle();
      expect(app.grants()).toHaveLength(1);
    });
  scenario("whoever answers for an app is somebody who can give what it gets", async (f) => {
    const app = await begin(f, [approval("jo")]);
    f.sql.exec("UPDATE wires SET ops='[\"client.grant\"]' WHERE who='jo'");
    f.changed();
    const { data } = await f.op("kim", "client.preview", app.choice);
    const sent = await f.op("kim", "client.grant", { ...app.choice, review: data?.review });
    if (sent.ok) {
      const askId = await app.askId();
      await f.approve("jo", askId).catch(() => null);
      await f.settle();
    }
    expect(app.grants(), JSON.stringify([data, sent])).toEqual([]);
  });
});
