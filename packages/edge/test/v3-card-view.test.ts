// `access/card-view`: a card brings a view of kitshn. Its Member and the shares that it needs come with the capability `view`,
// in the same change and the same request as its page.
import {
  AT_PAGE,
  KITSHN_ROOM_ID,
  type MemberId,
  PLACE_EDGE_ID,
  type SiteDrop,
  type JsonObject,
  type ViewNeed,
  viewOfCard,
} from "@kitshn/core";
import { describe, expect } from "vitest";
import { getCard } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { approval, type Fixture, scenario } from "./two-approvals.ts";

const room = (targetId: string) => ({ targetKind: "room", targetId }) as unknown as ViewNeed["on"];
const sees = (id: string): ViewNeed => ({ on: room(id), level: "view", ops: null, asks: false });
const moves = (id: string): ViewNeed => ({ on: room(id), level: "control", ops: ["card.move"], asks: true });
const opens: ViewNeed = { on: null, level: "use", ops: ["screen.open"], asks: false };
const config = (needs: readonly ViewNeed[], more: JsonObject = {}) =>
  ({ name: "Machines", needs, ...more }) as unknown as JsonObject;

const setView = (f: Fixture, needs: readonly ViewNeed[], more: JsonObject = {}, who = "owner") =>
  f.op(who, "card.set_capability", { cardId: "site", capability: "view", config: config(needs, more) });
const memberOf = (f: Fixture, cardId = "site") =>
  [...loadGraph(f.sql).members.values()].find(
    (member) => member.kind === "leaf" && member.externalId === viewOfCard(cardId as never),
  );
/** Its shares in words, sorted. */
const sharesOf = (f: Fixture, cardId = "site") => {
  const { id } = memberOf(f, cardId) ?? {};
  return [...loadGraph(f.sql).wires.values()]
    .filter(({ who }) => who === id)
    .map(({ targetId, level, ops, asks }) => {
      const what = ops?.join() ?? level;
      const on = targetId.startsWith("screen-") ? "Screen" : targetId;
      return `${what} on ${on}${asks === AT_PAGE ? ", asks" : ""}`;
    })
    .sort();
};
const stateFor = ({ sql }: Fixture, who: string) =>
  readState(
    sql,
    loadGraph(sql),
    who as MemberId,
    Date.now(),
    undefined,
    policyMap(identitySnapshot(sql), who as MemberId, Date.now()),
  );

describe("a view that a card brings", () => {
  scenario("gets a Member that nobody can sign in as, and the shares that it needs", async (f) => {
    expect(await setView(f, [sees("garden"), moves("shed"), opens])).toMatchObject({ ok: true });
    const member = memberOf(f)!;
    expect(member).toMatchObject({ kind: "leaf", verifier: "view", name: "View: Machines" });
    // Its ID goes to whoever sees one of its shares, so it says nothing of the card.
    expect(member.id).not.toContain("site");
    expect(sharesOf(f)).toEqual(["card.move on shed, asks", "screen.open on Screen", "view on garden"]);
    const { views } = stateFor(f, "owner");
    expect(views![member.id]).toMatchObject({ name: "View: Machines", cardId: "site" });
    // jo has the Garden and not the Shed, so through the view they read no more than that.
    const theirs = stateFor(f, "jo").views![member.id]!;
    const { rooms } = theirs.reads as Exclude<typeof theirs.reads, "all">;
    expect([rooms.includes("garden" as never), rooms.includes("shed" as never)]).toEqual([true, false]);
    // kim sees nothing of the card, so nothing says that there is a view.
    expect(JSON.stringify(stateFor(f, "kim"))).not.toContain("View: Machines");
  });

  scenario("works through the same rule as the Map", async (f) => {
    await setView(f, [sees("garden"), { ...moves(KITSHN_ROOM_ID), asks: false }]);
    const view = memberOf(f)!.id;
    const move = { cardId: "site", toRoomId: "shed" };
    // The person may not do it, whatever the view may.
    expect(await f.onPage("jo", view, "/op/card.move", move)).toMatchObject({ ok: false });
    expect(await f.onPage("owner", view, "/op/card.delete", { cardId: "site" })).toMatchObject({
      error: { code: "refused", message: expect.stringContaining('"View: Machines" may not') },
    });
    expect(await f.onPage("owner", view, "/op/card.move", move)).toMatchObject({ ok: true });
  });

  scenario("keeps its shares with a new version, which gets only what is new", async (f) => {
    await setView(f, [sees("garden"), sees("shed")]);
    const { id } = memberOf(f)!;
    // An owner takes one away. The next version still names it, and does not bring it back.
    const wire = [...loadGraph(f.sql).wires.values()].find(
      (each) => each.who === id && each.targetId === "shed",
    );
    expect(await f.op("owner", "wire.delete", { wireId: wire!.id })).toMatchObject({ ok: true });
    await setView(f, [sees("shed"), sees("garden"), moves("garden")], { name: "Computers" });
    expect(memberOf(f)).toMatchObject({ id, name: "View: Computers" });
    expect(sharesOf(f)).toEqual(["card.move on garden, asks", "view on garden"]);
    // A version that needs less takes nothing away.
    await setView(f, []);
    expect(sharesOf(f)).toEqual(["card.move on garden, asks", "view on garden"]);
  });

  scenario("goes with its shares, and Undo brings all of it back", async (f) => {
    const set = await setView(f, [sees("garden"), moves("shed")]);
    const { id } = memberOf(f)!;
    const before = sharesOf(f);
    const undo = async (changeId: string) => {
      const answer = await f.op("owner", "change.undo", { changeId });
      expect(answer).toMatchObject({ ok: true });
      return answer.data.changeId as string;
    };
    const off = await undo(set.data.changeId);
    expect([memberOf(f), sharesOf(f), getCard(f.sql, "site")!.capabilities.view]).toEqual([
      undefined,
      [],
      undefined,
    ]);
    await undo(off);
    expect(memberOf(f)!.id).toBe(id);
    expect(sharesOf(f)).toEqual(before);
    const gone = await f.op("owner", "card.remove_capability", { cardId: "site", capability: "view" });
    expect(memberOf(f)).toBeUndefined();
    await undo(gone.data.changeId);
    expect(sharesOf(f)).toEqual(before);
    const deleted = await f.op("owner", "card.delete", { cardId: "site" });
    expect(memberOf(f)).toBeUndefined();
    await undo(deleted.data.changeId);
    expect(sharesOf(f)).toEqual(before);
  });

  scenario("never does more than whoever makes it", async (f) => {
    expect(await setView(f, [sees("garden")], {}, "jo")).toMatchObject({ ok: true });
    for (const need of [sees("shed"), sees(KITSHN_ROOM_ID), opens])
      expect(await setView(f, [sees("garden"), need], {}, "jo")).toMatchObject({
        error: { code: "refused" },
      });
    expect(sharesOf(f)).toEqual(["view on garden"]);
  });

  scenario("needs a place that is there, and no Private", async (f) => {
    for (const [id, says] of [
      ["nowhere", "No room nowhere"],
      ["private", "Private room holds no Wires"],
    ])
      expect(await setView(f, [sees(id!)])).toMatchObject({
        error: { message: expect.stringContaining(says!) },
      });
    expect(memberOf(f)).toBeUndefined();
  });
});

