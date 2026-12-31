// Whoever gives more than they hold asks one owner. Each test runs twice: as a kitshn that asks one person in the ordinary
// way, and with combined approvals on.
import { describe, expect } from "vitest";
import {
  addMemberEdge,
  getCard,
  getMember,
  getRoom,
  getWire,
  membersOf,
  putCard,
  putMember,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, approval, type Fixture, HOUR, plainScenario, approvesAsPage } from "./two-approvals.ts";

const NO = "You can't give more access than you have. An owner can make this change.";
const full = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
} as const;
const gives = (f: Fixture, who: string, more: Partial<Wire>) =>
  putWire(f.sql, { ...full, id: `${who}-${JSON.stringify(more).length}`, who, ...more } as Wire);
const once = { duration: "once", targetScope: "card", opScope: "op" };
const answers = (f: Fixture, who: string, askId: string | undefined, answer = "approve") =>
  f.op(who, "ask.answer", { askId, answer, ...once });
const moves = (cardId: string, toRoomId: string) => ["card.move", { cardId, toRoomId }] as const;

for (const on of [false, true])
  describe(`with combined approvals ${on ? "on" : "off"}`, () => {
    const test = (name: string, body: (f: Fixture) => Promise<void>) =>
      plainScenario(name, async (f) => {
        f.unshare();
        f.flags.enabled = on;
        putCard(f.sql, card("plain", { roomId: "shed" }));
        await body(f);
      });
    /** What an owner reads before they decide. */
    const read = async (f: Fixture, askId: string | undefined): Promise<readonly string[]> => {
      if (on) return (await f.view("owner", askId!))!.decision!.lines.map(({ text }) => text);
      return (await (await f.page("owner", askId!)).json<{ effects: string[] }>()).effects;
    };
    const sees = async (f: Fixture, who: string, askId: string | undefined) =>
      on ? (await f.view(who, askId!)) !== undefined : (await f.page(who, askId!)).status === 200;
    /** Sends it, checks that only an owner is asked and that nothing happened yet, and lets the owner say yes. */
    const asked = async (
      f: Fixture,
      who: string,
      [op, input]: readonly [string, object],
      lines: readonly string[],
      done: () => unknown,
    ): Promise<Answer> => {
      const first = await f.op(who, op, input);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(done(), "before the yes").toBe(false);
      expect(await read(f, first.askId)).toEqual(expect.arrayContaining([...lines]));
      for (const other of ["jo", "kim"].filter((id) => id !== who)) {
        expect(await sees(f, other, first.askId), other).toBe(false);
        expect(await answers(f, other, first.askId)).toMatchObject({ ok: false });
      }
      // The same call again is the same request.
      expect(await f.op(who, op, input)).toMatchObject({ askId: first.askId });
      expect(await answers(f, "owner", first.askId)).toMatchObject({ ok: true });
      const ran = await f.op(who, op, input);
      expect(ran, JSON.stringify(ran)).toMatchObject({ ok: true });
      expect(done(), "after the yes").toBe(true);
      return ran;
    };
    const roomOf = (f: Fixture, id: string) => getCard(f.sql, id)?.roomId;

    test("a card that an agent moves to a Room of somebody", async (f) => {
      gives(f, "bot", { ops: ["*"] });
      // Nobody but owners reaches the other Room, and what is new was nobody's.
      expect(await f.op("bot", ...moves("app", "shed"))).toMatchObject({ ok: true });
      const made = { name: "Notes", roomId: "garden", placeId: null, capabilities: {} };
      expect(await f.op("bot", "card.create", made)).toMatchObject({ ok: true });
      await asked(
        f,
        "bot",
        moves("plain", "garden"),
        ["An owner decides, because this gives access that bot does not have.", "jo gets control on plain"],
        () => roomOf(f, "plain") === "garden",
      );
      // It was good for this one move.
      expect(await f.op("bot", ...moves("plain", "shed"))).toMatchObject({ ok: true });
      expect(await f.op("bot", ...moves("plain", "garden"))).toMatchObject({ askId: expect.any(String) });
    });

    test("a no, and a request that asks for longer", async (f) => {
      gives(f, "bot", { ops: ["*"] });
      const { askId } = await f.op("bot", ...moves("plain", "garden"));
      if (!on)
        expect(
          await f.op("owner", "ask.answer", { askId, answer: "approve", ...once, duration: "24h" }),
        ).toMatchObject({ error: { message: "This request needs a one-time approval." } });
      expect(await answers(f, "owner", askId, "deny")).toMatchObject({ ok: true });
      expect(await f.op("bot", ...moves("plain", "garden"))).toMatchObject({ ok: false });
      expect(roomOf(f, "plain")).toBe("shed");
    });

    test("a Room that goes into another one", async (f) => {
      gives(f, "bot", { ops: ["*"] });
      await asked(
        f,
        "bot",
        ["room.move", { roomId: "shed", toParentRoomId: "garden" }],
        ["jo gets control on Shed"],
        () => getRoom(f.sql, "shed")!.parentRoomId === "garden",
      );
    });

    test("a share that ends gives nothing for good", async (f) => {
      const endsAt = Date.now() + HOUR;
      gives(f, "kim", { targetId: "shed", endsAt });
      f.grant("garden", "kim");
      await asked(
        f,
        "kim",
        moves("plain", "garden"),
        ["An owner decides, because this gives access that kim does not have.", "kim gets control on plain"],
        () => roomOf(f, "plain") === "garden",
      );
    });

    test("a helper adds and renames people, and asks for what they do not hold", async (f) => {
      gives(f, "kim", { ops: ["member.*"] });
      putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
      putMember(f.sql, { id: "owners", kind: "set", body: { name: "Owners" } });
      addMemberEdge(f.sql, "owners", "owner");
      gives(f, "owners", {});
      const person = { kind: "leaf", verifier: "person" };
      for (const input of [
        { memberId: null, name: "Lee", ...person, externalId: "lee@example.com" },
        { memberId: "jo", name: "Joanna", ...person },
        { memberId: "crew", name: "Crew", kind: "set", add: ["kim", "jo"] },
        { memberId: null, name: "Kim", kind: "identity", add: ["kim", "bot"] },
      ])
        expect(await f.op("kim", "member.set", input), JSON.stringify(input)).toMatchObject({ ok: true });
      await asked(
        f,
        "kim",
        ["member.set", { memberId: "owners", name: "Owners", kind: "set", add: ["owner", "kim"] }],
        ["An owner decides, because this gives access that kim does not have."],
        () => membersOf(f.sql, "owners").includes("kim"),
      );
    });

    test("another address for somebody is a login for somebody else", async (f) => {
      gives(f, "kim", { ops: ["member.*"] });
      const input = {
        memberId: "jo",
        name: "Jo",
        kind: "leaf",
        verifier: "person",
        externalId: "x@example.com",
      };
      await asked(f, "kim", ["member.set", input], ["jo gets control on Garden"], () => {
        const jo = getMember(f.sql, "jo");
        return jo?.kind === "leaf" && jo.externalId === "x@example.com";
      });
    });

    test("an Undo asks as a whole, and names the part", async (f) => {
      putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
      addMemberEdge(f.sql, "crew", "jo");
      putWire(f.sql, { ...full, id: "crew-shed", targetId: "shed", who: "crew", level: "view" });
      const gone = await f.op("owner", "member.delete", { memberId: "crew" });
      expect(gone).toMatchObject({ ok: true });
      gives(f, "kim", { ops: ["change.undo"] });
      await asked(
        f,
        "kim",
        ["change.undo", { changeId: gone.data.changeId }],
        ["An owner decides, because this gives access that kim does not have.", "Crew gets view on Shed"],
        // Nothing of it comes back before.
        () => getMember(f.sql, "crew") !== null || getWire(f.sql, "crew-shed") !== null,
      );
      expect(getWire(f.sql, "crew-shed")).toMatchObject({ who: "crew", level: "view" });
    });

    // The share of a card goes with it, and the guest goes with their last share.
    for (const approver of [null, "jo"] as const)
      test(`a deleted card with a guest comes back after a yes, for ${approver ? "somebody who asks for each change" : "somebody with only the Room"}`, async (f) => {
        f.sql.exec("DELETE FROM wires WHERE who IN ('jo','kim')");
        gives(f, "jo", { targetId: "shed" });
        gives(f, "kim", { targetId: "shed", asks: approver as never });
        const guest = { kind: "leaf", verifier: "person", externalId: "lee@example.org" } as const;
        putMember(f.sql, { id: "lee", ...guest, body: { name: "Lee", guest: true } });
        putWire(f.sql, {
          ...full,
          id: "lees",
          targetKind: "card",
          targetId: "plain",
          who: "lee",
          level: "view",
        });
        f.changed();
        const remove = () => f.op("kim", "card.delete", { cardId: "plain" });
        let gone = await remove();
        if (approver) {
          expect(await answers(f, approver, gone.askId)).toMatchObject({ ok: true });
          gone = await remove();
        }
        expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
        expect(getMember(f.sql, "lee")).toBeNull();
        await asked(
          f,
          "kim",
          ["change.undo", { changeId: gone.data.changeId }],
          ["An owner decides, because a guest comes back with this.", "Lee gets view on plain"],
          () => getMember(f.sql, "lee") !== null || getCard(f.sql, "plain") !== null,
        );
        expect(getWire(f.sql, "lees")).toMatchObject({ who: "lee", level: "view" });
      });

    test("whoever controls everything for good asks nobody", async (f) => {
      gives(f, "kim", {});
      expect(await f.op("kim", ...moves("plain", "garden"))).toMatchObject({ ok: true });
      gives(f, "bot", { needsPasskey: false });
      expect(await f.op("bot", ...moves("app", "shed"))).toMatchObject({ ok: true });
    });

    test("a passkey is enough where the share asks for one", async (f) => {
      gives(f, "kim", { ops: ["card.*"] });
      gives(f, "kim", { needsPasskey: true });
      const move = (passkey: boolean) => f.as({ memberId: "kim", passkey }, ...moves("plain", "garden"));
      expect(await move(false)).toMatchObject({ ok: false, error: { code: "passkey" } });
      expect(await move(true)).toMatchObject({ ok: true });
    });

    test("what nobody can be asked for is refused", async (f) => {
      gives(f, "bot", { ops: ["*"] });
      const cause = { causationId: "d1", correlationId: "d1", depth: 1 };
      const siteButton = { cardId: "plain", grantedBy: "owner" };
      for (const caller of [{ cause }, { siteButton }, { preview: true, oidcPr: 1 }]) {
        const { ok, error } = await f.as({ memberId: "bot", ...caller }, ...moves("plain", "garden"));
        expect(ok).toBe(false);
        // The others have a reason of their own before.
        if ("cause" in caller) expect(error?.message).toBe(NO);
      }
      const noAsk = { intent: null, requestedDuration: "once", labels: null, noAsk: true };
      expect(await f.as({ memberId: "bot", ask: noAsk }, ...moves("plain", "garden"))).toMatchObject({
        error: { code: "approval" },
      });
      expect(roomOf(f, "plain")).toBe("shed");
      expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
    });

    test("an approver whose own access needs a passkey gives none of it without one", async (f) => {
      f.sql.exec("DELETE FROM wires WHERE who IN ('jo','bot','kim')");
      putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
      putWire(f.sql, { ...full, id: "crews", targetId: "garden", who: "crew" });
      putWire(f.sql, { ...full, id: "jo-set", who: "jo", ops: ["member.set"] });
      putWire(f.sql, { ...full, id: "jo-garden", who: "jo", targetId: "garden", needsPasskey: true });
      putWire(f.sql, { ...full, id: "bots", who: "bot", ops: ["member.set"], asks: "jo" });
      f.changed();
      const input = { memberId: "crew", name: "Crew", kind: "set", add: ["kim"] };
      const { askId } = await f.op("bot", "member.set", input);
      const page = on
        ? (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text)
        : (await (await f.page("jo", askId!)).json<{ effects: string[] }>()).effects;
      expect(page).toContain("Whoever has this access only with a passkey confirms the approval with one.");
      // The yes itself needs it, so nobody says one that cannot work.
      expect((await answers(f, "jo", askId)).ok).toBe(false);
      expect(await f.op("bot", "member.set", input)).toMatchObject({ ok: false, askId });
      expect(membersOf(f.sql, "crew")).toEqual([]);
      if (on) {
        await approvesAsPage(f, "jo", askId!);
        const added = await f.op("bot", "member.set", input);
        expect(added, JSON.stringify(added)).toMatchObject({ ok: true });
        return expect(membersOf(f.sql, "crew")).toEqual(["kim"]);
      }
      const jo = {
        verifier: "person",
        externalId: "jo@example.com",
        passkey: true,
        issuedAt: Math.floor(Date.now() / 1000),
      };
      const yes = { askId, answer: "approve", ...once };
      const said = await f.as(jo, "ask.answer", yes);
      expect(said, JSON.stringify(said)).toMatchObject({ ok: true });
      expect(await f.op("bot", "member.set", input)).toMatchObject({ ok: true });
      expect(membersOf(f.sql, "crew")).toEqual(["kim"]);
    });

    test("an approver who holds less is not asked, and one who holds it all is", async (f) => {
      gives(f, "bot", { ops: ["card.*"], asks: "kim" });
      gives(f, "kim", { ops: ["card.*"] });
      await asked(
        f,
        "bot",
        moves("plain", "garden"),
        ["jo gets control on plain"],
        () => roomOf(f, "plain") === "garden",
      );
      expect(await f.op("owner", ...moves("plain", "shed"))).toMatchObject({ ok: true });
      gives(f, "kim", {});
      const { askId } = await f.op("bot", ...moves("plain", "garden"));
      expect(await sees(f, "kim", askId)).toBe(true);
      expect(await answers(f, "kim", askId)).toMatchObject({ ok: true });
      expect(await f.op("bot", ...moves("plain", "garden"))).toMatchObject({ ok: true });
    });

    test("another login of the approver changes nothing", async (f) => {
      putMember(f.sql, {
        kind: "leaf",
        id: "phone",
        verifier: "token",
        externalId: "phone",
        body: { name: "Phone" },
      });
      putMember(f.sql, { kind: "identity", id: "me", body: { name: "Kim" } });
      for (const id of ["kim", "phone"]) addMemberEdge(f.sql, "me", id);
      gives(f, "bot", { ops: ["card.*"], asks: "kim" });
      gives(f, "kim", {});
      const { askId } = await f.op("bot", ...moves("plain", "garden"));
      expect(await answers(f, "kim", askId)).toMatchObject({ ok: true });
      expect(await f.op("bot", ...moves("plain", "garden"))).toMatchObject({ ok: true });
    });

    if (on)
      test("a deleted card with a guest comes back after a yes, for somebody whom two people approve", async (f) => {
        f.sql.exec("DELETE FROM wires WHERE who IN ('jo','kim')");
        for (const who of ["jo", "kim"]) gives(f, who, { targetId: "shed" });
        f.share([approval("jo"), approval("kim")], { targetId: "shed" });
        const guest = { kind: "leaf", verifier: "person", externalId: "lee@example.org" } as const;
        putMember(f.sql, { id: "lee", ...guest, body: { name: "Lee", guest: true } });
        const lees = { targetKind: "card", targetId: "plain", who: "lee", level: "view" } as const;
        putWire(f.sql, { ...full, id: "lees", ...lees });
        f.changed();
        const remove = () => f.op("bot", "card.delete", { cardId: "plain" });
        const { askId } = await remove();
        for (const who of ["jo", "kim"]) expect(await answers(f, who, askId)).toMatchObject({ ok: true });
        const gone = await remove();
        expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
        const undo = () => f.op("bot", "change.undo", { changeId: gone.data.changeId });
        const back = await undo();
        expect(back, JSON.stringify(back)).toMatchObject({ askId: expect.any(String) });
        expect(await read(f, back.askId)).toEqual(
          expect.arrayContaining(["An owner decides, because a guest comes back with this."]),
        );
        expect(await answers(f, "jo", back.askId)).toMatchObject({ ok: false });
        expect(await answers(f, "owner", back.askId)).toMatchObject({ ok: true });
        const ran = await undo();
        expect(ran, JSON.stringify(ran)).toMatchObject({ ok: true });
        expect(getWire(f.sql, "lees")).toMatchObject({ who: "lee", level: "view" });
      });

    if (on)
      test("people who approve together hold it together", async (f) => {
        const crew = { kind: "set", memberId: "crew", name: "Crew" };
        putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
        for (const targetId of ["garden", "shed"])
          putWire(f.sql, { ...full, id: "crew-" + targetId, targetId, who: "crew", level: "view" });
        const team = { ...full, ops: ["member.set"] };
        for (const who of ["jo", "kim"]) putWire(f.sql, { ...team, id: who + "-members", who });
        f.share([approval("jo"), approval("kim")], { targetId: "kitshn" });
        const add = (id: string) => f.op("bot", "member.set", { ...crew, add: [id] });
        // jo holds the garden, and nobody of them the shed, so an owner decides.
        const alone = await add("bot");
        expect(alone, JSON.stringify(alone)).toMatchObject({ askId: expect.any(String) });
        expect([await sees(f, "jo", alone.askId), await sees(f, "owner", alone.askId)]).toEqual([
          false,
          true,
        ]);
        expect(await answers(f, "owner", alone.askId, "deny")).toMatchObject({ ok: true });
        putWire(f.sql, { ...full, id: "kim-shed", targetId: "shed", who: "kim" });
        const { askId } = await add("bot");
        for (const who of ["jo", "kim"]) expect(await answers(f, who, askId)).toMatchObject({ ok: true });
        expect(await add("bot")).toMatchObject({ ok: true });
        expect(membersOf(f.sql, "crew")).toEqual(["bot"]);
      });

    test("a machine that joins gets what is shared with all machines", async (f) => {
      gives(f, "kim", { targetId: "garden", ops: ["machine.join"] });
      const join = ["machine.join", { name: "Attic", roomId: "garden" }] as const;
      const free = await f.op("kim", ...join);
      expect(free).toMatchObject({ ok: true });
      gives(f, "all:machines", { targetId: "shed", level: "use" });
      const first = await f.op("kim", ...join);
      expect(first).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(await read(f, first.askId)).toEqual(expect.arrayContaining(["Machines gets use on Shed"]));
      expect(await answers(f, "owner", first.askId)).toMatchObject({ ok: true });
      expect(await f.op("kim", ...join)).toMatchObject({ ok: true });
    });

    test("an app that goes to a machine where somebody else runs code in another way", async (f) => {
      const app = { roomId: "shed", placeId: "box", capabilities: { workload: { driver: "compose" } } };
      putCard(f.sql, card("plain", app));
      const move = ["card.set_place"];
      const tries: readonly (readonly [string, string, readonly string[], boolean])[] = [
        ["ssh", "exec.ssh", move, true],
        ["key", "exec.ssh_key", move, true],
        ["port", "exec.forward", move, true],
        ["builds", "events.run", move, true],
        ["build", "app.run.other", move, true],
        // A share of one operation is less than what a command reaches.
        ["same", "exec.run", ["card.set_place", "exec.run"], true],
        ["all", "exec.run", ["*"], false],
        ["reads", "jobs.output", move, false],
      ];
      for (const [id, theirs, mine, asks] of tries) {
        putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
        f.sql.exec("DELETE FROM wires WHERE who IN ('bot','kim')");
        gives(f, "bot", { ops: mine });
        gives(f, "kim", { targetKind: "card", targetId: id, ops: [theirs] });
        const moved = await f.op("bot", "card.set_place", { cardId: "plain", placeId: id });
        expect(moved, theirs).toMatchObject(asks ? { askId: expect.any(String) } : { ok: true });
      }
    });

    test("an app that goes to a machine of somebody else", async (f) => {
      const place = (name: string) => ({ roomId: "shed", capabilities: { place: { name } } });
      for (const id of ["attic", "cellar"]) putCard(f.sql, card(id, place(id)));
      const app = { roomId: "shed", placeId: "box", capabilities: { workload: { driver: "compose" } } };
      putCard(f.sql, card("plain", app));
      gives(f, "bot", { ops: ["*"] });
      gives(f, "kim", { targetKind: "card", targetId: "attic" });
      const to = (placeId: string) => ["card.set_place", { cardId: "plain", placeId }] as const;
      // Nobody but owners controls that one.
      expect(await f.op("bot", ...to("cellar"))).toMatchObject({ ok: true });
      await asked(
        f,
        "bot",
        to("attic"),
        ["An owner decides, because this gives access that bot does not have.", "kim gets control on plain"],
        () => getCard(f.sql, "plain")?.placeId === "attic",
      );
    });

    test("an Undo that opens a Site again to anyone who signs in", async (f) => {
      const capabilities = { workload: { driver: "site" }, data: { collections: {} } };
      putCard(f.sql, card("site", { roomId: "shed", placeId: "place-edge", capabilities } as never));
      const open = { targetKind: "card", targetId: "site", who: "all:signed-in", level: "use" } as const;
      putWire(f.sql, { ...full, id: "anyone", ...open });
      const gone = await f.op("owner", "wire.delete", { wireId: "anyone" });
      gives(f, "kim", { ops: ["change.undo"] });
      await asked(
        f,
        "kim",
        ["change.undo", { changeId: gone.data.changeId }],
        ["An owner decides, because this gives access that kim does not have."],
        () => getWire(f.sql, "anyone") !== null,
      );
      // A share that stays as it was gives nothing new.
      gives(f, "bot", { ops: ["card.*"] });
      expect(await f.op("bot", "card.set_data", { cardId: "site", notes: "x" })).toMatchObject({ ok: true });
    });
  });
