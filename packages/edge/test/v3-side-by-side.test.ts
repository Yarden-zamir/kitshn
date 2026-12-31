// Issue #786: two approvals for one app stand side by side, and a request that nobody can approve any more ends, says
// so to both sides, and leads to the one that takes its place.
import { describe, expect, it } from "vitest";
import { addMemberEdge, getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card, withCapability } from "../src/v3/db/testkit.ts";
import type { JsonObject, RequestView } from "@kitshn/core";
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
/** The page of a request for ana, or null once it is over and she did not answer it. */
const page = async (site: Site, askId: string | undefined) => {
  const response = await call(site.object, ana, `/api/asks/${askId}`);
  return response.ok ? ((await response.json()) as RequestView) : null;
};
const waits = async (site: Site, askId: string | undefined) => (await page(site, askId))?.state === "pending";
/** The open requests that ana can answer, and those of the agent. */
const open = async (site: Site) => {
  const { data } = await op(site, ana, "state.read", {});
  const { data: mine } = await op(site, agent, "state.read", {});
  const ids = (list: { id: string }[]) => list.map(({ id }) => id);
  return [ids(data.asksToAnswer), ids(mine.myAsks)];
};
/** The caller hears that the request is over, and that the same call can go out again. */
const ENDED = {
  state: "expired",
  used: false,
  next: expect.stringContaining("Send it again"),
  nextAction: { kind: "resubmit", reason: "changed" },
};
const NOBODY = { ok: false, error: { code: "refused", message: "This request asks somebody else." } };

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
    expect([await waits(site, askId), await open(site)]).toEqual([true, [[askId], [askId]]]);
    await changeNotes(site);
    expect([await page(site, askId), await open(site)]).toEqual([null, [[], []]]);
    expect(await read(site, askId)).toMatchObject(ENDED);
    for (const more of [{}, { answer: "deny" }])
      expect(await answer(site, askId, more)).toMatchObject(NOBODY);
    expect((await op(site, agent, "ask.cancel", { askId })).ok).toBe(false);
  });

  it("makes room for the new request of the same call, and two clients that send at once get one", async () => {
    const site = await seed();
    const { askId } = await notes(site, "one");
    expect((await notes(site, "two")).askId).toBe(askId);
    await changeNotes(site);
    const [first, second] = await Promise.all([notes(site, "one"), notes(site, "two")]);
    expect(first.askId).not.toBe(askId);
    expect(second.askId).toBe(first.askId);
    // The ID that made it finds it, so a lost reply does. The other one hears that its ID does not.
    expect((await op(site, agent, "command.status", { requestId: "one" })).data).toMatchObject({
      askId: first.askId,
    });
    expect(second).toMatchObject({ requestRecovery: "unavailable" });
    expect((await answer(site, first.askId)).ok).toBe(true);
    expect((await notes(site, "one")).ok).toBe(true);
    // It ran once, so the other client reads what it did or asks anew.
    await changeNotes(site);
    expect((await notes(site, "two")).ok).toBe(false);
  });

  it("ends a yes that nobody used, and never one that ran", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    expect((await answer(site, askId)).ok).toBe(true);
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "retryExact" } });
    const { data } = await changeNotes(site);
    // Whoever answered may read what became of it.
    expect(await page(site, askId)).toMatchObject({ state: "stale" });
    expect(await read(site, askId)).toMatchObject(ENDED);
    // Also once somebody took the change back: nobody has to know how often it went to and fro.
    expect(await op(site, ana, "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
    const { askId: next } = await notes(site);
    expect([next, next === askId]).toEqual([expect.any(String), false]);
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
    expect(await waits(site, askId)).toBe(false);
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
    expect(await waits(site, asked.askId)).toBe(true);
    await new Promise((done) => setTimeout(done, endsAt - Date.now() + 10));
    expect(await waits(site, asked.askId)).toBe(false);
  });

  it("takes no place among the open requests of its caller", async () => {
    const site = await seed();
    const ask = (at: number) =>
      op(site, agent, "card.set_data", { cardId: site.cardId, notes: `note ${at}` });
    let last = await ask(0);
    for (let at = 1; last.askId; at += 1) last = await ask(at);
    expect(last.error?.message).toMatch(/Too many requests are open/);
    const first = (await open(site))[1]![0];
    await changeNotes(site);
    expect((await ask(1000)).askId).toEqual(expect.any(String));
    expect(await read(site, first)).toMatchObject(ENDED);
  });

  it("ends when its only approver lost the right, and waits for one who needs a passkey", async () => {
    const site = await seed();
    const { askId } = await notes(site);
    await inDb(site.object, (sql) => {
      putMember(sql, { id: "carl", kind: "leaf", ...carl, body: { name: "Carl" } });
      putWire(sql, wire("carl", { who: "carl" }));
    });
    expect(await waits(site, askId)).toBe(true);
    await inDb(site.object, (sql) => sql.exec("DELETE FROM wires WHERE id='owner'"));
    expect(await read(site, askId)).toMatchObject(ENDED);
    expect((await op(site, agent, "state.read", {})).data.myAsks).toEqual([]);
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
    expect(await waits(site, askId)).toBe(true);
    const everyone = wire("open", { targetKind: "card", targetId: "api", who: "everyone", level: "view" });
    await inDb(site.object, (sql) => putWire(sql, everyone));
    expect(await waits(site, askId)).toBe(false);
    expect(await answer(site, askId)).toMatchObject({ ok: false });
    const { askId: next } = await send();
    expect(next).not.toBe(askId);
    expect((await page(site, next))!.effects).toContain(
      "Anyone on the internet can open this app. Everyone may view it.",
    );
  });

  it("tells an open page that a request took the place of its own", async () => {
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
    await expect.poll(() => events.map(({ type }) => type).toSorted()).toEqual(["requests.changed"]);
    expect(await waits(site, askId)).toBe(false);
    webSocket!.close();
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
    expect(await waits(site, waiting)).toBe(false);
    const { askId } = await remove();
    expect(await answer(site, askId)).toMatchObject({ ok: true });
    await live(site, { ...PAGE, "index.html": "three" });
    expect((await remove()).askId).toEqual(expect.any(String));
    expect(await read(site, askId)).toMatchObject({ nextAction: { kind: "resubmit", reason: "changed" } });
    expect(await inDb(site.object, (sql) => getCard(sql, site.cardId))).not.toBeNull();
  });
});

