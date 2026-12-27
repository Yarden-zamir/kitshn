// Whether a caller learns that a share exists that they do not see, and what the same call does after somebody changed it.
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { READ_MAP, holdsTopRoom } from "../src/v3/kernel/state.ts";
import { type Fixture, HOUR, TWO, scenario } from "./two-approvals.ts";

const access = {
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
};
const SET = (more: object = {}) => ({ wireId: null, who: "kim", ...access, endsAt: null, ...more });
const SHARE = (more: object = {}) => ({ ...access, endsAt: null, who: [{ memberId: "kim" }], ...more });
const hidden = (f: Fixture) => {
  const person = { kind: "leaf", verifier: "person", externalId: "hidden@example.com", body: {} };
  putMember(f.sql, { id: "hidden", ...person } as never);
  f.shareWith("hidden", { id: "secret", targetId: "box", level: "control" });
};

describe("a share that the caller does not see", () => {
  for (const [op, input] of [
    ["wire.set", (wireId: string) => SET({ who: "jo", wireId })],
    ["wire.delete", (wireId: string) => ({ wireId })],
  ] as const)
    scenario(`${op} by somebody who holds what it would give`, async (f) => {
      hidden(f);
      f.grant("garden", "kim");
      f.changed();
      for (const id of ["secret", "nothing"])
        expect((await f.op("kim", op, input(id))).error).toEqual({
          code: "not-found",
          message: "No wire " + id,
        });
    });
});
describe("somebody who may see it still reads why", () => {
  const cases: Record<string, [(f: Fixture) => unknown, object]> = {
    "with a passkey": [(f) => f.grant("shed", "kim", { needsPasskey: true }), { error: { code: "passkey" } }],
    "with one approver": [(f) => f.grant("shed", "kim", { asks: "owner" }), { askId: expect.any(String) }],
    "whose own share it is": [
      (f) => f.shareWith("kim", { id: "secret", targetId: "box", level: "view" }),
      { error: { code: "refused", message: "Refused: needs control on card:box." } },
    ],
    "who reads the whole map": [
      (f) => f.grant("kitshn", "kim", { ops: ["state.read"] }),
      { error: { code: "refused", message: "Refused: needs control on card:box." } },
    ],
  };
  for (const [name, [set, answer]] of Object.entries(cases))
    scenario(name, async (f) => {
      hidden(f);
      set(f);
      f.changed();
      if (name.includes("whole map"))
        expect(holdsTopRoom(loadGraph(f.sql), "kim" as never, READ_MAP, Date.now())).toBe(true);
      expect(await f.op("kim", "wire.delete", { wireId: "secret" })).toMatchObject(answer);
    });
});
describe("the same call again, after an owner changed the share", () => {
  const byOwner = (more: object) => (f: Fixture, wireId: string) =>
    f.op("owner", "wire.set", { ...SET(more), wireId });
  const both = { targetKind: "card", targetId: "app", who: "kim", level: "view", ops: null, endsAt: null };
  const CHANGES: Record<string, (f: Fixture, id: string) => unknown> = {
    "several approvals on the map": (f, id) => f.shareAll([{ ...both, id, requirements: TWO }]),
    "an approver": byOwner({ asks: "jo" }),
    "an end": byOwner({ endsAt: Date.now() + HOUR }),
    "more access": byOwner({ level: "control" }),
    "another person": byOwner({ who: "jo" }),
  };
  for (const [op, call] of [
    ["wire.share", SHARE()],
    ["wire.set", SET()],
  ] as const)
    for (const [name, change] of Object.entries(CHANGES))
      scenario(`${op}: ${name}`, async (f) => {
        f.grant("garden", "jo", { id: "jo" });
        f.shareAll([{ id: "bots", targetId: "garden", targetKind: "room", who: "bot", requirements: TWO }]);
        f.changed();
        const { askId } = await f.op("bot", op, call);
        for (const who of ["jo", "owner"]) await f.approve(who, askId);
        await f.settle();
        expect(await f.op("bot", op, call)).toMatchObject({ ok: true });
        await change(f, f.sql.exec<{ id: string }>("SELECT id FROM wires WHERE who='kim'").one().id);
        f.changed();
        expect(await f.op("bot", op, call)).toMatchObject({ ok: false, askId: expect.any(String) });
      });
});
