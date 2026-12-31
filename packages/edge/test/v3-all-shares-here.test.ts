// "Show all shares here" (`access/shares-after-a-passkey`): whoever controls a Room or card through a share that waits for
// their passkey reads who has access there after it, and never more than the same share without a passkey shows.
import { parseWireRequirements, type MemberId, type WireRequirement } from "@kitshn/core";
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import { reviewOf } from "./reviewed.ts";
import { approval, type Fixture, kimVerifies, scenario } from "./two-approvals.ts";

const passkey = (maxAgeMs: number | null = null) =>
  ({ kind: "verification", methods: ["access-passkey", "trusted-device"], maxAgeMs }) as WireRequirement;
const GARDEN = { roomId: "garden" };
const APP = { cardId: "app" };
type Target = typeof GARDEN | typeof APP;

/** jo has the Garden on these conditions, and mia, whom jo's map does not show, may look at it. */
function start(f: Fixture, requirements: readonly WireRequirement[], more: object = {}) {
  const mia = { kind: "leaf", id: "mia", verifier: "person", externalId: "mia@example.com" } as const;
  putMember(f.sql, { ...mia, body: { name: "Mia" } } as never);
  f.unshare();
  f.shareAll([{ id: "jo", targetId: "garden", who: "jo", level: "control", requirements, ...more } as never]);
  f.grant("garden", "mia", { level: "view" });
  f.changed();
}
/** One login of a browser. */
async function login(f: Fixture, who = "jo") {
  const browser = await f.browser(who);
  const post = async (path: string, body: object, headers: Record<string, string> = {}) =>
    (await browser(path, { method: "POST", body: JSON.stringify(body), headers })).json<any>();
  const look = async (target: Target, proved = true) =>
    (
      await post(
        "/op/state.access",
        { _passive: true, ...target, ...(proved ? { proved } : {}) },
        { "Kitshn-Identity": "1", "content-type": "application/json" },
      )
    ).data;
  const prove = async (target: Target) =>
    post("/op/passkey/identity/shares", target, {
      "content-type": "application/json",
      "cf-access-jwt-assertion": await accessToken("step", { email: `${who}@example.com` }),
    });
  const share = (path: string, body: object) =>
    post("/api/identity/sharing/" + path, reviewOf(f.sql, body) as object, {
      "content-type": "application/json",
    });
  return { look, prove, share, post };
}
const who = (read: { wires: { who: string }[]; inheritedWires: { who: string }[] }) =>
  [...read.wires, ...read.inheritedWires].map((wire) => wire.who).toSorted();

