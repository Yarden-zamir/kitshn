// The Member that a connection of an app makes goes when the connection is over. Somebody else's choice keeps it.
import { requestEnd } from "@kitshn/core";
import type { HistoryResponse } from "@kitshn/core/history";
import { describe, expect } from "vitest";
import { addMemberEdge, getMember, putCard, putMember, putPluginKv } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { approval, type Fixture, HOUR, scenario } from "./two-approvals.ts";

const DAY = 24 * HOUR;
const OP = "studio.mcp.full_access";
const plugin = (f: Fixture, op: string, input: object) =>
  f.as({ memberId: "studio", plugin: { name: "studio", placeId: "box" } }, op, input) as Promise<any>;
/** kim connects apps by herself, to the cards `home` and `away`. */
const setUp = (f: Fixture) => {
  f.unshare();
  const exposed = { capabilities: { "external:studio": {} } as never, placeId: "box", roomId: "garden" };
  for (const id of ["home", "hut"]) putCard(f.sql, card(id, exposed));
  putMember(f.sql, { id: "studio", kind: "leaf", verifier: "place", externalId: "box", body: {} } as never);
  const exposures = [{ cardId: "home", hostname: "studio.example.com", service: { kind: "port", port: 80 } }];
  const blob = new TextEncoder().encode(JSON.stringify(exposures)).buffer as ArrayBuffer;
  putPluginKv(f.sql, DAEMON_EXPOSURES_KIND, "box/studio", blob);
  f.grant("home", "kim", { id: "sees", targetKind: "card", level: "control" });
  f.changed();
};
const propose = async (f: Fixture) => {
  const ref = { connectionId: crypto.randomUUID() as string, cardId: "home" };
  const proposed = await plugin(f, "client.propose", {
    ...ref,
    initiatorId: "kim",
    clientName: "Orbit",
    redirectHost: "orbit.example",
    returnHost: "studio.example.com",
    returnPath: "/continue",
    modes: [{ op: OP, label: "Full access", description: "Can run commands", level: "control" }],
  });
  expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
  return ref;
};
const connect = async (f: Fixture, duration = "7d") => {
  const ref = await propose(f);
  const choice = { connectionId: ref.connectionId, cardIds: ["home"], op: OP, duration };
  const seen = await f.op("kim", "client.preview", choice);
  const made = await f.op("kim", "client.grant", { ...choice, review: seen.data.review });
  expect(made, JSON.stringify([seen, made])).toMatchObject({ ok: true });
  const status = async () => (await plugin(f, "client.status", ref)).data;
  const { memberId } = await status();
  expect(memberId).toEqual(expect.any(String));
  return { ref, status, memberId: memberId as string, stays: () => getMember(f.sql, memberId) !== null };
};
type Connected = Awaited<ReturnType<typeof connect>>;

/** Each way in which a connection ends. */
const ENDS: Readonly<Record<string, (f: Fixture, app: Connected) => Promise<unknown>>> = {
  "the app": (f, { ref }) => plugin(f, "client.disconnect", ref),
  "its page": (f, { ref }) => f.op("kim", "client.revoke", { connectionId: ref.connectionId, cardId: null }),
  "its time": async (f) => {
    f.advance(8 * DAY);
    await f.settle();
    return { ok: true };
  },
};

for (const [by, end] of Object.entries(ENDS))
  describe(`a connection that ${by} ends`, () => {
    scenario("takes its Member with it, and another one of the same app keeps everything", async (f) => {
      setUp(f);
      const app = await connect(f);
      const other = await connect(f, "30d");
      expect(await end(f, app)).toMatchObject({ ok: true });
      expect(app.stays()).toBe(false);
      expect(await other.status()).toMatchObject({ state: "approved", cardIds: ["home"] });
      expect(other.stays()).toBe(true);
    });

    scenario("leaves a Member that somebody gave another share, or put into a group", async (f) => {
      setUp(f);
      const shared = await connect(f);
      const grouped = await connect(f);
      f.grant("hut", shared.memberId, { id: "own", targetKind: "card", level: "view" });
      putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } } as never);
      addMemberEdge(f.sql, "crew", grouped.memberId);
      f.changed();
      // kitshn puts each of them into a group of its own.
      expect(
        f.sql.exec("SELECT set_id FROM member_edges WHERE member_id=?", shared.memberId).toArray(),
      ).toEqual([{ set_id: "all:members" }]);
      for (const app of [shared, grouped]) {
        await end(f, app);
        expect(app.stays()).toBe(true);
        expect((await app.status()).state).not.toBe("approved");
      }
    });

    scenario("Activity still names it", async (f) => {
      setUp(f);
      const app = await connect(f);
      // Something that it did, as a change keeps it.
      f.sql.exec("UPDATE changes SET member=? WHERE id=(SELECT max(id) FROM changes)", app.memberId);
      await end(f, app);
      const { items } = await (
        await f.post("owner", "/api/history", null, {}, "GET")
      ).json<HistoryResponse>();
      const did = items.filter(({ actorId }) => actorId === app.memberId);
      expect(did.map(({ actorName }) => actorName)).toEqual(["Orbit · orbit.example"]);
      const ends = items.filter((item) => item.kind === "change" && item.op !== "client.grant");
      expect(ends).toMatchObject([
        by === "its time"
          ? { op: "client.expire", actorName: "kitshn", undoable: false }
          : { op: "client.revoke", undoable: false },
      ]);
    });

    scenario("a request of somebody else about it ends, and says why", async (f) => {
      setUp(f);
      const app = await connect(f);
      f.shareAll([
        { id: "asks", who: "bot", targetKind: "card", targetId: "hut", requirements: [approval("owner")] },
      ]);
      const wire = {
        wireId: null,
        targetKind: "card",
        targetId: "hut",
        who: app.memberId,
        level: "view",
        ops: null,
        asks: null,
        needsPasskey: false,
        endsAt: null,
      };
      const asked = await f.op("bot", "wire.set", wire);
      expect(asked, JSON.stringify(asked)).toMatchObject({ askId: expect.any(String) });
      await end(f, app);
      // Nobody is asked any more, and whoever asked reads why.
      const { data } = await f.op("bot", "ask.read", { askId: asked.askId! });
      expect(data.next).toMatch(
        by === "its time"
          ? /took too long|expired|in time/
          : /decides on changed, so nobody can approve it any more/,
      );
      expect(await f.view("owner", asked.askId!)).toBeUndefined();
      expect((await f.op("bot", "wire.set", wire)).error?.message).toContain("No member");
    });
  });

