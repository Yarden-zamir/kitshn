// What a change of a group or an account leaves out stays (`member.set`): the ones whom its caller does not see, and
// whoever joined meanwhile.
import type { MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, getMember, membersOf, putMember, removeMemberEdge } from "../src/v3/db/store.ts";
import { type Fixture, asks, both, plainScenario as scenario } from "./two-approvals.ts";

const PEOPLE = ["ada", "sam", "ben", "cat"];
/**
 * Everybody is in Family. kim and the agent `bot` may change Members, but do not read the whole map. Family shares the
 * garden, so both see that they are in it, and nobody else.
 */
function people(f: Fixture, changes = ["kim", "bot"]) {
  for (const id of [...PEOPLE, "new"])
    putMember(f.sql, {
      kind: "leaf",
      id,
      verifier: "person",
      externalId: `${id}@example.com`,
      body: { name: id.toUpperCase() },
    });
  putMember(f.sql, { kind: "set", id: "family", body: { name: "Family" } } as never);
  putMember(f.sql, { kind: "identity", id: "ada-all", body: { name: "Ada" } } as never);
  for (const id of ["kim", "bot", ...PEOPLE]) addMemberEdge(f.sql, "family", id);
  for (const id of ["ada", "sam"]) addMemberEdge(f.sql, "ada-all", id);
  f.grant("garden", "family");
  for (const id of changes) f.grant("kitshn", id, { ops: ["member.set", "change.undo"] });
  f.changed();
}
const ALL = ["kim", "bot", ...PEOPLE].toSorted();
const inside = (f: Fixture, id = "family") => membersOf(f.sql, id).toSorted();
const nameOf = (f: Fixture, id = "family") => (getMember(f.sql, id)!.body as { name: string }).name;
const without = (...ids: string[]) => ALL.filter((id) => !ids.includes(id));
const family = (more: object) => ({ memberId: "family", kind: "set", ...more });

