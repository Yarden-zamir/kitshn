// The Member of a connection goes with its last share. What somebody else gave it comes back with an Undo, and what connects the
// app never does. The page of a request and of a review say so before.
import type { Wire } from "@kitshn/core";
import { reviewOf, withEdit } from "./reviewed.ts";
import { describe, expect } from "vitest";
import { getMember, putCard, putMember, putPluginKv } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { approval, type Fixture, scenario } from "./two-approvals.ts";

const OP = "studio.mcp.full_access";
const plugin = (f: Fixture, op: string, input: object) =>
  f.as({ memberId: "studio", plugin: { name: "studio", placeId: "box" } }, op, input) as Promise<any>;
/** kim connects apps by herself, to the cards `home` and `hut`. */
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
const ENDS = 'This ends the connection of "Orbit · orbit.example" here. Only the app can make it again.';
const wiresOf = (f: Fixture, memberId: string) =>
  f.sql
    .exec<{ id: string }>("SELECT id FROM wires WHERE who=?", memberId)
    .toArray()
    .map(({ id }) => id);
/** An app that is not connected any more, and whose Member stays for a share of its own on the hut. */
const kept = async (f: Fixture) => {
  setUp(f);
  const app = await connect(f);
  f.grant("hut", app.memberId, { id: "own", targetKind: "card", level: "view" });
  f.changed();
  await plugin(f, "client.disconnect", app.ref);
  expect(app.stays()).toBe(true);
  return app;
};
/** Another login of this person, in the editor of shares. */
const editor = async (f: Fixture, who: string) => {
  const browser = await f.browser(who);
  const post = async (path: string, body: object) =>
    (
      await browser("/api/identity/sharing/" + path, {
        method: "POST",
        body: JSON.stringify(path === "review" ? reviewOf(f.sql, body) : body),
        headers: { "content-type": "application/json" },
      })
    )
      .json<any>()
      .then((answer) => (path === "review" ? withEdit(answer, body) : answer)) as Promise<any>;
  const { revision } = await post("snapshot", {});
  const review = (id: string) =>
    post("review", { viewer: who, requestId: crypto.randomUUID(), revision, wires: [{ id, delete: true }] });
  const edit = ({ asks: _asks, needsPasskey: _passkey, ...wire }: Wire) =>
    post("review", {
      viewer: who,
      requestId: crypto.randomUUID(),
      revision,
      wires: [{ ...wire, requirements: [] }],
    });
  return { review, edit };
};

describe("the Member of a connection that is over", () => {
  const WAYS: Record<string, readonly [string, object]> = {
    "its card is deleted": ["card.delete", { cardId: "hut" }],
    "its card moves to Private": ["card.move", { cardId: "hut", toRoomId: "private" }],
    "its share is taken away": ["wire.delete", { wireId: "own" }],
  };
  for (const [name, [op, input]] of Object.entries(WAYS))
    scenario(`comes back with its share, when ${name} and somebody undoes that`, async (f) => {
      const app = await kept(f);
      const done = await f.op("owner", op, input);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      expect(app.stays()).toBe(false);
      const undone = await f.op("owner", "change.undo", { changeId: done.data.changeId });
      expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
      expect(app.stays()).toBe(true);
      expect(wiresOf(f, app.memberId)).toEqual(["own"]);
      // The app stays away: nothing here connects it again.
      expect(await app.status()).toMatchObject({ state: "revoked", cardIds: [] });
      expect(await f.op("owner", "change.undo", { changeId: undone.data.changeId })).toMatchObject({
        ok: true,
      });
      expect(app.stays()).toBe(false);
    });
});

scenario("what connects an app never comes back, however it went", async (f) => {
  setUp(f);
  for (const [op, input] of [
    ["wire.delete", (id: string) => ({ wireId: id })],
    ["card.delete", () => ({ cardId: "home" })],
  ] as const) {
    const app = await connect(f);
    const done = await f.op("owner", op, input(wiresOf(f, app.memberId)[0]!));
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(app.stays()).toBe(false);
    const undone = await f.op("owner", "change.undo", { changeId: done.data.changeId });
    expect(undone.error?.message).toContain("Reconnect the app to grant access again.");
  }
});

