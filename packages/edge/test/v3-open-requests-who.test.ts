// Who finds which open request in `state.read` and at `GET /api/asks/<id>`, also while something about it changes.
import { describe, expect, vi } from "vitest";
import { PluginError } from "../src/v3/plugins/contract.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { addMemberEdge, deleteWire, putMember, putRoom, totalChanges } from "../src/v3/db/store.ts";
import { type Fixture, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const rename = (f: Fixture, name: string, who = "bot") =>
  f.op(who, "room.rename", { roomId: "garden", name });
const read = async (f: Fixture, who: string) => {
  const answer = who === "bot" ? await f.op(who, "state.read", {}) : await f.own(who, "state.read", {});
  expect(answer, JSON.stringify(answer).slice(0, 400)).toMatchObject({ ok: true });
  return answer.data as { myAsks: any[]; asksToAnswer: any[] };
};
const ids = (list: { id: string }[]) => list.map(({ id }) => id);
const person = (f: Fixture, id: string) =>
  putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });

describe("the list", () => {
  for (const [what, id, by] of [
    ["a person", "sam", (f: Fixture) => f.op("owner", "member.delete", { memberId: "sam" })],
    ["a group", "judges", (f: Fixture) => f.op("owner", "member.delete", { memberId: "judges" })],
    ["a device", "pad", (f: Fixture) => f.op("owner", "device.revoke", { memberId: "pad" })],
  ] as const)
    scenario(`an approver who is gone breaks the list of nobody: ${what}`, async (f) => {
      person(f, "sam");
      putMember(f.sql, {
        kind: "leaf",
        id: "pad",
        verifier: "token",
        externalId: "pad-client",
        body: { device: true },
      });
      putMember(f.sql, { kind: "set", id: "judges", body: { name: "Judges" } } as never);
      addMemberEdge(f.sql, "judges", "owner");
      for (const who of ["sam", "pad"]) f.grant("garden", who);
      f.share([approval(id), approval("jo")]);
      f.changed();
      const { askId } = await rename(f, "Orchard");
      expect(askId).toBeDefined();
      // An owner takes the share away on the page for sharing, and then the approver.
      const { revision } = await f.identity<{ revision: string }>("owner", "sharing/snapshot", {});
      const review = await f.identity<object>("owner", "sharing/review", {
        viewer: "owner",
        revision,
        requestId: crypto.randomUUID(),
        wires: [{ id: "share", delete: true }],
      });
      const removed = await f.identity<{ state?: string }>("owner", "sharing/commit", review);
      expect(removed).toMatchObject({ state: "committed" });
      const gone = await by(f);
      await f.settle();
      const answers = [];
      for (const who of ["kim", "owner"]) answers.push(await f.op(who, "state.read", {}));
      expect(gone.ok).toBe(true);
      for (const answer of answers) expect(answer).toMatchObject({ ok: true });
    });
  scenario("who can approve their own request finds it among those to answer", async (f) => {
    f.share([approval("jo"), approval("kim")], { who: "kim" });
    f.grant("garden", "kim", { id: "kims", asks: "jo" });
    f.changed();
    const { askId } = await rename(f, "Orchard", "kim");
    const may = (await f.view("kim", askId!))!.rows.some(({ actions }) => actions.length > 0);
    const lists = await read(f, "kim");
    expect(ids(lists.asksToAnswer).includes(askId!)).toBe(may);
  });
  scenario("a request to share something waits for its approver in the list", async (f) => {
    person(f, "sam");
    f.share([approval("owner")], { who: "kim" });
    f.changed();
    const { revision } = await f.identity<{ revision: string }>("kim", "sharing/snapshot", {});
    const id = crypto.randomUUID();
    const review = await f.identity<object>("kim", "sharing/review", {
      viewer: "kim",
      revision,
      requestId: id,
      wires: [
        {
          id,
          targetKind: "room",
          targetId: "garden",
          who: "owner",
          level: "view",
          ops: null,
          endsAt: Date.now() + HOUR,
          requirements: [approval("owner")],
        },
      ],
    });
    const sent = await f.identity<{ parent?: string }>("kim", "sharing/commit", review);
    expect(sent.parent).toBeDefined();
    const may = (await f.view("owner", sent.parent!))!.rows.some(({ actions }) =>
      actions.includes("approve"),
    );
    expect(may).toBe(true);
    expect(ids((await read(f, "owner")).asksToAnswer)).toContain(sent.parent);
  });
  scenario("a request whose time ended is open for nobody, also within the 30 seconds", async (f) => {
    f.share(TWO);
    f.changed();
    const { askId } = await rename(f, "Orchard");
    f.advance(24 * HOUR - 10_000);
    for (let n = 0; n < 3; n++) expect(ids((await read(f, "bot")).myAsks)).toEqual([askId]);
    f.advance(15_000);
    const { myAsks } = await read(f, "bot");
    expect(ids(myAsks)).toEqual([]);
  });
  scenario("off and on again, with an approver who left meanwhile", async (f) => {
    person(f, "sam");
    f.grant("garden", "sam");
    f.share([approval("sam"), approval("jo")]);
    f.changed();
    const { askId } = await rename(f, "Orchard");
    f.flags.enabled = false;
    // Off: whoever asked hears why it is over. To anybody else it was never there.
    const over = await f.page("bot", askId!);
    expect([over.status, JSON.stringify(await over.json())]).toEqual([
      410,
      expect.stringContaining("Somebody turned combined approvals off"),
    ]);
    f.grant("shed", "kim", { id: "elsewhere", level: "view" });
    expect((await f.page("kim", askId!)).status).toBe(404);
    expect(ids((await f.op("bot", "state.read", {})).data.myAsks)).toEqual([]);
    f.sql.exec("DELETE FROM wires WHERE who IN ('sam','bot')");
    await f.op("owner", "member.delete", { memberId: "sam" });
    f.flags.enabled = true;
    f.changed();
    const answers = [];
    for (const who of ["bot", "kim", "owner", "jo"])
      answers.push(
        await f.op(who, "state.read", {}).catch((error: unknown) => ({ ok: false, thrown: String(error) })),
      );
    for (const answer of answers) expect(answer).toMatchObject({ ok: true });
  });
  scenario("access that goes while kitshn waits for the login settings does not show any more", async (f) => {
    f.share(TWO);
    f.changed();
    await rename(f, "Orchard");
    await read(f, "jo");
    let calls = 0;
    let last = Infinity;
    const plain = Sessions.prototype.preparePlanning;
    vi.spyOn(Sessions.prototype, "preparePlanning").mockImplementation(async function (this: Sessions) {
      await plain.call(this);
      if (++calls === last) deleteWire(f.sql, "jo");
    });
    f.sql.exec("UPDATE rooms SET name=name WHERE id='shed'");
    await read(f, "jo");
    [last, calls] = [calls, 0];
    f.sql.exec("UPDATE rooms SET name=name WHERE id='shed'");
    const { rooms } = (await read(f, "jo")) as any;
    expect(f.sql.exec("SELECT 1 FROM wires WHERE id='jo'").toArray()).toEqual([]);
    expect(ids(rooms)).not.toContain("garden");
  });
  scenario("nobody gets the list of another, and a write counts at once", async (f) => {
    f.share(TWO);
    f.changed();
    const { askId } = await rename(f, "Orchard");
    for (const who of ["owner", "kim", "jo", "bot", "kim"]) {
      const { myAsks, asksToAnswer } = await read(f, who);
      expect([ids(myAsks), ids(asksToAnswer)]).toEqual([
        who === "bot" ? [askId] : [],
        ["owner", "jo"].includes(who) ? [askId] : [],
      ]);
    }
    // jo loses the right that the approval rests on, in a plain write.
    deleteWire(f.sql, "jo");
    expect(ids((await read(f, "jo")).asksToAnswer)).toEqual([]);
    f.pause(true);
    expect(ids((await read(f, "owner")).asksToAnswer)).toEqual([]);
  });
  scenario("it says no more than the page: names, places and people", async (f) => {
    putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
    putRoom(f.sql, { id: "crypt", name: "Secret crypt", parentRoomId: null });
    f.unshare();
    f.shareAll([
      { id: "g", who: "kim", targetId: "garden", requirements: [approval("owner"), approval("jo")] },
      { id: "s", who: "kim", targetId: "crypt", requirements: [approval("owner")] },
    ]);
    f.changed();
    const asked = await f.op("kim", "card.move", { cardId: "app", toRoomId: "crypt" });
    expect(asked.askId, JSON.stringify(asked)).toBeDefined();
    for (const who of ["owner", "jo", "kim"]) {
      const { requests, moves } = await f.identity<{ requests: any[]; moves: Record<string, string> }>(
        who,
        "inbox",
        {},
      );
      const view = requests.find(({ id }) => id === asked.askId);
      const listed = [...(await read(f, who)).asksToAnswer, ...(await read(f, who)).myAsks].find(
        ({ id }) => id === asked.askId,
      );
      const page = await (await f.page(who, asked.askId!)).json<any>();
      if (view === undefined) {
        expect([listed, page.error?.code]).toEqual([undefined, "not-found"]);
        continue;
      }
      expect([listed.text, listed.effects, listed.callerName]).toEqual([
        view.text,
        view.effects,
        view.names.caller,
      ]);
      expect([page.text, page.callerName]).toEqual([view.text, view.names.caller]);
      expect("card:" + listed.cardId).toBe(view.target);
      // Where it goes stands in the text already, by its name or its ID.
      expect(/crypt/i.test(view.text) || moves[asked.askId!] === undefined).toBe(true);
    }
  });
});
describe("GET /api/asks/<id>", () => {
  scenario("not yours and not there read the same", async (f) => {
    f.share(TWO);
    f.changed();
    const { askId } = await rename(f, "Orchard");
    const answers = await Promise.all(
      [askId!, crypto.randomUUID()].map(async (id) => {
        const answer = await f.page("kim", id);
        return [answer.status, await answer.text()];
      }),
    );
    expect(answers[0]).toEqual(answers[1]);
  });
  scenario("reading one writes nothing, also one that is over", async (f) => {
    f.share(TWO);
    f.changed();
    const { askId } = await rename(f, "Orchard");
    const count = async (who: string) => {
      const before = totalChanges(f.sql);
      await f.page(who, askId!);
      return totalChanges(f.sql) - before;
    };
    const open = [await count("owner"), await count("kim")];
    f.unshare();
    // A stranger looks first.
    const over = [await count("kim"), await count("owner")];
    expect([open, over]).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });
});