for (const on of [true, false])
  describe(on ? "with combined approvals" : "without combined approvals", () => {
    const each = (name: string, test: (f: Fixture) => Promise<void>) =>
      scenario(name, async (f) => {
        people(f);
        f.flags.enabled = on;
        await test(f);
      });

    for (const who of ["owner", "kim", "bot"]) {
      each(`${who} renames, adds and removes, and everybody else stays`, async (f) => {
        const renamed = await f.op(who, "member.set", family({ name: "Clan" }));
        expect(renamed).toMatchObject({ ok: true });
        expect(renamed.data).not.toHaveProperty("stayed");
        expect([nameOf(f), inside(f)]).toEqual(["Clan", ALL]);
        expect(await f.op(who, "member.set", family({ add: ["new"] }))).toMatchObject({ ok: true });
        expect(inside(f)).toEqual([...ALL, "new"].toSorted());
        expect(await f.op(who, "member.set", family({ remove: ["new", "cat"] }))).toMatchObject({ ok: true });
        expect([nameOf(f), inside(f)]).toEqual(["Clan", without("cat")]);
      });

      each(`${who} renames an account, and its logins stay`, async (f) => {
        const input = { memberId: "ada-all", kind: "identity", name: "Ada L" };
        expect(await f.op(who, "member.set", input)).toMatchObject({ ok: true });
        expect([nameOf(f, "ada-all"), inside(f, "ada-all")]).toEqual(["Ada L", ["ada", "sam"]]);
      });

      each(`the rename of ${who} and its Undo change nobody`, async (f) => {
        const { data } = await f.op(who, "member.set", family({ name: "Clan" }));
        expect(await f.op("owner", "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
        expect([nameOf(f), inside(f)]).toEqual(["Family", ALL]);
      });
    }

    for (const who of ["kim", "bot"])
      each(
        `the whole list of ${who} takes out nobody whom they do not see, and the answer says so`,
        async (f) => {
          // As an older page sends a rename: with the one Member that it shows.
          const old = await f.op(who, "member.set", family({ name: "Clan", memberIds: [who] }));
          expect(old).toMatchObject({
            ok: true,
            data: { stayed: expect.stringContaining("you do not see") },
          });
          expect(old.data.stayed).not.toMatch(/ada|sam|ben|cat/i);
          expect([nameOf(f), inside(f)]).toEqual(["Clan", ALL]);
          // They see themselves, so leaving that out does take them out, and somebody new still joins.
          const left = await f.op(who, "member.set", family({ name: "Clan", memberIds: ["new"] }));
          expect(left).toMatchObject({ ok: true, data: { stayed: expect.any(String) } });
          expect(inside(f)).toEqual([...without(who), "new"].toSorted());
          const logins = { memberId: "ada-all", kind: "identity", name: "Ada L", leafIds: [] };
          expect(await f.op(who, "member.set", logins)).toMatchObject({
            ok: true,
            data: { stayed: expect.any(String) },
          });
          expect(inside(f, "ada-all")).toEqual(["ada", "sam"]);
        },
      );

    each("whoever sees everybody replaces the whole list", async (f) => {
      const done = await f.op("owner", "member.set", family({ name: "Family", memberIds: ["kim", "new"] }));
      expect(done).toMatchObject({ ok: true });
      expect(done.data).not.toHaveProperty("stayed");
      expect(inside(f)).toEqual(["kim", "new"]);
    });

    each(
      "a list keeps the owners whom its caller does not see, and nobody removes the last one",
      async (f) => {
        putMember(f.sql, { kind: "set", id: "owners", body: { name: "Owners" } } as never);
        addMemberEdge(f.sql, "owners", "owner");
        f.sql.exec("DELETE FROM wires WHERE id='admin'");
        f.grant("kitshn", "owners");
        f.changed();
        const owners = { memberId: "owners", kind: "set" };
        const list = await f.op("kim", "member.set", { ...owners, name: "Bosses", memberIds: [] });
        expect(list).toMatchObject({ ok: true, data: { stayed: expect.any(String) } });
        expect([nameOf(f, "owners"), inside(f, "owners")]).toEqual(["Bosses", ["owner"]]);
        expect(await f.op("kim", "member.set", { ...owners, remove: ["owner"] })).toMatchObject({
          ok: false,
        });
        expect(inside(f, "owners")).toEqual(["owner"]);
      },
    );

    each("a call that can mean two things is refused, and a new group needs a name", async (f) => {
      for (const input of [
        family({ memberIds: ["ada"], add: ["new"] }),
        family({ add: ["ada"], remove: ["ada"] }),
        family({ memberId: null, add: ["ada"] }),
        family({ memberId: null, name: "Crew", remove: ["ada"] }),
      ])
        expect(await f.op("owner", "member.set", input), JSON.stringify(input)).toMatchObject({
          ok: false,
          error: { code: "invalid" },
        });
      expect(inside(f)).toEqual(ALL);
      const made = await f.op("owner", "member.set", family({ memberId: null, name: "Crew", add: ["ada"] }));
      expect(inside(f, made.data.memberId)).toEqual(["ada"]);
    });
  });

/** The agent `bot` asks for everything, and owner and jo both say yes. */
const asked = async (f: Fixture, input: object) => {
  const waits = await f.op("bot", "member.set", input);
  expect(waits, JSON.stringify(waits)).toMatchObject(asks);
  const { decision } = (await f.view("owner", waits.askId!))!;
  return { askId: waits.askId!, says: [decision!.headline, ...decision!.lines.map(({ text }) => text)] };
};
const askers = (f: Fixture) => {
  people(f, []);
  f.grant("kitshn", "jo");
  f.shareAll([
    {
      id: "share",
      targetKind: "room",
      targetId: "kitshn",
      who: "bot",
      requirements: ["owner", "jo"].map((id) => ({
        kind: "approval" as const,
        memberId: id as MemberId,
        self: true,
      })),
    },
  ]);
  f.changed();
};

scenario(
  "a request names each one who is added and removed, although its caller sees none of them",
  async (f) => {
    askers(f);
    const all = [...PEOPLE, "bot"];
    const { askId, says } = await asked(f, family({ add: ["new"], remove: all }));
    expect(says[0]).toBe("Change who is in Family");
    const text = says.join("\n");
    for (const name of ["NEW", ...PEOPLE.map((id) => id.toUpperCase()), "bot"]) expect(text).toContain(name);
    expect(says.filter((each) => each?.startsWith("Leaves: "))).toHaveLength(all.length);
    await both(f, askId);
    expect(await f.op("bot", "member.set", family({ add: ["new"], remove: all }))).toMatchObject({
      ok: true,
    });
    expect(inside(f)).toEqual(["kim", "new"]);
  },
);

scenario("the request of a whole list says what it really changes, and the run does the same", async (f) => {
  askers(f);
  const input = family({ name: "Clan", memberIds: ["bot", "new"] });
  const { askId, says } = await asked(f, input);
  expect(says[0]).toBe("Add NEW to Family");
  expect(says.join("\n")).not.toMatch(/ out of |loses?:|Leaves: /);
  expect(says).toContain("New name: Clan");
  await both(f, askId);
  expect(await f.op("bot", "member.set", input)).toMatchObject({
    ok: true,
    data: { stayed: expect.any(String) },
  });
  expect([nameOf(f), inside(f)]).toEqual(["Clan", [...ALL, "new"].toSorted()]);
});

scenario("an approved list takes nobody out whom its caller only sees later", async (f) => {
  askers(f);
  // Otherwise its own new share would end the request already.
  removeMemberEdge(f.sql, "family", "bot");
  f.changed();
  const input = family({ name: "Clan", memberIds: ["new"] });
  const { askId } = await asked(f, input);
  await both(f, askId);
  // The agent now reads the whole map, so the same list would take everybody else out.
  f.grant("kitshn", "bot", { id: "reads", level: "view" });
  f.changed();
  const again = await f.op("bot", "member.set", input);
  expect(again, JSON.stringify(again)).toMatchObject(asks);
  expect(again.askId).not.toBe(askId);
  expect(inside(f)).toEqual(without("bot"));
  expect((await f.view("owner", again.askId!))!.decision!.headline).toBe("Change who is in Family");
});
