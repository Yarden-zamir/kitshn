// A share with conditions of its own, by `wire.set`: sent again, passed on by somebody who shares freely, and with a passkey.
import {
  CHANGED_SINCE_READ,
  KITSHN_ROOM_ID,
  normalizeWireRequirements,
  parseWireRequirements,
  type WireRequirement,
} from "@kitshn/core";
import { expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { approval, both, type Fixture, kimVerifies, scenario, TWO } from "./two-approvals.ts";

const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const ID = "3f0c0a4e-9a53-4c4c-8f67-2f6f2c1f0a11";
const input = (more: object = {}) => ({
  wireId: null,
  who: "kim",
  targetKind: "card",
  targetId: "app",
  level: "use",
  ops: null,
  endsAt: null,
  requirements: parseWireRequirements(TWO),
  ...more,
});
/** Kim may do everything in the garden under these conditions. */
const kimAsksTwo = (f: Fixture, requirements: readonly WireRequirement[] = TWO) =>
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements }]);
const bothSay = async (f: Fixture, askId: string | undefined) => {
  await both(f, askId);
  await f.settle();
};
const onApp = (f: Fixture) =>
  identitySnapshot(f.sql)
    .wires.filter(({ targetId }) => targetId === "app")
    .map((wire) => ({ who: wire.who, conditions: normalizeWireRequirements(wire) }));

scenario("the same call again reads what the last approval made", async (f) => {
  kimAsksTwo(f);
  const send = () => f.own("kim", "wire.set", input());
  await bothSay(f, (await send()).askId);
  const again = await send();
  expect(again, JSON.stringify(again)).toMatchObject({ ok: true, data: { wireId: expect.any(String) } });
  expect(await send()).toEqual(again);
  expect(onApp(f)).toHaveLength(1);
  // The share asks other people now, so that is no answer any more.
  const requirements = [approval("jo")];
  const change = input({ wireId: again.data.wireId, requirements });
  expect(await f.own("owner", "wire.set", change)).toMatchObject({ ok: true });
  expect((await send()).data).not.toEqual(again.data);
});

scenario("whoever shares freely passes on what they hold with two approvers, and no easier", async (f) => {
  f.shareAll([
    { id: "shares", targetId: "garden", who: "kim", ops: ["wire.*"], requirements: [] },
    { id: "uses", targetId: "garden", who: "kim", level: "use", requirements: TWO },
  ]);
  for (const requirements of [[], [approval("jo")], [VERIFY]])
    expect(await f.own("kim", "wire.set", input({ requirements }))).toMatchObject({
      error: { code: "refused" },
    });
  expect(await f.own("kim", "wire.set", input({ level: "control" }))).toMatchObject({ ok: false });
  expect(onApp(f)).toEqual([]);
  expect(await f.own("kim", "wire.set", input())).toMatchObject({ ok: true });
  expect(onApp(f)).toEqual([{ who: "kim", conditions: parseWireRequirements(TWO) }]);
});

scenario(
  "whoever controls a place with a passkey is asked for it, and not told that no share is there",
  async (f) => {
    kimAsksTwo(f, [VERIFY]);
    f.shareAll([
      { id: ID, targetKind: "card", targetId: "app", who: "kim", level: "view", requirements: TWO },
    ]);
    const change = input({ wireId: ID, requirements: parseWireRequirements([...TWO, VERIFY]) });
    expect(await f.own("kim", "wire.set", change)).toMatchObject({ ok: false, askId: expect.any(String) });
  },
);

/** What the page sends: the call, and the review that its person read. */
const asRead = async (f: Fixture, by: string, more: object = {}) => {
  const { viewer, revision } = await f.identity<Record<string, string>>(by, "sharing/snapshot", {});
  const { wireId: _, ...share } = input(more);
  const wires = [{ id: crypto.randomUUID(), ...share }];
  const read = await f.identity<{ proposal: object; reviewKey: string }>(by, "sharing/review", {
    viewer,
    revision,
    requestId: crypto.randomUUID(),
    wires,
  });
  const review = { proposal: read.proposal, reviewKey: read.reviewKey };
  const reviewedWire = { viewerId: by, expectedWire: null, review };
  const sent = { input: { ...share, wireId: null }, reviewedWire };
  /** `command`: another one is another press. */
  return (command = "first") => f.own(by, "wire.set", sent, { command });
};
const reads = { ok: true, data: { wireId: expect.any(String) } };

scenario(
  "the page reads the share that the last approval made, with the review from before it",
  async (f) => {
    kimAsksTwo(f);
    const send = await asRead(f, "kim");
    const { askId } = await send();
    expect(await send()).toMatchObject({ ok: false, askId });
    await f.approve("owner", askId);
    expect(await send()).toMatchObject({ ok: false, askId });
    await f.approve("jo", askId);
    await f.settle();
    expect(onApp(f)).toHaveLength(1);
    const again = await send();
    expect(again, JSON.stringify(again)).toMatchObject(reads);
    // Another press of the same reads it too, because the approvals were for exactly this.
    for (const command of ["first", "second"]) expect(await send(command)).toEqual(again);
    expect(onApp(f)).toHaveLength(1);
  },
);

scenario(
  "the page reads the share that it made after a passkey, with the review from before it",
  async (f) => {
    kimAsksTwo(f, [VERIFY]);
    const send = await asRead(f, "kim", { requirements: [VERIFY] });
    const { askId } = await send();
    expect(askId).toEqual(expect.any(String));
    await kimVerifies(f, askId!);
    const again = await send();
    expect(again, JSON.stringify(again)).toMatchObject(reads);
    expect(await send()).toEqual(again);
    // Another press makes a share, and this one is there already. The page then reads anew what it would do.
    expect(await send("second")).toMatchObject({ ok: false, error: { message: CHANGED_SINCE_READ } });
    expect(onApp(f)).toHaveLength(1);
  },
);

scenario("a group that grows while the share waits ends the request, and nothing is made", async (f) => {
  kimAsksTwo(f);
  f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
  putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
  addMemberEdge(f.sql, "team", "kim");
  const send = await asRead(f, "kim", { who: "team" });
  const { askId } = await send();
  await f.approve("owner", askId);
  addMemberEdge(f.sql, "team", "bot");
  expect((await f.view("kim", askId!))!.state).toBe("stale");
  for (const command of ["first", "second"])
    expect(await send(command)).toMatchObject({ ok: false, error: { message: CHANGED_SINCE_READ } });
  expect(onApp(f)).toEqual([]);
});