scenario("one request that does not read hides itself, and not the map or the others", async (f) => {
  f.share(TWO);
  f.changed();
  const [broken, whole] = [(await rename(f, "Orchard")).askId!, (await rename(f, "Meadow")).askId!];
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  f.sql.exec(
    "UPDATE request_operation_refs SET projection=json_remove(projection,'$.review.readers') WHERE parent=?",
    broken,
  );
  f.changed();
  expect(ids((await read(f, "owner")).asksToAnswer)).toEqual([whole]);
  const lines = log.mock.calls
    .map((line) => line.join(" "))
    .filter((line) => line.startsWith("state.read skips"));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines[0]).toContain(broken);
  expect(lines.join()).not.toMatch(/owner|jo|Orchard/);
});

scenario("a call without a login gets one answer for each failure before it ran", async (f) => {
  const fails = vi.spyOn(Sessions.prototype, "lookAhead");
  const input = JSON.stringify({ cardId: "site", toRoomId: "shed" });
  for (const cause of [
    new PluginError("not-found", "No card secret-card."),
    new PluginError("invalid", "The card secret-card takes no such place."),
    new Error("secret-card"),
  ]) {
    fails.mockImplementationOnce(() => {
      throw cause;
    });
    const response = await f.post("kim", "/public/op/card.move", input);
    expect([response.status, await response.json()]).toEqual([
      403,
      {
        ok: false,
        error: { code: "refused", message: "Everyone holds no such call. Sign in and call /op instead." },
      },
    ]);
  }
});
