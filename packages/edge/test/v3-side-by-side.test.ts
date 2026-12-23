// Issue #786: two approvals for one app stand side by side, and a request that nobody can approve any more ends, says
// so to both sides, and leads to the one that takes its place.
import { describe, expect, it } from "vitest";
import { addMemberEdge, getAsk, getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card, withCapability } from "../src/v3/db/testkit.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import type { JsonObject } from "@kitshn/core";
import { inDb, wire } from "./kernel.ts";
import { PAGE, agent, ana, call, deploy, live, manifestOf, seed, type Identity, type Site } from "./site.ts";

/** Like `op`, with the reply as it is. */
const op = async (site: Site, who: Identity, name: string, input: unknown, requestId?: string) =>
  (await (
    await call(site.object, who, `/op/${name}`, {
      method: "POST",
      body: JSON.stringify(input),
      ...(requestId === undefined ? {} : { headers: { "x-kitshn-request-id": requestId } }),
    })
  )
    // oxlint-disable-next-line typescript/no-explicit-any
    .json()) as { ok: boolean; data?: any; askId?: string; error?: { code: string; message: string } };
const answer = (site: Site, askId: string | undefined, more: object = {}) =>
  op(site, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...more,
  });
const read = async (site: Site, askId: string | undefined, who = agent) =>
  (await op(site, who, "ask.read", { askId })).data;
const page = async (site: Site, askId: string | undefined) =>
  (await (await call(site.object, ana, `/api/asks/${askId}`)).json()) as AskView;
const inbox = async (site: Site, who: Identity, list: "pending" | "mine") =>
  ((await (await call(site.object, who, `/api/asks/${list}`)).json()) as { asks: AskView[] }).asks.map(
    ({ id }) => id,
  );
const row = (site: Site, askId: string | undefined) => inDb(site.object, (sql) => getAsk(sql, askId!)!.state);

/** The agent asks to change the notes, and ana changes them first, so the request decides on another text. */
const notes = (site: Site, requestId?: string) =>
  op(site, agent, "card.set_data", { cardId: site.cardId, notes: "from the agent" }, requestId);
let turn = 0;
const changeNotes = (site: Site) =>
  op(site, ana, "card.set_data", { cardId: site.cardId, notes: `from ana ${++turn}` });

describe("a request that nobody can approve any more", () => {
  it("ends before the tap, for both sides, and nothing answers it", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    expect(await page(site, askId)).toMatchObject({ state: "pending", changed: false });
    expect([await inbox(site, ana, "pending"), await inbox(site, agent, "mine")]).toEqual([[askId], [askId]]);
    await changeNotes(site);
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true, newer: null });
    expect([await inbox(site, ana, "pending"), await inbox(site, agent, "mine")]).toEqual([[], []]);
    expect(await read(site, askId)).toMatchObject({
      state: "expired",
      used: false,
      next: expect.stringContaining("Send the same call again"),
      nextAction: { kind: "resubmit", reason: "changed" },
    });
    // The approver has no call to send again.
    expect(await read(site, askId, ana)).toMatchObject({ nextAction: { kind: "stop", reason: "changed" } });
    for (const more of [{}, { duration: "1h" }, { answer: "deny" }])
      expect(await answer(site, askId, more)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("decides on changed") },
      });
    expect((await op(site, agent, "ask.cancel", { askId })).ok).toBe(false);
    // A read never writes, so an open request costs no row.
    expect(await row(site, askId)).toBe("pending");
  });

  it("leads to the new request of the same call, and two clients that send at once get one", async () => {
    const site = await seed();
    const { askId } = await notes(site, "one");
    expect((await notes(site, "two")).askId).toBe(askId);
    await changeNotes(site);
    const [first, second] = await Promise.all([notes(site, "one"), notes(site, "two")]);
    expect(first.askId).not.toBe(askId);
    expect(second.askId).toBe(first.askId);
    expect(await page(site, askId)).toMatchObject({ changed: true, newer: first.askId });
    expect(await read(site, askId)).toMatchObject({
      state: "expired",
      nextAction: { kind: "resubmit", reason: "changed", askId: first.askId },
    });
    // The request ID names the new request, so a lost reply finds it.
    for (const requestId of ["one", "two"])
      expect((await op(site, agent, "command.status", { requestId })).data).toMatchObject({
        askId: first.askId,
      });
    // A third one: the first page leads to the last request.
    await changeNotes(site);
    const { askId: third } = await notes(site, "one");
    expect(await page(site, askId)).toMatchObject({ newer: third });
    expect((await answer(site, third)).ok).toBe(true);
    expect((await notes(site, "one")).ok).toBe(true);
    expect((await notes(site, "two")).ok).toBe(false);
  });

  it("sends nothing again by itself that somebody approved: the same request ID stops there", async () => {
    const site = await seed();
    const { askId } = await notes(site, "one");
    expect((await answer(site, askId)).ok).toBe(true);
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "retryExact" } });
    await changeNotes(site);
    // Nothing ran on the approval, so the caller may send the call as a new one.
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true, answeredBy: "ana" });
    expect(await read(site, askId)).toMatchObject({
      state: "expired",
      nextAction: { kind: "resubmit", reason: "changed" },
    });
    expect(await notes(site, "one")).toMatchObject({ ok: false, error: { code: "refused" } });
    const { askId: next } = await notes(site);
    expect(await page(site, askId)).toMatchObject({ newer: next });
    // One that ran says so, whatever changes after it.
    expect((await answer(site, next)).ok).toBe(true);
    expect((await notes(site)).ok).toBe(true);
    await changeNotes(site);
    expect(await read(site, next)).toMatchObject({
      state: "approved",
      nextAction: { kind: "verify", reason: "consumed" },
    });
  });

  it("ends with the authority of the caller, and with the time of a share", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    await inDb(site.object, (sql) => sql.exec("DELETE FROM wires WHERE id='ask-agent'"));
    await inDb(site.object, (sql) =>
      putWire(sql, wire("view", { targetId: "team", who: "agent", level: "view" })),
    );
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true });
    expect(await notes(site)).toMatchObject({ ok: false, error: { code: "refused" } });
    await inDb(site.object, (sql) =>
      putWire(sql, wire("ask-agent", { targetId: "team", who: "agent", asks: "ana" })),
    );
    const endsAt = Date.now() + 1_500;
    const share = {
      targetKind: "card",
      targetId: site.cardId,
      who: [{ create: { verifier: "person", externalId: "bob@example.com" } }],
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt,
    };
    const asked = await op(site, agent, "wire.share", share);
    expect(await page(site, asked.askId)).toMatchObject({ state: "pending" });
    await new Promise((done) => setTimeout(done, endsAt - Date.now() + 10));
    expect(await page(site, asked.askId)).toMatchObject({ state: "expired", changed: false });
  });

  it("takes no place among the open requests of its caller", async () => {
    const site = await seed();
    const ask = (at: number) =>
      op(site, agent, "card.set_data", { cardId: site.cardId, notes: `note ${at}` });
    let last = await ask(0);
    for (let at = 1; last.askId; at += 1) last = await ask(at);
    expect(last.error?.message).toMatch(/pending Asks/);
    await changeNotes(site);
    expect((await ask(1000)).askId).toEqual(expect.any(String));
  });
});

