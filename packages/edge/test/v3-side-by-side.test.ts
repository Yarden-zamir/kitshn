// Issue #786: two approvals for one app stand side by side, and a request that nobody can approve any more ends, says
// so to both sides, and leads to the one that takes its place.
import { describe, expect, it } from "vitest";
import { addMemberEdge, getAsk, getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card, withCapability } from "../src/v3/db/testkit.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import { KERNEL_SETS, type AskId, type JsonObject } from "@kitshn/core";
import { trackSql } from "../src/v3/db/cost.ts";
import { keepApprovals } from "../src/v3/kernel/ask-keep.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { inDb, wire } from "./kernel.ts";
import { opensToStrangers } from "./stranger-site.ts";
import {
  PAGE,
  agent,
  ana,
  call,
  deploy,
  live,
  manifestOf,
  pageOf,
  seed,
  type Identity,
  type Site,
} from "./site.ts";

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

const carl = { verifier: "person", externalId: "carl@example.com" };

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
    const [first] = await inbox(site, agent, "mine");
    await changeNotes(site);
    expect((await ask(1000)).askId).toEqual(expect.any(String));
    // The limit closed it. Its caller still learns that the same call can go out again.
    expect(await row(site, first)).toBe("expired");
    expect(await read(site, first)).toMatchObject({ nextAction: { kind: "resubmit", reason: "changed" } });
  });

  it("ends when its only approver lost the right, and waits for one who needs a passkey", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    await inDb(site.object, (sql) => {
      putMember(sql, { id: "carl", kind: "leaf", ...carl, body: { name: "Carl" } });
      putWire(sql, wire("carl", { who: "carl" }));
      putWire(sql, wire("owner", { needsPasskey: true }));
    });
    expect(await page(site, askId)).toMatchObject({ state: "pending" });
    await inDb(site.object, (sql) => sql.exec("DELETE FROM wires WHERE id='owner'"));
    expect(await read(site, askId)).toMatchObject({
      state: "expired",
      nextAction: { kind: "resubmit", reason: "changed" },
    });
    expect(await inbox(site, agent, "mine")).toEqual([]);
  });

  it("ends before the tap when the page would say something else about the call", async () => {
    const site = await seed();
    await inDb(site.object, (sql) =>
      putCard(
        sql,
        card("api", {
          placeId: "place-edge",
          roomId: "team",
          capabilities: { workload: { driver: "cf-worker", script: "api", hostnames: ["api.example.com"] } },
        }),
      ),
    );
    const send = () => op(site, agent, "cf-app.deploy", { cardId: "api", module: "export default {}" });
    const { askId } = await send();
    expect(await page(site, askId)).toMatchObject({ state: "pending" });
    const open = wire("open", { targetKind: "card", targetId: "api", who: "everyone", level: "view" });
    await inDb(site.object, (sql) => putWire(sql, open));
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true });
    expect(await answer(site, askId)).toMatchObject({ ok: false });
    const { askId: next } = await send();
    expect(next).not.toBe(askId);
    expect((await pageOf(site, next)).first).toContain(
      "Anyone on the internet can open this app. Everyone may view it.",
    );
  });

  it("tells an open page about the request that took its place", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    const { webSocket } = await call(site.object, ana, "/ws", { headers: { Upgrade: "websocket" } });
    const events: { type: string }[] = [];
    webSocket!.accept();
    webSocket!.addEventListener("message", ({ data }) => void events.push(JSON.parse(String(data))));
    await changeNotes(site);
    await expect.poll(() => events.some(({ type }) => type === "graph.changed")).toBe(true);
    events.length = 0;
    await notes(site);
    await expect
      .poll(() => events.map(({ type }) => type).toSorted())
      .toEqual(["ask.created", "graph.changed"]);
    expect(await page(site, askId)).toMatchObject({ newer: expect.any(String) });
    webSocket!.close();
  });

  it("counts again when somebody took the change back", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    await answer(site, askId);
    const { data } = await changeNotes(site);
    expect(await read(site, askId)).toMatchObject({ state: "expired" });
    expect(await op(site, ana, "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "retryExact" } });
    expect(await notes(site)).toMatchObject({ ok: true });
  });
});