scenario("a connection of two cards keeps its Member until the last share is over", async (f) => {
  setUp(f);
  const app = await connect(f, "7d");
  f.grant("hut", app.memberId, {
    id: "later",
    targetKind: "card",
    level: "view",
    endsAt: Date.now() + 20 * DAY,
  });
  f.changed();
  f.advance(8 * DAY);
  await f.settle();
  expect(app.stays()).toBe(true);
  f.advance(13 * DAY);
  await f.settle();
  expect(app.stays()).toBe(false);
});

for (const [by, end, says] of [
  [
    "the app",
    (f: Fixture, id: string) => plugin(f, "client.disconnect", { connectionId: id, cardId: "home" }),
    "The app no longer waits for it, so nothing happened.",
  ],
  [
    "its page",
    (f: Fixture, id: string) => f.op("kim", "client.revoke", { connectionId: id, cardId: null }),
    "Whoever asked cancelled the connection, so nothing happened.",
  ],
] as const)
  scenario(
    `a connection that waits for its approval ends by ${by}, and its approver reads why`,
    async (f) => {
      setUp(f);
      f.sql.exec("UPDATE wires SET level='view' WHERE id='sees'");
      f.grant("garden", "kim", { id: "asks", asks: "owner" });
      f.changed();
      const { connectionId } = await propose(f);
      const choice = { connectionId, cardIds: ["home"], op: OP, duration: "7d" };
      const seen = await f.op("kim", "client.preview", choice);
      await f.op("kim", "client.grant", { ...choice, review: seen.data.review });
      const { data } = await f.op("kim", "client.review", { connectionId });
      expect(data).toMatchObject({ state: "waiting", askId: expect.any(String) });
      expect(await end(f, connectionId)).toMatchObject({ ok: true });
      expect(requestEnd((await f.view("owner", data.askId))!, Date.now())).toBe(says);
      expect((await f.op("kim", "ask.read", { askId: data.askId })).data.next).toBe(says);
    },
  );

scenario("a connection that waits for its approval stays open, whatever ends beside it", async (f) => {
  setUp(f);
  const over = await connect(f);
  const waits = await propose(f);
  await plugin(f, "client.disconnect", over.ref);
  await f.settle();
  expect((await plugin(f, "client.status", waits)).data).toMatchObject({ state: "pending" });
});

scenario("whoever takes its last share away, or deletes it, ends it for good", async (f) => {
  setUp(f);
  for (const how of ["share", "Member"]) {
    const app = await connect(f);
    const [wire] = f.sql.exec<{ id: string }>("SELECT id FROM wires WHERE who=?", app.memberId).toArray();
    const done =
      how === "share"
        ? await f.op("owner", "wire.delete", { wireId: wire!.id })
        : await f.op("owner", "member.delete", { memberId: app.memberId });
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(app.stays()).toBe(false);
    expect(await app.status()).toMatchObject({ state: "revoked", memberId: null });
    const undone = await f.op("owner", "change.undo", { changeId: done.data.changeId });
    expect(undone.error?.message).toContain("Reconnect the app to grant access again.");
  }
});

scenario("one that an older kitshn left behind stays", async (f) => {
  setUp(f);
  const old = await connect(f);
  f.sql.exec("DELETE FROM wires WHERE who=?", old.memberId);
  f.changed();
  await f.settle();
  await plugin(f, "client.disconnect", old.ref);
  expect(old.stays()).toBe(true);
  // Nobody can take back that they delete it, as the page says.
  const { data } = await f.op("owner", "member.delete", { memberId: old.memberId });
  expect((await f.op("owner", "change.undo", { changeId: data.changeId })).ok).toBe(false);
});