scenario("the page says before that the connection ends, and that nobody can undo it", async (f) => {
  setUp(f);
  f.shareAll([
    { id: "asks", who: "bot", targetKind: "room", targetId: "kitshn", requirements: [approval("owner")] },
  ]);
  const app = await connect(f);
  const [connects] = wiresOf(f, app.memberId);
  f.grant("hut", app.memberId, { id: "own", targetKind: "card", level: "view" });
  // The bot sees the Member there, or it could not name it.
  putCard(f.sql, card("den", { roomId: "garden" }));
  f.grant("den", app.memberId, { id: "there", targetKind: "card", level: "view" });
  f.grant("den", "bot", { id: "holds", targetKind: "card" });
  f.changed();
  const page = async (wireId: string) => {
    const { askId } = await f.op("bot", "wire.delete", { wireId });
    return (await f.view("owner", askId!))!;
  };
  const ends = await page(connects!);
  expect(ends.effects).toContain(ENDS);
  expect(ends.decision!.undo).toEqual({ lost: "Reconnect the app to grant access again." });
  const other = await page("own");
  expect(other.effects).not.toContain(ENDS);
  expect(other.decision!.undo).toBe("history");
  // Another level ends it too.
  const change = async (wireId: string, targetId: string) => {
    const share = { wireId, targetKind: "card", targetId, who: app.memberId, level: "view" };
    // Whoever holds the card on an approval gives no more than that.
    const conditions = { requirements: [approval("owner")] };
    const rest = { ops: null, endsAt: null, ...conditions };
    const asked = await f.op("bot", "wire.set", { ...share, ...rest });
    expect(asked, JSON.stringify(asked)).toMatchObject({ askId: expect.any(String) });
    return (await f.view("owner", asked.askId!))!;
  };
  const changed = await change(connects!, "home");
  expect(changed.effects).toContain(ENDS);
  expect(changed.decision!.undo).toEqual({ lost: "Reconnect the app to grant access again." });
  expect((await change("own", "hut")).effects).not.toContain(ENDS);
  // The editor of shares says the same.
  const { review, edit } = await editor(f, "owner");
  const [wire] = loadGraph(f.sql)
    .wiresOn.get("card:home" as never)!
    .filter(({ id }) => id === connects);
  expect((await edit({ ...wire!, level: "use" })).effects.join("\n")).toContain(
    "Only the app can make it again.",
  );
  expect((await review(connects!)).effects.join("\n")).toContain("Only the app can make it again.");
  expect((await review("own")).effects.join("\n")).not.toContain("Only the app can make it again.");
});

scenario("a share that somebody takes away in the editor of shares takes the Member along", async (f) => {
  setUp(f);
  const [app, other] = [await connect(f), await connect(f)];
  const { review } = await editor(f, "owner");
  expect(await f.confirm("owner", await review(wiresOf(f, app.memberId)[0]!))).toMatchObject({
    state: "committed",
  });
  expect(app.stays()).toBe(false);
  expect(await app.status()).toMatchObject({ state: "revoked", memberId: null });
  expect(other.stays()).toBe(true);
});

scenario("nobody goes with their last share who is no connection", async (f) => {
  setUp(f);
  const leaves = [
    ["thread", "place", "box/studio:thread-1"],
    ["named", "place", "box/studio:client"],
    ["linked", "oauth", "box/studio:client/linked"],
    ["repo", "repo", "acme/client"],
    ["mia", "person", "mia@example.com"],
  ] as const;
  for (const [id, verifier, externalId] of leaves) {
    putMember(f.sql, { id, kind: "leaf", verifier, externalId, body: { name: id } } as never);
    f.grant("hut", id, { id: "of-" + id, targetKind: "card", level: "view" });
  }
  f.changed();
  for (const [id] of leaves) {
    const done = await f.op("owner", "wire.delete", { wireId: "of-" + id });
    expect(done, JSON.stringify([id, done])).toMatchObject({ ok: true });
    expect(getMember(f.sql, id), id).not.toBeNull();
  }
});