describe("a deletion", () => {
  it.each<[string, object]>([
    ["card.delete", {}],
    ["files.delete", { path: null }],
  ])("%s takes only the version that its page meant", async (name, input) => {
    const site = await seed();
    await live(site, PAGE);
    const remove = () => op(site, agent, name, { cardId: site.cardId, ...input });
    const waiting = (await remove()).askId;
    await live(site, { ...PAGE, "index.html": "two" });
    expect(await page(site, waiting)).toMatchObject({ state: "expired", changed: true });
    const { askId } = await remove();
    expect(await answer(site, askId)).toMatchObject({ ok: true });
    await live(site, { ...PAGE, "index.html": "three" });
    expect((await remove()).askId).toEqual(expect.any(String));
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "resubmit", reason: "changed" } });
    expect(await inDb(site.object, (sql) => getCard(sql, site.cardId))).not.toBeNull();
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
    // Another request for the same files changes nothing about that.
    const next = await deploy(site, agent, manifest, "again");
    expect(next.askId).not.toBe(askId);
    await inDb(site.object, (sql) =>
      sql.exec(
        "UPDATE asks SET spec=json_set(spec,'$.superseded',json('true'),'$.newer',?) WHERE id=?",
        next.askId,
        askId,
      ),
    );
    expect(await read(site, askId)).toMatchObject({
      state: "approved",
      nextAction: { kind: "verify", reason: "unconfirmed" },
    });
    expect(await page(site, askId)).toMatchObject({ state: "approved", changed: false });
  });

  it("ends when the page of kitshn 2 behind the app names another address", async () => {
    const site = await seed();
    await live(site, PAGE);
    const { askId } = await deploy(site, agent, await manifestOf({ "index.html": "two" }));
    await inDb(site.object, (sql) =>
      putCard(
        sql,
        withCapability(getCard(sql, site.cardId)!, "external:kitshn2", { address: "old.example.com" }),
      ),
    );
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true });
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
    bindings: config("workload", { driver: "compose", project: "web", envBindings: { stores: ["one"] } }),
    imported: config("external:kitshn2", { address: "old.example.com" }),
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
    ["card.set_data", { cardId: "web", notes: "mine" }, [...ITSELF, "notes"]],
    ["card.set_data", { cardId: "web", icon: "builtin" }, [...ITSELF, "icon"]],
    // `replaced` is a share of the app too.
    ["card.move", { cardId: "web", toRoomId: "private" }, [...ITSELF, "share", "replaced"]],
    [
      "card.delete",
      { cardId: "web" },
      [...ITSELF, "share", "replaced", "release", "rules", "bindings", "imported"],
    ],
    ["stores.set_bindings", { cardId: "web", bindings: { stores: ["two"] } }, [...ITSELF, "bindings"]],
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