describe("a request for a release", () => {
  it("ends when another version went live, and the same files find it", async () => {
    const site = await seed();
    await live(site, PAGE);
    const manifest = await manifestOf({ ...PAGE, "index.html": "two" });
    const old = await deploy(site, agent, manifest);
    const other = await deploy(site, agent, await manifestOf({ "index.html": "other" }));
    await live(site, { ...PAGE, "index.html": "from ana" });
    expect(await page(site, old.askId)).toMatchObject({ state: "expired", changed: true, newer: null });
    const next = await deploy(site, agent, manifest);
    expect(await page(site, old.askId)).toMatchObject({ newer: next.askId });
    // Other files are another call.
    expect(await page(site, other.askId)).toMatchObject({ changed: true, newer: null });
    // The same files again, with nothing changed, are a second request beside it.
    const twin = await deploy(site, agent, manifest);
    expect(twin.askId).not.toBe(next.askId);
    expect(await page(site, next.askId)).toMatchObject({ state: "pending" });
  });

  it("says how far a release came that started on its approval, and never to send it again", async () => {
    const site = await seed();
    await live(site, PAGE);
    const manifest = await manifestOf({ ...PAGE, "index.html": "two" });
    const { askId } = await deploy(site, agent, manifest, "run");
    expect((await answer(site, askId)).ok).toBe(true);
    expect((await deploy(site, agent, manifest, "run")).ok).toBe(true);
    await live(site, { ...PAGE, "index.html": "from ana" });
    expect(await read(site, askId)).toMatchObject({
      state: "approved",
      nextAction: { kind: "verify", reason: "unconfirmed" },
    });
  });
});

it("a new page asks again with a new request ID, and its first request leads there", async () => {
  const site = await seed();
  const files = (await manifestOf({ "index.html": "one" })).files;
  const publish = () =>
    op(site, agent, "card.create", {
      name: "Page",
      roomId: "team",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name: "Page" } },
      siteDrop: {
        requestId: crypto.randomUUID(),
        source: "folder",
        hostname: "page.example.com",
        files,
      },
    });
  const first = await publish();
  expect(first.askId).toEqual(expect.any(String));
  // Somebody else can open the Room now, so the page of the request no longer says who can open it.
  await inDb(site.object, (sql) => {
    putMember(sql, {
      id: "bob",
      kind: "leaf",
      verifier: "person",
      externalId: "bob@example.com",
      body: { name: "Bob" },
    });
    putWire(sql, wire("bob", { targetId: "team", who: "bob", level: "view" }));
  });
  expect(await page(site, first.askId)).toMatchObject({ changed: true });
  const drop = await inDb(
    site.object,
    (sql) => sql.exec<{ id: string }>("SELECT request_id AS id FROM site_drops").one().id,
  );
  // The client gives the first request back, which frees its address.
  expect(await op(site, agent, "release.cancel", { requestId: drop })).toMatchObject({ ok: true });
  const next = await publish();
  expect(next.askId).toEqual(expect.any(String));
  expect(await page(site, first.askId)).toMatchObject({ changed: true, newer: next.askId });
});

