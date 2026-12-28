// A card that brings a view of kitshn: its Member holds nobody, and says what the page of the view may read.
import { describe, expect } from "vitest";
import { type MemberId, viewMemberId } from "@kitshn/core";
import { getCard, getMember, putCard, wiresOfRow } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const VIEW = viewMemberId("site" as never);
const set = (f: Fixture, who = "owner", config: object = { name: "Machines" }) =>
  f.op(who, "card.set_capability", { cardId: "site", capability: "view", config });
const share = (f: Fixture, who: string, more: object = {}) =>
  f.op(who, "wire.set", {
    wireId: null,
    targetKind: "room",
    targetId: "shed",
    who: VIEW,
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ...more,
  });
const views = (f: Fixture, who: string) =>
  readState(f.sql, loadGraph(f.sql), who as MemberId, Date.now()).views;

for (const on of [true, false])
  describe(`with combined approvals ${on ? "on" : "off"}`, () => {
    const it = (name: string, test: (f: Fixture) => Promise<void>) =>
      scenario(name, async (f) => {
        f.unshare();
        f.flags.enabled = on;
        f.changed();
        await test(f);
      });
    it("the Member of a view comes, gets its name and goes with the capability", async (f) => {
      expect(await set(f)).toMatchObject({ ok: true });
      expect(getMember(f.sql, VIEW)).toMatchObject({ kind: "set", body: { name: "View: Machines" } });
      expect(getCard(f.sql, "site")!.capabilities.view).toMatchObject({ config: { name: "Machines" } });
      // An older kitshn reads the row like that of a plugin.
      expect(
        f.sql
          .exec("SELECT capability FROM card_capabilities WHERE card_id='site' ORDER BY capability")
          .toArray(),
      ).toEqual([{ capability: "external:view" }, { capability: "workload" }]);
      expect(await set(f, "owner", { name: "Table" })).toMatchObject({ ok: true });
      expect(getMember(f.sql, VIEW)).toMatchObject({ body: { name: "View: Table" } });
      expect(await share(f, "owner")).toMatchObject({ ok: true });
      const off = await f.op("owner", "card.remove_capability", { cardId: "site", capability: "view" });
      expect(off).toMatchObject({ ok: true });
      expect(getMember(f.sql, VIEW)).toBeNull();
      expect(wiresOfRow(f.sql, "members", VIEW)).toEqual([]);
      // Undo brings the view back with what it could read.
      const undone = await f.op("owner", "change.undo", { changeId: off.data!["changeId"] });
      expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
      expect(views(f, "owner")).toEqual({ site: { cards: ["box"], rooms: ["shed"] } });
    });
    it("a view goes with its card, and comes back with it", async (f) => {
      await set(f);
      await share(f, "owner");
      const gone = await f.op("owner", "card.delete", { cardId: "site" });
      expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
      expect(getMember(f.sql, VIEW)).toBeNull();
      const undone = await f.op("owner", "change.undo", { changeId: gone.data!["changeId"] });
      expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
      expect(views(f, "owner")).toEqual({ site: { cards: ["box"], rooms: ["shed"] } });
    });
    it("each person gets the smaller of two: what the view may read, and what they see", async (f) => {
      await set(f);
      expect(views(f, "owner")).toEqual({ site: { cards: [], rooms: [] } });
      await share(f, "owner");
      await share(f, "owner", { targetKind: "card", targetId: "api" });
      expect(views(f, "owner")).toEqual({ site: { cards: ["api", "box"], rooms: ["shed"] } });
      // jo has the Garden only, and reads nothing about the Shed.
      expect(views(f, "jo")).toEqual({ site: { cards: ["api"], rooms: [] } });
      // Whoever does not see the card has no view of it.
      expect(views(f, "kim")).toEqual({});
    });
    it("a share with a view gives nobody anything", async (f) => {
      await set(f);
      await share(f, "owner");
      for (const who of ["kim", "bot", "shop"]) {
        const read = await f.op(who === "shop" ? "bot" : who, "state.read", {});
        expect(JSON.stringify(read), who).not.toContain("studio");
      }
      expect(await f.op("jo", "room.rename", { roomId: "shed", name: "X" })).toMatchObject({ ok: false });
    });
    it("a view takes full view alone, sits in no group and approves nothing", async (f) => {
      await set(f);
      for (const more of [
        { level: "use" },
        { ops: ["state.read"] },
        { needsPasskey: true },
        { asks: "owner" },
      ])
        expect((await share(f, "owner", more)).error?.message, JSON.stringify(more)).toContain("full view");
      expect((await share(f, "owner", { who: "kim", asks: VIEW })).ok).toBe(false);
      const group = { kind: "set", memberId: null, name: "Crew", memberIds: ["kim", VIEW] };
      expect((await f.op("owner", "member.set", group)).error?.message).toContain("sits in no set");
      expect((await f.op("owner", "member.delete", { memberId: VIEW })).ok).toBe(false);
      expect((await f.op("owner", "member.set", { ...group, memberId: VIEW, name: "kim" })).ok).toBe(false);
    });
    it("nobody lets a view read more than they see themselves", async (f) => {
      await set(f, "jo");
      expect((await share(f, "jo")).ok).toBe(false);
      expect(await share(f, "jo", { targetId: "garden" })).toMatchObject({ ok: true });
      // kim may move this card and see nothing of it, so the view would read it by kim alone. jo is out of the way.
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      putCard(f.sql, card("lamp", { roomId: "shed" }));
      f.grant("garden", "kim", { id: "kim-room", ops: ["card.move"] });
      f.grant("lamp", "kim", { id: "kim-lamp", targetKind: "card", ops: ["card.move"] });
      f.changed();
      const moved = await f.op("kim", "card.move", { cardId: "lamp", toRoomId: "garden" });
      expect(moved.ok, JSON.stringify(moved)).toBe(false);
      expect(getCard(f.sql, "lamp")!.roomId).toBe("shed");
      await f.op("owner", "card.remove_capability", { cardId: "site", capability: "view" });
      f.changed();
      // The nearest case that goes on: nobody and no view gets anything by the same move.
      const alone = await f.op("kim", "card.move", { cardId: "lamp", toRoomId: "garden" });
      expect(alone, JSON.stringify(alone)).toMatchObject({ ok: true });
    });
    it("the request says that the view can send away what it reads, and who can change it", async (f) => {
      await set(f, "owner", { name: "Machines", loads: ["cdn.example.com"] });
      f.grant("shed", "bot", { id: "bot-asks", asks: "owner" });
      f.grant("garden", "kim", { id: "kim-garden" });
      f.changed();
      const asked = await share(f, "bot");
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
      const read = async (askId: string | undefined) =>
        on ? JSON.stringify(await f.view("owner", askId!)) : (await f.page("owner", askId!)).text();
      const text = await read(asked.askId);
      expect(text).toContain("This view can send away what it reads.");
      expect(text).toContain("It loads from and sends to cdn.example.com.");
      expect(text).toMatch(/Whoever can change this page can read the same: .*jo.*kim.*owner/);
      // An app of its own says it in stronger words.
      const api = { cardId: "api", capability: "view", config: { name: "Api" } };
      expect(await f.op("owner", "card.set_capability", api)).toMatchObject({ ok: true });
      const app = await share(f, "bot", { who: viewMemberId("api" as never) });
      expect(await read(app.askId)).toContain("kitshn cannot limit that");
    });
    it("only a card with a page brings a view, in the form that the page can use", async (f) => {
      expect((await set(f, "owner", { name: "M", path: "https://evil.example.com" })).ok).toBe(false);
      expect((await set(f, "owner", {})).ok).toBe(false);
      const box = { cardId: "box", capability: "view", config: { name: "M" } };
      expect((await f.op("owner", "card.set_capability", box)).ok).toBe(false);
      // The name in the database is no second way in.
      const stored = { cardId: "site", capability: "external:view", config: { name: "M", path: "//x" } };
      expect((await f.op("owner", "card.set_capability", stored)).ok).toBe(false);
    });
  });