describe("one request for the page and its shares", () => {
  const hash = async (text: string) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  const page = async (needs: readonly ViewNeed[], more: JsonObject = {}) => {
    const siteDrop: SiteDrop = {
      requestId: crypto.randomUUID(),
      source: "folder",
      hostname: null,
      files: [{ path: "index.html", contentType: "text/html", sha256: await hash("one") }],
    };
    const workload = { driver: "site", hostname: null, name: "machines" };
    const capabilities = { workload, view: config(needs, more) };
    return { name: "machines", roomId: "garden", placeId: null, capabilities, siteDrop };
  };
  /** An agent that asks the owner for everything in the Garden, and has nothing anywhere else. */
  const agent = (f: Fixture) =>
    f.shareAll([{ id: "b", targetId: "garden", who: "bot", requirements: [approval("owner")] }]);

  scenario("covers a page of an agent, and says what the view may do", async (f) => {
    agent(f);
    const input = await page([sees("garden"), sees("shed"), moves("shed"), opens], {
      loads: ["cdn.example.com"],
    });
    const { askId } = await f.op("bot", "card.create", input);
    expect(askId).toEqual(expect.any(String));
    const seen = (await f.view("owner", askId!))!;
    const lines = seen.decision!.lines.map(({ text }) => text);
    // Each need stands open on the page. A `change` would fold behind the first few.
    const needs = seen.decision!.lines.filter(({ text }) => /^It (?:sees|may) /.test(text));
    expect(needs.map(({ kind }) => kind)).toEqual(["decides", "decides", "decides", "decides"]);
    expect(seen.text).toContain("as the view Machines");
    expect(seen.decision!.headline).toBe("New view: Machines");
    // What it opens stands in the words of the page, and a number of files decides nothing.
    expect(lines).toContain("It may open cards and panels on your page.");
    expect(lines.filter((text) => /^Publishes|^New page/.test(text))).toEqual([]);
    // Whoever says yes can add it to their views from there. The page has no card yet.
    expect(seen.decision!.view).toEqual({ name: "Machines", roomId: "garden" });
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining("a view of kitshn with the name Machines"),
        "It sees everything in Garden.",
        "It sees everything in Shed.",
        expect.stringMatching(
          /^It may move each card in Shed.*only after a yes of the person at the page each time\.$/,
        ),
        "This view can send away what it reads.",
        "It loads from and sends to cdn.example.com.",
        expect.stringMatching(/^Whoever can change its page can do the same with it: .*owner/),
      ]),
    );
    // Nothing is there before the yes.
    expect([...loadGraph(f.sql).cards.values()].some((card) => card.name === "machines")).toBe(false);
    await f.approve("owner", askId);
    const { data } = await f.op("bot", "card.create", input);
    expect(sharesOf(f, data.cardId)).toEqual([
      "card.move on shed, asks",
      "screen.open on Screen",
      "view on garden",
      "view on shed",
    ]);
  });

  scenario("names the Rooms that take the page where the chosen one does not", async (f) => {
    agent(f);
    const input = { ...(await page([sees("garden")])), roomId: "shed" };
    const { error } = await f.op("bot", "card.create", input);
    // The Shed is nothing that this agent sees.
    expect(error!.message).toBe("You may not put a page into that Room. Choose one that takes it: Garden.");
  });

  scenario("asks for what a new version needs besides, also where its author has nothing", async (f) => {
    agent(f);
    await setView(f, [sees("garden")]);
    const needs = [sees("garden"), moves("shed"), opens];
    const { askId } = await setView(f, needs, {}, "bot");
    expect(askId).toEqual(expect.any(String));
    const { headline, lines, view } = (await f.view("owner", askId!))!.decision!;
    expect(headline).toMatch(/^Let the view Machines of .+ do more$/);
    expect(view).toEqual({ name: "Machines", cardId: "site" });
    const said = lines.map(({ text }) => text);
    expect(said).toContainEqual(expect.stringMatching(/^It may move each card in Shed/));
    // What it has already is no part of the question.
    expect(said).not.toContain("It sees everything in Garden.");
    // Until then it keeps what it has.
    expect(sharesOf(f)).toEqual(["view on garden"]);
    await f.approve("owner", askId);
    expect(await setView(f, needs, {}, "bot")).toMatchObject({ ok: true });
    expect(sharesOf(f)).toEqual(["card.move on shed, asks", "screen.open on Screen", "view on garden"]);
  });

  scenario("asks nobody who could not share it", async (f) => {
    f.shareAll([{ id: "b", targetId: "garden", who: "bot", requirements: [approval("jo")] }]);
    // jo controls the Garden, and may give nobody the Shed.
    expect(await f.op("bot", "card.create", await page([sees("garden")]))).toMatchObject({
      askId: expect.any(String),
    });
    expect(await f.op("bot", "card.create", await page([sees("shed")]))).toMatchObject({
      error: { code: "refused" },
    });
  });

  scenario("another need is another request", async (f) => {
    agent(f);
    const input = await page([sees("garden")]);
    const { askId } = await f.op("bot", "card.create", input);
    await f.approve("owner", askId);
    const wider = { ...input, capabilities: { ...input.capabilities, view: config([sees("shed")]) } };
    expect((await f.op("bot", "card.create", wider)).ok).toBe(false);
    expect([...loadGraph(f.sql).members.values()].some(({ name }) => name === "View: Machines")).toBe(false);
  });

  scenario("covers a new app of a recipe too", async (f) => {
    agent(f);
    const input = {
      key: "machines",
      driver: "site",
      hostnames: [],
      suggest: { room: "Garden" },
      claim: { repo: "acme/machines" },
      view: config([sees("garden"), moves("garden")]),
    };
    const first = await f.op("bot", "deploy.ensure_card", input);
    expect(first, JSON.stringify(first)).toMatchObject({ askId: expect.any(String) });
    const lines = (await f.view("owner", first.askId!))!.decision!.lines.map(({ text }) => text);
    expect(lines).toEqual(expect.arrayContaining(["It sees everything in Garden."]));
    await f.approve("owner", first.askId);
    const { data } = await f.op("bot", "deploy.ensure_card", input);
    expect(getCard(f.sql, data.cardId)).toMatchObject({ placeId: PLACE_EDGE_ID });
    expect(sharesOf(f, data.cardId)).toEqual(["card.move on garden, asks", "view on garden"]);
  });
});