describe("what ends a request", () => {
  type Change = (site: Site) => Promise<unknown>;
  const sql = (change: (sql: SqlStorage, site: Site) => void) => (site: Site) =>
    inDb(site.object, (at) => change(at, site));
  const as = (name: string, input: object) => async (site: Site) =>
    expect(await op(site, ana, name, { cardId: site.cardId, ...input })).toMatchObject({ ok: true });
  const config = (key: string, value: JsonObject) =>
    sql((at, { cardId }) => putCard(at, withCapability(getCard(at, cardId)!, key, value)));
  const CHANGES = {
    notes: as("card.set_data", { notes: "other" }),
    icon: as("card.set_data", { icon: "builtin" }),
    tags: as("card.set_tags", { tags: ["disabled"] }),
    name: as("card.set_data", { name: "Other" }),
    room: as("card.move", { cardId: "web", toRoomId: "private" }),
    release: config("workload", { driver: "compose", project: "web", hostnames: ["web.example.com"] }),
    rules: config("data", { collections: {} }),
    share: sql((at) =>
      putWire(at, wire("new", { targetId: "web", targetKind: "card", who: "bob", level: "view" })),
    ),
    machine: sql((at) => putCard(at, { ...getCard(at, "web")!, placeId: "two" })),
    computer: sql((at) =>
      putCard(at, withCapability(getCard(at, "one")!, "place", { machine: { key: { kind: "waiting" } } })),
    ),
    group: sql((at) => addMemberEdge(at, "crew", "ana")),
    replaced: sql((at) =>
      putWire(at, wire("old", { targetId: "web", targetKind: "card", who: "bob", level: "use" })),
    ),
  } satisfies Record<string, Change>;
  type Name = keyof typeof CHANGES;
  const ALL = Object.keys(CHANGES) as Name[];

  /** The app `web` on the machine `one`, bob with a Wire on it, and the group `crew` with bob in it. */
  async function app(): Promise<Site> {
    const { object } = await seed();
    await inDb(object, (at) => {
      for (const id of ["one", "two"])
        putCard(at, card(id, { placeId: null, roomId: "team", capabilities: { place: { machine: {} } } }));
      putCard(
        at,
        card("web", {
          placeId: "one",
          roomId: "team",
          capabilities: { workload: { driver: "compose", project: "web" }, data: {} },
        }),
      );
      putMember(at, {
        id: "bob",
        kind: "leaf",
        verifier: "person",
        externalId: "bob@example.com",
        body: { name: "Bob" },
      });
      putMember(at, { id: "crew", kind: "set", body: { name: "Crew" } });
      addMemberEdge(at, "crew", "bob");
      putWire(at, wire("old", { targetId: "web", targetKind: "card", who: "bob", level: "view" }));
    });
    return { object, cardId: "web" };
  }
  const share = (wireId: string | null, who: string, approver: string | null = null) => ({
    wireId,
    targetKind: "card",
    targetId: "web",
    who,
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: approver,
    endsAt: null,
  });

  const ITSELF = ["name", "room", "machine", "computer"] as const;
  it.each<[string, object, readonly Name[]]>([
    ["secrets.read", { cardId: "web", key: "KEY" }, ITSELF],
    ["wire.set", share(null, "crew"), [...ITSELF, "group"]],
    ["wire.set", share("old", "bob", "ana"), [...ITSELF, "replaced"]],
    ["wire.delete", { wireId: "old" }, [...ITSELF, "replaced"]],
    ["card.set_tags", { cardId: "web", tags: ["archived"] }, [...ITSELF, "tags"]],
    ["card.set_data", { cardId: "web", notes: "mine" }, [...ITSELF, "notes", "icon"]],
    // `replaced` is a share of the app too.
    ["card.move", { cardId: "web", toRoomId: "private" }, [...ITSELF, "share", "replaced"]],
    ["card.delete", { cardId: "web" }, [...ITSELF, "share", "replaced", "release", "rules"]],
  ])("%s %j ends only with %j", async (name, input, ends) => {
    const found: Name[] = [];
    // One change for each app, so no change hides behind another one.
    await Promise.all(
      ALL.map(async (change) => {
        const site = await app();
        const asked = await op(site, agent, name, input);
        expect(asked.askId, JSON.stringify(asked)).toEqual(expect.any(String));
        expect(await page(site, asked.askId)).toMatchObject({ state: "pending" });
        await CHANGES[change](site);
        const { state, changed } = await page(site, asked.askId);
        expect(changed).toBe(state === "expired");
        if (changed) found.push(change);
      }),
    );
    expect(found.toSorted()).toEqual([...ends].toSorted());
  });
});
