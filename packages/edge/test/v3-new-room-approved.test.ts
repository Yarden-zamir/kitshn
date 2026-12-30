// Whoever asks for a new top-level Room controls nothing in it by the Room itself. So its approval gives them a share there,
// with every condition of the share that let them ask, and the page says so.
import type { WireRequirement } from "@kitshn/core";
import { expect } from "vitest";
import { extendedWires, getWire } from "../src/v3/db/store.ts";
import { approval, type Fixture, kimVerifies, scenario, TWO } from "./two-approvals.ts";

const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
const SHARES: Readonly<Record<string, readonly WireRequirement[]>> = {
  "one person": [approval("owner")],
  "two people": TWO,
  "one person and a passkey": [approval("owner"), VERIFY],
};
/** The conditions of the shares that Kim holds on this Room. */
const held = (f: Fixture, roomId: string) =>
  f.sql
    .exec<{ id: string }>("SELECT id FROM wires WHERE who='kim' AND target_id=?", roomId)
    .toArray()
    .map(({ id }) => {
      const extended = extendedWires(f.sql).find((wire) => wire.id === id);
      const plain = getWire(f.sql, id);
      return extended?.requirements ?? (plain?.asks ? [approval(plain.asks)] : []);
    });

for (const [what, requirements] of Object.entries(SHARES))
  scenario(`a share that asks ${what}: the new Room asks the same`, async (f) => {
    f.shareAll([{ id: "rooms", who: "kim", targetId: "kitshn", ops: ["room.create"], requirements }]);
    f.grant("kitshn", "jo", { id: "jos" });
    f.changed();
    const create = (parent?: string) =>
      f.own("kim", "room.create", { name: "Pond", parentRoomId: null }, parent ? { parent } : {});
    const { askId } = await create();
    expect(askId).toBeTruthy();
    const page = (await f.view("owner", askId!))!;
    expect(page.effects.join("\n")).toContain(
      "The creator can ask to do anything in the new Room, permanently.",
    );
    // The page names everybody whom the new Room asks.
    for (const row of requirements)
      if (row.kind === "approval")
        expect(page.effects.join("\n")).toMatch(new RegExp(`from "?${row.memberId}`));
    for (const { kind, memberId } of requirements.map((row) => ({ memberId: "", ...row })))
      if (kind === "approval") await f.approve(memberId, askId);
    if (requirements.includes(VERIFY)) await kimVerifies(f, askId!);
    const made = await create(askId);
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const { roomId } = made.data as { roomId: string };
    expect(held(f, roomId)).toEqual([expect.arrayContaining([...requirements])]);
    expect(held(f, roomId)[0]).toHaveLength(requirements.length);
    // Each change there asks again, and nothing happens before the answer.
    expect((await f.own("kim", "room.rename", { roomId, name: "Lake" })).askId).toBeTruthy();
    expect(f.sql.exec("SELECT name FROM rooms WHERE id=?", roomId).one()["name"]).toBe("Pond");
  });