describe("two approvals of one person for one app", () => {
  const bob = { verifier: "person", externalId: "bob@example.com" };
  const FILES = { "index.html": "two" };
  /** Rules for a collection, which is what a release changes besides its files. */
  const RULES = {
    active: { schemaVersion: 1, collections: { notes: { read: "view", create: "use" } } },
  };
  const shareWith = (email: string, targetId: string, more: object = {}) => ({
    targetKind: "card",
    targetId,
    who: [{ create: { verifier: "person", externalId: email } }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ...more,
  });
  /** ana has a second login in the same account, and carl owns kitshn too. */
  async function seedOwners(rules: object = RULES) {
    const site = await seed();
    await live(site, PAGE);
    await inDb(site.object, (at) => {
      const person = (id: string) =>
        putMember(at, {
          id,
          kind: "leaf",
          verifier: "person",
          externalId: `${id}@example.com`,
          body: { name: id },
        });
      person("ana-work");
      person("carl");
      putMember(at, { id: "ana-both", kind: "identity", body: { name: "Ana" } });
      for (const login of ["ana", "ana-work"]) addMemberEdge(at, "ana-both", login);
      putMember(at, { id: "owners", kind: "set", body: { name: "Owners" } });
      for (const owner of ["ana", "ana-work", "carl"]) addMemberEdge(at, "owners", owner);
      putWire(at, wire("owner", { who: "owners" }));
      putWire(at, wire("ask-agent", { targetId: "team", who: "agent", asks: "owners" }));
    });
    const manifest = await manifestOf(FILES, rules);
    const release = (id = "release") => deploy(site, agent, manifest, id);
    const share = (email = bob.externalId) => op(site, agent, "wire.share", shareWith(email, site.cardId));
    const activate = async (revision: string) => {
      const ref = { cardId: site.cardId, revision };
      for (const [path, text] of Object.entries(FILES))
        await call(site.object, agent, "/op/release.upload", {
          method: "POST",
          body: text,
          headers: { "x-kitshn-input": JSON.stringify({ ...ref, path }) },
        });
      return op(site, agent, "release.activate", { ...ref, manifest });
    };
    return { site, release, share, activate };
  }
  const login = (name: string): Identity => ({ verifier: "person", externalId: `${name}@example.com` });
  const approve = async (site: Site, askId: string | undefined, who: Identity = ana) =>
    expect(
      await op(site, who, "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
  const requests = (site: Site) => inDb(site.object, (at) => at.exec("SELECT id FROM asks").toArray().length);

  it("a release and a share run in either order, without a third approval", async () => {
    for (const first of ["share", "release"] as const) {
      const { site, release, share, activate } = await seedOwners();
      const asked = [(await release()).askId, (await share()).askId];
      for (const askId of asked) await approve(site, askId);
      const steps = {
        share: async () => expect(await share()).toMatchObject({ ok: true }),
        release: async () => {
          const staged = await release();
          expect(staged, first).toMatchObject({ ok: true });
          expect(await activate(staged.data.revision), first).toMatchObject({ ok: true });
        },
      };
      await steps[first]();
      await steps[first === "share" ? "release" : "share"]();
      expect(await requests(site)).toBe(2);
    }
  });

  it("a release whose files are uploaded already goes live after the share", async () => {
    const { site, release, share, activate } = await seedOwners();
    await approve(site, (await release()).askId);
    const staged = await release();
    await approve(site, (await share()).askId);
    expect(await share()).toMatchObject({ ok: true });
    expect(await activate(staged.data!.revision)).toMatchObject({ ok: true });
  });

  it("neither page named the command that both together let strangers start, so the release asks again", async () => {
    const strangers = shareWith("", "", { who: [{ memberId: KERNEL_SETS.signedIn.id }], level: "use" });
    for (const [what, when] of [
      ["share", "before the release"],
      ["share", "after its files"],
      ["handler", "before the release"],
      ["handler", "after its files"],
    ] as const) {
      const name = `${what} ${when}`;
      const { site, release, activate } = await seedOwners({ active: { uploads: { enabled: true } } });
      const open = (who: Identity) => op(site, who, "wire.share", { ...strangers, targetId: site.cardId });
      const handle = () =>
        inDb(site.object, (at) => {
          opensToStrangers(at, "ana");
          at.exec(
            "UPDATE event_subscriptions SET spec = replace(spec, '\"site\"', ?)",
            JSON.stringify(site.cardId),
          );
        });
      if (what === "share") await handle();
      else expect(await open(ana)).toMatchObject({ ok: true });
      const { askId } = await release();
      expect((await pageOf(site, askId)).first.join()).not.toContain("can start");
      await approve(site, askId);
      const staged = when === "after its files" ? await release() : null;
      if (what === "handler") await handle();
      else {
        const { askId: shared } = await open(agent);
        expect((await pageOf(site, shared)).first.join()).not.toContain("can start");
        await approve(site, shared);
        expect(await open(agent)).toMatchObject({ ok: true });
      }
      if (staged) expect(await activate(staged.data!.revision), name).toMatchObject({ ok: false });
      // The files on their way belong to the release that ended.
      const id = staged ? "again" : undefined;
      if (staged) expect(await release()).toMatchObject({ ok: false });
      const again = await release(id);
      expect(again.askId, name + JSON.stringify(again)).toEqual(expect.any(String));
      expect(again.askId).not.toBe(askId);
      // Carl may answer too, and he is not the subscriber who reads the command.
      expect((await pageOf(site, again.askId)).first).toContain(
        "Anyone who signs in can start a command on studio that only its subscriber can read, with each file that they upload.",
      );
      await approve(site, again.askId);
      expect(await activate((await release(id)).data!.revision), name).toMatchObject({ ok: true });
    }
  });

  it("a share that still waits is approved on the same page after the release", async () => {
    const { site, release, share, activate } = await seedOwners();
    const waiting = (await share()).askId;
    await approve(site, (await release()).askId);
    expect(await activate((await release()).data!.revision)).toMatchObject({ ok: true });
    expect(await page(site, waiting)).toMatchObject({ state: "pending" });
    await approve(site, waiting);
    expect(await share()).toMatchObject({ ok: true });
  });

  it("another login of the same person counts, and another owner does not", async () => {
    for (const [who, stays] of [
      ["ana-work", true],
      ["carl", false],
    ] as const) {
      const { site, release, share, activate } = await seedOwners();
      const askId = (await release()).askId;
      await approve(site, askId);
      const staged = await release();
      await approve(site, (await share()).askId, login(who));
      expect(await share()).toMatchObject({ ok: true });
      const { ok, askId: next } = await release();
      // The files that were uploaded on the first approval do not go live either.
      expect([ok, (await activate(staged.data!.revision)).ok], who).toEqual([stays, stays]);
      if (!stays) expect(next).not.toBe(askId);
    }
  });

  it("a token in the account of the approver is not the same person", async () => {
    const { site, release, share } = await seedOwners();
    const bot = { verifier: "token", externalId: "ana-bot.access" };
    await inDb(site.object, (sql) => {
      putMember(sql, { id: "ana-bot", kind: "leaf", ...bot, body: { name: "ana-bot" } });
      addMemberEdge(sql, "ana-both", "ana-bot");
      addMemberEdge(sql, "owners", "ana-bot");
    });
    const { askId } = await release();
    await approve(site, askId);
    await approve(site, (await share()).askId, bot);
    expect(await share()).toMatchObject({ ok: true });
    expect((await release()).askId).toEqual(expect.any(String));
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "resubmit" } });
  });

  it("reads only the approvals that can still run", async () => {
    const { site, release } = await seedOwners();
    const { askId } = await release();
    await approve(site, askId);
    const cost = (old: number) =>
      inDb(site.object, (sql) => {
        sql.exec("DELETE FROM asks WHERE id LIKE 'old-%'");
        for (let at = 0; at < old; at += 1)
          sql.exec(
            `INSERT INTO asks SELECT ?, caller, shape, target, json_set(spec,'$.usedAt',1), args_hash, approver, state,
               created_at, expires_at FROM asks WHERE id=?`,
            `old-${at}`,
            askId!,
          );
        const graph = loadGraph(sql);
        const tracked = trackSql(sql);
        // `share` is the change that was approved. Here it stands for any other one.
        sql.exec("UPDATE asks SET caller=caller WHERE id=?", askId!);
        keepApprovals(tracked.sql, graph, askId as AskId, new Uint8Array(32), Date.now());
        return tracked.cost().rowsRead;
      });
    expect(await cost(40)).toBe(await cost(0));
  });

  it("a share that nobody approved ends the approval of a release, also one by its approver", async () => {
    const { site, release, activate } = await seedOwners();
    await approve(site, (await release()).askId);
    const staged = await release();
    expect(await op(site, ana, "wire.share", shareWith(bob.externalId, site.cardId))).toMatchObject({
      ok: true,
    });
    expect(await activate(staged.data!.revision)).toMatchObject({ ok: false });
  });

  it("does not bring back an approval that had ended before", async () => {
    const { site, release, share } = await seedOwners();
    const { askId } = await release();
    await approve(site, askId);
    const shared = (await share("dora@example.com")).askId;
    // carl shares it first, and nobody asked ana about that.
    expect(await op(site, login("carl"), "wire.share", shareWith(bob.externalId, site.cardId))).toMatchObject(
      { ok: true },
    );
    await approve(site, shared);
    expect(await share("dora@example.com")).toMatchObject({ ok: true });
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true });
  });

  it("a deletion needs a new look after a new share, whoever approved both", async () => {
    const { site, share } = await seedOwners();
    const remove = () => op(site, agent, "card.delete", { cardId: site.cardId });
    const { askId } = await remove();
    await approve(site, askId);
    await approve(site, (await share()).askId);
    expect(await share()).toMatchObject({ ok: true });
    expect(await page(site, askId)).toMatchObject({ state: "expired", changed: true });
    const again = await remove();
    expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(again.askId).not.toBe(askId);
  });

  it("a move goes on after a share, and an approved move ends a release", async () => {
    const { site, release, share } = await seedOwners();
    await inDb(site.object, (at) => {
      putRoom(at, { id: "other", parentRoomId: null, name: "Other" });
      putWire(at, wire("ask-other", { targetId: "other", who: "agent", asks: "owners" }));
    });
    const move = () => op(site, agent, "card.move", { cardId: site.cardId, toRoomId: "other" });
    const released = (await release()).askId;
    for (const askId of [released, (await move()).askId, (await share()).askId]) await approve(site, askId);
    expect(await share()).toMatchObject({ ok: true });
    expect(await move()).toMatchObject({ ok: true });
    // The release names the Room, so the same person looks at it again.
    expect(await page(site, released)).toMatchObject({ state: "expired", changed: true });
  });

  it("an approved deletion is possible while other approvals for the app still wait", async () => {
    const { site, release } = await seedOwners();
    const move = () => op(site, agent, "card.move", { cardId: site.cardId, toRoomId: "private" });
    for (const { askId } of [await release(), await move()]) await approve(site, askId);
    const remove = () => op(site, agent, "card.delete", { cardId: site.cardId });
    await approve(site, (await remove()).askId);
    expect(await remove()).toMatchObject({ ok: true });
    expect((await release()).ok).toBe(false);
  });

  it("an approval that gives its caller access at once keeps the release too", async () => {
    const { site, release, activate } = await seedOwners();
    await approve(site, (await release()).askId);
    const staged = await release();
    // The agent may change the notes for an hour, which is a Wire on the app.
    const { askId } = await notes(site);
    expect(askId).toEqual(expect.any(String));
    expect(
      await op(site, ana, "ask.answer", {
        askId,
        answer: "approve",
        duration: "1h",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    expect(await activate(staged.data!.revision)).toMatchObject({ ok: true });
  });
});

describe("a page and a share of its Room", () => {
  const PAGE_ID = "3f0c2a41-7d5e-4b7a-9c1d-5a2e8f6b7c90";
  const publish = async (site: Site) =>
    op(site, agent, "card.create", {
      name: "Page",
      roomId: "team",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name: "Page" } },
      siteDrop: {
        requestId: PAGE_ID,
        source: "folder",
        hostname: "page.example.com",
        files: (await manifestOf({ "index.html": "one" })).files,
      },
    });
  const shareRoom = (site: Site, who: Identity, email: string) =>
    op(site, who, "wire.share", {
      targetKind: "room",
      targetId: "team",
      who: [{ create: { verifier: "person", externalId: email } }],
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
  const first = async (site: Site, cardId: string) => {
    const files = await manifestOf({ "index.html": "one" }, { hostnames: ["page.example.com"] });
    return op(site, agent, "release.deploy", {
      cardId,
      requestId: PAGE_ID,
      manifest: { ...files, key: "site" },
    });
  };

  it("one person approves both, and the page gets its files; another share ends that", async () => {
    for (const when of ["before the Card", "after the Card"] as const) {
      const site = await seed();
      await answer(site, (await publish(site)).askId);
      const shared = async () => {
        await answer(site, (await shareRoom(site, agent, "bob@example.com")).askId);
        expect(await shareRoom(site, agent, "bob@example.com")).toMatchObject({ ok: true });
      };
      if (when === "before the Card") await shared();
      const made = await publish(site);
      expect(made, when + JSON.stringify(made)).toMatchObject({ ok: true });
      if (when === "after the Card") await shared();
      const staged = await first(site, made.data.cardId);
      expect(staged, when + JSON.stringify(staged)).toMatchObject({ ok: true });
      // Nobody asked ana about this one.
      expect(await shareRoom(site, ana, "eve@example.com")).toMatchObject({ ok: true });
      expect((await first(site, made.data.cardId)).ok, when).toBe(false);
    }
  });

  it("the same person can approve the deletion of a page whose new versions they allowed for a day", async () => {
    const site = await seed();
    const { askId } = await publish(site);
    expect(await answer(site, askId, { duration: "24h" })).toMatchObject({ ok: true });
    const { data } = await publish(site);
    const remove = () => op(site, agent, "card.delete", { cardId: data.cardId });
    expect(await answer(site, (await remove()).askId)).toMatchObject({ ok: true });
    expect(await remove()).toMatchObject({ ok: true });
  });
});