scenario("gets its shares back only from somebody who has them, after its Member was deleted", async (f) => {
  const all: ViewNeed = { on: room(KITSHN_ROOM_ID), level: "control", ops: null, asks: false };
  await setView(f, [all]);
  expect(await f.op("owner", "member.delete", { memberId: memberOf(f)!.id })).toMatchObject({ ok: true });
  expect(await setView(f, [all], { name: "Mine" }, "jo")).toMatchObject({
    error: { code: "refused", message: expect.stringContaining("needs control on the whole map") },
  });
  expect(sharesOf(f)).toEqual([]);
  expect(await setView(f, [all], { name: "Mine" })).toMatchObject({ ok: true });
  expect(sharesOf(f)).toEqual(["control on kitshn"]);
});

scenario("a Screen names no view that its reader does not see", async (f) => {
  const { id } = [...loadGraph(f.sql).cards.values()].find((card) => card.capabilities.screen)!;
  await setView(f, [sees("garden")]);
  const screen = { views: ["map", "site"], first: "site", start: true };
  expect(
    await f.op("owner", "card.set_capability", { cardId: id, capability: "screen", config: screen }),
  ).toMatchObject({ ok: true });
  expect(stateFor(f, "owner").screens).toMatchObject([{ views: ["map", "site"], first: "site" }]);
  expect(stateFor(f, "kim").screens).toMatchObject([{ views: ["map"], first: null }]);
});
