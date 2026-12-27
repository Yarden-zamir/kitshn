// A share that takes only one kind of passkey, or only a recent one: whoever passes it on keeps that, and so does an
// approval for a while. And a person who only has to verify is the only one whom kitshn asks.
import type { MemberId, WireRequirement } from "@kitshn/core";
import { describe, expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { type Fixture, TWO, approval, scenario } from "./two-approvals.ts";

const ONLY_CLOUDFLARE: WireRequirement = {
  kind: "verification",
  methods: ["access-passkey"],
  maxAgeMs: 600_000,
};
const ANY: WireRequirement = {
  kind: "verification",
  methods: ["access-passkey", "trusted-device"],
  maxAgeMs: null,
};
const scope = {
  who: "kim",
  targetKind: "room",
  targetId: "garden",
  level: "control",
  ops: ["exec.run"],
  endsAt: null,
};
/** kim edits shares freely, and holds everything else only with these requirements. */
const holds = (f: Fixture, requirements: readonly WireRequirement[]) => {
  f.grant("garden", "kim", { id: "edits", ops: ["wire.set"] });
  f.shareAll([{ id: "kims", targetKind: "room", targetId: "garden", who: "kim", requirements }]);
  f.changed();
};
const others = (f: Fixture) =>
  identitySnapshot(f.sql).wires.filter(({ who, id }) => who === "kim" && !["edits", "kims"].includes(id));
const byPasskey = () => ({ memberId: "kim" as MemberId, passkey: true, passkeyAt: Date.now() });
const give = (f: Fixture, needsPasskey: boolean, passkey = false) => {
  const input = { ...scope, wireId: null, needsPasskey, asks: null };
  return passkey ? f.as(byPasskey(), "wire.set", input) : f.op("kim", "wire.set", input);
};

describe("wire.set", () => {
  scenario("asks for the passkey first where the share takes only one kind", async (f) => {
    holds(f, [ONLY_CLOUDFLARE]);
    const { ok, error } = await give(f, true);
    expect({ ok, code: error?.code, others: others(f) }).toEqual({ ok: false, code: "passkey", others: [] });
    expect(await give(f, true, true)).toMatchObject({ ok: true });
    expect(others(f)).toHaveLength(1);
  });
  scenario("passes a share on as it is, without a question", async (f) => {
    holds(f, [ANY]);
    expect(await give(f, true)).toMatchObject({ ok: true });
    expect(others(f)).toMatchObject([{ needsPasskey: true }]);
  });
  scenario("leaves out no passkey and no approver", async (f) => {
    for (const requirements of [[ONLY_CLOUDFLARE], [ANY], [approval("owner")], TWO]) {
      holds(f, requirements);
      expect(await give(f, false), JSON.stringify(requirements)).toMatchObject({ ok: false });
      expect(others(f)).toEqual([]);
      f.sql.exec("DELETE FROM wires WHERE id IN ('kims','edits')");
    }
  });
});

for (const [kind, row, made] of [
  ["one kind", ONLY_CLOUDFLARE, { requirements: [ONLY_CLOUDFLARE] }],
  ["any", ANY, { needsPasskey: true, asks: null }],
] as const)
  scenario(`an approval for a day keeps which passkey the share takes: ${kind}`, async (f) => {
    const requirements = [approval("owner"), row];
    f.shareAll([{ id: "kims", targetKind: "room", targetId: "garden", who: "kim", requirements }]);
    f.changed();
    const asked = await f.as(byPasskey(), "card.set_tags", { cardId: "app", tags: ["archived"] });
    const day = { answer: "approve", duration: "24h", targetScope: "card", opScope: "op" };
    expect(await f.op("owner", "ask.answer", { askId: asked.askId, ...day })).toMatchObject({ ok: true });
    f.changed();
    expect(others(f)).toMatchObject([made]);
    // It opens for the passkey, and the page of the request says that the share is there.
    const again = await f.as(byPasskey(), "card.set_tags", { cardId: "app", tags: ["archived"] });
    expect(again).toMatchObject({ ok: true });
    const { data } = await f.op("owner", "ask.read", { askId: asked.askId });
    expect(data.grants).toMatchObject({ active: [others(f)[0]!.id], changed: [] });
    expect(await f.op("kim", "card.set_tags", { cardId: "app", tags: [] })).toMatchObject({ ok: false });
  });

for (const first of ["the approval", "the passkey"])
  scenario(`whoever only has to verify asks nobody else, with ${first} in the first share`, async (f) => {
    f.unshare();
    const [ask, verify] = first === "the approval" ? ["a", "b"] : ["b", "a"];
    f.grant("garden", "kim", { id: ask, ops: ["secrets.list"], asks: "owner" });
    f.grant("garden", "kim", { id: verify, ops: ["secrets.list"], needsPasskey: true });
    f.changed();
    const { askId } = await f.own("kim", "secrets.list", { cardId: "app" });
    expect((await f.view("kim", askId!))!.rows.map(({ kind }) => kind)).toEqual(["verification"]);
    expect(f.requests()).toHaveLength(1);
  });