describe("all shares here", () => {
  scenario("are what the same share without a passkey shows, with the names", async (f) => {
    start(f, []);
    const plain = await login(f);
    const same = { garden: await plain.look(GARDEN), app: await plain.look(APP) };
    expect(who(same.garden)).toEqual(["jo", "mia"]);
    expect(same.garden.passkeyShows).toBeUndefined();
    f.shareAll([
      { id: "jo", targetId: "garden", who: "jo", level: "control", requirements: [passkey()] } as never,
    ]);
    f.changed();
    const jo = await login(f);
    expect(await jo.look(GARDEN)).toMatchObject({ passkeyShows: true, wires: [{ who: "jo" }] });
    expect(await jo.prove(GARDEN)).toEqual({ accepted: true });
    const after = await jo.look(GARDEN);
    expect(who(after)).toEqual(who(same.garden));
    expect(after.grants.map((grant: { leafId: string }) => grant.leafId).toSorted()).toEqual(
      same.garden.grants.map((grant: { leafId: string }) => grant.leafId).toSorted(),
    );
    expect(after.people).toEqual([
      { id: "mia", kind: "leaf", name: "Mia", verifier: "person", externalId: null },
    ]);
    expect(after.passkeyShows).toBeUndefined();
    // Only there, only for a look that asks for it, and only for this login.
    expect(who(await jo.look(APP))).toEqual(["jo"]);
    expect(await jo.look(GARDEN, false)).toMatchObject({ passkeyShows: true, wires: [{ who: "jo" }] });
    expect(who(await (await login(f)).look(GARDEN))).toEqual(["jo"]);
    expect(await jo.prove(APP)).toEqual({ accepted: true });
    expect(who(await jo.look(APP))).toEqual(who(same.app));
  });

  scenario("go with the proof, the share and a Pause", async (f) => {
    start(f, [passkey()]);
    const jo = await login(f);
    const shown = async () => who(await jo.look(GARDEN)).includes("mia");
    await jo.prove(GARDEN);
    expect(await shown()).toBe(true);
    f.advance(600_001);
    expect(await shown()).toBe(false);
    await jo.prove(GARDEN);
    expect(await shown()).toBe(true);
    expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(await shown()).toBe(false);
    expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
    await jo.prove(GARDEN);
    expect(await shown()).toBe(true);
    f.shareAll([{ id: "jo", targetId: "garden", who: "jo", level: "view", requirements: [] } as never]);
    f.changed();
    expect(await jo.look(GARDEN)).not.toHaveProperty("passkeyShows");
    expect(await shown()).toBe(false);
  });

  const NONE: Record<string, readonly [readonly WireRequirement[], object]> = {
    "no control": [[passkey()], { level: "view" }],
    "one right alone": [[passkey()], { ops: ["wire.set"] }],
    "a passkey and somebody who approves": [[passkey(), approval("owner")], {}],
    "a time that no login of the passkey app keeps": [[passkey(60_000)], {}],
  };
  for (const [name, [requirements, more]] of Object.entries(NONE))
    scenario(`do not show with ${name}, and no button offers them`, async (f) => {
      start(f, requirements, more);
      const jo = await login(f);
      expect(await jo.look(GARDEN)).not.toHaveProperty("passkeyShows");
      expect(await jo.prove(GARDEN)).toMatchObject({ error: { code: "refused" } });
      expect(who(await jo.look(GARDEN))).not.toContain("mia");
    });

  scenario("name people whom a share here takes, and nowhere else", async (f) => {
    start(f, [passkey()]);
    const jo = await login(f);
    const wire = (targetId: string, targetKind: string) => ({
      id: crypto.randomUUID(),
      targetKind,
      targetId,
      who: "mia" as MemberId,
      level: "use",
      ops: null,
      endsAt: null,
      requirements: [],
    });
    const review = async (each: object) =>
      jo.share("review", {
        viewer: "jo",
        requestId: crypto.randomUUID(),
        revision: (await jo.share("snapshot", {})).revision,
        wires: [each],
      });
    expect(await review(wire("garden", "room"))).toMatchObject({ error: { code: "refused" } });
    await jo.prove(GARDEN);
    const seen = await review(wire("garden", "room"));
    expect(JSON.stringify(seen)).toContain("Mia");
    expect(seen.error).toBeUndefined();
    expect(await review(wire("app", "card"))).toMatchObject({ error: { code: "refused" } });
  });

  /** nia has a share of another card in the Garden, and nothing else. */
  function withNia(f: Fixture) {
    start(f, [passkey()]);
    const nia = { kind: "leaf", id: "nia", verifier: "person", externalId: "nia@example.com" } as const;
    putMember(f.sql, { ...nia, body: { name: "Nia" } } as never);
    f.grant("site", "nia", { id: "nias", targetKind: "card", level: "view" });
    f.changed();
  }
  scenario("of one card say nothing of another card in the same Room", async (f) => {
    withNia(f);
    const jo = await login(f);
    const review = async (each: object) =>
      jo.share("review", {
        viewer: "jo",
        requestId: crypto.randomUUID(),
        revision: (await jo.share("snapshot", {})).revision,
        wires: [each],
      });
    const share = {
      targetKind: "card",
      targetId: "app",
      level: "use",
      ops: null,
      endsAt: null,
      requirements: [],
    };
    const give = async (to: string) => (await review({ ...share, id: crypto.randomUUID(), who: to })).error;
    expect(await jo.prove(APP)).toEqual({ accepted: true });
    expect(await give("mia")).toBeUndefined();
    // She answers like somebody who is not there.
    const gone = await give("nobody");
    expect(gone).toMatchObject({ code: "refused" });
    expect(await give("nia")).toEqual(gone);
    // And so does her share, also where the change names this card.
    const taken = async (wireId: string) => {
      const call = { op: "wire.set", input: { ...share, wireId, who: "mia" } };
      return jo.share("review", { viewer: "jo", call });
    };
    const hidden = await taken("nias");
    expect(hidden.error).toMatchObject({ reason: "share-gone" });
    expect(JSON.stringify(hidden)).not.toContain("Nia");
    expect(hidden).toEqual(await taken("no-share"));
    expect(JSON.stringify(await jo.look(APP))).not.toMatch(/nia/i);
  });
  scenario("of a Room name also whoever has a share of a card in it", async (f) => {
    withNia(f);
    const jo = await login(f);
    await jo.prove(GARDEN);
    const { descendants, people } = await jo.look(GARDEN);
    expect(JSON.stringify(descendants)).toContain('"nia"');
    expect(people.map(({ name }: { name: string }) => name).toSorted()).toEqual(["Mia", "Nia"]);
  });
  scenario("hold a share with several approvers, as plain control reads it", async (f) => {
    const both = { id: "both", targetId: "garden", who: "mia", level: "use" };
    const give = (requirements: readonly WireRequirement[]) => {
      f.shareAll([
        { id: "jo", targetId: "garden", who: "jo", level: "control", requirements } as never,
        { ...both, requirements: [approval("owner"), approval("kim")] } as never,
      ]);
      f.changed();
    };
    start(f, []);
    give([]);
    const plain = await (await login(f)).look(GARDEN);
    give([passkey()]);
    const jo = await login(f);
    expect(await jo.prove(GARDEN)).toEqual({ accepted: true });
    const { wires, people } = await jo.look(GARDEN);
    const its = (read: typeof plain) => read.wires.find(({ id }: { id: string }) => id === "both");
    expect(its({ wires }).requirements).toHaveLength(2);
    expect(its({ wires })).toEqual(its(plain));
    // Plain control names its first approver too, and nobody else of them.
    expect(people.map(({ id }: { id: string }) => id).toSorted()).toEqual(["kim", "mia"]);
  });
  scenario("of a Room name also the approver of a share of a card in it", async (f) => {
    withNia(f);
    for (const id of ["zoe", "ida"])
      putMember(f.sql, {
        kind: "leaf",
        id,
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      } as never);
    const both = { level: "view", requirements: [approval("zoe"), approval("ida")] };
    f.shareAll([{ id: "nias", targetKind: "card", targetId: "site", who: "nia", ...both } as never]);
    f.changed();
    const jo = await login(f);
    await jo.prove(GARDEN);
    const { people, descendants } = await jo.look(GARDEN);
    // As with plain control, a second approver whom they do not see is only counted.
    expect(JSON.stringify(descendants)).not.toContain("zoe");
    expect(people.map(({ id }: { id: string }) => id).toSorted()).toEqual(["ida", "mia", "nia"]);
    // The passkey for another card shows none of them.
    await jo.prove(APP);
    expect(JSON.stringify(await jo.look(APP))).not.toMatch(/nia|zoe|ida"/i);
  });
  scenario("say for how long the passkey counts", async (f) => {
    start(f, [passkey()]);
    const jo = await login(f);
    await jo.prove(GARDEN);
    const first = (await jo.look(GARDEN)).peopleForMs;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(600_000);
    f.advance(100_000);
    expect((await jo.look(GARDEN)).peopleForMs).toBeLessThanOrEqual(first - 100_000);
    expect(await jo.look(GARDEN, false)).not.toHaveProperty("peopleForMs");
  });

  describe("in a call that makes a share", () => {
    const share = {
      who: "mia",
      targetKind: "room",
      targetId: "garden",
      level: "use",
      ops: null,
      endsAt: null,
      requirements: parseWireRequirements([approval("owner"), approval("kim")]),
    };
    /** kim controls the Garden with a passkey, and sees mia only after it. */
    async function kim(f: Fixture) {
      start(f, []);
      f.shareAll([
        { id: "jo", targetId: "garden", who: "kim", level: "control", requirements: [passkey()] } as never,
      ]);
      f.grant("garden", "owner", { id: "owners", level: "view" });
      f.changed();
      const by = await login(f, "kim");
      const send = (more: object = { expectedWire: null }) =>
        by.post(
          "/op/wire.set",
          {
            input: { ...share, wireId: null },
            reviewedWire: { viewerId: "kim", ...more },
          },
          { "Kitshn-Identity": "1", "content-type": "application/json" },
        );
      return { ...by, send };
    }
    scenario("count for whom it names, with the review that the person read", async (f) => {
      const by = await kim(f);
      expect(await by.send()).toMatchObject({ ok: false, error: { code: "refused" } });
      await by.prove(GARDEN);
      const read = await by.share("review", {
        viewer: "kim",
        requestId: crypto.randomUUID(),
        revision: (await by.share("snapshot", {})).revision,
        wires: [{ ...share, id: crypto.randomUUID() }],
      });
      expect(read.error).toBeUndefined();
      const review = { reviewKey: read.reviewKey };
      // As the map sends it, and then as a share for a while and the command line do: only with the review.
      const asked = { askId: expect.any(String) };
      expect(await by.send({ expectedWire: null, review })).toMatchObject(asked);
      expect(await by.send({ review })).toMatchObject(asked);
      // Without either, nobody knows what the person read.
      expect(await by.send({})).toMatchObject({ ok: false, error: { code: "invalid" } });
    });
    scenario(
      "count when it was asked, also when the answer comes later than the passkey counts",
      async (f) => {
        const by = await kim(f);
        await by.prove(GARDEN);
        const { askId } = await by.send();
        f.advance(600_001);
        expect(who(await by.look(GARDEN))).not.toContain("mia");
        await kimVerifies(f, askId);
        await f.settle();
        // The page sends it once more after the yes.
        expect(await by.send()).toMatchObject({ ok: true });
        const made = f.sql
          .exec("SELECT level FROM wires WHERE who='mia' AND target_id='garden' ORDER BY level")
          .toArray();
        expect(made).toEqual([{ level: "use" }, { level: "view" }]);
      },
    );
  });
});
