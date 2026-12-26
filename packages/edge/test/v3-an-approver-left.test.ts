// A person who could approve leaves kitshn, through the real operations. The Inbox of everybody else goes on.
import { describe, expect } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { approval, input, owner, scenario, second, type Fixture } from "./identity-login.ts";

const garden = { targetId: "garden", ops: ["room.rename"] };
async function start(f: Fixture) {
  putWire(f.sql, { ...owner, ...garden, id: "jos", who: "jo" });
  await f.grant([second, approval]);
  const sam = await f.login("sam", true);
  const jo = await f.login("jo", true);
  const ask = async (request: string) =>
    (await (await sam.op("room.rename", input, undefined, request)).json<{ askId: string }>()).askId;
  return { sam, jo, ask };
}
/** An owner takes the share away first, because it names this approver. */
async function leaves(f: Fixture, memberId: string) {
  const { id } = f.sql.exec<{ id: string }>("SELECT id FROM wires WHERE who='sam'").one();
  const { revision } = await f.snapshot();
  const wires = [{ id, delete: true }];
  const change = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires };
  const review = await (await f.admin.post("sharing/review", change)).json();
  expect(await (await f.admin.post("sharing/commit", review)).json()).toMatchObject({ state: "committed" });
  const gone = await f.admin.op("member.delete", { memberId }, undefined, "gone");
  expect(await gone.json()).toMatchObject({ ok: true });
}

describe("after an approver left kitshn", () => {
  scenario("the Inbox opens for everybody, and their open request ends", async (f) => {
    const { sam, ask } = await start(f);
    const id = await ask("first");
    expect((await f.admin.inbox()).map((each) => each.id)).toEqual([id]);
    await leaves(f, "jo");
    for (const who of [f.admin, sam]) {
      expect((await who.post("inbox")).status).toBe(200);
      expect(await who.inbox()).toEqual([]);
    }
    expect(f.sql.exec("SELECT closed FROM request_parents WHERE id=?", id).toArray()).toEqual([
      { closed: "stale" },
    ]);
  });

  scenario("a request that they denied stays as it ended", async (f) => {
    const { sam, jo, ask } = await start(f);
    const id = await ask("first");
    expect((await jo.post("respond", { response: await jo.action(id, "deny") })).status).toBe(200);
    await leaves(f, "jo");
    for (const who of [f.admin, sam]) expect((await who.post("inbox", { opened: id })).status).toBe(200);
    expect(f.sql.exec("SELECT closed FROM request_parents WHERE id=?", id).toArray()).toEqual([
      { closed: "denied" },
    ]);
  });
});

scenario("one request that does not read hides no other one", async (f) => {
  const { sam, ask } = await start(f);
  const bad = await ask("first");
  const { askId: good } = await (
    await sam.op("room.rename", { ...input, name: "Meadow" }, undefined, "second")
  ).json<{ askId: string }>();
  f.sql.exec(
    "UPDATE request_operation_refs SET projection=json_remove(projection,'$.review') WHERE parent=?",
    bad,
  );
  expect((await f.admin.inbox()).map(({ id }) => id)).toEqual([good]);
  expect((await sam.inbox()).map(({ id }) => id)).toEqual([good]);
});
