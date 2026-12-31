// What one yes gives, to whom, and for how long. The older approvals had these rules, and each holds for a request of now.
import { describe, expect } from "vitest";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { type Fixture, approval, HOUR, scenario } from "./two-approvals.ts";

const person = (f: Fixture, id: string, verifier = "person") =>
  putMember(f.sql, {
    id,
    kind: "leaf",
    verifier,
    externalId: verifier === "person" ? id + "@example.com" : id + ".access",
    body: { name: id },
  } as never);
/** Who can say yes on the page. */
const able = async (f: Fixture, askId: string | undefined, among: readonly string[]) => {
  expect(askId).toBeTruthy();
  const can = await Promise.all(
    among.map(async (who) =>
      (await f.view(who, askId!))?.rows.some(({ actions }) => actions.includes("approve")),
    ),
  );
  return among.filter((_, at) => can[at]);
};
const rename = (f: Fixture, name: string) => f.op("bot", "room.rename", { roomId: "garden", name });

describe("who says it", () => {
  for (const longer of [true, false])
    scenario(`an Undo that gives kim ${longer ? "more" : "nothing new"}`, async (f) => {
      f.unshare();
      putMember(f.sql, { kind: "set", id: "judges", body: { name: "Judges" } });
      for (const id of ["jo", "kim"]) addMemberEdge(f.sql, "judges", id);
      f.grant("garden", "kim", { id: "kims", ...(longer ? { endsAt: Date.now() + HOUR } : {}) });
      f.grant("app", "kim", { id: "back", targetKind: "card" });
      f.grant("garden", "bot", { id: "asks", asks: "judges" });
      f.changed();
      const { data } = await f.op("owner", "wire.delete", { wireId: "back" });
      const { askId } = await f.op("bot", "change.undo", { changeId: data.changeId });
      expect(await able(f, askId, ["jo", "kim"])).toEqual(longer ? ["jo"] : ["jo", "kim"]);
    });
  scenario("a login that left the account counts as somebody else, from the next request on", async (f) => {
    f.unshare();
    person(f, "max-web");
    putMember(f.sql, { kind: "identity", id: "max", body: { name: "Max" } });
    for (const id of ["bot", "max-web"]) addMemberEdge(f.sql, "max", id);
    f.grant("garden", "max-web");
    f.shareAll([
      { id: "asks", targetId: "garden", who: "bot", requirements: [{ ...approval("max-web"), self: false }] },
    ]);
    f.changed();
    // Nobody else can say yes, so nobody is asked.
    expect(await rename(f, "Orchard")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(
      await f.op("owner", "member.set", { kind: "identity", memberId: "max", remove: ["max-web"] }),
    ).toMatchObject({
      ok: true,
    });
    const { askId } = await rename(f, "Meadow");
    expect(await able(f, askId, ["max-web"])).toEqual(["max-web"]);
  });
});

describe("what it gives", () => {
  scenario("a share, which goes on after a Pause", async (f) => {
    f.grant("garden", "bot", { id: "bots", asks: "owner" });
    f.changed();
    const share = { targetKind: "room", targetId: "garden", who: [{ memberId: "kim" }], level: "control" };
    const give = () =>
      f.op("bot", "wire.share", { ...share, ops: null, needsPasskey: false, asks: "owner", endsAt: null });
    const asked = await give();
    await f.approve("owner", asked.askId);
    await f.settle();
    const shares = () => f.sql.exec("SELECT who FROM wires WHERE who='kim' AND target_id='garden'").toArray();
    expect(shares()).toHaveLength(1);
    for (const paused of [true, false]) await f.op("owner", "pause.set", { paused });
    expect(shares()).toHaveLength(1);
    expect((await f.op("kim", "room.rename", { roomId: "garden", name: "Yard" })).askId).toBeTruthy();
  });
});

scenario("the list of open requests says all of each", async (f) => {
  f.share([approval("owner")]);
  f.changed();
  const { askId } = await rename(f, "Orchard");
  const { data } = await f.op("bot", "state.read", {});
  expect(data.myAsks).toEqual([
    {
      id: askId,
      op: "room.rename",
      text: "rename the Room Garden to Orchard",
      callerName: "bot",
      approverName: "owner",
      cardId: null,
      roomId: "garden",
      intent: null,
      effects: [],
      createdAt: expect.any(Number),
      expiresAt: expect.any(Number),
    },
  ]);
});
