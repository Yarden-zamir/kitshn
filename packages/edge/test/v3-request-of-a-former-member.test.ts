// Somebody else gets the Member ID and the address of a person who left. The requests of that person are not theirs.
import { expect } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { approval, disown, input, owner, scenario, type Fixture, type Login } from "./identity-login.ts";

const share = { targetId: "garden", ops: ["room.rename"] };
const start = {
  "an ordinary call": async (f: Fixture, sam: Login) => {
    await f.grant([approval]);
    const reply = await sam.op("room.rename", input);
    return (await reply.json<{ askId: string }>()).askId;
  },
  "a change of shares": async (f: Fixture, sam: Login) => {
    await f.grant([approval]);
    const id = f.sql.exec<{ id: string }>("SELECT id FROM wires WHERE who='sam'").one().id;
    const { revision } = await (await sam.post("sharing/snapshot")).json<{ revision: string }>();
    const wires = [{ id, delete: true }];
    const change = { viewer: "sam", revision, requestId: crypto.randomUUID(), wires };
    const review = await (await sam.post("sharing/review", change)).json();
    return (await (await sam.post("sharing/commit", review)).json<{ parent: string }>()).parent;
  },
};
for (const [kind, ask] of Object.entries(start))
  scenario(`${kind}: the next one with that Member neither reads nor ends it`, async (f) => {
    const sam = await f.login("sam", true, 9);
    const id = await ask(f, sam);
    expect(await sam.inbox(id)).toMatchObject([{ id, state: "pending" }]);
    f.sql.exec("DELETE FROM members WHERE id='sam'");
    const externalId = "sam@example.com";
    putMember(f.sql, { kind: "leaf", id: "sam", verifier: "person", externalId, body: {} });
    putWire(f.sql, { ...owner, ...share, id: "new", who: "sam" });
    f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
    const next = await f.login("sam", true, 8);
    const closed = () => f.sql.exec("SELECT closed FROM request_parents WHERE id=?", id).toArray();
    const cancel = await next.op("ask.cancel", { askId: id }, undefined, "back");
    expect.soft(await cancel.json()).toMatchObject({ ok: false });
    expect.soft((await disown(next, id))[0]).toBe(409);
    expect.soft(closed()).not.toEqual([{ closed: "cancelled" }]);
    expect.soft(await next.inbox(id)).toEqual([]);
    const rows = (await next.history()).items.filter((item) => item.kind === "ask");
    expect.soft(rows).toEqual([]);
  });