describe("a request for a release", () => {
  it("ends when another version went live, and the newest deploy is the one that waits", async () => {
    const site = await seed();
    await live(site, PAGE);
    const manifest = await manifestOf({ ...PAGE, "index.html": "two" });
    const old = await deploy(site, agent, manifest);
    await live(site, { ...PAGE, "index.html": "from ana" });
    expect(await waits(site, old.askId)).toBe(false);
    const next = await deploy(site, agent, manifest);
    expect(await waits(site, next.askId)).toBe(true);
    // One request for each app: people never choose between two versions of one caller.
    const twin = await deploy(site, agent, manifest);
    expect([await waits(site, next.askId), await waits(site, twin.askId)]).toEqual([false, true]);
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
      nextAction: { kind: "verify", reason: "consumed" },
    });
    // Another request for the same files changes nothing about that.
    const next = await deploy(site, agent, manifest, "again");
    expect(next.askId).not.toBe(askId);
    expect(await read(site, askId)).toMatchObject({
      state: "approved",
      nextAction: { kind: "verify", reason: "consumed" },
    });
    expect(await page(site, askId)).toMatchObject({ state: "consumed" });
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
    expect(await waits(site, askId)).toBe(false);
  });
});

it("a new page asks again with a new request ID", async () => {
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
  expect(await waits(site, first.askId)).toBe(false);
  const drop = await inDb(
    site.object,
    (sql) => sql.exec<{ id: string }>("SELECT request_id AS id FROM site_drops").one().id,
  );
  // The client gives the first request back, which frees its address.
  expect(await op(site, agent, "release.cancel", { requestId: drop })).toMatchObject({ ok: true });
  const next = await publish();
  expect(next.askId).toEqual(expect.any(String));
  expect(next.askId).not.toBe(first.askId);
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
  const ADDRESS = ["release", "imported"] as const;
  it.each<[string, object, readonly Name[]]>([
    ["secrets.read", { cardId: "web", key: "KEY" }, ITSELF],
    // A change of a share says who has access besides, and `replaced` is a share of the app too.
    // Both give bob a website, or say why they do not, as soon as the app has another address.
    ["wire.set", share(null, "crew"), [...ITSELF, "group", "share", "replaced", ...ADDRESS]],
    ["wire.set", share("old", "bob", "ana"), [...ITSELF, "share", "replaced", ...ADDRESS]],
    ["wire.delete", { wireId: "old" }, [...ITSELF, "share", "replaced"]],
    ["card.set_tags", { cardId: "web", tags: ["archived"] }, [...ITSELF, "tags"]],
    ["card.set_data", { cardId: "web", notes: "mine" }, [...ITSELF, "notes"]],
    ["card.set_data", { cardId: "web", icon: "builtin" }, [...ITSELF, "icon"]],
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
        expect(await waits(site, asked.askId)).toBe(true);
        await CHANGES[change](site);
        if (!(await waits(site, asked.askId))) found.push(change);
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
  async function seedOwners() {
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
    const manifest = await manifestOf(FILES, RULES);
    const release = () => deploy(site, agent, manifest, "release");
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
  const requests = (site: Site) =>
    inDb(site.object, (at) => at.exec("SELECT id FROM request_parents").toArray().length);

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

  it("a share that still waits is approved on the same page after the release", async () => {
    const { site, release, share, activate } = await seedOwners();
    const waiting = (await share()).askId;
    await approve(site, (await release()).askId);
    expect(await activate((await release()).data!.revision)).toMatchObject({ ok: true });
    expect(await waits(site, waiting)).toBe(true);
    await approve(site, waiting);
    expect(await share()).toMatchObject({ ok: true });
  });

  it("a share ends no release that waits or is approved, whoever made it or approved it", async () => {
    const { site, release, share, activate } = await seedOwners();
    const { askId } = await release();
    await approve(site, (await share()).askId, login("carl"));
    expect(await share()).toMatchObject({ ok: true });
    expect(await waits(site, askId)).toBe(true);
    await approve(site, askId);
    expect(await op(site, ana, "wire.share", shareWith("dora@example.com", site.cardId))).toMatchObject({
      ok: true,
    });
    const staged = await release();
    expect(await activate(staged.data.revision)).toMatchObject({ ok: true });
  });

  it("a share ends no release that started, whoever made it, and the next release asks", async () => {
    const { site, release, activate } = await seedOwners();
    await approve(site, (await release()).askId);
    const staged = await release();
    for (const [who, email] of [
      [ana, bob.externalId],
      [login("carl"), "dora@example.com"],
    ] as const)
      expect(await op(site, who, "wire.share", shareWith(email, site.cardId))).toMatchObject({ ok: true });
    expect((await release()).data).toEqual(staged.data);
    expect(await activate(staged.data!.revision)).toMatchObject({ ok: true });
  });

  it("a deletion needs a new look after a new share, whoever approved both", async () => {
    const { site, share } = await seedOwners();
    const remove = () => op(site, agent, "card.delete", { cardId: site.cardId });
    const { askId } = await remove();
    await approve(site, askId);
    await approve(site, (await share()).askId);
    expect(await share()).toMatchObject({ ok: true });
    expect(await page(site, askId)).toMatchObject({ state: "stale" });
    const again = await remove();
    expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(again.askId).not.toBe(askId);
  });

  it("a move asks again after a share, and an approved move ends a release", async () => {
    const { site, release, share } = await seedOwners();
    await inDb(site.object, (at) => {
      putRoom(at, { id: "other", parentRoomId: null, name: "Other" });
      putWire(at, wire("ask-other", { targetId: "other", who: "agent", asks: "owners" }));
    });
    const move = () => op(site, agent, "card.move", { cardId: site.cardId, toRoomId: "other" });
    const released = (await release()).askId;
    for (const askId of [released, (await move()).askId, (await share()).askId]) await approve(site, askId);
    expect(await share()).toMatchObject({ ok: true });
    // The page of a move says who can open the app then.
    const again = await move();
    expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
    await approve(site, again.askId);
    expect(await move()).toMatchObject({ ok: true });
    expect(await page(site, released)).toMatchObject({ state: "stale" });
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

  it("a share ends no upload that began", async () => {
    const site = await seed();
    const shared = async (email: string) => {
      await answer(site, (await shareRoom(site, agent, email)).askId);
      expect(await shareRoom(site, agent, email)).toMatchObject({ ok: true });
    };
    await answer(site, (await publish(site)).askId);
    const made = await publish(site);
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const staged = await first(site, made.data.cardId);
    expect(staged, JSON.stringify(staged)).toMatchObject({ ok: true });
    await shared("bob@example.com");
    expect(await shareRoom(site, ana, "eve@example.com")).toMatchObject({ ok: true });
    expect((await first(site, made.data.cardId)).data).toEqual(staged.data);
  });

  it("a share that nobody approved ends the approval before the first file", async () => {
    const site = await seed();
    await answer(site, (await publish(site)).askId);
    const made = await publish(site);
    expect(await shareRoom(site, ana, "eve@example.com")).toMatchObject({ ok: true });
    expect((await first(site, made.data.cardId)).ok).toBe(false);
  });
});
